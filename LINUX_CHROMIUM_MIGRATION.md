# Desktop Chromium (CEF) migration

Status: **implemented on Linux and Windows desktop.** Windows desktop and Linux
desktop link `tauri-runtime-cef`; Android (and iOS/macOS) keep `tauri-runtime-wry`
and the system webview. The app is built with Tauri 3 alpha because that is the
release that offers a CEF runtime.

Android: the Tauri 3 CEF runtime is desktop-only (`Windows, macOS, Linux`). The
Android app already uses the Android System WebView, which is Chromium; the
version depends on the device. Pinning a specific Chromium version in the APK
would need a custom Android runtime built on a CEF Android port (for example
Cefrium), which Tauri 3 does not support.

## Why

WebKitGTK on a normal Linux desktop had no working WebRTC and no working
app-level media-frame encryption:

- `RTCPeerConnection` is absent in some distro builds (WebKitGTK 2.54 disables
  WebRTC while it moves to a new backend).
- `RTCRtpScriptTransform` exists but its GStreamer backend stubs are
  `notImplemented()`, so encoded frames bypass transforms. Mesh E2EE could not
  work on that engine, and relay audio playback had engine-specific gaps.

Chromium (CEF) restores WebRTC and working transforms, so calls, P2P mesh and
relay now work on Linux. On Windows, CEF replaces the system WebView2 runtime
with the Chromium version bundled with the app, so every desktop install runs the
same engine version.

## What changed

1. **Tauri 2 → 3 alpha.** `tauri` 3.0.0-alpha.7, `tauri-build`
   3.0.0-alpha.5, official plugins 3.0.0-alpha.3, local plugins updated to the
   same `tauri`/`tauri-plugin` majors. `src-tauri/tauri.conf.json` is still
   read as a v2-schema config by the alpha.
2. **Runtime selection per platform.** `src-tauri/Cargo.toml` depends on
   `tauri-runtime-cef` only for `target_os = "linux"` and `target_os = "windows"`
   and on `tauri-runtime-wry` everywhere else. `lib.rs` selects the runtime with
   `Builder::runtime`; `main.rs` puts `#[tauri_runtime_cef::cef_entry_point]`
   on the entry point under Linux and Windows only, so the same binary can act
   as its own CEF helper processes.
3. **TLS / TOFU pinning (security-critical).** WebKitGTK's
   `load-failed-with-tls-errors` hook (`linux_webview.rs`) is deleted.
   `tauri-runtime-cef` alpha.8 has no custom `OnCertificateError` callback (its
   `CertificateErrorPolicy` is only Chromium's interstitial or Cancel), so the
   pinned certificate is passed through Chromium's standard
   `--ignore-certificate-errors-spki-list=<SPKI hash>` switch, with
   `CertificateErrorPolicy::Cancel` as the fallback for everything else.
   The SPKI hash comes from `cert_probe::pinned_spki_base64`, which probes the
   live server and returns a value **only after the full certificate SHA-256
   matches the saved pin**. `check_pinned_cert` still refuses to open the app
   window when the live certificate no longer matches. A certificate that does
   not match the pin is never allowed.
   Because Chromium's command line is fixed at process start, `save_config`
   restarts the app on Windows and Linux after an address or certificate change,
   and a server that is offline at launch has no allowed certificate until the
   app is restarted when it comes back.
4. **WebKitGTK and WebView2 code removed.** `linux_webview.rs` and the Windows
   WebView2 hooks (`win_webview.rs`, `webview2-com`, `windows-core`) are gone.
    The WebKitGTK workaround, `webkit2gtk` dependency and all WebKitGTK branches
   in `static/` are gone:
   - `voice.js`: WebKitGTK detection, mesh-unavailable notice and one-click
     relay button, `max-bundle`/VP8 ordering, peer reset/negotiation
     workarounds, ScriptProcessor fallbacks, and the AudioBufferSourceNode
     playback queue.
   - `relay-capture-processor.js` / `relay-audio-processor.js`: AudioWorklet
     SharedArrayBuffer ring only (no postMessage fallback).
   - `index.html` / `style.css`: the Linux mesh notices and their buttons.
   - `sw.js`: cache bumped to `e2e-chat-v59`.
   DM auto-relay stays as a general setting (default on, opt-out in Settings;
   voice channels stay manual). Native screen capture on Linux stays (it gives
   the app its own source picker).
5. **Packaging and CI.** Linux build dependencies no longer include
   WebKitGTK/libappindicator; AUR depends list and the `.deb` bundle now carry
   Chromium's system libraries. The Linux tray uses ksni (D-Bus) instead of
   libappindicator. Windows installers ship the bundled CEF files and skip the
   WebView2 installation step.

## Known limits of the alpha runtime

- Wayland runs through XWayland; text is softer on non-integer scale factors.
- `requestFullscreen()` fills the webview but does not fullscreen the native
  window.
- Some Chromium shortcuts (e.g. Ctrl+Shift+T) are swallowed before JavaScript.
- Stock CEF has no H.264/AAC; those shared videos need a codec-enabled Chromium
  build.
- Transparent windows are not supported.
- Idle CPU spin is a reported alpha bug.
- Bundles are ~200 MB larger.
- **Windows:** the Chromium process sandbox is off (Chromium M138+ only allows
  the sandbox broker from binaries built with Chromium's own toolchain). Windows
  builds need CMake and Ninja to compile CEF's C++ wrapper, and the first build
  downloads ~1 GB of CEF.
- **TLS pinning:** every certificate is refused (no click-through) except the
  pinned one; a new/re-trusted certificate or changed server address needs the
  app restart (handled automatically by `save_config`).

## Verification

- Rust unit tests pass (14 tests), including the SPKI hash
  (`cert_probe.rs`, checked against `openssl x509 -pubkey`), pin/navigation
  helpers and tray tests.
- `cargo build --release` builds the Linux app with CEF.
- The Linux app was launched against a live server with a saved pin: the
  window opened directly on `https://<host>:3443/login.html` (title
  `E2E Chat - Login`, service worker registered), so the SPKI allow-list and
  Chromium window work. `E2E_BOX_DEBUG_PORT` works on Linux too (set it to a
  port before launch to attach DevTools/CDP).
- Windows: built and bundled by the release workflow (CEF download, C++ wrapper
  compile, NSIS/MSI bundle). The Windows app was not launched locally.
- Not verified: a signed-in session, a two-party call/relay call and screen
  share inside the real Linux or Windows app window. The `.deb`/AppImage bundle
  was not built locally, and a new login is needed because the WebKitGTK cookie
  store is not carried over (`~/.cache/com.e2echat.app/cef` is a new Chromium
  profile; on Windows the profile is in the app cache directory).
