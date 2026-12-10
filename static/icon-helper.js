
// Helper for migrated display toggles: keep the u-cb458930 hidden-state class in
// sync with inline display values.
if (!window.setDisplay) {
    var _setDisplayWarned = new Set();
    function _setDisplayWarn(key, msg, extra) {
        if (_setDisplayWarned.has(key)) return;
        _setDisplayWarned.add(key);
        try { console.warn(msg, extra); } catch (_e) {}
    }
    window.setDisplay = function (el, value) {
        // Debugger: flag null/undefined or elements without a usable classList.
        if (el == null) {
            _setDisplayWarn('null', '[setDisplay] null/undefined element');
            return false;
        }
        if (typeof el !== 'object') {
            _setDisplayWarn('nonobj:' + typeof el, '[setDisplay] non-object element:', typeof el);
            return false;
        }
        if (typeof el.classList === 'undefined' || el.classList === null) {
            _setDisplayWarn('noclass:' + (el && (el.nodeName || el)), '[setDisplay] element has no classList:', el && (el.nodeName || el));
            // Still attempt the inline display write for elements without classList.
            try { el.style.display = value; } catch (_e) {}
            return false;
        }
        if (typeof el.classList.add !== 'function' || typeof el.classList.remove !== 'function') {
            _setDisplayWarn('incomplete:' + (el && (el.nodeName || el)), '[setDisplay] incomplete classList on element:', el && (el.nodeName || el));
            try { el.style.display = value; } catch (_e) {}
            return false;
        }
        try { el.style.display = value; } catch (_e) {}
        try {
            if (value === 'none') el.classList.add('u-cb458930');
            else el.classList.remove('u-cb458930');
        } catch (e) {
            _setDisplayWarn('opfail:' + (e && e.message), '[setDisplay] classList operation failed:', e && e.message ? e.message : e);
            return false;
        }
        return true;
    };
}
/* icon(name, size) — returns inline SVG referencing the inlined sprite.
   Usage: icon('camera') → <svg class="ui-icon" width="16" height="16"><use href="#icon-camera"/></svg>
   This lived as an inline <script> in index.html and admin.html; it is an
   external file so the server's Content-Security-Policy no longer needs
   'unsafe-inline' for scripts. */
function icon(name, size) {
    return '<svg class="ui-icon" width="' + (size || 16) + '" height="' + (size || 16) + '" aria-hidden="true"><use href="#icon-' + name + '"/></svg>';
}
