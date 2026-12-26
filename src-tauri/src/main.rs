// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

// Windows and Linux desktop run on CEF (Chromium): the same executable is also
// its own renderer, GPU, network and utility processes. The attribute runs
// those helper processes and returns before any Tauri app is built. The check
// has to be on the real entry point, before anything else runs.
#[cfg_attr(
    any(target_os = "windows", target_os = "linux"),
    tauri_runtime_cef::cef_entry_point
)]
fn main() {
    e2e_chat_app_lib::run()
}
