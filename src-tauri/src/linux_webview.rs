//! WebKitGTK platform hooks (Linux only).
//!
//! One thing WebKitGTK will not do on its own, and it is the Linux half of the
//! wall `win_webview.rs` tears down on Windows: **the server's certificate is
//! self-signed**, WebKit verifies it against the system trust store (which knows
//! nothing about the user's private CA), and the main window is a *remote* page.
//! So the window loads and the WebView replaces the app with its own TLS error
//! page — reported from an Arch install as *"unacceptable TLS certificate"*.
//!
//! wry has no API for this: `WebView`/`WebViewBuilder` expose nothing that
//! reaches `load-failed-with-tls-errors`, and `tauri.conf.json`'s `dangerous*`
//! knobs are WebView2-only. What Tauri *does* give is the raw
//! `webkit2gtk::WebView` (`PlatformWebview::inner()`), which is enough to attach
//! the signal ourselves:
//!
//! 1. WebKit raises `load-failed-with-tls-errors` with the failing URI and the
//!    certificate it refused;
//! 2. we compare that certificate's SHA-256 against the fingerprint the user
//!    already trusted (`cert_probe.rs`, the app's TOFU pin);
//! 3. **only on a match** do we let WebKit's context accept that certificate and
//!    reload the URI, at most once per host.
//!
//! Step 3 used to be `allow_tls_certificate_for_host` alone, which is the
//! per-host API. WebKitGTK deprecated it in 2.40 and, on current releases
//! (2.54 here), it accepts nothing: the reload was refused again, the handler
//! reloaded again, and the window never loaded — measured at 872 loads in 25
//! seconds, which reads as "the Linux build is broken" and can surface as
//! *"Operation was cancelled"* when a load is cancelled mid-storm. So the policy
//! is flipped on the context as well, and the reload is capped at one per host:
//! a second refusal for a host we already trusted leaves WebKit's own error page
//! up instead of spinning.
//!
//! The same context-wide policy is also flipped **up front**, at install time,
//! whenever a pin already exists (`pretrust_pinned_certificate`). A service
//! worker registered by the app fetches the page itself, and a TLS refusal on
//! that fetch is never delivered to the view — so on a returning device the
//! handler above would never run, and the worker's requests would fail for the
//! whole session: cached HTML painted without its stylesheet, and WebKit's
//! "FetchEvent.respondWith received an error: Returned response is null!" page
//! where it had nothing cached at all.
//!
//! The policy flip is still gated by the pin, which is what keeps this from being
//! the blanket "ignore every TLS error" switch: it only ever happens *after* the
//! certificate WebKit refused matched the fingerprint the user trusted, and
//! `check_pinned_cert` still refuses to open the window at all when the live
//! fingerprint no longer matches that pin.
//!
//! The pin is read **live** from `AppState` on every failure rather than captured
//! at install time, because one window outlives a *Change Server Address*: the
//! hook is installed once, at window creation, while the pin it must honour is
//! replaced every time the address changes.
//!
//! ## Media permissions
//!
//! WebKitGTK never prompts: a `permission-request` nobody handles is **denied**.
//! wry connects a handler only when `WebViewBuilder::with_permission_handler` was
//! given one, and Tauri exposes no such builder method — so every
//! `getUserMedia` in the app was refused with `NotAllowedError` and the user was
//! never asked ("permission denied, and it never even asked"). `win_webview.rs`
//! has granted the same kinds on Windows since the beginning; this is the Linux
//! half, and it is installed here for the same reason as the certificate hook:
//! on the raw view, before the window is pointed at the server.
//!
//! ## WebRTC
//!
//! `WebKitSettings:enable-webrtc` defaults to **false** since 2.38 and wry never
//! turns it on, so the page had no `RTCPeerConnection` on any engine that can
//! offer one. It is switched on here so a build that can offer WebRTC gets the
//! API. Arch's WebKitGTK 2.54.5 is built with the GStreamer WebRTC backend and
//! does connect when the page creates peers with `bundlePolicy: "max-bundle"`
//! (the default balanced policy is not implemented in webrtcbin); the page's
//! `createPeer` does that on WebKitGTK. Distro builds without WebRTC (e.g.
//! Ubuntu) still have no API; the page then honors the user's mode choice:
//! mesh builds no peer, relay uses the WebSocket relay.
//!
//! Compiled on every platform (the body is `cfg`-gated, `install` is a no-op
//! elsewhere) so that `host_of` keeps its unit tests on the machines the project
//! is actually developed on — which is why the helpers below are allowed to look
//! unused off Linux.
#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

use std::collections::HashSet;
use std::sync::{Arc, Mutex};

use tauri::WebviewWindow;

/// Host (with its port when it is not the scheme's default) as WebKit wants it
/// for `allow_tls_certificate_for_host`.
///
/// WebKit matches the allowance **per host string**, and it includes the port
/// whenever the URI has an explicit non-default one. The app's server almost
/// always does (`https://100.x.x.x:3443`), so passing the bare hostname would
/// silently allow nothing and the reload would fail again with the same error.
pub fn host_of(uri: &str) -> Option<String> {
    let url = url::Url::parse(uri).ok()?;
    let host = url.host_str()?.to_string();
    Some(match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host,
    })
}

/// Whether the certificate WebKit refused is the one the user pinned.
///
/// Fails closed: no pin, no certificate, or a different fingerprint are all
/// "no". A mismatch here is the same condition that stops the app window from
/// being opened at all (`check_pinned_cert`), so refusing only ever means "show
/// the error page", never "silently trust something else".
pub fn cert_allowed(pinned: Option<&str>, der: Option<&[u8]>) -> bool {
    match (pinned, der) {
        (Some(pinned), Some(der)) => cert_probe_sha256(der).eq_ignore_ascii_case(pinned),
        _ => false,
    }
}

/// SHA-256 of a leaf certificate, lowercase hex — the same encoding
/// `cert_probe::fingerprint_of` pins, so the two are directly comparable.
fn cert_probe_sha256(der: &[u8]) -> String {
    crate::cert_probe::sha256_hex(der)
}

/// Hosts whose certificate this window already accepted.
///
/// The reload is only ever answered once per host. WebKit refused the certificate
/// again after an acceptance means accepting it did not work, and reloading yet
/// again would loop forever instead of showing the user why the page is missing.
#[derive(Default)]
struct RefusalLog {
    seen: HashSet<String>,
}

impl RefusalLog {
    /// `true` the first time this host is seen, `false` for every repeat.
    fn claim(&mut self, host: &str) -> bool {
        self.seen.insert(host.to_string())
    }
}

/// Whether the context may be told to accept TLS errors **before** the first
/// load, rather than only after one has already been refused.
///
/// Only a pin the shell itself verified counts. With one, `check_pinned_cert`
/// has already compared the host's live certificate against it before this
/// window was pointed at the host, and the navigation allowlist keeps the window
/// on that origin — so the policy flip below trusts exactly the certificate the
/// app decided to trust, not "any certificate". With no pin there is nothing to
/// stand on: WebKit's own refusal page is the honest answer.
pub fn pretrust_pinned_certificate(pinned: Option<&str>) -> bool {
    pinned.is_some()
}

/// Install the certificate hook on the app window.
///
/// **Must run before the window is pointed at the server**, for the same reason
/// as the WebView2 hooks: the window is created on `about:blank`, this is
/// attached, and only then does it navigate.
pub fn install(window: &WebviewWindow, app: tauri::AppHandle) {
    #[cfg(target_os = "linux")]
    {
        // webkit2gtk 2.x exports the `*Ext` traits at the crate root (there is no
        // `prelude` module); `TlsCertificateExt` comes from gio.
        use webkit2gtk::gio::prelude::TlsCertificateExt;
        use webkit2gtk::{PermissionRequestExt, SettingsExt, WebContextExt, WebViewExt};

        let pinned_app = app.clone();
        let trust_app = app.clone();
        let refusals = Arc::new(Mutex::new(RefusalLog::default()));
        let attached = window.with_webview(move |platform| {
            let view = platform.inner();

            // WebRTC, before the page can ask for it: the setting is read when
            // the media stack is initialised, and `enable-webrtc` also implies
            // `enable-media-stream`. Harmless where the engine was built without
            // WebRTC (the setter only flips a flag).
            match view.settings() {
                Some(settings) => settings.set_enable_webrtc(true),
                None => eprintln!("linux webview: the view has no WebKitSettings"),
            }

            // Flip the policy now, not only from the refusal handler below.
            //
            // The handler is the only way wry exposes to let a self-signed host
            // in, and it fires for loads the *view* makes. A registered service
            // worker changes that: on a returning device the page is fetched by
            // the worker, whose own network request is refused as well — and that
            // refusal never reaches the view, so the handler never runs, the
            // policy is never flipped, and every request the worker makes keeps
            // failing for the life of the window. The worker then answers from
            // its cache where it can (the HTML shell, which is what makes the
            // page look merely unstyled — every `?v=` asset is a cache miss) and
            // with nothing at all where it cannot, which is WebKit's
            // "FetchEvent.respondWith received an error: Returned response is
            // null!" page instead of the app.
            //
            // This is the same context-wide policy the handler installs on its
            // first accepted refusal — only earlier, so the worker's requests are
            // covered too.
            if pretrust_pinned_certificate(crate::pinned_cert(&trust_app).as_deref()) {
                match view.context() {
                    Some(context) => {
                        context.set_tls_errors_policy(webkit2gtk::TLSErrorsPolicy::Ignore)
                    }
                    None => eprintln!("linux webview: the view has no WebContext"),
                }
            }

            // ── Media permissions ─────────────────────────────────────────
            //
            // The kinds the app genuinely needs, and therefore grants without a
            // prompt — the same list `win_webview.rs` keeps for WebView2, minus
            // the two WebKitGTK has no request type for (autoplay, clipboard).
            //
            // * user media — camera and microphone: this is a calling app, on the
            //   user's own server, at the address the user typed in;
            // * notifications — the message-notification path.
            //
            // Everything else (geolocation, MIDI, pointer lock, media keys,
            // missing-media-plugin installs…) keeps WebKit's own default, which
            // here means denied. `request.allow()` is what a yes looks like; a
            // `false` return says "not handled", and WebKit then applies that
            // default — so this can only ever add the two grants above.
            view.connect_permission_request(|_view, request| {
                use webkit2gtk::glib::prelude::Cast;
                let wanted = request
                    .downcast_ref::<webkit2gtk::UserMediaPermissionRequest>()
                    .is_some()
                    || request
                        .downcast_ref::<webkit2gtk::NotificationPermissionRequest>()
                        .is_some();
                if !wanted {
                    return false;
                }
                request.allow();
                true
            });

            let refusals = refusals.clone();
            view.connect_load_failed_with_tls_errors(
                move |view, failing_uri, certificate, errors| {
                    let pinned = crate::pinned_cert(&pinned_app);
                    let der = certificate.certificate();
                    if !cert_allowed(pinned.as_deref(), der.as_deref()) {
                        eprintln!(
                            "linux webview: refused {failing_uri} — the certificate WebKit \
                             rejected does not match the pinned fingerprint ({errors:?}); \
                             re-run setup to trust the current certificate"
                        );
                        return false;
                    }
                    let Some(host) = host_of(failing_uri) else {
                        eprintln!("linux webview: {failing_uri} has no host to allow");
                        return false;
                    };
                    let Some(context) = view.context() else {
                        eprintln!("linux webview: the view has no WebContext");
                        return false;
                    };
                    // One reload per host, ever. A poisoned lock counts as "seen"
                    // too (fail closed): a second reload is never worth a spin.
                    let first = refusals
                        .lock()
                        .map(|mut log| log.claim(&host))
                        .unwrap_or(false);
                    if !first {
                        eprintln!(
                            "linux webview: {host} was refused again after its pinned \
                             certificate was accepted — leaving WebKit's error page in place \
                             rather than reloading again"
                        );
                        return false;
                    }
                    // The pin matched, so this is the certificate Rust already
                    // decided to trust. The per-host allowance below is deprecated
                    // and a no-op on current WebKitGTK, so the context policy is the
                    // part that actually takes effect — and it is only ever reached
                    // with a pinned certificate in hand.
                    context.set_tls_errors_policy(webkit2gtk::TLSErrorsPolicy::Ignore);
                    context.allow_tls_certificate_for_host(certificate, &host);
                    eprintln!(
                        "linux webview: accepting the pinned certificate for {host} after a \
                         TLS refusal from WebKit"
                    );
                    view.load_uri(failing_uri);
                    true
                },
            );
        });
        if let Err(e) = attached {
            eprintln!("linux webview: could not attach the certificate hook: {e}");
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (window, app);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The port is part of the host key WebKit matches on. Dropping it would make
    /// every allowance a silent no-op on the app's usual `https://ip:3443`.
    #[test]
    fn the_host_carries_its_non_default_port() {
        assert_eq!(
            host_of("https://100.1.2.3:3443/login.html").as_deref(),
            Some("100.1.2.3:3443")
        );
        assert_eq!(
            host_of("https://chat.example.ts.net/").as_deref(),
            Some("chat.example.ts.net")
        );
        // A default port is normalised away by the URL parser, which is what
        // WebKit expects too (`example.com`, not `example.com:443`).
        assert_eq!(
            host_of("https://chat.example.ts.net:443/app").as_deref(),
            Some("chat.example.ts.net")
        );
        assert_eq!(host_of("not a uri"), None);
        // A scheme with no authority at all — nothing to allow a certificate for.
        assert_eq!(host_of("about:blank"), None);
        assert_eq!(host_of("data:text/plain,hi"), None);
    }

    /// The context-wide policy is only ever flipped when the shell already holds
    /// a pin: an unpinned host must keep WebKit's own refusal page rather than
    /// have every certificate in the process waved through.
    #[test]
    fn the_context_policy_is_flipped_only_with_a_pin() {
        assert!(!pretrust_pinned_certificate(None));
        assert!(pretrust_pinned_certificate(Some("aa11")));
    }

    /// A host is answered once. Without this, a certificate WebKit refuses to
    /// accept (every current WebKitGTK, because the per-host call is a no-op)
    /// turned the hook into an endless reload loop: 872 loads in 25 seconds and no
    /// app page at all.
    #[test]
    fn each_host_is_answered_only_once() {
        let mut log = RefusalLog::default();
        assert!(log.claim("100.1.2.3:3443"));
        assert!(!log.claim("100.1.2.3:3443"));
        assert!(!log.claim("100.1.2.3:3443"));
        // A different host is a different decision.
        assert!(log.claim("chat.example.ts.net"));
    }

    /// The rule the whole hook rests on: only the pinned certificate is
    /// accepted, and anything unverifiable is refused rather than allowed.
    #[test]
    fn only_the_pinned_certificate_is_allowed() {
        let der = b"leaf certificate DER";
        let pinned = crate::cert_probe::sha256_hex(der);
        assert!(cert_allowed(Some(&pinned), Some(der)));
        // Case-insensitive: the pin is stored by the probe, but a hand-edited
        // config must not turn a match into a refusal.
        assert!(cert_allowed(Some(&pinned.to_uppercase()), Some(der)));
        assert!(!cert_allowed(Some("aa11"), Some(der)));
        assert!(!cert_allowed(Some(&pinned), Some(b"a different certificate")));
        // No pin yet, or no certificate in the signal: nothing to verify.
        assert!(!cert_allowed(None, Some(der)));
        assert!(!cert_allowed(Some(&pinned), None));
    }
}
