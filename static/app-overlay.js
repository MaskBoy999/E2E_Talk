/**
 * The page half of "clear all local data", shared by the app's pages.
 *
 * The app-only "Clear all app data" button no longer lives in the pages: the
 * shell owns it. After the saved server has been unreachable for 60 seconds,
 * the shell navigates the main window to `static/offline.html`, which draws the
 * button. A website never gets that page's button because it is gated on
 * `window.__TAURI__`.
 *
 * What remains here is the single wipe implementation used by the in-app
 * Settings → "Clear All Local Data" action (static/chat.js delegates to
 * `window.__appWipe.wipe()`). It clears the page-side storage: localStorage
 * (except the two session-duration preferences), sessionStorage, non-HttpOnly
 * cookies, IndexedDB and Cache Storage. The shell clears the WebView's own
 * storage and the saved server connection when the native wipe runs.
 */
(function () {
    'use strict';

    // The only two keys a wipe keeps: plain numbers set in Settings → Security.
    var KEEP_KEYS = { 'session_duration_seconds': 1, 'reauth_duration_seconds': 1 };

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

    window.__appWipe = {
        wipe: wipeLocalData,
        logout: serverLogout,
    };
})();
