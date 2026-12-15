/**
 * The offline recovery page, shown by the shell after the saved server has been
 * unreachable for 60 seconds (src-tauri/src/lib.rs, watch_host_reachability).
 *
 * The shell owns the 60-second rule and navigates the main window here; this
 * page draws the "Clear all app data" button from the start and has no timer.
 * It exists only inside the native shell: in an ordinary browser there is no
 * `window.__TAURI__` and the button is not shown.
 *
 * Pressing "Erase everything" asks the shell's box-shell plugin to wipe the
 * WebView's own storage (cookies, localStorage, IndexedDB, service workers on
 * Android; all window browsing data on desktop), then asks the shell to forget
 * the saved connection and show the setup screen.
 */
(function () {
    'use strict';

    var T = window.__TAURI__;
    var invoke = T && T.core && typeof T.core.invoke === 'function' ? T.core.invoke : null;
    var browserNote = document.getElementById('browser-note');
    var actions = document.getElementById('app-actions');
    var button = document.getElementById('app-wipe-button');
    var panel = document.getElementById('app-wipe-panel');
    var status = document.getElementById('app-wipe-status');
    var erase = document.getElementById('app-wipe-erase');
    var cancel = document.getElementById('app-wipe-cancel');
    var reconnect = document.getElementById('reconnect-button');
    var addressEl = document.getElementById('offline-address');

    if (!invoke) {
        // A plain browser: the website serves this file too, and the wipe
        // control must not exist there — remove it from the page entirely.
        try { actions.remove(); panel.remove(); } catch (_) {}
        if (browserNote) browserNote.hidden = false;
        return;
    }

    actions.hidden = false;

    function savedUrl() {
        return invoke('get_config').then(function (cfg) {
            return (cfg && cfg.server_url) || '';
        }).catch(function () { return ''; });
    }

    savedUrl().then(function (url) {
        if (url && addressEl) addressEl.textContent = url;
    });

    var armed = false;
    var armTimer = null;

    function disarm() {
        armed = false;
        if (armTimer) { clearTimeout(armTimer); armTimer = null; }
        erase.textContent = 'Erase everything';
    }

    function closePanel() {
        panel.hidden = true;
        disarm();
    }

    button.addEventListener('click', function () {
        panel.hidden = false;
        status.textContent = '';
        status.style.color = '#949ba4';
        erase.disabled = false;
        disarm();
    });

    cancel.addEventListener('click', function () {
        closePanel();
    });

    reconnect.addEventListener('click', function () {
        reconnect.disabled = true;
        reconnect.textContent = 'Opening…';
        savedUrl().then(function (url) {
            if (!url) {
                reconnect.disabled = false;
                reconnect.textContent = 'Try again';
                return;
            }
            window.location.href = url;
        });
    });

    erase.addEventListener('click', function () {
        if (!armed) {
            armed = true;
            erase.textContent = 'Really erase everything?';
            status.style.color = '#ed4245';
            status.textContent = 'Press again to erase. Everything local is deleted and you sign in from scratch.';
            armTimer = setTimeout(disarm, 12000);
            return;
        }
        disarm();
        erase.disabled = true;
        erase.textContent = 'Erasing…';
        status.style.color = '#949ba4';
        status.textContent = 'Erasing everything on this device…';
        // The plugin command clears the WebView's own storage on both
        // platforms. reset_connection then drops the saved address and pinned
        // certificate and puts the setup screen back in this window.
        Promise.resolve(invoke('plugin:box-shell|wipeAllBrowsingData'))
            .catch(function () {})
            .then(function () { return invoke('reset_connection'); })
            .catch(function (e) {
                status.style.color = '#ed4245';
                status.textContent = 'Could not erase everything: ' + (e && e.message ? e.message : e);
                erase.disabled = false;
            });
    });
})();
