const COMMANDS: &[&str] = &[
    // What this desktop can share (the screen, or a window), for the page's own
    // picker.
    "sources",
    // Capture of one of those sources for a desktop whose webview cannot capture
    // itself (no XDG ScreenCast portal): frames arrive on the caller's channel.
    "startScreenCapture",
    "stopScreenCapture",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).build();
}
