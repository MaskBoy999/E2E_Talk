//! Linux/CEF keyboard-focus workaround.
//!
//! GTK gives X11 keyboard focus to its own focus proxy, so typed keys never
//! reach the CEF browser. Watch focus changes and move X11 focus to the
//! browser window. See tauri-apps/tauri#16251.

use std::sync::Arc;

use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use tauri::Window;
use tauri_runtime_cef::cef::{ImplBrowser, ImplBrowserHost};
use x11rb::{
    CURRENT_TIME,
    connection::Connection,
    protocol::{
        Event,
        xproto::{ChangeWindowAttributesAux, ConnectionExt, EventMask, FocusInEvent, InputFocus, NotifyDetail, NotifyMode},
    },
    rust_connection::RustConnection,
};

pub fn start<R: tauri::Runtime>(window: Window<R>) {
    let spawned = std::thread::Builder::new()
        .name("linux-keyboard-focus".into())
        .spawn(move || {
            if let Err(error) = watch_focus(&window) {
                eprintln!("[CEF] keyboard focus watcher stopped: {error}");
            }
        });
    if let Err(error) = spawned {
        eprintln!("[CEF] could not start keyboard focus watcher: {error}");
    }
}

fn watch_focus<R: tauri::Runtime>(window: &Window<R>) -> Result<(), Box<dyn std::error::Error>> {
    let toplevel = match window.window_handle()?.as_raw() {
        RawWindowHandle::Xlib(handle) => u32::try_from(handle.window)?,
        RawWindowHandle::Xcb(handle) => handle.window.get(),
        _ => return Ok(()),
    };
    let (connection, _) = x11rb::connect(None)?;
    let connection = Arc::new(connection);

    let toplevel_events = EventMask::FOCUS_CHANGE | EventMask::STRUCTURE_NOTIFY | EventMask::SUBSTRUCTURE_NOTIFY | EventMask::BUTTON_PRESS;
    connection.change_window_attributes(toplevel, &ChangeWindowAttributesAux::new().event_mask(toplevel_events))?;
    let focus_change = ChangeWindowAttributesAux::new().event_mask(EventMask::FOCUS_CHANGE | EventMask::BUTTON_PRESS);
    for child in connection.query_tree(toplevel)?.reply()?.children {
        connection.change_window_attributes(child, &focus_change)?;
    }
    connection.flush()?;

    focus_browser(window, &connection);

    loop {
        match connection.wait_for_event()? {
            Event::FocusIn(event) if takes_focus(&event) => focus_browser(window, &connection),
            Event::ButtonPress(_) => focus_browser(window, &connection),
            Event::CreateNotify(event) if event.parent == toplevel => {
                connection.change_window_attributes(event.window, &focus_change)?;
                connection.flush()?;
            }
            Event::DestroyNotify(event) if event.window == toplevel => return Ok(()),
            _ => {}
        }
    }
}

fn takes_focus(event: &FocusInEvent) -> bool {
    matches!(event.mode, NotifyMode::NORMAL | NotifyMode::WHILE_GRABBED)
        && matches!(event.detail, NotifyDetail::ANCESTOR | NotifyDetail::INFERIOR | NotifyDetail::NONLINEAR)
}

fn focus_browser<R: tauri::Runtime>(window: &Window<R>, connection: &Arc<RustConnection>) {
    for webview in window.webviews() {
        let connection = connection.clone();
        let _ = webview.with_webview(move |webview| {
            let Some(cef_webview) = webview.downcast_ref::<tauri_runtime_cef::Webview>() else {
                return;
            };
            let Some(host) = cef_webview.browser().host() else {
                return;
            };
            host.set_focus(1);
            if let Ok(browser) = u32::try_from(host.window_handle()) {
                let _ = connection.set_input_focus(InputFocus::PARENT, browser, CURRENT_TIME);
                let _ = connection.flush();
            }
        });
    }
}
