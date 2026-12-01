//! Whole-screen capture for a desktop whose webview cannot capture its own
//! screen.
//!
//! Why this exists: `getDisplayMedia` on WebKitGTK is the **XDG portal's**
//! ScreenCast interface. A desktop whose session has no ScreenCast backend —
//! this app's LXQt/X11 target included — answers it with "no device was found",
//! so `startScreen()` never gets a stream, `S.screenOn` never turns true, and
//! everything downstream of a screen share (including the "take the wheel"
//! hand-over, which is only ever offered on a *whole screen*) is unreachable.
//!
//! So the app captures the X11 screen itself. The protocol is the one the
//! Android half of `call-service` already speaks, on purpose: a `Channel` with
//! `{type:"started"}` / `{type:"frame"}` / `{type:"stopped"}` / `{type:"error"}`
//! messages, and frames the page paints onto a canvas that becomes a real
//! `MediaStream`. Nothing downstream — tiles, relay, E2EE, the wheel — can tell
//! where the frames came from.
//!
//! ## What it does and does not do
//!
//! * It captures either the **whole X screen** (every monitor, as X sees them) or
//!   **one window**, chosen by the person sharing: [`sources`] lists what this
//!   desktop can offer and the page shows it as a picker. Only the whole screen
//!   can be handed to the wheel, so each frame's `started` message carries the
//!   `surface` it came from and the page gates the hand-over on it.
//! * A window is read as its rectangle **on the screen**, tracked every frame so
//!   it keeps sharing while it is moved or resized. Capturing the drawable itself
//!   would leave out everything the window does not paint itself (child widgets,
//!   embedded video, dialogs).
//! * Frames are PNG. The page decodes with an `<img>`, so the format only has to
//!   be one a browser understands; PNG needs no codec dependency beyond the
//!   encoder already in this tree.
//! * There is no audio. App audio is a PulseAudio graph, not part of an X11
//!   image, and a silent track on the stream would make peers show a volume
//!   control for sound that does not exist.
//! * It is video only and stops on [`Capture::stop`], on a closed channel (the
//!   page navigated away) or at process exit — the thread owns nothing that
//!   outlives it.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use std::time::Instant;

use serde::Serialize;
use tauri::ipc::Channel;

/// The one image format this side produces. Sent with every frame so the page
/// never has to guess (and so the Android half can keep sending JPEG).
pub const FRAME_MIME: &str = "image/png";

/// One thing this desktop can share, as the page's picker shows it.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct SourceInfo {
    /// The id `startScreenCapture` takes back.
    pub id: String,
    /// `screen` for the whole screen, `window` for one window. The page only
    /// offers the wheel for `screen`, so it has to know which is which before a
    /// capture starts.
    pub kind: &'static str,
    pub name: String,
    pub width: u32,
    pub height: u32,
}

/// What a capture reads from.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Source {
    /// The whole X screen, every monitor as X sees them.
    Screen,
    /// One window's rectangle on the screen.
    Window(u32),
}

impl Source {
    /// The picker's answer (`SourceInfo::id`) back into what can be captured.
    /// `screen` is the default: a share with no answer is the whole screen, which
    /// is the only surface the wheel can drive.
    pub fn parse(raw: Option<&str>) -> Result<Source, String> {
        let raw = raw.unwrap_or("").trim();
        if raw.is_empty() || raw.eq_ignore_ascii_case("screen") {
            return Ok(Source::Screen);
        }
        if let Some(hex) = raw.strip_prefix("window-") {
            return u32::from_str_radix(hex, 16)
                .map(Source::Window)
                .map_err(|_| format!("{raw} is not a window id"));
        }
        Err(format!("{raw} is not a shareable source"))
    }

    /// What the page calls this surface (`displaySurface` for a browser share).
    pub fn surface(&self) -> &'static str {
        match self {
            Source::Screen => "monitor",
            Source::Window(_) => "window",
        }
    }
}

/// Ceiling and floor for the capture rate. A full-screen X11 read plus a PNG
/// encode is the expensive part; asking for more than this burns CPU on frames
/// the encoder and the relay would drop anyway.
const MAX_FPS: u32 = 15;
const MIN_FPS: u32 = 1;

/// Smallest height worth encoding — a share nobody can read is not a share.
const MIN_HEIGHT: u32 = 120;

pub struct Capture {
    /// The running capture, if any: how to stop it, and which surface it reads.
    /// The surface is here because the wheel's consent gate may only be armed
    /// while a whole screen — not a window — is on show.
    run: Mutex<Option<Run>>,
}

struct Run {
    stop: Arc<AtomicBool>,
    alive: Arc<AtomicBool>,
    surface: &'static str,
}

/// Cleared when the capture thread returns, however it returns: a capture that
/// died (window closed, channel gone) must stop counting as a share immediately,
/// or the gate would keep believing this machine is on show.
#[cfg(target_os = "linux")]
struct Alive(Arc<AtomicBool>);

#[cfg(target_os = "linux")]
impl Drop for Alive {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

impl Capture {
    pub fn new() -> Self {
        Self { run: Mutex::new(None) }
    }

    /// Is this machine capturing a WHOLE SCREEN right now?
    ///
    /// The consent gate reads this instead of trusting the page: the dialog is
    /// the owner's decision about what they are showing, so it may only be
    /// raised while that is really happening.
    pub fn sharing_whole_screen(&self) -> bool {
        self.run
            .lock()
            .map(|slot| {
                slot.as_ref()
                    .is_some_and(|run| run.alive.load(Ordering::SeqCst) && run.surface == "monitor")
            })
            .unwrap_or(false)
    }

    /// Start capturing into `on_frame`. Any capture already running is stopped
    /// first: two threads on one channel would only halve the frame rate.
    pub fn start(
        &self,
        on_frame: Channel<serde_json::Value>,
        max_height: u32,
        fps: u32,
        source: Source,
    ) -> Result<(), String> {
        self.stop();
        let flag = Arc::new(AtomicBool::new(false));
        let alive = Arc::new(AtomicBool::new(true));

        #[cfg(target_os = "linux")]
        {
            let max_height = max_height.max(MIN_HEIGHT);
            let fps = fps.clamp(MIN_FPS, MAX_FPS);
            let thread_flag = flag.clone();
            let thread_alive = alive.clone();
            std::thread::Builder::new()
                .name("screen-capture".to_string())
                .spawn(move || run(on_frame, thread_flag, thread_alive, max_height, fps, source))
                .map_err(|e| format!("could not start the capture thread: {e}"))?;
            self.record(flag, alive, source.surface());
            Ok(())
        }

        #[cfg(not(target_os = "linux"))]
        {
            let _ = (on_frame, flag, alive, max_height, fps, source);
            Err("native screen capture is not implemented on this platform".to_string())
        }
    }

    /// Remember the capture that is now running, for [`Capture::sharing_whole_screen`].
    #[cfg(target_os = "linux")]
    fn record(&self, stop: Arc<AtomicBool>, alive: Arc<AtomicBool>, surface: &'static str) {
        if let Ok(mut slot) = self.run.lock() {
            *slot = Some(Run { stop, alive, surface });
        }
    }

    /// Stop capturing. `true` when something was running.
    pub fn stop(&self) -> bool {
        let run = self.run.lock().ok().and_then(|mut slot| slot.take());
        match run {
            Some(run) => {
                run.stop.store(true, Ordering::SeqCst);
                true
            }
            None => false,
        }
    }
}

/// Screen pixels scaled down to fit `max_height`, keeping the screen's shape.
///
/// The capture is downscaled here rather than by the encoder: a 4K screen read
/// and PNG-encoded at native size would cost several times the CPU for detail
/// the share's configured send resolution throws away anyway.
pub fn target_size(w: u32, h: u32, max_height: u32) -> (u32, u32) {
    if w == 0 || h == 0 {
        return (1, 1);
    }
    if h <= max_height {
        return (w, h);
    }
    let th = max_height.max(1);
    // Rounded, not truncated: a share that is one pixel narrow reads as a
    // stretched tile on the other side.
    let tw = (((w as u64 * th as u64) + (h as u64 / 2)) / h as u64).max(1) as u32;
    (tw, th)
}

/// X11 hands back BGRX (32 bits per pixel, blue first, X ignored). Nearest
/// neighbour is deliberate: this runs for every frame, and the alternative
/// (a weighted resample) buys nothing a viewer can see at share resolution.
pub fn downsample_bgrx(data: &[u8], w: u32, h: u32, tw: u32, th: u32) -> Vec<u8> {
    let bpp = 4usize;
    let mut out = Vec::with_capacity((tw as usize) * (th as usize) * 3);
    let row_bytes = (w as usize) * bpp;
    for ty in 0..th {
        let sy = ((ty as u64) * (h as u64) / (th as u64)) as usize;
        let row = sy * row_bytes;
        for tx in 0..tw {
            let sx = ((tx as u64) * (w as u64) / (tw as u64)) as usize;
            let i = row + sx * bpp;
            // Missing bytes mean a torn read; the last frame stays on screen.
            if i + 2 >= data.len() {
                return out;
            }
            out.push(data[i + 2]);
            out.push(data[i + 1]);
            out.push(data[i]);
        }
    }
    out
}

fn send(channel: &Channel<serde_json::Value>, msg: serde_json::Value) -> bool {
    channel.send(msg).is_ok()
}

#[cfg(target_os = "linux")]
fn run(
    on_frame: Channel<serde_json::Value>,
    stop: Arc<AtomicBool>,
    alive: Arc<AtomicBool>,
    max_height: u32,
    fps: u32,
    source: Source,
) {
    use x11rb::connection::Connection;

    // Every return path below (error, closed channel, stop) marks this capture
    // dead, so the wheel's gate stops seeing a share the moment it ends.
    let _alive = Alive(alive);

    if std::env::var_os("DISPLAY").is_none() {
        send(
            &on_frame,
            serde_json::json!({
                "type": "error",
                "message": "no X display to capture (DISPLAY is unset)",
            }),
        );
        return;
    }

    let (conn, screen_num) = match x11rb::connect(None) {
        Ok(pair) => pair,
        Err(e) => {
            send(
                &on_frame,
                serde_json::json!({
                    "type": "error",
                    "message": format!("could not open the display for capture: {e}"),
                }),
            );
            return;
        }
    };
    let screen = &conn.setup().roots[screen_num];
    let root = screen.root;
    let sw = screen.width_in_pixels as u32;
    let sh = screen.height_in_pixels as u32;
    // 24 and 32 are the two depths X serves with 4 bytes per pixel; anything
    // else would need its own unpacking, and guessing would corrupt frames.
    if !matches!(screen.root_depth, 24 | 32) {
        send(
            &on_frame,
            serde_json::json!({
                "type": "error",
                "message": format!("unsupported X screen depth {}", screen.root_depth),
            }),
        );
        return;
    }

    let first = match rect_of(&conn, root, sw, sh, source) {
        Ok(rect) => rect,
        Err(e) => {
            send(&on_frame, serde_json::json!({ "type": "error", "message": e }));
            return;
        }
    };
    let (tw, th) = target_size(first.2, first.3, max_height);
    let interval = Duration::from_millis((1000 / fps as u64).max(1));
    // `surface` is the picker's answer: only `monitor` can be handed to the
    // wheel, and a canvas stream carries no `displaySurface` of its own.
    if !send(
        &on_frame,
        serde_json::json!({
            "type": "started",
            "surface": source.surface(),
            "w": tw,
            "h": th,
            "fps": fps,
        }),
    ) {
        return;
    }

    loop {
        if stop.load(Ordering::SeqCst) {
            break;
        }
        let began = Instant::now();
        // Re-read the rectangle every frame: a shared window keeps being shared
        // while it is dragged or resized.
        let png = rect_of(&conn, root, sw, sh, source)
            .and_then(|(x, y, w, h)| {
                let (tw, th) = target_size(w, h, max_height);
                grab_rgb(&conn, root, x, y, w, h, tw, th).map(|rgb| (rgb, tw, th))
            })
            .and_then(|(rgb, tw, th)| encode_png(&rgb, tw, th).map(|png| (png, tw, th)));

        match png {
            Ok((png, tw, th)) => {
                use base64::Engine as _;
                let payload = base64::engine::general_purpose::STANDARD.encode(png);
                // A failed send means the page went away; there is nobody left
                // to share with, so the thread ends rather than spinning.
                if !send(
                    &on_frame,
                    serde_json::json!({
                        "type": "frame",
                        "mime": FRAME_MIME,
                        "jpeg": payload,
                        "w": tw,
                        "h": th,
                    }),
                ) {
                    return;
                }
            }
            Err(e) => {
                send(&on_frame, serde_json::json!({ "type": "error", "message": e }));
                return;
            }
        }

        let spent = began.elapsed();
        if spent < interval {
            std::thread::sleep(interval - spent);
        }
    }

    send(&on_frame, serde_json::json!({ "type": "stopped" }));
}

/// The part of the screen a source currently covers, in root pixels, clipped to
/// the screen.
///
/// Clipping is not cosmetic: X refuses an `GetImage` that leaves the screen, and
/// a window dragged halfway off the edge must not end the share.
#[cfg(target_os = "linux")]
pub(crate) fn rect_of(
    conn: &impl x11rb::connection::Connection,
    root: u32,
    screen_w: u32,
    screen_h: u32,
    source: Source,
) -> Result<(u32, u32, u32, u32), String> {
    use x11rb::protocol::xproto::{ConnectionExt as _, MapState};

    let (x, y, w, h) = match source {
        Source::Screen => (0i64, 0i64, screen_w as i64, screen_h as i64),
        Source::Window(id) => {
            let attrs = conn
                .get_window_attributes(id)
                .map_err(|e| format!("could not look at the shared window: {e}"))?
                .reply()
                .map_err(|_| "the shared window was closed".to_string())?;
            if attrs.map_state != MapState::VIEWABLE {
                return Err("the shared window is not on screen any more".to_string());
            }
            let geom = conn
                .get_geometry(id)
                .map_err(|e| format!("could not measure the shared window: {e}"))?
                .reply()
                .map_err(|_| "the shared window was closed".to_string())?;
            let placed = conn
                .translate_coordinates(id, root, 0, 0)
                .map_err(|e| format!("could not place the shared window: {e}"))?
                .reply()
                .map_err(|_| "the shared window was closed".to_string())?;
            (
                placed.dst_x as i64,
                placed.dst_y as i64,
                geom.width as i64,
                geom.height as i64,
            )
        }
    };
    clip_to_screen(x, y, w, h, screen_w, screen_h)
        .ok_or_else(|| "the shared window has no visible part".to_string())
}

/// The visible part of a rectangle on a screen, or `None` when nothing of it is
/// on the screen at all.
pub fn clip_to_screen(
    x: i64,
    y: i64,
    w: i64,
    h: i64,
    screen_w: u32,
    screen_h: u32,
) -> Option<(u32, u32, u32, u32)> {
    let left = x.max(0);
    let top = y.max(0);
    let right = (x + w).min(screen_w as i64);
    let bottom = (y + h).min(screen_h as i64);
    let cw = (right - left).max(0) as u32;
    let ch = (bottom - top).max(0) as u32;
    if cw == 0 || ch == 0 {
        return None;
    }
    Some((left as u32, top as u32, cw, ch))
}

/// Everything this desktop can share, the whole screen first.
///
/// Windows come from EWMH's stacking list, front-most first: the window the
/// person is looking at belongs at the top. Anything that could not be captured
/// meaningfully (unmapped, override-redirect, tiny, entirely off-screen) is left
/// out rather than offered and then failing when chosen.
#[cfg(target_os = "linux")]
pub fn sources() -> Result<Vec<SourceInfo>, String> {
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{AtomEnum, ConnectionExt as _, MapState};

    let (conn, screen_num) = x11rb::connect(None).map_err(|e| format!("no X display ({e})"))?;
    let screen = &conn.setup().roots[screen_num];
    let root = screen.root;
    let sw = screen.width_in_pixels as i32;
    let sh = screen.height_in_pixels as i32;

    let mut out = vec![SourceInfo {
        id: "screen".to_string(),
        kind: "screen",
        name: "Entire screen".to_string(),
        width: sw as u32,
        height: sh as u32,
    }];

    let atom = |name: &[u8]| -> Result<u32, String> {
        conn.intern_atom(false, name)
            .map_err(|e| format!("could not ask X for {name:?}: {e}"))?
            .reply()
            .map_err(|e| format!("could not ask X for {name:?}: {e}"))
            .map(|reply| reply.atom)
    };
    let stacking = atom(b"_NET_CLIENT_LIST_STACKING")?;
    let net_wm_name = atom(b"_NET_WM_NAME")?;
    let utf8 = atom(b"UTF8_STRING")?;

    let list = conn
        .get_property(false, root, stacking, AtomEnum::WINDOW, 0, 4096)
        .map_err(|e| format!("could not list the windows: {e}"))?
        .reply()
        .map_err(|e| format!("could not list the windows: {e}"))?;
    let ids: Vec<u32> = list.value32().map(|values| values.collect()).unwrap_or_default();

    for id in ids.into_iter().rev() {
        // A window that vanished between the list and the query is simply not
        // offered; the picker is a snapshot, not a promise.
        let Some(attrs) = conn
            .get_window_attributes(id)
            .ok()
            .and_then(|cookie| cookie.reply().ok())
        else {
            continue;
        };
        if attrs.map_state != MapState::VIEWABLE || attrs.override_redirect {
            continue;
        }
        let Some(geom) = conn.get_geometry(id).ok().and_then(|cookie| cookie.reply().ok()) else {
            continue;
        };
        if geom.width < 100 || geom.height < 60 {
            continue;
        }
        let Some(placed) = conn
            .translate_coordinates(id, root, 0, 0)
            .ok()
            .and_then(|cookie| cookie.reply().ok())
        else {
            continue;
        };
        let (x, y) = (placed.dst_x as i32, placed.dst_y as i32);
        if x + geom.width as i32 <= 0
            || y + geom.height as i32 <= 0
            || x >= sw
            || y >= sh
        {
            continue;
        }
        let name = window_name(&conn, id, net_wm_name, utf8)
            .unwrap_or_else(|| format!("Window {id:#x}"));
        out.push(SourceInfo {
            id: format!("window-{id:x}"),
            kind: "window",
            name,
            width: geom.width as u32,
            height: geom.height as u32,
        });
    }
    Ok(out)
}

#[cfg(not(target_os = "linux"))]
pub fn sources() -> Result<Vec<SourceInfo>, String> {
    Err("native screen capture is not implemented on this platform".to_string())
}

/// A window's title: EWMH's UTF-8 name, else the ICCCM one.
#[cfg(target_os = "linux")]
fn window_name(
    conn: &impl x11rb::connection::Connection,
    id: u32,
    net_wm_name: u32,
    utf8: u32,
) -> Option<String> {
    use x11rb::protocol::xproto::{AtomEnum, ConnectionExt as _};

    let read = |atom: u32, kind: u32| -> Option<String> {
        let reply = conn
            .get_property(false, id, atom, kind, 0, 256)
            .ok()?
            .reply()
            .ok()?;
        // Control characters would only mangle the picker row.
        let text: String = String::from_utf8_lossy(&reply.value)
            .chars()
            .filter(|c| !c.is_control())
            .collect();
        let trimmed = text.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    };
    read(net_wm_name, utf8).or_else(|| read(AtomEnum::WM_NAME.into(), AtomEnum::STRING.into()))
}

/// Read one rectangle of the X screen, downscaled to the share's size.
#[cfg(target_os = "linux")]
pub(crate) fn grab_rgb(
    conn: &impl x11rb::connection::Connection,
    root: u32,
    x: u32,
    y: u32,
    w: u32,
    h: u32,
    tw: u32,
    th: u32,
) -> Result<Vec<u8>, String> {
    use x11rb::protocol::xproto::ConnectionExt as _;

    let reply = conn
        .get_image(
            x11rb::protocol::xproto::ImageFormat::Z_PIXMAP,
            root,
            x as i16,
            y as i16,
            w as u16,
            h as u16,
            !0,
        )
        .map_err(|e| format!("could not ask X for the screen: {e}"))?
        .reply()
        .map_err(|e| format!("could not read the screen from X: {e}"))?;
    Ok(downsample_bgrx(&reply.data, w, h, tw, th))
}

/// Encode one RGB frame. `Fast` on purpose: this runs per frame, and the extra
/// seconds a smaller PNG would save are not worth the encode time.
#[cfg(target_os = "linux")]
pub(crate) fn encode_png(rgb: &[u8], w: u32, h: u32) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, w, h);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder
            .write_header()
            .map_err(|e| format!("could not start the frame: {e}"))?;
        writer
            .write_image_data(rgb)
            .map_err(|e| format!("could not encode the frame: {e}"))?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_screen_that_fits_is_never_resized() {
        assert_eq!(target_size(1280, 720, 720), (1280, 720));
        assert_eq!(target_size(853, 480, 480), (853, 480));
    }

    #[test]
    fn a_larger_screen_keeps_its_shape() {
        assert_eq!(target_size(1920, 1080, 480), (853, 480));
        assert_eq!(target_size(2560, 1440, 720), (1280, 720));
        assert_eq!(target_size(3840, 1080, 480), (1707, 480));
    }

    #[test]
    fn an_empty_screen_still_asks_for_a_pixel() {
        assert_eq!(target_size(0, 0, 480), (1, 1));
    }

    #[test]
    fn bgrx_pixels_come_out_rgb_and_in_order() {
        // Two pixels: pure blue, then pure red.
        let data = [255u8, 0, 0, 0, 0, 0, 255, 0];
        assert_eq!(downsample_bgrx(&data, 2, 1, 2, 1), vec![0, 0, 255, 255, 0, 0]);
    }

    #[test]
    fn downsampling_picks_the_matching_pixels() {
        // 4x2, each column a different red level; half size must take 0 and 2.
        let mut data = Vec::new();
        for _y in 0..2 {
            for x in 0..4u8 {
                data.extend_from_slice(&[0, 0, x * 10, 0]);
            }
        }
        // Columns 0 and 2 survive, as R,G,B: (0,0,0) and (20,0,0).
        assert_eq!(
            downsample_bgrx(&data, 4, 2, 2, 1),
            vec![0, 0, 0, 20, 0, 0]
        );
    }

    #[test]
    fn a_short_read_does_not_index_past_the_end() {
        let data = [1u8, 2, 3, 4];
        assert!(downsample_bgrx(&data, 2, 2, 2, 2).len() <= 12);
    }

    #[test]
    fn the_picker_answer_names_a_source() {
        assert_eq!(Source::parse(None), Ok(Source::Screen));
        assert_eq!(Source::parse(Some("  screen ")), Ok(Source::Screen));
        assert_eq!(Source::parse(Some("window-1a2b")), Ok(Source::Window(0x1a2b)));
        // A source this build cannot capture is refused rather than guessed at.
        assert!(Source::parse(Some("window-zz")).is_err());
        assert!(Source::parse(Some("monitor-1")).is_err());
    }

    #[test]
    fn only_a_whole_screen_is_a_monitor_surface() {
        // This string is what the page gates "take the wheel" on.
        assert_eq!(Source::Screen.surface(), "monitor");
        assert_eq!(Source::Window(7).surface(), "window");
    }

    #[test]
    fn a_window_over_the_edge_is_clipped_not_refused() {
        // Dragged half off the left and top of a 1920×1080 screen.
        assert_eq!(
            clip_to_screen(-100, -50, 400, 300, 1920, 1080),
            Some((0, 0, 300, 250))
        );
        // Overhanging the right and bottom.
        assert_eq!(
            clip_to_screen(1800, 1000, 400, 300, 1920, 1080),
            Some((1800, 1000, 120, 80))
        );
        // The whole screen itself is unchanged.
        assert_eq!(clip_to_screen(0, 0, 1920, 1080, 1920, 1080), Some((0, 0, 1920, 1080)));
        // Nothing on screen at all is not a share.
        assert_eq!(clip_to_screen(-500, 0, 400, 300, 1920, 1080), None);
        assert_eq!(clip_to_screen(0, 0, 0, 300, 1920, 1080), None);
    }

}
