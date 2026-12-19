// Wayland push-to-talk through the XDG Desktop Portal GlobalShortcuts API.
//
// This is optional: only compositors with a GlobalShortcuts portal backend
// support it. Where it is unavailable the in-app hold-to-talk control remains
// the guaranteed path.

use tokio::sync::mpsc;

use ashpd::desktop::global_shortcuts::{BindShortcutsOptions, GlobalShortcuts, NewShortcut};
use ashpd::desktop::{CreateSessionOptions, Session};
use futures_util::StreamExt;
use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};

const SHORTCUT_ID: &str = "push-to-talk";
const DEFAULT_PTT_SHORTCUT: &str = "Ctrl+Shift+Space";
const SHORTCUT_DESCRIPTION: &str = "Push to talk";
const PORTAL_APP_ID: &str = "com.e2echat.app";

pub fn is_wayland_session() -> bool {
    choose_wayland(
        std::env::var("XDG_SESSION_TYPE").ok().as_deref(),
        std::env::var("WAYLAND_DISPLAY").ok().as_deref(),
    )
}

pub fn choose_wayland(session_type: Option<&str>, wayland_display: Option<&str>) -> bool {
    let wayland_session = session_type
        .map(|s| s.trim().eq_ignore_ascii_case("wayland"))
        .unwrap_or(false);
    let wayland_display = wayland_display
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    wayland_session || wayland_display
}

pub struct PortalPtt {
    tx: mpsc::UnboundedSender<Option<String>>,
}

impl PortalPtt {
    pub fn set_shortcut(&self, accelerator: Option<String>) {
        let _ = self.tx.send(accelerator);
    }
}

pub fn start<F>(on_event: F) -> PortalPtt
where
    F: Fn(bool) + Send + 'static,
{
    let (tx, rx) = mpsc::unbounded_channel();
    let _ = std::thread::spawn(move || {
        let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
            Ok(runtime) => runtime,
            Err(e) => {
                eprintln!("ptt portal: could not start runtime: {e}");
                return;
            }
        };
        runtime.block_on(run(on_event, rx));
    });
    PortalPtt { tx }
}

async fn run<F>(on_event: F, mut rx: mpsc::UnboundedReceiver<Option<String>>)
where
    F: Fn(bool),
{
    let connection = match ashpd::zbus::Connection::session().await {
        Ok(connection) => connection,
        Err(e) => {
            eprintln!("ptt portal: could not connect to the session bus: {e}");
            return;
        }
    };

    if let Err(e) = ashpd::register_host_app_with_connection(
        connection.clone(),
        PORTAL_APP_ID.parse().expect("valid app id"),
    )
    .await
    {
        eprintln!("ptt portal: could not register host app: {e}");
    }

    let portal = match GlobalShortcuts::with_connection(connection.clone()).await {
        Ok(portal) => portal,
        Err(e) => {
            eprintln!("ptt portal: could not open GlobalShortcuts: {e}");
            return;
        }
    };

    let activated = match portal.receive_activated().await {
        Ok(stream) => stream,
        Err(e) => {
            eprintln!("ptt portal: could not receive Activated: {e}");
            return;
        }
    };
    let deactivated = match portal.receive_deactivated().await {
        Ok(stream) => stream,
        Err(e) => {
            eprintln!("ptt portal: could not receive Deactivated: {e}");
            return;
        }
    };

    tokio::pin!(activated);
    tokio::pin!(deactivated);

    let mut current: Option<(Session<GlobalShortcuts>, String)> = None;
    let mut held = false;
    let mut activated_open = true;
    let mut deactivated_open = true;

    loop {
        tokio::select! {
            request = rx.recv() => {
                match request {
                    None => break,
                    Some(None) => {
                        if let Some((session, _)) = current.take() {
                            let _ = session.close().await;
                        }
                        if held {
                            held = false;
                            on_event(false);
                        }
                    }
                    Some(Some(accelerator)) => {
                        let accelerator = if accelerator.trim().is_empty() {
                            DEFAULT_PTT_SHORTCUT.to_string()
                        } else {
                            accelerator.trim().to_string()
                        };
                        let trigger = match accelerator_to_trigger(&accelerator) {
                            Some(trigger) => trigger,
                            None => {
                                eprintln!("ptt portal: '{accelerator}' is not a usable key");
                                if let Some((session, _)) = current.take() {
                                    let _ = session.close().await;
                                }
                                if held {
                                    held = false;
                                    on_event(false);
                                }
                                continue;
                            }
                        };

                        if let Some((session, _)) = current.take() {
                            let _ = session.close().await;
                        }
                        if held {
                            held = false;
                            on_event(false);
                        }

                        match bind(&portal, &trigger).await {
                            Ok((session, path)) => {
                                eprintln!("ptt portal: bound {SHORTCUT_ID} preferred={trigger}");
                                current = Some((session, path));
                            }
                            Err(e) => eprintln!("ptt portal: {e}"),
                        }
                    }
                }
            }
            event = activated.next(), if activated_open => {
                match event {
                    Some(event) => {
                        if event.shortcut_id() != SHORTCUT_ID {
                            continue;
                        }
                        if let Some((_, path)) = &current {
                            if event.session_handle().as_str() != path {
                                continue;
                            }
                        } else {
                            continue;
                        }
                        if !held {
                            held = true;
                            on_event(true);
                        }
                    }
                    None => activated_open = false,
                }
            }
            event = deactivated.next(), if deactivated_open => {
                match event {
                    Some(event) => {
                        if event.shortcut_id() != SHORTCUT_ID {
                            continue;
                        }
                        if let Some((_, path)) = &current {
                            if event.session_handle().as_str() != path {
                                continue;
                            }
                        } else {
                            continue;
                        }
                        if held {
                            held = false;
                            on_event(false);
                        }
                    }
                    None => deactivated_open = false,
                }
            }
        }

        if !activated_open && !deactivated_open {
            break;
        }
    }

    if let Some((session, _)) = current.take() {
        let _ = session.close().await;
    }
}

async fn bind(
    portal: &GlobalShortcuts,
    trigger: &str,
) -> Result<(Session<GlobalShortcuts>, String), String> {
    let session = portal
        .create_session(CreateSessionOptions::default())
        .await
        .map_err(|e| format!("could not create a global-shortcuts session: {e}"))?;
    let path = match session_path(&session) {
        Some(path) => path,
        None => {
            let _ = session.close().await;
            return Err("could not read the global-shortcuts session path".to_string());
        }
    };
    let shortcut =
        NewShortcut::new(SHORTCUT_ID, SHORTCUT_DESCRIPTION).preferred_trigger(Some(trigger));
    let request = match portal
        .bind_shortcuts(&session, &[shortcut], None, BindShortcutsOptions::default())
        .await
    {
        Ok(request) => request,
        Err(e) => {
            let _ = session.close().await;
            return Err(format!("could not bind {trigger} through the portal: {e}"));
        }
    };
    let response = match request.response() {
        Ok(response) => response,
        Err(e) => {
            let _ = session.close().await;
            return Err(format!("the portal refused {trigger}: {e}"));
        }
    };
    if !response.shortcuts().iter().any(|s| s.id() == SHORTCUT_ID) {
        let _ = session.close().await;
        return Err(format!("the portal did not bind {trigger}"));
    }
    Ok((session, path))
}

fn session_path(session: &Session<GlobalShortcuts>) -> Option<String> {
    serde_json::to_value(session)
        .ok()
        .and_then(|v| v.as_str().map(ToOwned::to_owned))
}

fn accelerator_to_trigger(accelerator: &str) -> Option<String> {
    let shortcut: Shortcut = accelerator.parse().ok()?;
    let mut parts = Vec::new();
    let mods = shortcut.mods;
    if mods.contains(Modifiers::CONTROL) {
        parts.push("CTRL");
    }
    if mods.contains(Modifiers::ALT) {
        parts.push("ALT");
    }
    if mods.contains(Modifiers::SHIFT) {
        parts.push("SHIFT");
    }
    if mods.contains(Modifiers::SUPER) {
        parts.push("LOGO");
    }
    let key = keysym_name(shortcut.key)?;
    parts.push(key);
    Some(parts.join("+"))
}

fn keysym_name(code: Code) -> Option<&'static str> {
    Some(match code {
        Code::Space => "space",
        Code::Enter => "Return",
        Code::Tab => "Tab",
        Code::Backspace => "BackSpace",
        Code::Escape => "Escape",
        Code::ArrowLeft => "Left",
        Code::ArrowRight => "Right",
        Code::ArrowUp => "Up",
        Code::ArrowDown => "Down",
        Code::Home => "Home",
        Code::End => "End",
        Code::PageUp => "Page_Up",
        Code::PageDown => "Page_Down",
        Code::Insert => "Insert",
        Code::Delete => "Delete",
        Code::Digit0 => "0",
        Code::Digit1 => "1",
        Code::Digit2 => "2",
        Code::Digit3 => "3",
        Code::Digit4 => "4",
        Code::Digit5 => "5",
        Code::Digit6 => "6",
        Code::Digit7 => "7",
        Code::Digit8 => "8",
        Code::Digit9 => "9",
        Code::KeyA => "a",
        Code::KeyB => "b",
        Code::KeyC => "c",
        Code::KeyD => "d",
        Code::KeyE => "e",
        Code::KeyF => "f",
        Code::KeyG => "g",
        Code::KeyH => "h",
        Code::KeyI => "i",
        Code::KeyJ => "j",
        Code::KeyK => "k",
        Code::KeyL => "l",
        Code::KeyM => "m",
        Code::KeyN => "n",
        Code::KeyO => "o",
        Code::KeyP => "p",
        Code::KeyQ => "q",
        Code::KeyR => "r",
        Code::KeyS => "s",
        Code::KeyT => "t",
        Code::KeyU => "u",
        Code::KeyV => "v",
        Code::KeyW => "w",
        Code::KeyX => "x",
        Code::KeyY => "y",
        Code::KeyZ => "z",
        Code::F1 => "F1",
        Code::F2 => "F2",
        Code::F3 => "F3",
        Code::F4 => "F4",
        Code::F5 => "F5",
        Code::F6 => "F6",
        Code::F7 => "F7",
        Code::F8 => "F8",
        Code::F9 => "F9",
        Code::F10 => "F10",
        Code::F11 => "F11",
        Code::F12 => "F12",
        Code::Comma => "comma",
        Code::Period => "period",
        Code::Slash => "slash",
        Code::Backquote => "grave",
        Code::Minus => "minus",
        Code::Equal => "equal",
        Code::BracketLeft => "bracketleft",
        Code::BracketRight => "bracketright",
        Code::Backslash => "backslash",
        Code::Semicolon => "semicolon",
        Code::Quote => "apostrophe",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wayland_session_picks_the_portal() {
        assert!(choose_wayland(Some("wayland"), None));
        assert!(choose_wayland(None, Some("wayland-1")));
        assert!(!choose_wayland(Some("x11"), None));
    }

    #[test]
    fn accelerators_become_xdg_triggers() {
        assert_eq!(
            accelerator_to_trigger("Ctrl+Shift+Space").as_deref(),
            Some("CTRL+SHIFT+space")
        );
        assert_eq!(
            accelerator_to_trigger("CmdOrCtrl+Shift+F5").as_deref(),
            Some("CTRL+SHIFT+F5")
        );
    }
}
