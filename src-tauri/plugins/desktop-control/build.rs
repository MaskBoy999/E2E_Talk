const COMMANDS: &[&str] = &[
    // The monitors this machine can be driven on (bounds + the id the session
    // pins).
    "displays",
    // The owner's grant. Returns the per-session token every inject must carry;
    // without it the page cannot move anything, even if it knows the session id.
    "arm",
    // A batch of pointer/key/text events, in coordinates normalised to the
    // display the session was armed on.
    "inject",
    // Stop injecting now. Reachable by the owner, by the page when the session
    // ends, and by the tray.
    "disarm",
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
