//! `desktop-control` — turn a granted "take the wheel" session into real
//! operating-system input.
//!
//! Why this exists: the page can already forward a pointer and key events, but
//! all it can do with them is dispatch synthetic DOM events on itself. That is
//! not remote control — the friend holding the wheel cannot click anything
//! outside this app, and nothing outside the app can be typed into. Sunshine
//! and Moonlight work because the **host** injects at OS level; this plugin is
//! that half. The page stays the transport and the UI, and never touches the
//! machine directly.
//!
//! ## The authority is here, not in the page
//!
//! Arming is a local, explicit action: `arm` raises a **native** confirmation
//! dialog (the shell installs it through [`Control::set_prompter`]) and goes no
//! further unless someone at this machine answers it. The page cannot answer
//! it, cannot skip it, and is not armed by asking. A yes produces a
//! per-session token: every injected batch must carry that token **and** the
//! session id, so a stale page, a replayed message or a forged invoke cannot
//! move the pointer. `disarm` clears both. Nothing survives a restart.
//!
//! Four independent stops exist beyond the owner's own switch:
//!
//! * the controller's Stop (the page calls `disarm`),
//! * the kill switch — [`stop`], reachable from the shell's OS-wide chord and
//!   its tray item, which work even while a remote pointer owns the mouse,
//! * silence — no batch and no heartbeat for [`IDLE_TIMEOUT`] drops the session,
//! * process exit (the state is in memory only).
//!
//! ## What the consent dialog cannot decide
//!
//! The dialog proves that a human at this machine said yes. It cannot prove the
//! human understood who was asking: the label is page-supplied, so a hostile
//! page (or a compromised server) can still *ask* while claiming to be someone
//! the owner trusts, and a yes really does hand over the machine. The label is
//! reduced to one bounded line so it cannot forge the dialog's own wording, but
//! that is presentation, not authentication.
//!
//! ## Coordinates
//!
//! The page sends normalised 0..1 coordinates for the display the session was
//! armed on; this side maps them to that display's pixels. Doing it here keeps
//! the one place that knows the real screen size — the native side — in charge
//! of the mapping, so a driver on a phone with a 400×900 preview and an owner on
//! a 2560×1440 monitor land on the same spot.
//!
//! ## What it cannot do
//!
//! Windows: an unelevated process cannot inject into elevated windows (UIPI),
//! and the secure desktop (UAC, Ctrl+Alt+Del) is out of reach. Linux: X11 works
//! through XTest; a Wayland session has no XTest, so `arm` fails with an honest
//! message instead of pretending (the portal/libei backend is a later phase).
//! Android: reported as unsupported until the AccessibilityService lands.
//!
//! ## Capture
//!
//! `sources`/`startScreenCapture`/`stopScreenCapture` are the X11 half of a
//! share: on a desktop whose webview cannot reach a ScreenCast portal, the app
//! lists what can be shared (the screen, or one window — the page's picker),
//! captures it itself and feeds the page a canvas stream. See [`capture`].

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{Manager, Runtime, State};

// Whole-screen capture for a desktop whose webview cannot capture its own screen
// (see the module: this is the other half of "watch what is being driven").
mod capture;

/// How long a session may go without a batch or a heartbeat before it is
/// dropped. The page heartbeats every 2 s, so this is five missed beats — long
/// enough to survive a stall, short enough that a dead driver cannot leave the
/// machine armed.
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(10);

/// Events accepted per second. A 60 Hz pointer plus typing is nowhere near
/// this; the cap only stops a misbehaving peer from flooding the input queue.
const RATE_PER_SEC: u32 = 500;

/// How long a refusal stands. A page that can raise the dialog again the moment
/// it closes turns it into a hurdle to click past; a cooldown makes a no mean
/// something.
const DENY_COOLDOWN: Duration = Duration::from_secs(30);

/// Hard ceiling on one batch, so a single message cannot block the main thread.
const BATCH_MAX: usize = 512;

/// Wire default for a key event: a press. A release that never claimed to be
/// one would leave a key down, which is the worse failure.
fn pressed() -> bool {
    true
}

/// A monitor the machine can be driven on, in virtual-desktop pixels.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Display {
    pub id: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// One driver event, as the page sends it (before coordinate mapping).
///
/// `k` is short because these are the highest-rate messages in the app.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(tag = "k")]
pub enum Event {
    /// Pointer moved to a normalised point on the armed display.
    #[serde(rename = "m")]
    Move { x: f64, y: f64 },
    /// A button went down at a normalised point.
    #[serde(rename = "d")]
    Down { x: f64, y: f64, #[serde(default)] b: Option<u8> },
    /// The button that was down came up (wherever the pointer is now).
    #[serde(rename = "u")]
    Up { #[serde(default)] b: Option<u8> },
    /// Wheel delta in normalised units (positive = down/right).
    #[serde(rename = "w")]
    Wheel { #[serde(default)] dx: f64, #[serde(default)] dy: f64 },
    /// A physical key press or release, exactly as the driver's OS produced it.
    ///
    /// `code` is the physical key (`KeyboardEvent.code`); it decides what is
    /// injected, so the driver's layout cannot change what the owner types.
    /// `key` is only a fallback for a code this build does not know. Modifiers
    /// travel as their own press/release events — there is no synthesised chord.
    #[serde(rename = "key")]
    Key {
        #[serde(default)]
        code: String,
        #[serde(default)]
        key: String,
        #[serde(default = "pressed")]
        down: bool,
    },
    /// Literal text (what a character key should type on the owner's layout).
    #[serde(rename = "text")]
    Text { s: String },
}

/// Mouse buttons, named rather than numbered so the page and this side cannot
/// disagree about what `2` means.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum MouseButton {
    Left,
    Middle,
    Right,
}

impl MouseButton {
    fn from_wire(b: Option<u8>) -> Self {
        match b {
            Some(1) => MouseButton::Middle,
            Some(2) => MouseButton::Right,
            _ => MouseButton::Left,
        }
    }
}

/// The platform input backend. A trait so the unit tests can record what would
/// have been injected instead of driving the machine running them.
pub trait Backend: Send + Sync {
    /// Every monitor this machine can be driven on, primary first. One entry is
    /// a single-screen machine; nothing at all means there is no injectable
    /// display here.
    fn displays(&self) -> Result<Vec<Display>, String>;
    fn pointer(&self, x: i32, y: i32) -> Result<(), String>;
    fn button(&self, button: MouseButton, down: bool) -> Result<(), String>;
    fn scroll(&self, dx: i32, dy: i32) -> Result<(), String>;
    /// Hold a key down until the matching `key_up`. A chord is several of these
    /// in order, which is the only way the OS sees a real modifier.
    fn key_down(&self, key: &str) -> Result<(), String>;
    fn key_up(&self, key: &str) -> Result<(), String>;
    fn text(&self, text: &str) -> Result<(), String>;
    /// Short name for `status`.
    fn name(&self) -> &'static str;
}

// ---------------------------------------------------------------------------
// enigo backend (desktop only)
// ---------------------------------------------------------------------------

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod platform {
    use super::{Backend, Display, MouseButton};
    use enigo::{Axis, Button, Coordinate, Direction, Enigo, Key, Keyboard, Mouse, Settings};
    use std::sync::Mutex;

    pub struct EnigoBackend {
        // Built lazily: on a machine with no injectable display (a Wayland
        // session without XTest) construction fails, and `display()` reports it
        // so `arm` refuses rather than pretending control works.
        enigo: Mutex<Option<Enigo>>,
    }

    impl EnigoBackend {
        pub fn new() -> Self {
            Self { enigo: Mutex::new(None) }
        }

        fn with<R>(&self, f: impl FnOnce(&mut Enigo) -> R) -> Result<R, String> {
            let mut guard = self.enigo.lock().map_err(|_| "desktop-control lock poisoned".to_string())?;
            if guard.is_none() {
                let built = Enigo::new(&Settings::default())
                    .map_err(|e| format!("no injectable display here ({e:?})"))?;
                *guard = Some(built);
            }
            let enigo = guard.as_mut().expect("just built");
            Ok(f(enigo))
        }
    }

    impl Backend for EnigoBackend {
        fn displays(&self) -> Result<Vec<Display>, String> {
            // X11 knows each monitor's real origin; enigo only reports one
            // mode's size and assumes it sits at (0, 0). Without this a second
            // screen at (2560, 0) is driven as if it were the first, so every
            // click lands on the wrong monitor.
            #[cfg(target_os = "linux")]
            {
                if let Ok(monitors) = x11_monitors() {
                    if !monitors.is_empty() {
                        return Ok(monitors);
                    }
                }
            }
            let (width, height) = self.with(|e| e.main_display())
                .and_then(|r| r.map_err(|e| format!("cannot read the display size ({e:?})")))?;
            if width <= 0 || height <= 0 {
                return Err("the display reported no usable size".to_string());
            }
            Ok(vec![Display { id: "main".to_string(), x: 0, y: 0, width, height }])
        }

        fn pointer(&self, x: i32, y: i32) -> Result<(), String> {
            self.with(|e| e.move_mouse(x, y, Coordinate::Abs))
                .and_then(|r| r.map_err(|e| format!("pointer ({e:?})")))
        }

        fn button(&self, button: MouseButton, down: bool) -> Result<(), String> {
            let b = match button {
                MouseButton::Left => Button::Left,
                MouseButton::Middle => Button::Middle,
                MouseButton::Right => Button::Right,
            };
            let d = if down { Direction::Press } else { Direction::Release };
            self.with(|e| e.button(b, d)).and_then(|r| r.map_err(|e| format!("button ({e:?})")))
        }

        fn scroll(&self, dx: i32, dy: i32) -> Result<(), String> {
            self.with(|e| {
                let mut out = Ok(());
                if dy != 0 {
                    out = e.scroll(dy, Axis::Vertical).map_err(|e| format!("wheel ({e:?})"));
                }
                if out.is_ok() && dx != 0 {
                    out = e.scroll(dx, Axis::Horizontal).map_err(|e| format!("wheel ({e:?})"));
                }
                out
            })?
        }

        fn key_down(&self, key: &str) -> Result<(), String> {
            let Some(k) = key_of(key) else { return Ok(()) }; // unknown: drop, don't kill the session
            self.with(|e| e.key(k, Direction::Press)).and_then(|r| r.map_err(|e| format!("key ({e:?})")))
        }

        fn key_up(&self, key: &str) -> Result<(), String> {
            let Some(k) = key_of(key) else { return Ok(()) };
            self.with(|e| e.key(k, Direction::Release)).and_then(|r| r.map_err(|e| format!("key ({e:?})")))
        }

        fn text(&self, text: &str) -> Result<(), String> {
            if text.is_empty() {
                return Ok(());
            }
            self.with(|e| e.text(text)).and_then(|r| r.map_err(|e| format!("text ({e:?})")))
        }

        fn name(&self) -> &'static str {
            "enigo"
        }
    }

    /// Every monitor XRandR reports, primary first, in virtual-desktop pixels.
    ///
    /// `None`-shaped failure (an XWayland-less Wayland session, no server) is
    /// the caller's cue to fall back to the single enigo display.
    #[cfg(target_os = "linux")]
    fn x11_monitors() -> Result<Vec<Display>, String> {
        use x11rb::connection::Connection;
        use x11rb::protocol::randr::ConnectionExt as _;
        use x11rb::protocol::xproto::ConnectionExt as _;

        let (conn, screen) = x11rb::connect(None).map_err(|e| format!("no X display ({e})"))?;
        let root = conn.setup().roots[screen].root;
        let reply = conn
            .randr_get_monitors(root, true)
            .map_err(|e| format!("monitor list ({e})"))?
            .reply()
            .map_err(|e| format!("monitor list ({e})"))?;

        let mut out: Vec<(bool, Display)> = Vec::new();
        for monitor in reply.monitors {
            if monitor.width == 0 || monitor.height == 0 {
                continue;
            }
            let name = conn
                .get_atom_name(monitor.name)
                .ok()
                .and_then(|cookie| cookie.reply().ok())
                .map(|atom| String::from_utf8_lossy(&atom.name).trim().to_string())
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| format!("display-{}", out.len()));
            out.push((
                monitor.primary,
                Display {
                    id: name,
                    x: monitor.x as i32,
                    y: monitor.y as i32,
                    width: monitor.width as i32,
                    height: monitor.height as i32,
                },
            ));
        }
        // Stable: the primary monitor is what `arm` drives when the owner has
        // not picked one, and the rest keep the order the server gave.
        out.sort_by_key(|(primary, _)| !*primary);
        Ok(out.into_iter().map(|(_, display)| display).collect())
    }

    /// DOM `key` names → enigo keys. Anything unknown is dropped: a driver's
    /// exotic key must never be able to fail (and so end) a live session.
    fn key_of(name: &str) -> Option<Key> {
        Some(match name {
            "Enter" => Key::Return,
            "Escape" => Key::Escape,
            "Tab" => Key::Tab,
            "Backspace" => Key::Backspace,
            "Delete" => Key::Delete,
            "Home" => Key::Home,
            "End" => Key::End,
            "PageUp" => Key::PageUp,
            "PageDown" => Key::PageDown,
            "ArrowLeft" => Key::LeftArrow,
            "ArrowRight" => Key::RightArrow,
            "ArrowUp" => Key::UpArrow,
            "ArrowDown" => Key::DownArrow,
            "Space" => Key::Space,
            "Control" => Key::Control,
            "Shift" => Key::Shift,
            "Alt" => Key::Alt,
            "Meta" => Key::Meta,
            "F1" => Key::F1,
            "F2" => Key::F2,
            "F3" => Key::F3,
            "F4" => Key::F4,
            "F5" => Key::F5,
            "F6" => Key::F6,
            "F7" => Key::F7,
            "F8" => Key::F8,
            "F9" => Key::F9,
            "F10" => Key::F10,
            "F11" => Key::F11,
            "F12" => Key::F12,
            "Insert" => Key::Insert,
            "CapsLock" => Key::CapsLock,
            // The numeric keypad keys are not the number row: a driver holding
            // Shift on the keypad must not type the shifted row character.
            "Numpad0" => Key::Numpad0,
            "Numpad1" => Key::Numpad1,
            "Numpad2" => Key::Numpad2,
            "Numpad3" => Key::Numpad3,
            "Numpad4" => Key::Numpad4,
            "Numpad5" => Key::Numpad5,
            "Numpad6" => Key::Numpad6,
            "Numpad7" => Key::Numpad7,
            "Numpad8" => Key::Numpad8,
            "Numpad9" => Key::Numpad9,
            "NumpadAdd" => Key::Add,
            "NumpadSubtract" => Key::Subtract,
            "NumpadMultiply" => Key::Multiply,
            "NumpadDivide" => Key::Divide,
            "NumpadDecimal" => Key::Decimal,
            _ => {
                let mut chars = name.chars();
                let c = chars.next()?;
                if chars.next().is_some() {
                    return None;
                }
                Key::Unicode(c)
            }
        })
    }

    #[cfg(test)]
    mod key_tests {
        use super::key_of;

        /// `physical_name` decides WHAT is pressed and `key_of` decides whether
        /// this backend can press it; a name the second does not know is dropped
        /// without a word, so the two lists have to agree.
        #[test]
        fn every_name_the_pages_physical_keys_produce_maps_to_a_key() {
            for name in [
                ";", "'", ",", ".", "/", "\\", "[", "]", "-", "=", "`",
                "Numpad0", "Numpad5", "Numpad9", "NumpadAdd", "NumpadSubtract",
                "NumpadMultiply", "NumpadDivide", "NumpadDecimal", "Insert", "CapsLock",
            ] {
                assert!(key_of(name).is_some(), "{name} would be dropped");
            }
        }
    }
}

// ---------------------------------------------------------------------------
// No-op backend (Android / iOS: the accessibility service is a later phase)
// ---------------------------------------------------------------------------

#[cfg(any(target_os = "android", target_os = "ios"))]
struct UnavailableBackend;

    #[cfg(any(target_os = "android", target_os = "ios"))]
impl Backend for UnavailableBackend {
    fn displays(&self) -> Result<Vec<Display>, String> {
        Err("desktop control needs the desktop app on the shared machine".to_string())
    }
    fn pointer(&self, _x: i32, _y: i32) -> Result<(), String> {
        Err("desktop control is unavailable here".to_string())
    }
    fn button(&self, _button: MouseButton, _down: bool) -> Result<(), String> {
        Err("desktop control is unavailable here".to_string())
    }
    fn scroll(&self, _dx: i32, _dy: i32) -> Result<(), String> {
        Err("desktop control is unavailable here".to_string())
    }
    fn key_down(&self, _key: &str) -> Result<(), String> {
        Err("desktop control is unavailable here".to_string())
    }
    fn key_up(&self, _key: &str) -> Result<(), String> {
        Err("desktop control is unavailable here".to_string())
    }
    fn text(&self, _text: &str) -> Result<(), String> {
        Err("desktop control is unavailable here".to_string())
    }
    fn name(&self) -> &'static str {
        "unavailable"
    }
}

// ---------------------------------------------------------------------------
// Session state
// ---------------------------------------------------------------------------

struct Session {
    id: String,
    token: String,
    driver: String,
    display: Display,
    armed_at: Instant,
    last_seen: Instant,
    injected: u64,
    dropped: u64,
    /// Keys the driver is holding, in press order. Released in reverse when the
    /// session ends — a chord must not outlive the hand that made it.
    held_keys: Vec<String>,
    held_buttons: Vec<MouseButton>,
}

struct Window {
    started: Instant,
    count: u32,
}

/// The owner's local "let this friend drive my machine?" question.
///
/// The shell installs an OS dialog here. It is handed the driver's label and
/// the short code the driver read out, and returns `Ok(true)` only when a person
/// at this machine clicked the affirmative button; closing the dialog is a no.
pub type Prompter = Arc<dyn Fn(&str, &str) -> Result<bool, String> + Send + Sync>;

pub struct Control {
    backend: Box<dyn Backend>,
    session: Mutex<Option<Session>>,
    window: Mutex<Window>,
    /// `None` in tests and in any build that never installed the dialog: then
    /// `arm` refuses, because an unasked session is not a consented one.
    prompt: Mutex<Option<Prompter>>,
    /// One question at a time, so a page cannot stack dialogs.
    prompt_open: AtomicBool,
    /// When the owner last clicked Deny. `arm` keeps quiet for
    /// [`DENY_COOLDOWN`] afterwards, so a refusal is not instantly re-asked.
    denied_at: Mutex<Option<Instant>>,
}

#[derive(Debug, Serialize)]
pub struct ArmResult {
    pub token: String,
    pub display: Display,
}

#[derive(Serialize)]
pub struct InjectResult {
    pub applied: u64,
    pub dropped: u64,
    pub errors: u64,
}

#[derive(Serialize)]
pub struct Status {
    pub armed: bool,
    pub session: Option<String>,
    pub driver: Option<String>,
    pub display: Option<Display>,
    pub injected: u64,
    pub dropped: u64,
    pub armed_secs: u64,
    pub backend: String,
}

impl Control {
    pub fn new() -> Self {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        let backend: Box<dyn Backend> = Box::new(platform::EnigoBackend::new());
        #[cfg(any(target_os = "android", target_os = "ios"))]
        let backend: Box<dyn Backend> = Box::new(UnavailableBackend);
        Self::with_backend(backend)
    }

    pub fn with_backend(backend: Box<dyn Backend>) -> Self {
        Self {
            backend,
            session: Mutex::new(None),
            window: Mutex::new(Window { started: Instant::now(), count: 0 }),
            prompt: Mutex::new(None),
            prompt_open: AtomicBool::new(false),
            denied_at: Mutex::new(None),
        }
    }

    /// Wire the shell's consent dialog. Called once, from plugin setup.
    pub fn set_prompter(&self, prompter: Prompter) {
        if let Ok(mut slot) = self.prompt.lock() {
            *slot = Some(prompter);
        }
    }

    pub fn displays(&self) -> Result<Vec<Display>, String> {
        self.backend.displays()
    }

    /// The owner's grant: ask locally, then arm. Returns the token this
    /// session's batches must carry.
    ///
    /// The question is a native dialog, so a page that calls `arm` is only ever
    /// *asking* the person at the keyboard — the answer is theirs.
    ///
    /// `sharing_screen` is that person's actual situation, read from the capture
    /// this machine is running (see [`capture::Capture::sharing_whole_screen`]).
    /// The page's word for it is not evidence: a dialog raised while nothing is
    /// shared asks the owner to hand over a machine they are not showing.
    pub fn arm(
        &self,
        session: String,
        driver: String,
        display: Option<String>,
        sharing_screen: bool,
        code: String,
    ) -> Result<ArmResult, String> {
        if session.trim().is_empty() {
            return Err("a session id is required".to_string());
        }
        // The code is the only part of the question the page cannot decide: a
        // driver who is really on the call reads it out, and the owner hears
        // it. Anything that is not four digits is refused before the dialog,
        // so a prompt can never be raised around a made-up sentence.
        let code = short_code(&code)
            .ok_or_else(|| "a wheel needs the four-digit code the driver read out".to_string())?;
        // A no is remembered, so the same page cannot turn the dialog into
        // something to click past by asking again the moment it closes.
        if let Ok(slot) = self.denied_at.lock() {
            if let Some(at) = *slot {
                let age = at.elapsed();
                if age < DENY_COOLDOWN {
                    let wait = DENY_COOLDOWN.saturating_sub(age).as_secs() + 1;
                    return Err(format!("control was denied a moment ago; try again in {wait}s"));
                }
            }
        }
        // Resolve the display before arming: a machine that cannot be injected
        // must fail here, not on the first click — and certainly not after the
        // owner has already said yes to something that cannot work.
        let monitors = self.backend.displays()?;
        let picked = match display.as_deref() {
            Some(want) if !want.trim().is_empty() => monitors
                .iter()
                .find(|monitor| monitor.id == want.trim())
                .cloned()
                .ok_or_else(|| "that monitor is not on this machine".to_string())?,
            _ => monitors
                .into_iter()
                .next()
                .ok_or_else(|| "no usable display".to_string())?,
        };
        if !sharing_screen {
            return Err(
                "control can only be handed over while the whole screen is being shared"
                    .to_string(),
            );
        }
        let prompter = self
            .prompt
            .lock()
            .ok()
            .and_then(|slot| slot.clone())
            .ok_or_else(|| "this build has no consent prompt, so it never arms".to_string())?;
        if self.prompt_open.swap(true, Ordering::SeqCst) {
            return Err("a take-the-wheel confirmation is already open".to_string());
        }
        let answer = prompter(&driver_label(&driver), &code);
        self.prompt_open.store(false, Ordering::SeqCst);
        if !answer? {
            if let Ok(mut slot) = self.denied_at.lock() {
                *slot = Some(Instant::now());
            }
            return Err("the owner did not allow this".to_string());
        }
        if let Ok(mut slot) = self.denied_at.lock() {
            *slot = None;
        }
        self.grant(session, driver, picked)
    }

    fn grant(&self, session: String, driver: String, display: Display) -> Result<ArmResult, String> {
        let now = Instant::now();
        let token = new_token();
        let mut guard = self.session.lock().map_err(|_| "desktop-control lock poisoned".to_string())?;
        // Re-arming over a live session must not inherit anything it was holding.
        if let Some(mut old) = guard.take() {
            self.release_held(&mut old);
        }
        *guard = Some(Session {
            id: session,
            token: token.clone(),
            driver,
            display: display.clone(),
            armed_at: now,
            last_seen: now,
            injected: 0,
            dropped: 0,
            held_keys: Vec::new(),
            held_buttons: Vec::new(),
        });
        Ok(ArmResult { token, display })
    }

    pub fn inject(&self, session: &str, token: &str, events: Vec<Event>) -> Result<InjectResult, String> {
        let now = Instant::now();
        let mut guard = self.session.lock().map_err(|_| "desktop-control lock poisoned".to_string())?;
        let Some(active) = guard.as_mut() else {
            return Err("no take-the-wheel session is armed".to_string());
        };
        if active.id != session {
            return Err("this session is not the armed one".to_string());
        }
        if active.token != token {
            return Err("stale take-the-wheel token".to_string());
        }
        if now.duration_since(active.last_seen) > IDLE_TIMEOUT {
            self.release_held(active);
            *guard = None;
            return Err("the take-the-wheel session expired".to_string());
        }
        active.last_seen = now;
        if events.is_empty() {
            // Heartbeat: keeps the session alive without touching the machine.
            return Ok(InjectResult { applied: 0, dropped: 0, errors: 0 });
        }

        // Rate: a window of one second, shared by every batch.
        let mut allowed = events.len();
        {
            let mut win = self.window.lock().map_err(|_| "desktop-control lock poisoned".to_string())?;
            if now.duration_since(win.started) >= Duration::from_secs(1) {
                win.started = now;
                win.count = 0;
            }
            let room = RATE_PER_SEC.saturating_sub(win.count) as usize;
            allowed = allowed.min(room).min(BATCH_MAX);
            win.count += allowed as u32;
        }

        // Coalesce pointer moves: only the last one in a batch can matter, and
        // dropping the earlier ones keeps a fast drag from queueing work.
        let mut batch: Vec<Event> = Vec::new();
        let mut dropped = (events.len() - allowed) as u64;
        for ev in events.into_iter().take(allowed) {
            if matches!(ev, Event::Move { .. }) {
                if let Some(pos) = batch.iter().position(|e| matches!(e, Event::Move { .. })) {
                    batch.remove(pos);
                    dropped += 1;
                }
            }
            batch.push(ev);
        }

        let mut applied = 0u64;
        let mut errors = 0u64;
        for ev in batch {
            if self.apply(active, &ev).is_err() {
                errors += 1;
            } else {
                applied += 1;
            }
        }
        active.injected += applied;
        active.dropped += dropped;
        Ok(InjectResult { applied, dropped, errors })
    }

    fn apply(&self, session: &mut Session, ev: &Event) -> Result<(), String> {
        match ev {
            Event::Move { x, y } => {
                let (px, py) = map(&session.display, *x, *y);
                self.backend.pointer(px, py)
            }
            Event::Down { x, y, b } => {
                let (px, py) = map(&session.display, *x, *y);
                let button = MouseButton::from_wire(*b);
                self.backend.pointer(px, py)?;
                self.backend.button(button, true)?;
                if !session.held_buttons.contains(&button) {
                    session.held_buttons.push(button);
                }
                Ok(())
            }
            Event::Up { b } => {
                let button = MouseButton::from_wire(*b);
                let out = self.backend.button(button, false);
                if out.is_ok() {
                    session.held_buttons.retain(|held| *held != button);
                }
                out
            }
            Event::Wheel { dx, dy } => {
                // Normalised delta → a handful of wheel clicks; the page sends
                // raw pixel deltas, so this keeps a trackpad flick sane.
                let cx = (dx / 40.0).round() as i32;
                let cy = (dy / 40.0).round() as i32;
                self.backend.scroll(cx, cy)
            }
            Event::Key { code, key, down } => {
                let name = match physical_name(code) {
                    Some(name) => name,
                    None if !key.is_empty() => key.clone(),
                    None => return Ok(()), // neither known: drop, don't kill the session
                };
                if *down {
                    self.backend.key_down(&name)?;
                    if !session.held_keys.contains(&name) {
                        session.held_keys.push(name);
                    }
                    Ok(())
                } else {
                    let out = self.backend.key_up(&name);
                    if out.is_ok() {
                        session.held_keys.retain(|held| *held != name);
                    }
                    out
                }
            }
            Event::Text { s } => self.backend.text(s),
        }
    }

    /// Let go of everything the driver was holding. Runs on every way a session
    /// can end, because a stuck Control key outlives the session that pressed it.
    fn release_held(&self, session: &mut Session) {
        while let Some(key) = session.held_keys.pop() {
            let _ = self.backend.key_up(&key);
        }
        while let Some(button) = session.held_buttons.pop() {
            let _ = self.backend.button(button, false);
        }
    }

    pub fn disarm(&self, session: Option<&str>) -> bool {
        let Ok(mut guard) = self.session.lock() else { return false };
        match guard.as_ref() {
            Some(active) => {
                if let Some(want) = session {
                    if active.id != want {
                        return false;
                    }
                }
            }
            None => return false,
        }
        if let Some(mut ended) = guard.take() {
            self.release_held(&mut ended);
        }
        true
    }

    pub fn status(&self) -> Status {
        let guard = self.session.lock().ok();
        let (armed, session, driver, display, injected, dropped, secs) = match guard.as_ref().and_then(|g| g.as_ref()) {
            Some(s) => (
                true,
                Some(s.id.clone()),
                Some(s.driver.clone()),
                Some(s.display.clone()),
                s.injected,
                s.dropped,
                s.armed_at.elapsed().as_secs(),
            ),
            None => (false, None, None, None, 0, 0, 0),
        };
        Status {
            armed,
            session,
            driver,
            display,
            injected,
            dropped,
            armed_secs: secs,
            backend: self.backend.name().to_string(),
        }
    }

    /// Test seam: age the last refusal so the cooldown can be exercised without
    /// waiting thirty seconds.
    #[cfg(test)]
    fn age_denial(&self, by: Duration) {
        if let Ok(mut slot) = self.denied_at.lock() {
            if let Some(at) = slot.as_mut() {
                *at -= by;
            }
        }
    }

    /// Test seam: age the armed session so the idle rule can be exercised
    /// without sleeping ten seconds.
    #[cfg(test)]
    fn age_session(&self, by: Duration) {
        if let Ok(mut guard) = self.session.lock() {
            if let Some(s) = guard.as_mut() {
                s.last_seen -= by;
            }
        }
    }
}

impl Drop for Control {
    /// Process exit is a stop like any other: nothing may stay held.
    fn drop(&mut self) {
        if let Ok(mut guard) = self.session.lock() {
            if let Some(mut session) = guard.take() {
                self.release_held(&mut session);
            }
        }
    }
}

/// DOM `KeyboardEvent.code` (the physical key) → the name the backend knows.
///
/// Layout independence is the whole point: `KeyQ` is `q` whatever the driver's
/// layout says that key means, which is why Moonlight ships scancodes. Only
/// codes with a stable name are listed; anything else falls back to the
/// driver's `key` value.
fn physical_name(code: &str) -> Option<String> {
    if let Some(rest) = code.strip_prefix("Key") {
        let mut chars = rest.chars();
        if let (Some(c), None) = (chars.next(), chars.next()) {
            if c.is_ascii_alphabetic() {
                return Some(c.to_ascii_lowercase().to_string());
            }
        }
    }
    if let Some(rest) = code.strip_prefix("Digit") {
        let mut chars = rest.chars();
        if let (Some(c), None) = (chars.next(), chars.next()) {
            if c.is_ascii_digit() {
                return Some(c.to_string());
            }
        }
    }
    let name = match code {
        "ControlLeft" | "ControlRight" => "Control",
        "ShiftLeft" | "ShiftRight" => "Shift",
        "AltLeft" | "AltRight" => "Alt",
        "MetaLeft" | "MetaRight" | "OSLeft" | "OSRight" => "Meta",
        "Space" => "Space",
        "Enter" | "NumpadEnter" => "Enter",
        "Escape" | "Tab" | "Backspace" | "Delete" | "Home" | "End" => code,
        "PageUp" | "PageDown" => code,
        "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown" => code,
        "F1" | "F2" | "F3" | "F4" | "F5" | "F6" => code,
        "F7" | "F8" | "F9" | "F10" | "F11" | "F12" => code,
        "Insert" | "CapsLock" => code,
        // Punctuation by the character its key carries on a US layout: `key_of`
        // turns one character into `Key::Unicode`, so `Ctrl+;` still follows the
        // physical key instead of whatever the driver's layout calls it.
        "Minus" => "-",
        "Equal" => "=",
        "BracketLeft" => "[",
        "BracketRight" => "]",
        "Backslash" => "\\",
        "Semicolon" => ";",
        "Quote" => "'",
        "Backquote" => "`",
        "Comma" => ",",
        "Period" => ".",
        "Slash" => "/",
        // The keypad is not the number row.
        "Numpad0" | "Numpad1" | "Numpad2" | "Numpad3" | "Numpad4" => code,
        "Numpad5" | "Numpad6" | "Numpad7" | "Numpad8" | "Numpad9" => code,
        "NumpadAdd" | "NumpadSubtract" | "NumpadMultiply" | "NumpadDivide" => code,
        "NumpadDecimal" => code,
        _ => return None,
    };
    Some(name.to_string())
}

fn map(display: &Display, nx: f64, ny: f64) -> (i32, i32) {
    let w = display.width.max(1) as f64;
    let h = display.height.max(1) as f64;
    let x = display.x + (nx.clamp(0.0, 1.0) * (w - 1.0)).round() as i32;
    let y = display.y + (ny.clamp(0.0, 1.0) * (h - 1.0)).round() as i32;
    (x, y)
}

fn new_token() -> String {
    // No PRNG dependency: `RandomState` is keyed from the system's entropy
    // source, so the value is not derivable from the clock the way a bare
    // timestamp (or a fixed mix of one) is. The token only has to be unguessable
    // for a page that knows the session id to still be unable to inject without
    // the owner's grant.
    use std::hash::{BuildHasher, Hasher};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let entropy = std::collections::hash_map::RandomState::new()
        .build_hasher()
        .finish();
    format!("tws-{entropy:016x}-{nanos:032x}")
}

/// The shell's kill switch: end whatever is armed, whoever started it.
///
/// `None` as the session id means "stop it" — the tray and the global chord
/// must not have to know which call is live to stop it.
pub fn stop<R: Runtime>(app: &tauri::AppHandle<R>) -> bool {
    app.try_state::<Arc<Control>>()
        .map(|control| control.disarm(None))
        .unwrap_or(false)
}

// ---------------------------------------------------------------------------
// Consent
// ---------------------------------------------------------------------------

/// Longest page-supplied label the dialog will show. Enough for a name or a
/// shortened id, not enough to write a paragraph.
const LABEL_MAX: usize = 48;

/// The page supplies the words shown inside an owner-facing dialog, so they are
/// reduced to one short line: no control characters (newlines would fake a
/// second sentence or a second question) and no unbounded length.
fn driver_label(raw: &str) -> String {
    let line: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(LABEL_MAX)
        .collect();
    let trimmed = line.trim();
    if trimmed.is_empty() {
        "The friend on this call".to_string()
    } else {
        trimmed.to_string()
    }
}

/// The four digits the driver read out, spaced so they can be compared word by
/// word, or `None` when the page sent something that is not a code.
///
/// This is not a secret the shell keeps: it is a channel the page cannot work
/// honestly on its own. Only a driver who is really on the call can say the
/// digits the owner is about to see, so a page that is merely asking cannot
/// show the owner a code they were told to expect.
fn short_code(raw: &str) -> Option<String> {
    let digits: String = raw.chars().filter(|c| !c.is_whitespace()).collect();
    if digits.len() != 4 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(digits.chars().map(|c| c.to_string()).collect::<Vec<_>>().join(" "))
}

/// What the native dialog says. It names the consequence (any app, real
/// pointer, until the call ends) because that is the part a hurried click
/// misses, and it shows the code first because that is the part only a real
/// caller can know.
fn consent_message(label: &str, code: &str) -> String {
    format!(
        "{label} is asking to control this computer.\n\n\
         The code they read out to you is:  {code}\n\n\
         Allow only if that is the code on their screen — if they did not read \
         one out, or it is different, deny.\n\n\
         They will be able to move the pointer, click, scroll and type — in any \
         app, not just E2E Chat — until the call ends or you stop it."
    )
}

/// Run the shell's dialog on a worker thread: `blocking_show` waits for the
/// answer and must never block the app's main thread.
fn ask_owner<R: Runtime>(app: tauri::AppHandle<R>, label: &str, code: &str) -> Result<bool, String> {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let message = consent_message(label, code);
    std::thread::spawn(move || {
        app.dialog()
            .message(message)
            .title("Take the wheel")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Allow".to_string(),
                "Deny".to_string(),
            ))
            .blocking_show()
    })
    .join()
    .map_err(|_| "the take-the-wheel confirmation failed".to_string())
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
fn displays(control: State<'_, Arc<Control>>) -> Result<Vec<Display>, String> {
    control.displays()
}

/// Async on purpose: the consent dialog blocks until the owner answers, and
/// `blocking_show` must never run on the main thread (the window would freeze
/// and, on Linux, the dialog would never appear). The blocking work is moved to
/// a worker thread while the shell stays free to draw the dialog.
#[tauri::command]
async fn arm(
    control: State<'_, Arc<Control>>,
    capture: State<'_, capture::Capture>,
    session: String,
    driver: String,
    display: Option<String>,
    code: String,
) -> Result<ArmResult, String> {
    // Read natively, before the dialog: arming may only follow a whole-screen
    // capture that is running on this machine right now.
    let sharing = capture.sharing_whole_screen();
    let control = control.inner().clone();
    tauri::async_runtime::spawn_blocking(move || control.arm(session, driver, display, sharing, code))
        .await
        .map_err(|_| "the take-the-wheel confirmation failed".to_string())?
}

#[tauri::command]
fn inject(
    control: State<'_, Arc<Control>>,
    session: String,
    token: String,
    events: Vec<Event>,
) -> Result<InjectResult, String> {
    control.inject(&session, &token, events)
}

#[tauri::command]
fn disarm(control: State<'_, Arc<Control>>, session: Option<String>) -> Result<bool, String> {
    Ok(control.disarm(session.as_deref()))
}

/// What this desktop can share, the whole screen first.
///
/// The page turns this into its own picker: a desktop without a ScreenCast portal
/// has no browser picker to show, and "share your screen" has to mean something
/// choosable rather than always grabbing everything.
#[tauri::command]
fn sources() -> Result<Vec<capture::SourceInfo>, String> {
    capture::sources()
}

/// Start a native capture of `source` (an id from [`sources`]; empty means the
/// whole screen); frames arrive on `on_frame` as `{type:"started", surface, w,
/// h, fps}`, `{type:"frame", mime, jpeg, w, h}` and `{type:"stopped"}`.
///
/// The name and the message shape are the ones the Android half of
/// `call-service` already speaks, so the page drives one capture path on both.
///
/// Only `surface:"monitor"` may be handed to the wheel, so a window share keeps
/// the machine un-driveable while it is on screen.
#[tauri::command]
#[allow(non_snake_case)]
fn startScreenCapture(
    capture: State<'_, capture::Capture>,
    on_frame: Channel<serde_json::Value>,
    max_height: Option<u32>,
    fps: Option<u32>,
    source: Option<String>,
) -> Result<(), String> {
    let source = capture::Source::parse(source.as_deref())?;
    capture.start(on_frame, max_height.unwrap_or(480), fps.unwrap_or(10), source)
}

/// Stop capturing. Reaches the page too (it calls this when the share ends), so
/// it must never fail: an error here would leave the page believing a capture is
/// still running.
#[tauri::command]
#[allow(non_snake_case)]
fn stopScreenCapture(capture: State<'_, capture::Capture>) -> Result<bool, String> {
    Ok(capture.stop())
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::<R, ()>::new("desktop-control")
        .invoke_handler(tauri::generate_handler![
            displays,
            arm,
            inject,
            disarm,
            sources,
            startScreenCapture,
            stopScreenCapture
        ])
        .setup(|app, _api| {
            let control = Arc::new(Control::new());
            let handle = app.app_handle().clone();
            // The consent dialog is owned by the shell, not by the page: this is
            // the only path to a token, and it needs a person at this machine.
            control
                .set_prompter(Arc::new(move |label: &str, code: &str| {
                    ask_owner(handle.clone(), label, code)
                }));
            app.manage(control);
            app.manage(capture::Capture::new());
            Ok(())
        })
        .build()
}

// ---------------------------------------------------------------------------
// Tests — a recording backend, so nothing here touches a real pointer
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Recording {
        log: Mutex<Vec<String>>,
        fail: bool,
        /// Monitors to report, when a test needs more than the one screen.
        screens: Vec<Display>,
    }

    impl Recording {
        fn lines(&self) -> Vec<String> {
            self.log.lock().unwrap().clone()
        }
    }

    impl Backend for Recording {
        fn displays(&self) -> Result<Vec<Display>, String> {
            if self.fail {
                return Err("no injectable display here".to_string());
            }
            if !self.screens.is_empty() {
                return Ok(self.screens.clone());
            }
            Ok(vec![Display { id: "main".into(), x: 0, y: 0, width: 1920, height: 1080 }])
        }
        fn pointer(&self, x: i32, y: i32) -> Result<(), String> {
            self.log.lock().unwrap().push(format!("move {x} {y}"));
            Ok(())
        }
        fn button(&self, button: MouseButton, down: bool) -> Result<(), String> {
            self.log.lock().unwrap().push(format!("button {button:?} {}", if down { "down" } else { "up" }));
            Ok(())
        }
        fn scroll(&self, dx: i32, dy: i32) -> Result<(), String> {
            self.log.lock().unwrap().push(format!("scroll {dx} {dy}"));
            Ok(())
        }
        fn key_down(&self, key: &str) -> Result<(), String> {
            self.log.lock().unwrap().push(format!("keydown {key}"));
            Ok(())
        }
        fn key_up(&self, key: &str) -> Result<(), String> {
            self.log.lock().unwrap().push(format!("keyup {key}"));
            Ok(())
        }
        fn text(&self, text: &str) -> Result<(), String> {
            self.log.lock().unwrap().push(format!("text {text}"));
            Ok(())
        }
        fn name(&self) -> &'static str {
            "recording"
        }
    }

    /// Arming with no monitor choice: whatever the backend reports first, with
    /// the whole screen on show (the gate's own tests pass `false`).
    fn arm(control: &Control, session: &str, driver: &str) -> Result<ArmResult, String> {
        control.arm(session.to_string(), driver.to_string(), None, true, CODE.to_string())
    }

    /// The digits a test driver read out. Consent tests that care about the code
    /// pass their own; everything else just needs one the gate accepts.
    const CODE: &str = "4821";

    /// A control whose owner always says yes. The other tests are about input,
    /// not consent, so they all go through this; the gate itself is exercised by
    /// the consent tests at the end.
    fn control() -> (Arc<Control>, Arc<Recording>) {
        let rec = Arc::new(Recording::default());
        // The Control owns a boxed backend; keep a second handle for assertions.
        let handle = Box::new(SharedRecording(rec.clone()));
        let control = Arc::new(Control::with_backend(handle));
        control.set_prompter(Arc::new(|_: &str, _: &str| Ok(true)));
        (control, rec)
    }

    /// A control whose owner clicks Deny.
    fn declined() -> (Arc<Control>, Arc<Recording>) {
        let rec = Arc::new(Recording::default());
        let handle = Box::new(SharedRecording(rec.clone()));
        let control = Arc::new(Control::with_backend(handle));
        control.set_prompter(Arc::new(|_: &str, _: &str| Ok(false)));
        (control, rec)
    }

    struct SharedRecording(Arc<Recording>);
    impl Backend for SharedRecording {
        fn displays(&self) -> Result<Vec<Display>, String> { self.0.displays() }
        fn pointer(&self, x: i32, y: i32) -> Result<(), String> { self.0.pointer(x, y) }
        fn button(&self, b: MouseButton, down: bool) -> Result<(), String> { self.0.button(b, down) }
        fn scroll(&self, dx: i32, dy: i32) -> Result<(), String> { self.0.scroll(dx, dy) }
        fn key_down(&self, k: &str) -> Result<(), String> { self.0.key_down(k) }
        fn key_up(&self, k: &str) -> Result<(), String> { self.0.key_up(k) }
        fn text(&self, t: &str) -> Result<(), String> { self.0.text(t) }
        fn name(&self) -> &'static str { self.0.name() }
    }

    #[test]
    fn normalised_points_map_onto_the_armed_display() {
        let d = Display { id: "main".into(), x: 0, y: 0, width: 1920, height: 1080 };
        assert_eq!(map(&d, 0.0, 0.0), (0, 0));
        assert_eq!(map(&d, 1.0, 1.0), (1919, 1079));
        assert_eq!(map(&d, 0.5, 0.5), (960, 540));
        // Out-of-range input is clamped, not wrapped.
        assert_eq!(map(&d, -1.0, 4.0), (0, 1079));
        // A display that is not at the origin keeps its offset.
        let second = Display { id: "second".into(), x: 1920, y: 0, width: 1280, height: 720 };
        assert_eq!(map(&second, 0.0, 0.0), (1920, 0));
        assert_eq!(map(&second, 1.0, 1.0), (3199, 719));
    }

    #[test]
    fn arm_needs_a_display_and_returns_a_token() {
        let rec = Arc::new(Recording { fail: true, ..Default::default() });
        let broken = Control::with_backend(Box::new(SharedRecording(rec)));
        broken.set_prompter(Arc::new(|_: &str, _: &str| Ok(true)));
        // A machine that cannot be injected must fail before the owner is asked.
        assert!(arm(&broken, "s1", "driver").is_err());

        let (control, _) = control();
        let armed = arm(&control, "s1", "driver").unwrap();
        assert_eq!(armed.display.width, 1920);
        assert!(armed.token.starts_with("tws-"));
        assert!(control.status().armed);
    }

    #[test]
    fn arming_asks_the_owner_with_one_bounded_line() {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (control, _) = control();
        let slot = seen.clone();
        control.set_prompter(Arc::new(move |label: &str, _: &str| {
            slot.lock().unwrap().push(label.to_string());
            Ok(true)
        }));

        arm(&control, "s1", "line one\nline two").unwrap();
        arm(&control, "s2", &"9".repeat(200)).unwrap();

        let labels = seen.lock().unwrap().clone();
        assert_eq!(labels[0], "line one line two", "a newline must not fake a second line");
        assert_eq!(labels[1].chars().count(), LABEL_MAX, "the page cannot write a paragraph");
    }

    #[test]
    fn a_declined_prompt_leaves_the_machine_unarmed() {
        let (control, rec) = declined();
        let err = arm(&control, "s1", "driver").unwrap_err();
        assert!(err.contains("did not allow"), "{err}");
        assert!(!control.status().armed);
        assert!(rec.lines().is_empty());
    }

    #[test]
    fn arming_needs_a_live_whole_screen_share() {
        let asked = Arc::new(AtomicBool::new(false));
        let (control, _) = control();
        let slot = asked.clone();
        control.set_prompter(Arc::new(move |_: &str, _: &str| {
            slot.store(true, Ordering::SeqCst);
            Ok(true)
        }));

        // Nothing shared: the owner is not even asked, and nothing arms.
        let err = control
            .arm("s1".into(), "driver".into(), None, false, CODE.into())
            .unwrap_err();
        assert!(err.contains("whole screen"), "{err}");
        assert!(!asked.load(Ordering::SeqCst), "a page without a share must not raise the dialog");
        assert!(!control.status().armed);

        // A whole screen on show: the normal path still works.
        assert!(control.arm("s1".into(), "driver".into(), None, true, CODE.into()).is_ok());
        assert!(control.status().armed);
    }

    #[test]
    fn arm_refuses_when_no_prompt_is_installed() {
        let rec = Arc::new(Recording::default());
        let control = Control::with_backend(Box::new(SharedRecording(rec)));
        let err = arm(&control, "s1", "driver").unwrap_err();
        assert!(err.contains("no consent prompt"), "{err}");
        assert!(!control.status().armed, "silence is not consent");
    }

    #[test]
    fn only_one_prompt_can_be_open_at_a_time() {
        let (control, _) = control();
        let (open_tx, open_rx) = std::sync::mpsc::channel();
        let (go_tx, go_rx) = std::sync::mpsc::channel();
        let go = Arc::new(Mutex::new(go_rx));
        let wait = go.clone();
        control.set_prompter(Arc::new(move |_: &str, _: &str| {
            let _ = open_tx.send(());
            let _ = wait.lock().unwrap().recv();
            Ok(true)
        }));

        let first = control.clone();
        let asked = std::thread::spawn(move || arm(&first, "s1", "driver"));
        open_rx.recv().unwrap();
        let err = arm(&control, "s2", "driver").unwrap_err();
        assert!(err.contains("already open"), "{err}");
        assert!(!control.status().armed, "the second request must not arm through the first");

        let _ = go_tx.send(());
        assert!(asked.join().unwrap().is_ok());
        assert_eq!(control.status().session.as_deref(), Some("s1"));
    }

    #[test]
    fn the_label_and_the_message_say_what_a_yes_means() {
        assert_eq!(driver_label(""), "The friend on this call");
        assert_eq!(driver_label("  \n\t "), "The friend on this call");
        assert_eq!(driver_label("Ann\0\nBob"), "Ann  Bob");
        assert_eq!(driver_label(&"9".repeat(100)).chars().count(), LABEL_MAX);

        let message = consent_message("Ann", "4 8 2 1");
        assert!(message.contains("Ann"), "{message}");
        assert!(message.contains("4 8 2 1"), "the code must be shown: {message}");
        assert!(message.contains("their screen"), "the code must be matched: {message}");
        assert!(message.contains("any app"), "the consequence must be stated: {message}");
        assert!(message.contains("click"), "{message}");
    }

    #[test]
    fn arming_needs_the_four_digit_code_the_driver_read_out() {
        let asked = Arc::new(Mutex::new(Vec::new()));
        let (control, _) = control();
        let slot = asked.clone();
        control.set_prompter(Arc::new(move |_: &str, code: &str| {
            slot.lock().unwrap().push(code.to_string());
            Ok(true)
        }));

        // Nothing that is not four digits gets as far as the owner.
        for bad in ["", "   ", "123", "12345", "12a4", "allow Ann", "1 2 3 4 5"] {
            let err = control
                .arm("s1".into(), "driver".into(), None, true, bad.to_string())
                .unwrap_err();
            assert!(err.contains("four-digit code"), "{bad:?}: {err}");
            assert!(!control.status().armed);
        }
        assert!(asked.lock().unwrap().is_empty(), "a bad code must not raise a dialog");

        // Four digits: the dialog is shown them, spaced to be read back.
        assert!(control.arm("s1".into(), "driver".into(), None, true, "4821".into()).is_ok());
        assert_eq!(asked.lock().unwrap().as_slice(), ["4 8 2 1"]);
        assert!(control.status().armed);
    }

    #[test]
    fn injection_requires_the_session_and_its_token() {
        let (control, rec) = control();
        let armed = arm(&control, "s1", "driver").unwrap();
        let click = vec![Event::Move { x: 0.5, y: 0.5 }];

        assert!(control.inject("s2", &armed.token, click.clone()).is_err());
        assert!(control.inject("s1", "wrong-token", click.clone()).is_err());
        assert!(rec.lines().is_empty(), "a rejected batch must not move anything");

        control.inject("s1", &armed.token, click).unwrap();
        assert_eq!(rec.lines(), vec!["move 960 540".to_string()]);
    }

    #[test]
    fn a_dead_driver_times_out() {
        let (control, _) = control();
        let armed = arm(&control, "s1", "driver").unwrap();
        control.age_session(IDLE_TIMEOUT + Duration::from_secs(1));
        assert!(control.inject("s1", &armed.token, vec![]).is_err());
        assert!(!control.status().armed, "the expired session is gone, not paused");
    }

    #[test]
    fn heartbeats_keep_a_session_alive_without_touching_the_machine() {
        let (control, rec) = control();
        let armed = arm(&control, "s1", "driver").unwrap();
        control.age_session(IDLE_TIMEOUT - Duration::from_secs(1));
        let r = control.inject("s1", &armed.token, vec![]).unwrap();
        assert_eq!((r.applied, r.dropped), (0, 0));
        assert!(rec.lines().is_empty());
        // ... and the clock restarted, so a real event still works.
        control.age_session(IDLE_TIMEOUT - Duration::from_secs(1));
        control.inject("s1", &armed.token, vec![Event::Text { s: "hi".into() }]).unwrap();
        assert_eq!(rec.lines(), vec!["text hi".to_string()]);
    }

    #[test]
    fn moves_are_coalesced_and_the_drop_is_counted() {
        let (control, rec) = control();
        let armed = arm(&control, "s1", "driver").unwrap();
        let r = control
            .inject(
                "s1",
                &armed.token,
                vec![
                    Event::Move { x: 0.1, y: 0.1 },
                    Event::Move { x: 0.2, y: 0.2 },
                    Event::Move { x: 0.3, y: 0.3 },
                    Event::Text { s: "x".into() },
                ],
            )
            .unwrap();
        assert_eq!(r.dropped, 2);
        // 0.3 * 1919 = 575.7 → 576, 0.3 * 1079 = 323.7 → 324.
        assert_eq!(rec.lines(), vec!["move 576 324".to_string(), "text x".to_string()]);
    }

    fn key(code: &str, down: bool) -> Event {
        Event::Key { code: code.to_string(), key: String::new(), down }
    }

    #[test]
    fn clicks_and_keys_reach_the_os_in_order() {
        let (control, rec) = control();
        let armed = arm(&control, "s1", "driver").unwrap();
        control
            .inject(
                "s1",
                &armed.token,
                vec![
                    Event::Down { x: 0.25, y: 0.75, b: Some(0) },
                    Event::Up { b: Some(0) },
                    key("ArrowLeft", true),
                    key("ArrowLeft", false),
                ],
            )
            .unwrap();
        assert_eq!(
            rec.lines(),
            vec![
                "move 480 809".to_string(),
                "button Left down".to_string(),
                "button Left up".to_string(),
                "keydown ArrowLeft".to_string(),
                "keyup ArrowLeft".to_string(),
            ]
        );
    }

    #[test]
    fn a_modifier_chord_arrives_in_order() {
        let (control, rec) = control();
        let armed = arm(&control, "s1", "driver").unwrap();
        // The OS chord the old key-tap path could never produce: Control must be
        // DOWN when `c` goes down, and released after `c` comes back up.
        control
            .inject(
                "s1",
                &armed.token,
                vec![
                    key("ControlLeft", true),
                    key("KeyC", true),
                    key("KeyC", false),
                    key("ControlLeft", false),
                ],
            )
            .unwrap();
        assert_eq!(
            rec.lines(),
            vec!["keydown Control", "keydown c", "keyup c", "keyup Control"]
        );
    }

    #[test]
    fn the_physical_code_wins_over_the_drivers_layout() {
        let (control, rec) = control();
        let armed = arm(&control, "s1", "driver").unwrap();
        control
            .inject(
                "s1",
                &armed.token,
                vec![
                    Event::Key { code: "KeyQ".into(), key: "a".into(), down: true },
                    Event::Key { code: "KeyQ".into(), key: "a".into(), down: false },
                ],
            )
            .unwrap();
        assert_eq!(rec.lines(), vec!["keydown q", "keyup q"]);
    }

    #[test]
    fn an_unknown_code_falls_back_to_the_key() {
        let (control, rec) = control();
        let armed = arm(&control, "s1", "driver").unwrap();
        let events = vec![
            Event::Key { code: "IntlBackslash".into(), key: "Enter".into(), down: true },
            Event::Key { code: "Unidentified".into(), key: "".into(), down: true },
            // A named key that the code lookup also does not know: dropped.
            Event::Key { code: "Unidentified".into(), key: "F13".into(), down: true },
        ];
        let r = control.inject("s1", &armed.token, events).unwrap();
        assert_eq!(r.errors, 0, "an unknown key is skipped, not an error");
        // The key name is used when the code is unknown; whether that name can
        // be injected is the backend's decision (`key_of` drops ones it cannot
        // name), and an event with neither code nor key never reaches it.
        assert_eq!(rec.lines(), vec!["keydown Enter", "keydown F13"]);
    }

    #[test]
    fn disarm_releases_held_keys_in_reverse() {
        let (control, rec) = control();
        let armed = arm(&control, "s1", "driver").unwrap();
        control
            .inject("s1", &armed.token, vec![key("ShiftLeft", true), key("KeyA", true)])
            .unwrap();
        assert_eq!(rec.lines(), vec!["keydown Shift", "keydown a"]);

        assert!(control.disarm(Some("s1")));
        assert_eq!(
            rec.lines(),
            vec!["keydown Shift", "keydown a", "keyup a", "keyup Shift"]
        );
        assert!(!control.status().armed);
    }

    #[test]
    fn the_idle_timeout_releases_held_keys() {
        let (control, rec) = control();
        let armed = arm(&control, "s1", "driver").unwrap();
        control.inject("s1", &armed.token, vec![key("ControlLeft", true)]).unwrap();
        control.age_session(IDLE_TIMEOUT + Duration::from_secs(1));
        assert!(control.inject("s1", &armed.token, vec![]).is_err());
        assert_eq!(rec.lines(), vec!["keydown Control", "keyup Control"]);
    }

    #[test]
    fn a_held_button_is_released_when_the_session_ends() {
        let (control, rec) = control();
        let armed = arm(&control, "s1", "driver").unwrap();
        control
            .inject("s1", &armed.token, vec![Event::Down { x: 0.5, y: 0.5, b: Some(2) }])
            .unwrap();
        control.disarm(Some("s1"));
        assert_eq!(
            rec.lines(),
            vec!["move 960 540", "button Right down", "button Right up"]
        );
    }

    #[test]
    fn re_arming_over_a_live_session_releases_what_it_held() {
        let (control, rec) = control();
        let first = arm(&control, "s1", "driver").unwrap();
        control.inject("s1", &first.token, vec![key("AltLeft", true)]).unwrap();
        let second = arm(&control, "s2", "driver").unwrap();
        assert_ne!(first.token, second.token);
        assert_eq!(rec.lines(), vec!["keydown Alt", "keyup Alt"]);
        // The new session starts empty, and the old token is dead.
        assert!(control.inject("s1", &first.token, vec![]).is_err());
        assert!(control.status().armed);
    }

    #[test]
    fn dropping_the_control_releases_held_keys() {
        let (control, rec) = control();
        let armed = arm(&control, "s1", "driver").unwrap();
        control.inject("s1", &armed.token, vec![key("MetaLeft", true)]).unwrap();
        Arc::try_unwrap(control).ok();
        assert_eq!(rec.lines(), vec!["keydown Meta", "keyup Meta"]);
    }

    #[test]
    fn a_flood_is_capped_but_does_not_end_the_session() {
        let (control, _) = control();
        let armed = arm(&control, "s1", "driver").unwrap();
        let flood: Vec<Event> = (0..(RATE_PER_SEC + 100)).map(|_| Event::Text { s: "x".into() }).collect();
        let r = control.inject("s1", &armed.token, flood).unwrap();
        // Every event is either applied or reported dropped — the cap only
        // decides which, and it must not end the session.
        assert_eq!(r.applied, RATE_PER_SEC as u64);
        assert_eq!(r.dropped, 100);
        assert!(control.status().armed);
    }

    #[test]
    fn disarm_ends_the_session_and_makes_the_token_useless() {
        let (control, _) = control();
        let armed = arm(&control, "s1", "driver").unwrap();
        assert!(control.disarm(Some("s1")));
        assert!(!control.disarm(Some("s1")), "disarming twice is a no-op");
        assert!(control.inject("s1", &armed.token, vec![Event::Text { s: "x".into() }]).is_err());
        assert!(!control.status().armed);
    }

    #[test]
    fn a_different_session_cannot_disarm_someone_elses() {
        let (control, _) = control();
        arm(&control, "s1", "driver").unwrap();
        assert!(!control.disarm(Some("other")));
        assert!(control.status().armed);
    }

    #[test]
    fn a_refusal_stands_before_the_dialog_is_raised_again() {
        let (control, _) = declined();
        let first = arm(&control, "s1", "driver").unwrap_err();
        assert!(first.contains("did not allow"), "{first}");
        // Answering no is not a delay to wait out by asking again at once.
        let second = arm(&control, "s1", "driver").unwrap_err();
        assert!(second.contains("denied a moment ago"), "{second}");
        assert!(!control.status().armed);

        // ... but it does expire: the cooldown is a pause, not a lockout.
        control.age_denial(DENY_COOLDOWN);
        let asked = Arc::new(Mutex::new(0u32));
        let slot = asked.clone();
        control.set_prompter(Arc::new(move |_: &str, _: &str| {
            *slot.lock().unwrap() += 1;
            Ok(true)
        }));
        assert!(arm(&control, "s1", "driver").is_ok());
        assert_eq!(*asked.lock().unwrap(), 1, "the owner is asked again after the pause");
    }

    #[test]
    fn the_owner_picks_which_monitor_is_driven() {
        let rec = Arc::new(Recording {
            screens: vec![
                Display { id: "HDMI-1".into(), x: 0, y: 0, width: 1920, height: 1080 },
                Display { id: "DP-2".into(), x: 2560, y: 0, width: 2560, height: 1440 },
            ],
            ..Default::default()
        });
        let control = Control::with_backend(Box::new(SharedRecording(rec.clone())));
        control.set_prompter(Arc::new(|_: &str, _: &str| Ok(true)));

        let listed = control.displays().unwrap();
        assert_eq!(listed.len(), 2, "each monitor is its own display, not one blurred desktop");

        // No choice: the primary (first) monitor.
        let primary = arm(&control, "s1", "driver").unwrap();
        assert_eq!(primary.display.id, "HDMI-1");

        // A chosen second screen keeps its own origin, so a click lands there.
        let second = control
            .arm("s2".into(), "driver".into(), Some("DP-2".into()), true, CODE.into())
            .unwrap();
        assert_eq!(second.display, listed[1]);
        control
            .inject("s2", &second.token, vec![Event::Move { x: 0.5, y: 0.5 }])
            .unwrap();
        assert_eq!(rec.lines(), vec!["move 3840 720".to_string()]);

        // A monitor that is not here is refused before the owner is asked.
        let ghost = control
            .arm("s3".into(), "driver".into(), Some("DVI-9".into()), true, CODE.into())
            .unwrap_err();
        assert!(ghost.contains("not on this machine"), "{ghost}");
    }

    #[test]
    fn punctuation_keypad_and_lock_keys_are_named_by_their_physical_key() {
        for (code, name) in [
            ("Semicolon", ";"),
            ("Quote", "'"),
            ("Comma", ","),
            ("Period", "."),
            ("Slash", "/"),
            ("Backslash", "\\"),
            ("BracketLeft", "["),
            ("BracketRight", "]"),
            ("Minus", "-"),
            ("Equal", "="),
            ("Backquote", "`"),
            ("Numpad0", "Numpad0"),
            ("Numpad9", "Numpad9"),
            ("NumpadAdd", "NumpadAdd"),
            ("NumpadSubtract", "NumpadSubtract"),
            ("NumpadMultiply", "NumpadMultiply"),
            ("NumpadDivide", "NumpadDivide"),
            ("NumpadDecimal", "NumpadDecimal"),
            ("Insert", "Insert"),
            ("CapsLock", "CapsLock"),
        ] {
            assert_eq!(physical_name(code).as_deref(), Some(name), "{code}");
        }

        // No longer a fallback to the driver's `key`: the code decides.
        let (control, rec) = control();
        let armed = arm(&control, "s1", "driver").unwrap();
        control
            .inject(
                "s1",
                &armed.token,
                vec![
                    Event::Key { code: "Semicolon".into(), key: "o".into(), down: true },
                    key("Numpad7", true),
                ],
            )
            .unwrap();
        assert_eq!(rec.lines(), vec!["keydown ;".to_string(), "keydown Numpad7".to_string()]);
    }
}
