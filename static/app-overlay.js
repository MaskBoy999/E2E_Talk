/**
 * The always-on "clear all app data" overlay.
 *
 * A single floating button that is present on every page of the **native shell**
 * (desktop app / Android app) — the chat, the login screen and the box's address
 * screen — whether or not a connection exists, and which erases **everything
 * local** and then makes the user enter the server address again. It exists so
 * there is one deliberate control that takes the device back to a clean slate
 * without navigating a settings tree.
 *
 * It is deliberately NOT drawn in an ordinary browser: the page cannot tell the
 * two apart by itself, so `boot()` gates on `window.__TAURI__`. Showing the same
 * button on the website was the tell that it was page chrome rather than part of
 * the app, and it also vanished under the vault lock screen. In a browser the
 * in-app Settings route (Clear All Local Data & Sign Out) and the panic chord do
 * the same job.
 *
 * What it erases, and why each one is here:
 *
 *   - localStorage     — token, keys, every setting, the appearance backup draft,
 *                        the icon-pack drafts, the local search index
 *   - sessionStorage   — per-tab state (including this overlay's own hidden flag)
 *   - cookies          — anything non-HttpOnly; the session cookie is cleared
 *                        server-side by the logout call the page makes first
 *   - IndexedDB        — the notification sounds, the ringtone, the animated
 *                        wallpaper, the offline message queue
 *   - Cache Storage    — the service worker's caches
 *   - in-memory state  — the page is navigated away (or reloaded) at the end, so
 *                        decrypted messages and the live socket die with it
 *   - the box's saved connection — server address and pinned certificate, through
 *                        the shell (see `CLEAR_CONNECTION_EVENT` in
 *                        src-tauri/src/lib.rs). This is the part a page cannot
 *                        do, and without it the next launch would open the app
 *                        window straight back at the old host.
 *
 * Two of those have a policy, and both are inherited from chat.js rather than
 * invented here:
 *
 *   - the **session-duration preference** survives (a plain number, no keys, no
 *     identity data — re-typing it after every wipe is pure friction), and
 *   - the native vault/session ticket dies with the storage it lives in.
 *
 * On **desktop** the button itself is no longer drawn here at all: the shell
 * owns a separate, tiny, always-on-top window (`static/box-wipe.html`) that it
 * creates at launch and never navigates, so the control survives the states
 * this file cannot reach — the WebView's own error page, a blank/grey boot,
 * anything where no script of ours runs. The shell sets
 * `__E2E_NATIVE_WIPE_OVERLAY__` in those windows before any page script runs,
 * and this file then keeps its other jobs: the liveness beacon below,
 * `window.__appWipe`, and the `box:wipe-requested` handler that runs the page
 * half of a wipe. Android has no second window to put the button in, so there
 * the page still draws it.
 *
 * Hiding the button: pressing it opens a small panel, and "Hide" drops the
 * button for the rest of this *run of the app*. The flag rides in `window.name`,
 * which is the one piece of state that does exactly that: the browser keeps it
 * for the lifetime of the window (so in-app navigation and reloads keep the
 * button hidden, including the box's cross-origin hop between its local address
 * page and the server's page) and drops it when the window — i.e. the app — goes
 * away. Nothing is written to **localStorage** on purpose: a flag that survives a
 * restart would be a flag the user could not get rid of, the exact opposite of a
 * button that is always there when you need it. Backgrounding the app cannot
 * lose it either — nothing here is on a timer, and no `pagehide`/
 * `visibilitychange` handler touches it.
 *
 * sessionStorage carries it too, as a same-origin belt-and-braces, but it is
 * deliberately **not** the carrier that matters: the app's own login-page wipe
 * clears sessionStorage (auth.js, "wipes ALL leftover keys"), so a flag living
 * only there would die the moment the user landed on the login screen — the one
 * screen where "it stays hidden" matters most, because the wipe they just ran
 * sends them there.
 */
(function () {
    'use strict';

    // The button is no longer always-on: it appears only while the device is
    // offline or the saved host is unreachable, and disappears again once the
    // connection comes back. There is nothing to "hide" for a whole run.
    var _hostReachable = true;
    var _offlineSince = null;
    // On the box's address screen (a local page) there is no same-origin host
    // to probe, so probe the saved address instead of '/'. Filled in lazily.
    var _hostUrl = null;
    var _probeInterval = null;

    function hasSavedHost() {
        // A page served by the remote server always has a host (its own origin),
        // so the button may appear there. A bundled page (tauri.localhost) only
        // has a host when one is saved or typed into the address field.
        try {
            var href = String(window.location.href || '');
            if (href.indexOf('tauri.localhost') === -1 && href.indexOf('tauri://') === -1) {
                return true;
            }
        } catch (_) {}
        try {
            var input = document.getElementById('server-url');
            if (input && input.value && input.value.trim()) return true;
        } catch (_) {}
        if (_hostUrl) return true;
        return false;
    }

    function isOfflineNow() {
        // No saved host means nothing to recover: the button is only for a
        // saved connection that has gone unreachable, so do not show it on a
        // setup screen with no address entered.
        if (!hasSavedHost()) { _offlineSince = null; return false; }
        var offline = false;
        try { if (!navigator.onLine) offline = true; } catch (_) {}
        if (!_hostReachable) offline = true;
        if (offline) {
            if (_offlineSince === null) _offlineSince = Date.now();
            if (Date.now() - _offlineSince < 60000) return false;
            return true;
        }
        _offlineSince = null;
        return false;
    }

    function normalizeHostUrl(raw) {
        var input = (raw || '').trim();
        if (!input) return null;
        var v = /^https?:\/\//i.test(input) ? input : 'https://' + input;
        try {
            var u = new URL(v);
            if (!/:[0-9]+(\/|$|\?|#)/.test(input)) u.port = '3443';
            return u.origin;
        } catch (_) {
            return v;
        }
    }

    function loadHostUrl() {
        var t = tauri();
        if (!t || !t.core || typeof t.core.invoke !== 'function') return;
        try {
            var p = t.core.invoke('get_config');
            if (p && typeof p.then === 'function') {
                p.then(function (cfg) {
                    if (cfg && cfg.server_url) _hostUrl = cfg.server_url;
                    // Start the 60-second offline timer from when the host was
                    // first found unreachable this run, not from when this page
                    // happened to load (which may be 30+ s later on Android).
                    try {
                        if (cfg && cfg.host_unreachable_since_ms) {
                            var ts = Number(cfg.host_unreachable_since_ms);
                            if (isFinite(ts) && ts > 0) {
                                if (ts > Date.now()) ts = Date.now();
                                _offlineSince = ts;
                            }
                        }
                    } catch (_) {}
                    // Re-probe once the saved host is known: on a bundled page
                    // (e.g. the Android setup screen) '/' is the page itself and
                    // always answers, so without this the offline button would
                    // never appear when the saved host is unreachable.
                    try { ensureButton(); } catch (_) {}
                    try { probeReachability(); } catch (_) {}
                    try {
                        if (!_probeInterval) {
                            _probeInterval = setInterval(probeReachability, 15000);
                        }
                    } catch (_) {}
                }).catch(function () {
                    try { probeReachability(); } catch (_) {}
                });
            }
        } catch (_) {}
    }

    function probeTarget() {
        try {
            var input = document.getElementById('server-url');
            if (input && input.value && input.value.trim()) {
                var n = normalizeHostUrl(input.value);
                if (n) return n;
            }
        } catch (_) {}
        if (_hostUrl) return _hostUrl;
        return '/';
    }

    function probeReachability() {
        if (typeof navigator === 'undefined') return;
        if (!navigator.onLine) { _hostReachable = false; updateOfflineButton(); return; }
        var target = probeTarget();
        var sameOrigin = (target === '/' || (function () {
            try { return new URL(target, window.location.href).origin === window.location.origin; } catch (_) { return false; }
        })());
        var ctrl = null;
        try { ctrl = new AbortController(); } catch (_) { ctrl = null; }
        var timer = setTimeout(function () { try { if (ctrl) ctrl.abort(); } catch (_) {} }, 4000);
        var opts = { method: 'HEAD', cache: 'no-store', mode: sameOrigin ? 'same-origin' : 'no-cors' };
        if (!sameOrigin) opts.credentials = 'omit';
        else opts.credentials = 'same-origin';
        if (ctrl) opts.signal = ctrl.signal;
        fetch(target, opts).then(function () { _hostReachable = true; }).catch(function () { _hostReachable = false; }).finally(function () { clearTimeout(timer); updateOfflineButton(); });
    }

    function updateOfflineButton() {
        try { ensureButton(); } catch (_) {}
        // If we came back online, drop the page-drawn button.
        if (!isOfflineNow() && _button && _button.parentNode) {
            _button.parentNode.removeChild(_button);
            _button = null;
        }
    }
    // The only two keys a wipe keeps. Both are plain numbers set in
    // Settings → Security, and both are worthless to an attacker.
    var KEEP_KEYS = { 'session_duration_seconds': 1, 'reauth_duration_seconds': 1 };

    var _panel = null;
    var _button = null;

    // ── the hidden flag ──────────────────────────────────────────────────

    /**
     * Whether the user hid the button during *this* run of the app.
     *
     * `kind` exists so the tests (and the panel's own messaging) can be honest
     * about where the answer came from: 'session' is the normal path, 'name' is
     * the cross-origin hop, and 'none' means "show it".
     */
    function hiddenState() { return 'none'; }
    function setHidden(hidden) {}

    // ── the wipe ─────────────────────────────────────────────────────────

    /** Everything local, synchronously where it can be, awaited where it cannot. */
    function wipeLocalData() {
        // localStorage: iterate-and-skip, never `clear()` — the same shape the
        // login-page wipe uses, so a full quota cannot make the wipe throw
        // halfway through.
        var keys = [];
        for (var i = 0; i < localStorage.length; i++) {
            var k = localStorage.key(i);
            if (k) keys.push(k);
        }
        for (var j = 0; j < keys.length; j++) {
            if (KEEP_KEYS[keys[j]]) continue;
            try { Storage.prototype.removeItem.call(localStorage, keys[j]); } catch (_) {}
        }
        try { sessionStorage.clear(); } catch (_) {}
        try {
            document.cookie.split(';').forEach(function (c) {
                document.cookie = c.replace(/^ +/, '').replace(/=.*/, '=;expires=Thu, 01 Jan 1970 00:00:00 GMT;path=/');
            });
        } catch (_) {}

        var done = [];

        // Every IndexedDB database, by name where the browser can list them and
        // by name explicitly where it cannot (older WebKitGTK has no
        // `indexedDB.databases()`), so the audio, the wallpaper and the offline
        // queue all go.
        var known = ['e2e_notif_sound', 'e2e_app_bg', 'e2e-chat-queue'];
        try {
            if (typeof indexedDB.databases === 'function') {
                done.push(indexedDB.databases().then(function (dbs) {
                    (dbs || []).forEach(function (db) {
                        if (db && db.name && known.indexOf(db.name) === -1) known.push(db.name);
                    });
                }, function () {}));
            }
        } catch (_) {}
        known.forEach(function (name) {
            done.push(new Promise(function (resolve) {
                var req;
                try { req = indexedDB.deleteDatabase(name); } catch (_) { return resolve(); }
                // A database another tab still holds open never fires anything, so
                // this must not be able to hang the wipe.
                var timer = setTimeout(resolve, 1500);
                req.onsuccess = req.onerror = req.onblocked = function () {
                    clearTimeout(timer);
                    resolve();
                };
            }));
        });

        try {
            if (window.caches && caches.keys) {
                done.push(caches.keys().then(function (names) {
                    return Promise.all(names.map(function (n) {
                        return caches.delete(n).catch(function () {});
                    }));
                }, function () {}));
            }
        } catch (_) {}

        return Promise.all(done).catch(function () {});
    }

    /** Tell the server to drop this session, while the token still exists. */
    function serverLogout() {
        try {
            var t = localStorage.getItem('token');
            if (!t) return Promise.resolve();
            return fetch('/api/logout', {
                method: 'POST',
                headers: { 'Authorization': 'Bearer ' + t },
            }).catch(function () {});
        } catch (_) {
            return Promise.resolve();
        }
    }

    // ── the shell ────────────────────────────────────────────────────────

    function tauri() {
        try { return window.__TAURI__ || null; } catch (_) { return null; }
    }

    /**
     * Ask the box to forget the saved connection (address + pinned certificate)
     * and put the address screen back in front of the user.
     *
     * The event channel, not `invoke`: the app page is served by the *server*,
     * and Tauri refuses app commands from a remote origin whose capability does
     * not list them (`get_config`/`show_setup` are exactly such commands). The
     * `core:event:default` permission *is* granted to that origin, which is why
     * every other native request in this app (change server, toasts, tray state,
     * the mini window) travels the same way.
     *
     * Returns whether the shell was asked at all; a browser has no connection to
     * forget — its "connection" is the page it was already on.
     */
    function clearNativeConnection() {
        var t = tauri();
        if (!t) return false;
        try {
            if (t.event && t.event.emit) {
                t.event.emit('box:clear-connection');
                return true;
            }
            if (t.core && t.core.invoke) {
                t.core.invoke('reset_connection').catch(function () {});
                return true;
            }
        } catch (_) {}
        return false;
    }

    // ── the overlay itself ───────────────────────────────────────────────

    function el(tag, css, html) {
        var e = document.createElement(tag);
        if (css) e.style.cssText = css;
        if (html != null) e.innerHTML = html;
        return e;
    }

    var BTN = 'font:inherit;font-size:13px;font-weight:600;padding:9px 14px;border-radius:8px;' +
        'cursor:pointer;border:1px solid #3f4147;background:#2b2d31;color:#dbdee1;';

    function buildButton() {
        // The corner is offset by the device's safe area so the button is not
        // under a phone's home indicator or a rounded corner, and the z-index is
        // deliberately enormous: the app draws the boot spinner (#loading-overlay,
        // 99999) and the key-vault lock screen (.vault-lock-overlay, 100000) over
        // *everything else*, and both used to bury this button — which is exactly
        // when a user most needs a way out. See ensureButton() for the other half
        // of "always there": surviving a DOM swap.
        _button = el('button',
            'position:fixed;left:calc(14px + env(safe-area-inset-left,0px));bottom:calc(14px + env(safe-area-inset-bottom,0px));'
            + 'z-index:2147483000;width:42px;height:42px;border-radius:50%;' +
            'border:1px solid #3f4147;background:rgba(43,45,49,0.92);color:#dbdee1;cursor:pointer;' +
            'display:flex;align-items:center;justify-content:center;padding:0;opacity:.72;' +
            'transition:opacity .15s,transform .15s;box-shadow:0 6px 18px rgba(0,0,0,0.45);' +
            '-webkit-app-region:no-drag;');
        _button.id = 'app-wipe-button';
        _button.type = 'button';
        _button.title = 'Clear all app data (and hide this button)';
        _button.setAttribute('aria-label', 'Clear all app data');
        // A shield-with-slash: "wipe", not "delete a message".
        _button.innerHTML = '<svg class="ui-icon" width="19" height="19" viewBox="0 0 24 24" fill="none" ' +
            'stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            '<path d="M12 3l7 3v6c0 4-3 7.4-7 9-4-1.6-7-5-7-9V6l7-3z"/><line x1="4" y1="20" x2="20" y2="4"/></svg>';
        _button.addEventListener('mouseenter', function () { _button.style.opacity = '1'; });
        _button.addEventListener('mouseleave', function () { _button.style.opacity = '.72'; });
        _button.addEventListener('click', openPanel);
        document.body.appendChild(_button);
    }

    function closePanel() {
        if (_panel && _panel.parentNode) _panel.parentNode.removeChild(_panel);
        _panel = null;
    }

    function openPanel() {
        closePanel();
        var root = el('div',
            'position:fixed;inset:0;z-index:2147483001;background:rgba(0,0,0,0.45);display:flex;' +
            'align-items:flex-end;justify-content:flex-start;padding:14px;');
        var panel = el('div',
            'max-width:380px;background:#1e1f22;border:1px solid #3f4147;border-radius:12px;' +
            'padding:16px 16px 14px;color:#dbdee1;box-shadow:0 18px 50px rgba(0,0,0,0.55);' +
            'font-family:system-ui,-apple-system,"Segoe UI",sans-serif;font-size:13px;line-height:1.5;');
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-label', 'Clear all app data');
        panel.setAttribute('data-app-wipe-panel', '');
        panel.innerHTML =
            '<div class="u-0df13a66" >Clear all app data</div>' +
            '<div class="u-4633c681" >Erases every login, key, setting and cached file ' +
            'stored on this device, and forgets the saved server connection — you will have to enter the ' +
            'address again. Messages stay on the server; they are not deleted. This cannot be undone.</div>' +
            '<div class="u-28ee9863" data-app-wipe-status ></div>' +
            '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
            '<button type="button" data-app-wipe-erase style="' + BTN +
            'border-color:#ed4245;background:rgba(237,66,69,0.12);color:#ed4245">Erase everything</button>' +

            '<button type="button" data-app-wipe-cancel style="' + BTN + '">Cancel</button>' +
            '</div>';
        root.appendChild(panel);
        root.setAttribute('data-app-wipe-overlay', '');
        // Clicking the backdrop is the same as Cancel.
        root.addEventListener('click', function (e) { if (e.target === root) closePanel(); });
        document.addEventListener('keydown', function esc(e) {
            if (e.key === 'Escape') { closePanel(); document.removeEventListener('keydown', esc); }
        });
        document.body.appendChild(root);
        _panel = root;

        var status = panel.querySelector('[data-app-wipe-status]');
        var erase = panel.querySelector('[data-app-wipe-erase]');
        var armed = false;

        panel.querySelector('[data-app-wipe-cancel]').addEventListener('click', function () {
            closePanel();
        });


        // Two presses, never one: this is irreversible and the button lives in a
        // corner where a mis-click is easy. The first press arms it, and the
        // arming expires so a random click tomorrow cannot finish the job.
        erase.addEventListener('click', function () {
            if (!armed) {
                armed = true;
                erase.textContent = 'Really erase everything?';
                status.classList.remove('u-66b6af1c', 'u-1871df3f'), status.classList.add('u-66b6af1c');
                status.textContent = 'Press again to erase. Everything local is deleted and you sign in from scratch.';
                setTimeout(function () {
                    if (!armed) return;
                    armed = false;
                    erase.textContent = 'Erase everything';
                    status.classList.remove('u-66b6af1c', 'u-1871df3f'), status.classList.add('u-1871df3f');
                    status.textContent = '';
                }, 12000);
                return;
            }
            armed = false;
            erase.disabled = true;
            erase.textContent = 'Erasing…';
            status.classList.remove('u-66b6af1c', 'u-1871df3f'), status.classList.add('u-1871df3f');
            status.textContent = 'Signing out…';

            // 1. drop the socket/call first, so nothing new arrives mid-wipe. The
            //    page is navigated away at the end regardless, but a live call
            //    should not keep talking to the server while it is being erased.
            try { if (window.VoiceManager && VoiceManager.leaveVoiceChannel) VoiceManager.leaveVoiceChannel(); } catch (_) {}
            try {
                var w = window.ws;
                if (w && w.close) w.close();
            } catch (_) {}

            // 2. server-side logout while the token still exists, 3. the local wipe.
            serverLogout().then(wipeLocalData).then(function () {
                status.textContent = 'Erasing…';
                // 4. the connection itself. On the box the shell takes the window
                //    back to the address screen; a browser just goes to login.
                var asked = clearNativeConnection();
                if (!asked) {
                    try { window.location.href = '/login.html?wiped=1'; } catch (_) {}
                    return;
                }
                // The shell closes or re-points this window; if it somehow does
                // not, land on the address screen anyway.
                setTimeout(function () {
                    try { window.location.href = '/login.html?wiped=1'; } catch (_) {}
                }, 2500);
            });
        });
    }

    /**
     * Put the button on the page, and keep it there.
     *
     * The vault lock screen, the boot spinner, error paths and general re-renders
     * all rewrite parts of the document, so a single append at boot is not enough:
     * a MutationObserver re-appends the button the instant anything detaches it,
     * as long as the user has not hidden it. This is what makes "always there in
     * the app" true in every state, not just the happy one.
     */
    function ensureButton() {
        // App-only, twice over: the shell's own window draws it on desktop, and
        // outside the shell there is no connection to forget and no native
        // storage to clear, so a plain browser must never get this control.
        // `boot()` already returns early in a browser; this is the gate on the
        // drawing function itself, so no future caller can re-introduce it.
        if (!tauri()) return;
        if (nativeOverlayOwnsButton()) return; // desktop: Rust shows/hides the native window
        if (!document.body) return;
        if (!isOfflineNow()) return;
        if (_button && _button.isConnected) return;
        buildButton();
    }

    /** Whether the shell draws the button in its own always-on overlay window. */
    function nativeOverlayOwnsButton() {
        try { return !!window.__E2E_NATIVE_WIPE_OVERLAY__; } catch (_) { return false; }
    }

    /**
     * The shell's half of the wipe, asked over `box:wipe-requested`
     * (src-tauri/src/lib.rs): sign out server-side while the token still
     * exists, then drop everything JS can reach. The shell runs its own half
     * regardless — that is why the button lives there now — so this only ever
     * runs against a live page, and a page that is not running simply never
     * answers.
     */
    function listenForShellWipe() {
        var t = tauri();
        if (!t || !t.event || typeof t.event.listen !== 'function') return;
        try {
            var p = t.event.listen('box:wipe-requested', function () {
                try { if (window.VoiceManager && VoiceManager.leaveVoiceChannel) VoiceManager.leaveVoiceChannel(); } catch (_) {}
                try { var w = window.ws; if (w && w.close) w.close(); } catch (_) {}
                serverLogout().then(wipeLocalData);
            });
            if (p && typeof p.catch === 'function') p.catch(function () {});
        } catch (_) {}
    }

    function boot() {
        // Native shell ONLY. The page is the same whether it is opened in the
        // app or in an ordinary browser, so a floating button drawn by the page
        // shows up in the browser too — which is exactly the giveaway that the
        // control is website chrome rather than the app. `window.__TAURI__` is
        // present only inside the desktop/Android shell, so gating on it keeps
        // the wipe control in the app and out of the browser entirely. In a
        // browser the same job is still covered by Settings → Clear All Local
        // Data and the Alt+Shift+W panic chord.
        if (!tauri()) return;
        // The mini call-controls window is a 320x170 strip of buttons with no
        // chat, no storage of its own and no business offering a wipe.
        try {
            if (/[?&]mini=1\b/.test(window.location.search)) return;
        } catch (_) {}
        // Run the shell's half of a wipe when it asks (see listenForShellWipe),
        // on every platform: on a phone the page still owns the button, and on
        // desktop a live page is still the thing that can sign out server-side.
        listenForShellWipe();
        try { loadHostUrl(); } catch (_) {}
        ensureButton();
        // Offline tracking: only draw the wipe button while the device is
        // offline or the saved host is unreachable. Probing starts in
        // loadHostUrl() once the saved host is known, so a bundled page's
        // own '/' cannot masquerade as a reachable saved host.
        try { window.addEventListener('online', updateOfflineButton); } catch (_) {}
        try { window.addEventListener('offline', updateOfflineButton); } catch (_) {}
        // Make sure the button appears once the 60-second offline window has
        // elapsed, even if no probe or visibility event fires to trigger it.
        try { setInterval(function () { try { ensureButton(); } catch (_) {} }, 5000); } catch (_) {}
        // Re-assert when the top-level DOM changes, but never after the user hid
        // it (ensureButton() checks that itself). Two shallow observers: the
        // button lives directly under <body>, so a body-level childList watch
        // catches it being removed, and a document-level one catches <body>
        // itself being swapped. `subtree` is deliberately off — the chat adds
        // thousands of nodes a minute and re-checking on each would be a
        // self-inflicted performance problem (see the perf pass).
        try {
            var mo = new MutationObserver(function () { ensureButton(); });
            mo.observe(document.documentElement, { childList: true });
            mo.observe(document.body, { childList: true });
        } catch (_) {}
        // And after the page becomes visible again (e.g. an Android activity
        // resume re-decorates the document).
        document.addEventListener('visibilitychange', ensureButton);
        window.addEventListener('pageshow', ensureButton);

        // Tell the shell this page is alive (see PAGE_ALIVE_EVENT in
        // src-tauri/src/lib.rs). The one state the shell cannot see from Rust on
        // its own is a window showing the WebView's *own* error page: that page
        // is not HTML the app served, it runs no script, so this file never
        // boots there and the wipe button is missing exactly when the saved
        // server has died for good. Silence from here is what makes the shell put
        // the address screen back — a local page, which therefore does have the
        // button. A hidden page says so instead, because a minimized desktop
        // window and a backgrounded Android activity stop their timers for
        // perfectly good reasons and must not be mistaken for a crash.
        (function heartbeat() {
            function visible() {
                try { return document.visibilityState !== 'hidden'; } catch (_) { return true; }
            }
            function tell(name) {
                var t = tauri();
                try { if (t && t.event && t.event.emit) t.event.emit(name); } catch (_) {}
            }
            function beat() {
                if (!visible()) return; // the listener below already said `hidden`
                tell('box:page-alive');
            }
            beat();
            setInterval(beat, 5000);
            document.addEventListener('visibilitychange', function () {
                if (visible()) beat();
                else tell('box:page-hidden');
            });
        })();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }

    window.__appWipe = {
        wipe: wipeLocalData,
        logout: serverLogout,
        clearConnection: clearNativeConnection,
        hidden: function () { return hiddenState(); },
        setHidden: setHidden,
        button: function () { return _button; },
    };
})();
