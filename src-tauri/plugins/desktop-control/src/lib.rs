//! `desktop-control` — native screen capture for desktops whose webview cannot
//! capture its own screen.
//!
//! `sources` / `startScreenCapture` / `stopScreenCapture` feed the page a canvas
//! stream. On X11 the app lists the screen and windows itself and reads the root
//! window. On Wayland it asks the XDG Desktop Portal ScreenCast (the system
//! picker) and pulls frames from the PipeWire stream. See [`capture`].

use tauri::ipc::Channel;
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{Manager, Runtime, State};

mod capture;

/// What this desktop can share, the whole screen first.
#[tauri::command]
fn sources() -> Result<Vec<capture::SourceInfo>, String> {
    capture::sources()
}

/// Start a native capture of `source` (an id from [`sources`]; empty means the
/// whole screen); frames arrive on `on_frame` as `{type:"started", surface, w,
/// h, fps}`, `{type:"frame", mime, jpeg, w, h}` and `{type:"stopped"}`.
#[tauri::command]
#[allow(non_snake_case)]
fn startScreenCapture(
    capture: State<'_, capture::Capture>,
    on_frame: Channel<serde_json::Value>,
    max_height: Option<u32>,
    fps: Option<u32>,
    source: Option<String>,
    with_audio: Option<bool>,
) -> Result<(), String> {
    let source = capture::Source::parse(source.as_deref())?;
    capture.start(
        on_frame,
        max_height.unwrap_or(480),
        fps.unwrap_or(10),
        source,
        with_audio.unwrap_or(false),
    )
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
            sources,
            startScreenCapture,
            stopScreenCapture
        ])
        .setup(|app, _api| {
            app.manage(capture::Capture::new());
            Ok(())
        })
        .build()
}
