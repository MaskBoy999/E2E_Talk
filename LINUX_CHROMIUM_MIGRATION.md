# Linux Chromium (CEF) migration plan

Status: **planned, not implemented.** The Linux desktop build still uses
WebKitGTK. This document records what the migration would take, what it would
fix, and what it would break, so it can be executed as a dedicated milestone.

## Why

WebKitGTK on a normal Linux desktop has no working WebRTC and no working
app-level media-frame encryption:

- `RTCPeerConnection` is effectively absent in distro builds (WebKitGTK 2.54
  disables WebRTC entirely while it moves to a new backend).
- `RTCRtpScriptTransform` exists but its GStreamer backend stubs are
  `notImplemented()`, so encoded frames bypass transforms. Mesh E2EE cannot
  work on this engine.

As a result, on Linux today: voice channels work only through Server relay, DM
calls are unavailable, and P2P mesh is unavailable. The app says so on screen
and never silently switches modes.

Chromium (CEF) restores WebRTC and working transforms, so calls and mesh would
work on Linux exactly as they do on Windows (WebView2) and in Chrome.

## The only viable path

Tauri 3's `tauri-runtime-cef`, or a community backend like wrymium. wrymium
is **not** viable: its own docs say Linux support is still in development
("macOS only"). So this is a **Tauri 2 → Tauri 3 migration**, not a small
swap.

## Scope (what has to change)

1. **Framework migration.** `tauri` 2 → 3, `tauri-build` 2 → 3, all
   `tauri-plugin-*` to their v3 versions, `tauri.conf.json` schema v3, and
   the runtime selection (`tauri-runtime-wry` vs `tauri-runtime-cef`).
2. **Runtime selection per platform.** Linux must use CEF, Windows and macOS
   keep wry. This needs conditional dependencies and a cfg-gated runtime
   choice; Tauri 3 selects one runtime per build, so the app has to be
   structured to allow that, or all platforms move to CEF (bigger trade-off).
3. **TLS / TOFU pinning hook (security-critical).** `src-tauri/src/linux_webview.rs`
   relies on WebKitGTK's `load-failed-with-tls-errors` +
   `allow_tls_certificate_for_host`. Under CEF this must be reimplemented via
   CEF's `OnCertificateError` callback, keeping every rule:
   - only the pinned certificate is allowed,
   - the pin is read live from `AppState` per failure (not captured at window
     creation),
   - port included in the host key,
   - a changed certificate still fails closed.
   Getting this wrong is either "Linux users cannot connect at all" or "accept
   the wrong certificate" — the second is a security downgrade and is forbidden.
   The unit tests in `linux_webview.rs` must be rewritten for the new path.
4. **Windowing API.** Tauri 3 CEF uses `winit`, not `tao`. Any
   `tao`-specific window code must move to `winit` equivalents.
5. **Custom plugins.** `call-service`, `desktop-control`, `box-shell` must be
   checked for Tauri 3 compatibility; their Android halves are unaffected.
6. **Build scripts.** `tauri dev` builds wry by default; dev scripts must be
   changed so developers exercise the CEF path on Linux, otherwise CEF-only
   bugs reach users (this is how such bugs shipped before).
7. **Packaging.** AppImage bundling is broken on CEF (quick-sharun 404);
   only `.deb` works. Product name must contain no spaces (zygote path
   restriction). Sandbox helper must be root-owned on Ubuntu 24.04.
8. **Codec build (optional but likely wanted).** Stock CEF has no H.264/AAC,
   so shared videos in those formats will not play unless Chromium is compiled
   with proprietary codecs. That is an ongoing build burden on every Chromium
   update.

## What it fixes

- WebRTC works on Linux: camera, mic, peer connections, screen share.
- `RTCRtpScriptTransform` works, so mesh with app-level E2EE works on Linux.
- Linux behaviour matches Windows (WebView2/Chromium) for calling code.
- Calls (DM calls) become available on Linux.

## What it breaks / changes (user-visible)

- **Wayland:** Linux CEF runs through XWayland. Native Wayland is not
  supported; text is softer on non-integer scale factors.
- **Fullscreen:** `requestFullscreen()` fills the webview but does not
  fullscreen the native window.
- **Keyboard shortcuts:** some combos (e.g. Ctrl+Shift+T) are swallowed by
  Chromium before JavaScript sees them.
- **Video playback:** no H.264/AAC unless Chromium is compiled with them.
- **Transparent windows:** crash the GPU process (and every window loses its
  WebGL context).
- **Single instance:** launching while helpers are alive aborts; no handoff
  to the running app.
- **File dialogs:** the GTK dialog crashes CEF; must use the xdg-portal
  backend.
- **Idle CPU:** an idle app can pin one core at 100% (known alpha bug).
- **GPU:** WebGPU only gets a software fallback (SwiftShader).
- **Bundle size:** ~200 MB larger, heavier memory use.
- **Dev/release mismatch:** developers must be forced onto the CEF path.

## Security impact

No security downgrade is required if the TLS pinning hook is ported
correctly. Mesh E2EE on Linux is a security upgrade. The only risk is the
TOFU hook (item 3 above); it must be ported with its tests, not dropped or
weakened.

## In-app notices (only when the CEF build ships)

When the Chromium build ships, show Linux-only notices (gated so they never
appear on Windows/macOS or on the WebKitGTK build) for:

- transparent windows crash the GPU process,
- some keyboard shortcuts are swallowed,
- (and, until then, the existing "mesh unavailable on this device" notice).

## Recommendation

Do this as its own milestone, not as a side task. Until then, keep the
current fail-closed behaviour: mesh and calls unavailable on WebKitGTK Linux,
Server relay for voice channels, and Chrome for full features.