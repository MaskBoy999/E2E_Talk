/**
 * Custom UI icons (F15, FEATURE_PLAN.md).
 *
 * Every icon in this app is a `<symbol id="icon-…">` in the sprite at the top of
 * index.html, drawn through the `icon(name)` helper (`<svg class="ui-icon">
 * <use href="#icon-copy"/></svg>`). There are no emoji stand-ins left — copy,
 * preview, download, pin, mic, the lot — so restyling the app means restyling
 * those symbols.
 *
 * This module lets one account replace them, in two server-side encrypted slots
 * (mirroring the custom-CSS slots, F14) that switch on demand:
 *
 *   - upload one SVG "icon pack" (any number of <symbol id="…"> / <g id="…">
 *     definitions) and every icon it names changes at once, or
 *   - click a single icon in the grid and upload one .svg/.png for just that
 *     one.
 *
 * Icons a pack does not define keep the built-in artwork, so a small pack that
 * tweaks three icons is a complete, valid slot.
 *
 * The map (icon name -> SVG markup) is encrypted with the account's identity key
 * before it is stored; the server only ever holds ciphertext and never sees the
 * artwork. Applying a pack mutates the sprite in place, so everything already on
 * screen — old and new messages alike — redraws with the pack.
 *
 * The slot lives on the server, so the Settings tab works in a plain browser
 * as well as in the desktop/mobile app.
 */
(function () {
    'use strict';

    // Largest ciphertext one slot may store, in the SAME units the server
    // receives (the encrypted string). The server's cap is the source of truth
    // (Runtime Limits → icon_slot_max_bytes, default MAX_ICON_SLOT_B64) and is
    // served through /api/client-config; this fallback only covers the window
    // before that response arrives. When the two drifted, the page's limit was
    // *larger* than the server's, so a pack could pass every check here and
    // still be rejected with a 413 nothing looked at — "the icon is there until
    // I switch slots, then it is gone".
    var DEFAULT_MAX_SLOT_CIPHERTEXT = 4 * 1024 * 1024;
    function maxSlotCiphertext() {
        var v = window._iconSlotMaxBytes;
        return (typeof v === 'number' && v > 0) ? v : DEFAULT_MAX_SLOT_CIPHERTEXT;
    }
    var DEFAULT_GRID_ICON = 'file';
    var SVG_NS = 'http://www.w3.org/2000/svg';

    var _slots = null;          // last /api/user-icons/slots response
    var _defaults = {};         // name -> { inner, viewBox } of the built-in symbol
    var _applied = {};          // name -> markup currently in the sprite
    var _draft = null;          // working map while a slot is being edited
    var _draftSlot = 0;
    var _container = null;

    // ── sprite access ────────────────────────────────────────────────────

    /** Every icon name the app knows, straight from the sprite (source of truth). */
    function iconNames() {
        var out = [];
        document.querySelectorAll('symbol[id^="icon-"]').forEach(function (s) {
            var n = s.id.slice(5);
            if (out.indexOf(n) === -1) out.push(n);
        });
        return out;
    }

    function symbolFor(name) {
        return document.getElementById('icon-' + name);
    }

    function rememberDefault(name) {
        var sym = symbolFor(name);
        if (!sym || _defaults[name]) return;
        _defaults[name] = { inner: sym.innerHTML, viewBox: sym.getAttribute('viewBox') };
    }

    /** Put the built-in artwork back for one icon (or all of them). */
    function restore(name) {
        var names = name ? [name] : Object.keys(_defaults);
        names.forEach(function (n) {
            var sym = symbolFor(n);
            var d = _defaults[n];
            if (!sym || !d) return;
            sym.innerHTML = d.inner;
            if (d.viewBox) sym.setAttribute('viewBox', d.viewBox);
            delete _applied[n];
        });
    }

    // ── sanitising ───────────────────────────────────────────────────────
    // A pack is markup chosen by the user that ends up inside the app's own DOM,
    // so it is filtered before it is stored or applied.
    //
    // This is an ALLOW-LIST, and that is the point. The blocklist it replaces
    // deleted <script>, on* handlers and javascript: — and a blocklist cannot be
    // finished. It missed a SMIL animation rewriting an icon's href to a remote
    // URL, it missed url(http://…) inside a style attribute, and every naming
    // trick (an uppercase letter, an entity, a namespace) is another hole to
    // notice later. Here the default is gone: an element or attribute that is
    // not named below is removed, along with its whole subtree, so a new SVG
    // feature cannot become a new hole by being new.
    //
    // Parsed as XML rather than HTML on purpose: the HTML parser lowercases
    // attribute names, and viewBox, gradientTransform and attributeName are
    // case-sensitive in SVG.
    var ALLOWED_ELEMENTS = {
        svg: 1, g: 1, defs: 1, symbol: 1, use: 1, path: 1, rect: 1, circle: 1,
        ellipse: 1, line: 1, polyline: 1, polygon: 1, image: 1, title: 1,
        desc: 1, text: 1, tspan: 1, lineargradient: 1, radialgradient: 1,
        stop: 1, pattern: 1, clippath: 1, mask: 1, marker: 1, mpath: 1,
        animate: 1, animatetransform: 1, animatemotion: 1, set: 1,
    };

    // Geometry, paint and layout. href/xlink:href is the one attribute that can
    // reach outside the app, so its VALUE is decided separately in
    // attributeAllowed() — but it still has to be listed here, or the name check
    // removes it before the value is ever looked at (which is how a picture icon
    // and every `use href="#gradient"` came out empty).
    var ALLOWED_ATTRS = {
        id: 1, class: 1, style: 1, transform: 1, d: 1, points: 1, path: 1,
        href: 1, 'xlink:href': 1,
        x: 1, y: 1, x1: 1, y1: 1, x2: 1, y2: 1, cx: 1, cy: 1, r: 1, rx: 1,
        ry: 1, width: 1, height: 1, dx: 1, dy: 1, rotate: 1, offset: 1,
        viewbox: 1, preserveaspectratio: 1, overflow: 1, version: 1,
        fill: 1, 'fill-opacity': 1, 'fill-rule': 1, stroke: 1,
        'stroke-width': 1, 'stroke-opacity': 1, 'stroke-linecap': 1,
        'stroke-linejoin': 1, 'stroke-miterlimit': 1, 'stroke-dasharray': 1,
        'stroke-dashoffset': 1, opacity: 1, color: 1, display: 1,
        visibility: 1, 'clip-path': 1, 'clip-rule': 1,
        'stop-color': 1, 'stop-opacity': 1, gradientunits: 1,
        gradienttransform: 1, spreadmethod: 1, patternunits: 1,
        patterncontentunits: 1, patterntransform: 1, clippathunits: 1,
        maskunits: 1, maskcontentunits: 1, markerwidth: 1, markerheight: 1,
        markerunits: 1, orient: 1, refx: 1, refy: 1, startoffset: 1,
        'text-anchor': 1, 'font-family': 1, 'font-size': 1,
        'font-weight': 1, 'font-style': 1, 'letter-spacing': 1,
        'dominant-baseline': 1,
        // SMIL, which the built-in #icon-live pulse uses.
        attributename: 1, attributetype: 1, values: 1, from: 1, to: 1, by: 1,
        dur: 1, begin: 1, end: 1, repeatcount: 1, repeatdur: 1, restart: 1,
        calcmode: 1, keytimes: 1, keysplines: 1, keypoints: 1, additive: 1,
        accumulate: 1, min: 1, max: 1, origin: 1,
    };

    // What an animation is allowed to move. Without this, <animate
    // attributeName="href" values="//evil.example/x.png"/> changes where an icon
    // points — a request the app would make on the user's behalf.
    var ANIMATABLE = {
        x: 1, y: 1, cx: 1, cy: 1, r: 1, rx: 1, ry: 1, width: 1, height: 1,
        d: 1, points: 1, offset: 1, transform: 1, fill: 1, stroke: 1,
        opacity: 1, 'fill-opacity': 1, 'stroke-opacity': 1, 'stroke-width': 1,
        'stroke-dashoffset': 1, 'stroke-dasharray': 1, 'stop-color': 1,
        'stop-opacity': 1, 'font-size': 1, 'letter-spacing': 1,
    };

    // A style attribute may only paint. Everything else CSS can do inside an
    // icon — position, background-image, filter, animation — either fetches
    // something or paints over the app, so it is not on this list.
    var ALLOWED_STYLE = {
        fill: 1, 'fill-opacity': 1, 'fill-rule': 1, stroke: 1,
        'stroke-width': 1, 'stroke-opacity': 1, 'stroke-linecap': 1,
        'stroke-linejoin': 1, 'stroke-miterlimit': 1, 'stroke-dasharray': 1,
        'stroke-dashoffset': 1, opacity: 1, color: 1, display: 1,
        visibility: 1, 'stop-color': 1, 'stop-opacity': 1, 'clip-path': 1,
        'clip-rule': 1, 'font-family': 1, 'font-size': 1, 'font-weight': 1,
        'font-style': 1, 'text-anchor': 1, 'letter-spacing': 1,
    };

    /**
     * Is this value free of anything that leaves the icon? url(...) is the
     * shape of a remote fetch, so the only survivor is url(#…) — a gradient or
     * clip path defined in the same icon. Anything with a scheme (http://,
     * data:, javascript:) or the old IE expression() is refused outright.
     */
    function safeValue(value) {
        var v = String(value);
        if (/javascript\s*:|vbscript\s*:|expression\s*\(/i.test(v)) return false;
        if (/:\/\//.test(v)) return false;
        // "//host/path" is remote without a scheme. Nothing in an attribute tells
        // an icon's story, and a value that reads as a remote reference must not
        // survive anywhere — including on an attribute that happens to be inert
        // today, because the attribute allow-list can change.
        if (/\/\//.test(v)) return false;
        if (/data:/i.test(v)) return false;
        var urls = v.match(/url\s*\([^)]*\)/gi) || [];
        for (var i = 0; i < urls.length; i++) {
            if (!/^url\s*\(\s*['"]?#/.test(urls[i])) return false;
        }
        return true;
    }

    /** Paint from a style attribute, with everything else dropped. */
    function filterStyle(value) {
        var kept = [];
        String(value).split(';').forEach(function (decl) {
            var at = decl.indexOf(':');
            if (at < 1) return;
            var prop = decl.slice(0, at).trim().toLowerCase();
            var val = decl.slice(at + 1).trim();
            if (!ALLOWED_STYLE[prop] || !val || !safeValue(val)) return;
            kept.push(prop + ':' + val);
        });
        return kept.join(';');
    }

    function attributeAllowed(name, value) {
        if (name === 'href' || name === 'xlink:href') {
            // Two things only: a reference inside this icon, and an inline
            // raster picture (an icon made from a PNG or an animated GIF).
            // data:image/svg+xml is refused with them — a picture that is itself
            // an SVG can name remote sub-resources of its own.
            return /^#/.test(value) ||
                /^data:image\/(png|jpe?g|gif|webp|avif|apng|bmp|tiff|ico);base64,/i.test(value);
        }
        if (name === 'attributename') return ANIMATABLE[String(value).trim().toLowerCase()] === 1;
        return safeValue(value);
    }

    function sanitizeAttributes(el) {
        Array.prototype.slice.call(el.attributes || []).forEach(function (attr) {
            var name = attr.name;
            var lower = String(name).toLowerCase();
            if (lower.indexOf('on') === 0) { el.removeAttribute(name); return; }
            if (lower === 'style') {
                // Rewritten, not merely allowed: keeping the original because
                // some of it was paint is how `position:fixed` and a url() fetch
                // rode along with a harmless `fill`.
                var paint = filterStyle(String(attr.value));
                if (!paint) el.removeAttribute(name);
                else if (paint !== attr.value) el.setAttribute(name, paint);
                return;
            }
            var known = ALLOWED_ATTRS[lower] === 1 ||
                lower.indexOf('data-') === 0 || lower.indexOf('aria-') === 0;
            if (!known || !attributeAllowed(lower, String(attr.value))) el.removeAttribute(name);
        });
    }

    function prune(node) {
        Array.prototype.slice.call(node.childNodes).forEach(function (child) {
            if (child.nodeType === 3) return;                                  // text is inert
            if (child.nodeType !== 1) { node.removeChild(child); return; }     // comments, CDATA, PIs
            if (ALLOWED_ELEMENTS[String(child.tagName).toLowerCase()] !== 1) {
                node.removeChild(child);                                       // subtree and all
                return;
            }
            sanitizeAttributes(child);
            prune(child);
        });
    }

    function sanitize(markup) {
        if (!markup) return '';
        // A DOCTYPE could define entities to expand; icons never need one.
        var text = String(markup).replace(/<!DOCTYPE[^>]*>/gi, '');
        var doc;
        try {
            doc = new DOMParser().parseFromString(
                '<svg xmlns="http://www.w3.org/2000/svg" ' +
                'xmlns:xlink="http://www.w3.org/1999/xlink">' + text + '</svg>',
                'image/svg+xml');
        } catch (_) {
            return '';
        }
        // Unparseable markup is dropped, not passed along: guessing at something
        // whose shape is unknown is exactly how a filter gets bypassed.
        if (!doc || doc.getElementsByTagName('parsererror').length) return '';
        var root = doc.documentElement;
        // The wrapper is the only root there can be. Anything else means the
        // markup broke out of it (a literal `</svg>`), which is not a shape to
        // filter but a document to refuse.
        if (!root || String(root.tagName).toLowerCase() !== 'svg') return '';
        prune(root);
        var out = '';
        Array.prototype.forEach.call(root.childNodes, function (child) {
            out += new XMLSerializer().serializeToString(child);
        });
        return out.trim();
    }

    // ── pack parsing ─────────────────────────────────────────────────────

    /**
     * Turn an uploaded SVG into { name: { inner, viewBox } }.
     * Accepts, in this order:
     *   - <symbol id="icon-copy">…</symbol>        (a sprite, the native shape)
     *   - <symbol id="copy">…</symbol>             (prefix optional)
     *   - top-level <g|path|circle… id="copy">     (an "icons.svg" of loose ids)
     */
    function parsePack(text) {
        var doc;
        try {
            doc = new DOMParser().parseFromString(text, 'image/svg+xml');
        } catch (_) {
            return { icons: {}, error: 'That file is not readable as SVG.' };
        }
        if (!doc || doc.getElementsByTagName('parsererror').length) {
            return { icons: {}, error: 'That file is not valid SVG.' };
        }
        var root = doc.documentElement;
        var rootViewBox = (root && root.getAttribute && root.getAttribute('viewBox')) || null;
        var icons = {};

        function add(rawId, markup, viewBox) {
            if (!rawId) return;
            var name = String(rawId).trim().replace(/^icon-/, '');
            if (!name || !/^[a-z0-9_-]+$/i.test(name)) return;
            var clean = sanitize(markup);
            if (!clean) return;
            icons[name] = { inner: clean, viewBox: viewBox || rootViewBox || null };
        }

        // 1. <symbol>s, wherever they are nested (symbols are the sprite shape).
        Array.prototype.forEach.call(doc.getElementsByTagName('symbol'), function (sym) {
            add(sym.getAttribute('id'), sym.innerHTML, sym.getAttribute('viewBox'));
        });
        // 2. Loose top-level children with an id (an "icons.svg" file).
        if (root) {
            Array.prototype.forEach.call(root.children, function (child) {
                if (child.tagName && child.tagName.toLowerCase() === 'symbol') return;
                var id = child.getAttribute && child.getAttribute('id');
                if (id) add(id, child.outerHTML, rootViewBox);
            });
        }
        // 3. <g id="…"> groups deeper in the tree.
        Array.prototype.forEach.call(doc.getElementsByTagName('g'), function (g) {
            var id = g.getAttribute('id');
            if (id && !icons[id.replace(/^icon-/, '')]) add(id, g.outerHTML, rootViewBox);
        });

        if (!Object.keys(icons).length) {
            return {
                icons: {},
                error: 'No named icons found. Give each shape an id (in a sprite: ' +
                    '<symbol id="copy">…</symbol>).',
            };
        }
        return { icons: icons };
    }

    // ── picture icons: moveable 1:1 crop ─────────────────────────────────
    //
    // A picture used as an icon is expressed as an SVG <image>, with the
    // symbol's viewBox set to the chosen square of the picture. Animated GIFs
    // (and APNGs) keep their ORIGINAL bytes — rasterising an animation through
    // a canvas would flatten it to its first frame. A large static picture is
    // resampled to a small square (at most 256 px) so one ordinary photo does
    // not blow past the encrypted slot size limit.

    /** Turn a picture + a square crop (natural pixels) into a pack entry. */
    function imageEntry(href, natW, natH, x, y, size) {
        x = Math.max(0, Math.min(Math.round(x), Math.max(0, natW - 1)));
        y = Math.max(0, Math.min(Math.round(y), Math.max(0, natH - 1)));
        size = Math.max(1, Math.min(Math.round(size), natW - x, natH - y));
        return {
            inner: '<image href="' + href + '" x="0" y="0" width="' + natW + '" height="' + natH + '" ' +
                'preserveAspectRatio="none"/>',
            viewBox: x + ' ' + y + ' ' + size + ' ' + size,
        };
    }

    /**
     * Re-encode a static crop as a small square so it fits the encrypted slot.
     * Returns null when the browser cannot draw it (the caller keeps the original).
     */
    function shrinkSquareEntry(imgEl, x, y, size, cb) {
        try {
            var out = Math.max(1, Math.min(256, Math.round(size)));
            var c = document.createElement('canvas');
            c.width = out;
            c.height = out;
            var ctx = c.getContext('2d');
            if (!ctx) { cb(null); return; }
            ctx.drawImage(imgEl, x, y, size, size, 0, 0, out, out);
            var webp = c.toDataURL('image/webp', 0.9);
            var outHref = /^data:image\/webp/i.test(webp) ? webp : c.toDataURL('image/png');
            cb(imageEntry(outHref, out, out, 0, 0, out));
        } catch (_) {
            cb(null);
        }
    }

    /** Read a picture and open the crop step; cb receives an entry or null. */
    function openIconImageCrop(file, name, cb) {
        var reader = new FileReader();
        reader.onerror = function () { cb(null); };
        reader.onload = function () {
            var href = reader.result;
            // The bytes are embedded as a data: URL and stored inside the icon,
            // and the icon filter only keeps RASTER pictures (a picture that is
            // itself an SVG could name remote sub-resources). Refusing here
            // means the user is told, instead of ending up with an icon that
            // silently renders as nothing.
            if (!/^data:image\/(png|jpe?g|gif|webp|avif|apng|bmp|tiff|ico);base64,/i.test(href)) {
                cb(null);
                return;
            }
            var probe = new Image();
            probe.onerror = function () { cb(null); };
            probe.onload = function () {
                if (!probe.naturalWidth || !probe.naturalHeight) { cb(null); return; }
                buildCrop(href, probe.naturalWidth, probe.naturalHeight, name, cb);
            };
            probe.src = href;
        };
        reader.readAsDataURL(file);
    }

    /** The crop step itself: drag the square, drag its corner to resize. */
    function buildCrop(href, natW, natH, name, cb) {
        // Fit the picture into the dialog, allowing a modest upscale so a small
        // image is still comfortable to crop precisely.
        var maxW = Math.min(520, Math.max(200, window.innerWidth * 0.8));
        var maxH = Math.min(520, Math.max(200, window.innerHeight * 0.6));
        var scale = Math.min(maxW / natW, maxH / natH, 4);
        var dispW = Math.max(1, Math.round(natW * scale));
        var dispH = Math.max(1, Math.round(natH * scale));

        var root = el('div', 'position:fixed;inset:0;background:rgba(0,0,0,0.82);z-index:99999;' +
            'display:flex;align-items:center;justify-content:center;padding:18px;box-sizing:border-box');
        var panel = el('div', 'background:#12121f;border:1px solid #2a2a4a;border-radius:12px;padding:18px;' +
            'max-width:min(620px,96vw);max-height:96vh;overflow:auto;box-sizing:border-box;text-align:center');
        panel.appendChild(el('h4', 'margin:0 0 6px;color:var(--text-primary,#e6e6f0);font-size:15px',
            'Crop this icon to a square'));
        panel.appendChild(el('p', 'margin:0 0 12px;font-size:12px;line-height:1.45;color:var(--text-muted,#8a8aa0)',
            'Drag the square to choose the part to keep, and drag its corner to resize. An animated GIF keeps ' +
            'its original file and stays animated; a large static picture is resized to a small square to fit the slot.'));

        var frame = el('div', 'position:relative;display:inline-block;overflow:hidden;border-radius:8px;background:#111;line-height:0;' +
            'touch-action:none');
        frame.style.width = dispW + 'px';
        frame.style.height = dispH + 'px';
        var imgEl = document.createElement('img');
        imgEl.src = href;
        imgEl.draggable = false;
        imgEl.style.cssText = 'display:block;width:' + dispW + 'px;height:' + dispH + 'px;user-select:none;pointer-events:none';
        frame.appendChild(imgEl);

        var crop = el('div', 'position:absolute;box-sizing:border-box;border:2px solid #4fc3f7;' +
            'box-shadow:0 0 0 9999px rgba(0,0,0,0.5);cursor:move;touch-action:none');
        var handle = el('div', 'position:absolute;right:-7px;bottom:-7px;width:14px;height:14px;background:#4fc3f7;' +
            'border:1px solid #fff;border-radius:3px;cursor:nwse-resize;touch-action:none');
        crop.setAttribute('data-icon-crop-box', '');
        crop.appendChild(handle);
        frame.appendChild(crop);
        panel.appendChild(frame);

        var size = Math.max(16, Math.min(dispW, dispH));
        var left = Math.round((dispW - size) / 2);
        var top = Math.round((dispH - size) / 2);
        function place() {
            crop.style.left = left + 'px';
            crop.style.top = top + 'px';
            crop.style.width = size + 'px';
            crop.style.height = size + 'px';
        }
        place();

        var mode = null, sx = 0, sy = 0, sl = 0, st = 0, ss = 0;
        function down(which) {
            return function (ev) {
                mode = which;
                sx = ev.clientX; sy = ev.clientY;
                sl = left; st = top; ss = size;
                ev.preventDefault();
                ev.stopPropagation();
            };
        }
        function move(ev) {
            if (!mode) return;
            var dx = ev.clientX - sx;
            var dy = ev.clientY - sy;
            if (mode === 'move') {
                left = Math.max(0, Math.min(dispW - size, Math.round(sl + dx)));
                top = Math.max(0, Math.min(dispH - size, Math.round(st + dy)));
            } else {
                // One drag axis drives both edges so the box stays square.
                var maxSize = Math.min(dispW - left, dispH - top);
                size = Math.max(16, Math.min(maxSize, Math.round(ss + Math.max(dx, dy))));
            }
            place();
            ev.preventDefault();
        }
        function up() { mode = null; }
        crop.addEventListener('pointerdown', down('move'));
        handle.addEventListener('pointerdown', down('resize'));
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);

        var actions = el('div', 'display:flex;gap:8px;justify-content:flex-end;margin-top:14px');
        var cancel = el('button', BTN + 'border:1px solid #444;background:transparent;color:#bbb', 'Cancel');
        var apply = el('button', BTN + 'border:none;background:linear-gradient(135deg,#4fc3f7,#29b6f6);color:#fff', 'Use this square');
        root.setAttribute('data-icon-crop', '');
        cancel.setAttribute('data-icon-crop-cancel', '');
        apply.setAttribute('data-icon-crop-apply', '');
        actions.appendChild(cancel);
        actions.appendChild(apply);
        panel.appendChild(actions);
        root.appendChild(panel);
        document.body.appendChild(root);

        function close() {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
            window.removeEventListener('pointercancel', up);
            if (root.parentNode) root.parentNode.removeChild(root);
        }
        apply.addEventListener('click', function () {
            // Display pixels -> natural pixels (the inverse of the fit scale).
            var s = natW / dispW;
            var nx = left * s, ny = top * s, ns = size * s;
            close();
            var animated = /^data:image\/(gif|apng);/i.test(href);
            var budget = Math.floor(maxSlotCiphertext() * 0.1);
            if (!animated && href.length > budget) {
                shrinkSquareEntry(imgEl, nx, ny, ns, function (shrunk) {
                    cb(shrunk || imageEntry(href, natW, natH, nx, ny, ns));
                });
                return;
            }
            cb(imageEntry(href, natW, natH, nx, ny, ns));
        });
        cancel.addEventListener('click', function () { close(); cb(null); });
    }

    // ── applying ─────────────────────────────────────────────────────────

    /**
     * Apply a pack to the live sprite. Every icon the map does not mention is
     * restored to the built-in artwork first, so switching slots or clearing one
     * never leaves half of the previous pack behind.
     */
    function applyMap(map) {
        map = map || {};
        Object.keys(_applied).forEach(function (n) { if (!map[n]) restore(n); });
        iconNames().forEach(function (name) {
            var entry = map[name];
            if (!entry || !entry.inner) return;
            var sym = symbolFor(name);
            if (!sym) return;                        // a pack entry for an icon that no longer exists
            rememberDefault(name);
            sym.innerHTML = sanitize(entry.inner);
            if (entry.viewBox) sym.setAttribute('viewBox', entry.viewBox);
            _applied[name] = entry;
        });
        return Object.keys(_applied).length;
    }

    function resetToBuiltIn() {
        restore();
        return 0;
    }

    // ── encryption + server I/O (same scheme as the CSS slots) ───────────

    function encKey() {
        var kp = (window.E2ECrypto && E2ECrypto.getIdentityKeyPair) ? E2ECrypto.getIdentityKeyPair() : null;
        return kp ? kp.privateKey : null;
    }

    function encryptMap(map) {
        var json = JSON.stringify(map);
        var key = encKey();
        if (!key) throw new Error('No identity key — sign in again to store icon packs.');
        var out = E2ECrypto.aeadEncrypt(json, key);
        return { encrypted_icons: out.ciphertext, nonce: out.nonce };
    }

    function decryptMap(encrypted, nonce) {
        if (!encrypted) return {};
        var key = encKey();
        if (!key || !nonce) return {};
        var pt = E2ECrypto.aeadDecrypt(encrypted, key, nonce);
        var text = (typeof pt === 'string') ? pt : new TextDecoder().decode(pt);
        var parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object') return {};
        // Never trust a stored pack blindly: everything goes through sanitize on
        // the way into the DOM anyway, but drop junk shapes here too.
        var clean = {};
        Object.keys(parsed).forEach(function (k) {
            var e = parsed[k];
            if (e && typeof e.inner === 'string' && sanitize(e.inner)) {
                clean[k] = { inner: sanitize(e.inner), viewBox: e.viewBox || null };
            }
        });
        return clean;
    }

    function fetchSlots(force) {
        if (_slots && !force) return Promise.resolve(_slots);
        return authFetch('/api/user-icons/slots').then(function (r) {
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
        }).then(function (data) {
            _slots = data;
            return data;
        });
    }

    function slotMap(slot) {
        if (!_slots) return {};
        if (slot !== 1 && slot !== 2) return {};
        var s = slot === 1 ? _slots.slot1 : _slots.slot2;
        if (!s || !s.encrypted_icons) return {};
        try {
            return decryptMap(s.encrypted_icons, s.nonce);
        } catch (_) {
            return {};
        }
    }

    /**
     * The slot the next edit goes into. While the built-in icons are active no
     * slot is being edited, so the first edit starts Slot 1 from what the server
     * already holds for it (never from an empty map, which would wipe it).
     */
    function ensureEditSlot() {
        if (_draftSlot === 1 || _draftSlot === 2) return _draftSlot;
        _draftSlot = 1;
        _draft = slotMap(1);
        localStorage.setItem('iconEditingSlot', '1');
        return 1;
    }

    /** Human-readable size, for the messages a user has to act on. */
    function kb(bytes) {
        return Math.round(bytes / 1024) + ' KB';
    }

    /**
     * The server's own `{error: "…"}` text for a failed response, so the reason
     * shown is the reason that happened ("icon pack too large (6110 KiB; the
     * limit is 4096 KiB)") rather than a generic failure.
     */
    function httpError(r, what) {
        return r.json().then(function (body) {
            return (body && body.error) || '';
        }).catch(function () { return ''; }).then(function (detail) {
            throw new Error(detail || what + ' failed (HTTP ' + r.status + ')')
        });
    }

    /**
     * Store one slot's map, then make it active.
     *
     * Every failure is a rejection with a message that says what to do about it:
     * the previous revision fired this request and never looked at the response,
     * so a slot the server refused (413 above all) was reported as "Saved to slot
     * 1 and applied", the local draft was thrown away, and the icons vanished at
     * the next render — which for a picture icon is the next slot switch.
     */
    function saveSlot(slot, map) {
        return Promise.resolve().then(function () {
            var enc = encryptMap(map);
            if (enc.encrypted_icons.length > maxSlotCiphertext()) {
                throw new Error('That pack is ' + kb(enc.encrypted_icons.length) + ' once encrypted, and one icon slot '
                    + 'can hold ' + kb(maxSlotCiphertext()) + '. A picture icon is stored whole (so an animated one '
                    + 'keeps animating), which is what makes this big: crop the animation tighter, shorten it, or use '
                    + 'an .svg for that icon.');
            }
            return { enc: enc, bytes: enc.encrypted_icons.length };
        }).then(function (prepared) {
            return authFetch('/api/user-icons/slot/' + slot, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(prepared.enc),
            }).then(function (r) {
                if (!r.ok) return httpError(r, 'Saving the pack');
                _slots = null;
                return setActive(slot).then(function () { return prepared.bytes; });
            });
        });
    }

    function clearSlot(slot) {
        return authFetch('/api/user-icons/slot/' + slot, { method: 'DELETE' }).then(function () {
            _slots = null;
        });
    }

    function setActive(slot) {
        return authFetch('/api/user-icons/active', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ active_slot: slot }),
        }).then(function (r) {
            _slots = null;
            if (!r.ok) return httpError(r, 'Switching icons');
            return r;
        });
    }

    // ── boot ─────────────────────────────────────────────────────────────

    /**
     * Load the account's active pack and apply it. Called after sign-in; a
     * failure here is never fatal to the app — the built-in icons stay on screen.
     *
     * Retries like the custom-CSS loader: on startup the session token and the
     * password-derived storage key can still be restoring, so a first fetch can
     * fail or decrypt before the identity key is readable. Giving up there left
     * the built-in icons on screen for the whole session after every logout and
     * re-login, even though the encrypted slot was safely on the server.
     */
    function init(attempt) {
        attempt = attempt || 0;
        if (!window.authFetch || !window.E2ECrypto) return Promise.resolve(0);
        return fetchSlots(true).then(function (data) {
            var active = data && data.active_slot ? data.active_slot : 0;
            if (!active) { resetToBuiltIn(); return 0; }
            var slot = active === 1 ? data.slot1 : data.slot2;
            var hasCipher = !!(slot && slot.encrypted_icons);
            var map = slotMap(active);
            if (!Object.keys(map).length) {
                if (hasCipher && attempt < 20) {
                    return new Promise(function (resolve) {
                        setTimeout(function () { resolve(init(attempt + 1)); }, 750);
                    });
                }
                resetToBuiltIn();
                return 0;
            }
            return applyMap(map);
        }).catch(function () {
            if (attempt < 20) {
                return new Promise(function (resolve) {
                    setTimeout(function () { resolve(init(attempt + 1)); }, 750);
                });
            }
            return 0;
        });
    }

    // ── settings tab ─────────────────────────────────────────────────────

    function el(tag, style, html) {
        var e = document.createElement(tag);
        if (style) e.style.cssText = style;
        if (html != null) e.innerHTML = html;
        return e;
    }

    var BTN = 'padding:8px 14px;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer;';

    function renderTab(container) {
        _container = container;
        container.innerHTML = '<div class="u-c6ba9b9a" >Loading icon packs…</div>';
        fetchSlots(true).then(function (data) {
            renderTabWith(container, data);
        }).catch(function () {
            container.innerHTML = '<div class="u-da88ae84" >Could not load icon packs.</div>';
        });
    }

    function renderTabWith(container, data) {
        var active = data.active_slot || 0;
        var count1 = Object.keys(slotMap(1)).length;
        var count2 = Object.keys(slotMap(2)).length;
        var editing = parseInt(localStorage.getItem('iconEditingSlot') || '0', 10);
        // 0 = the built-in icons are active and no slot is being edited, so the
        // grid shows the built-in artwork with no icon marked as custom (the same
        // way switching to the other slot shows that slot's icons).
        if (editing !== 1 && editing !== 2) editing = active === 1 || active === 2 ? active : 0;
        // The draft is the in-memory working map. It is re-read from the server
        // only when the slot being edited actually changes — not on every
        // re-render — so an in-flight autosave can never be rolled back by a
        // refresh that raced it. Every change autosaves (scheduleAutosave).
        if (editing !== _draftSlot || _draft === null) {
            _draft = slotMap(editing);
        }
        _draftSlot = editing;
        var names = iconNames();

        container.innerHTML = '';

        // ── slot selector ──
        var head = el('div', 'margin-bottom:14px');
        head.appendChild(el('h4', 'margin:0 0 4px;color:var(--text-primary)', 'Icon source'));
        head.appendChild(el('p', 'margin:0 0 10px;font-size:12px;color:var(--text-muted)',
            'Built-in icons, or one of your two encrypted icon packs. A pack only replaces the icons it ' +
            'defines — everything else keeps the built-in artwork. Packs are stored encrypted on your server.'));
        var row = el('div', 'display:flex;gap:8px;flex-wrap:wrap');
        var cards = [
            { id: 0, label: 'Built-in', desc: 'App default icons', colour: '#666' },
            { id: 1, label: 'Slot 1', desc: count1 ? count1 + ' custom icon(s)' : 'Empty slot', colour: '#4fc3f7' },
            { id: 2, label: 'Slot 2', desc: count2 ? count2 + ' custom icon(s)' : 'Empty slot', colour: '#7c4dff' },
        ];
        cards.forEach(function (c) {
            var isActive = active === c.id;
            var isEditing = editing === c.id;
            var card = el('div',
                'cursor:pointer;padding:10px 16px;border-radius:8px;min-width:120px;text-align:center;transition:all .2s;' +
                'border:2px solid ' + (isActive ? c.colour : (isEditing ? '#888' : '#333')) + ';' +
                'background:' + (isActive ? c.colour + '22' : '#1a1a2e') + ';' +
                'opacity:' + (!isActive && c.id > 0 && !(c.id === 1 ? count1 : count2) ? '0.55' : '1'));
            card.innerHTML = '<div style="color:' + (isActive ? c.colour : '#ccc') + ';font-weight:600;font-size:13px">' +
                window.escapeHtml(c.label) + (isActive ? ' ✓' : '') + '</div>' +
                '<div class="u-f3a25817" >' + window.escapeHtml(c.desc) + '</div>';
            card.title = isActive ? 'Active — click to keep editing' : 'Click to activate and edit';
            card.addEventListener('click', function () {
                if (c.id === 0) {
                    // Built-in: activate it. There is no device-side draft to drop
                    // any more — drafts live in memory and autosave to the server.
                    localStorage.removeItem('iconEditingSlot');
                    resetToBuiltIn();
                    setActive(0).then(function () { renderTab(container); })
                        .catch(function (e) { note('Using the built-in icons here, but the server was not told: ' + e.message, true); });
                    return;
                }
                localStorage.setItem('iconEditingSlot', String(c.id));
                if (active !== c.id) {
                    // Switching slots applies that slot immediately (the CSS tab
                    // behaves the same way) — the draft survives for the other one.
                    var map = slotMap(c.id);
                    applyMap(map);
                    setActive(c.id).then(function () { renderTab(container); })
                        .catch(function (e) { note('Slot ' + c.id + ' is applied here, but the server was not told: ' + e.message, true); });
                } else {
                    renderTab(container);
                }
            });
            row.appendChild(card);
        });
        head.appendChild(row);
        container.appendChild(head);

        // ── actions ──
        var actions = el('div', 'display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px');
        var upload = el('button', BTN + 'border:none;background:linear-gradient(135deg,#4fc3f7,#29b6f6);color:#fff',
            icon('upload') + ' Upload icon pack (.svg)');
        actions.appendChild(upload);
        if (editing > 0) {
            var download = el('button', BTN + 'border:2px solid #7c4dff;background:rgba(124,77,255,0.1);color:#b388ff',
                icon('download') + ' Download pack');
            var clear = el('button', BTN + 'border:2px solid #f44336;background:rgba(244,67,54,0.1);color:#f44336',
                icon('trash') + ' Clear Slot ' + editing);
            var reset = el('button', BTN + 'border:2px solid #888;background:rgba(255,255,255,0.05);color:#ccc',
                icon('reverse') + ' Revert to saved');
            actions.appendChild(download);
            actions.appendChild(clear);
            actions.appendChild(reset);
        }
        container.appendChild(actions);

        var packInput = document.createElement('input');
        packInput.type = 'file';
        packInput.accept = '.svg,image/svg+xml';
        packInput.style.display = 'none';
        container.appendChild(packInput);
        var singleInput = document.createElement('input');
        singleInput.type = 'file';
        singleInput.accept = '.svg,image/svg+xml,image/png,image/webp,image/gif,image/jpeg';
        singleInput.style.display = 'none';
        container.appendChild(singleInput);

        var status = el('div', 'font-size:12px;color:var(--text-muted);margin:0 0 10px;min-height:16px');
        // An id, not a style-attribute selector: every async handler here re-renders
        // the tab, and writing to a detached node is how a successful-looking
        // message goes missing.
        status.id = 'icon-pack-status';
        container.appendChild(status);

        var hint = el('div', 'font-size:11px;color:var(--text-muted);margin:0 0 10px;line-height:1.45',
            'Click an icon and pick a picture (PNG, JPEG, WebP or an animated GIF) and you are asked to crop it to a ' +
            'square first; an animated GIF keeps animating. Or pick an .svg to replace just that icon.');
        container.appendChild(hint);

        if (editing === 0) {
            status.textContent = 'Built-in icons are active. Upload a pack or click an icon to start one in Slot 1.';
        } else {
            var customCount = Object.keys(_draft).length;
            status.textContent = 'Slot ' + editing + ': ' + customCount + ' of ' + names.length +
                ' icons customised' + (active === editing ? ' (live)' : '') +
                '. Every change saves to your server automatically — nothing is kept on this device.';
        }
        if (_flash) {
            status.style.color = _flash.error ? 'var(--danger,#ed4245)' : 'var(--accent,#4fc3f7)';
            status.textContent = _flash.msg;
            _flash = null;
        }

        /** Say something in the status line, whichever render is current. */
        function note(msg, isError) {
            var st = document.getElementById('icon-pack-status');
            if (!st) return;
            st.style.color = isError ? 'var(--danger,#ed4245)' : 'var(--accent,#4fc3f7)';
            st.textContent = msg;
        }

        // ── icon grid ──
        var grid = el('div', 'display:grid;grid-template-columns:repeat(auto-fill,minmax(84px,1fr));gap:8px');
        names.forEach(function (name) {
            var entry = _draft[name];
            var cell = el('div',
                'padding:8px 4px;border-radius:8px;text-align:center;cursor:pointer;border:1px solid ' +
                (entry ? '#4fc3f7' : 'var(--bg-border,#333)') + ';background:' +
                (entry ? 'rgba(79,195,247,0.08)' : 'var(--bg-secondary,#1a1a2e)'));
            cell.title = entry ? name + ' — customised (click to replace)' : name + ' — click to upload a replacement';
            cell.innerHTML = '<div class="u-29a11d37" >' + icon(name, 22) + '</div>' +
                '<div class="u-73aad2d4" >' +
                window.escapeHtml(name) + '</div>' +
                (entry ? '<div class="u-fb1466ce" >custom</div>'
                       : '<div class="u-6fd0e868" >built-in</div>');
            // Per-icon reset: present on EVERY icon (a built-in one gets a
            // disabled control), so resetting a single override is one click and
            // never touches the rest of the pack.
            var x = el('button', 'margin-top:2px;font-size:9px;padding:0 4px;border-radius:4px;border:1px solid #555;' +
                'background:transparent;color:#aaa;cursor:' + (entry ? 'pointer' : 'default') + ';opacity:' + (entry ? '1' : '.4'), 'reset');
            x.title = entry ? 'Reset just this icon to the built-in artwork' : 'Already using the built-in icon';
            x.disabled = !entry;
            x.setAttribute('data-icon-reset', name);
            x.addEventListener('click', function (ev) {
                ev.stopPropagation();
                if (!_draft[name]) return;
                delete _draft[name];
                applyMap(_draft);
                scheduleAutosave();
                renderTab(container);
            });
            cell.appendChild(x);
            cell.addEventListener('click', function () {
                singleInput.dataset.iconName = name;
                singleInput.value = '';
                singleInput.click();
            });
            grid.appendChild(cell);
        });
        container.appendChild(grid);

        // ── wiring ──
        upload.addEventListener('click', function () { packInput.value = ''; packInput.click(); });

        packInput.addEventListener('change', function () {
            var file = packInput.files && packInput.files[0];
            if (!file) return;
            var reader = new FileReader();
            reader.onload = function () {
                var parsed = parsePack(reader.result);
                if (parsed.error) { status.style.color = '', status.classList.add('u-68b8dbec'); status.textContent = parsed.error; return; }
                ensureEditSlot();
                var known = iconNames();
                var added = 0, unknown = [];
                Object.keys(parsed.icons).forEach(function (name) {
                    if (known.indexOf(name) === -1) { unknown.push(name); return; }
                    _draft[name] = parsed.icons[name];
                    added++;
                });
                applyMap(_draft);
                scheduleAutosave();
                var msg = 'Pack loaded: ' + added + ' icon(s) replaced and saving to your server.';
                if (unknown.length) msg += ' Ignored (no such icon in this app): ' + unknown.slice(0, 6).join(', ') +
                    (unknown.length > 6 ? '…' : '') + '.';
                flash(msg, !added);
                renderTab(container);
            };
            reader.onerror = function () { status.style.color = '', status.classList.add('u-68b8dbec'); status.textContent = 'Could not read that file.'; };
            reader.readAsText(file);
        });

        singleInput.addEventListener('change', function () {
            var file = singleInput.files && singleInput.files[0];
            var name = singleInput.dataset.iconName;
            if (!file || !name) return;
            var isSvg = /svg/i.test(file.type) || /\.svg$/i.test(file.name);
            if (!isSvg) {
                // A picture gets the moveable 1:1 crop before it becomes an icon
                // (an SVG is already a shape and needs none).
                openIconImageCrop(file, name, function (entry) {
                    if (!entry) { status.textContent = 'Could not read that image.'; return; }
                    ensureEditSlot();
                    _draft[name] = entry;
                    applyMap(_draft);
                    scheduleAutosave();
                    renderTab(container);
                });
                return;
            }
            var reader = new FileReader();
            reader.onload = function () {
                var parsed = parsePack(reader.result);
                if (parsed.error) { status.style.color = '', status.classList.add('u-68b8dbec'); status.textContent = parsed.error; return; }
                // A one-icon file usually carries the name in its id; otherwise the
                // icon the user clicked wins, which is what they meant.
                var entry = parsed.icons[name] || parsed.icons[Object.keys(parsed.icons)[0]];
                if (!entry) { status.style.color = '', status.classList.add('u-68b8dbec'); status.textContent = 'That SVG has no drawable content.'; return; }
                ensureEditSlot();
                _draft[name] = entry;
                applyMap(_draft);
                scheduleAutosave();
                renderTab(container);
            };
            reader.readAsText(file);
        });

        if (clear) clear.addEventListener('click', function () {
            clearSlot(editing).then(function () {
                if ((_slots && _slots.active_slot) === editing || active === editing) {
                    setActive(0).catch(function () {});
                }
                _draft = {};
                resetToBuiltIn();
                renderTab(container);
            });
        });

        if (reset) reset.addEventListener('click', function () {
            // Back to what the server holds for this slot (there is no device
            // cache to fall back to any more).
            localStorage.setItem('iconEditingSlot', String(editing));
            _draft = slotMap(editing);
            applyMap(_draft);
            flash('Reverted to the saved slot ' + editing + '.');
            renderTab(container);
        });

        if (download) download.addEventListener('click', function () {
            var parts = ['<svg xmlns="http://www.w3.org/2000/svg">'];
            Object.keys(_draft).forEach(function (n) {
                var e = _draft[n];
                parts.push('<symbol id="icon-' + n + '" viewBox="' + (e.viewBox || '0 0 24 24') + '">' + e.inner + '</symbol>');
            });
            parts.push('</svg>');
            var blob = new Blob([parts.join('\n')], { type: 'image/svg+xml' });
            var url = URL.createObjectURL(blob);
            var a = document.createElement('a');
            a.href = url;
            a.download = 'e2e-chat-icons-slot' + editing + '.svg';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
        });

        // Live preview while editing: the grid above is drawn from the sprite, so
        // an unsaved draft is previewed as soon as it is built by applying it.
        if (editing === active) applyMap(_draft);
    }

    /**
     * A message for the status line of the *next* render.
     *
     * Needed because every handler here ends by re-rendering the tab, and that
     * render is asynchronous (`fetchSlots(true)`): writing straight to the status
     * element after calling `renderTab()` writes into a node that is about to be
     * thrown away, so a successful save announced itself and then showed the
     * draft line instead. The message is consumed by the render it belongs to.
     */
    var _flash = null;
    function flash(msg, isError) { _flash = { msg: msg, error: !!isError }; }

    /**
     * Autosave: every change to the draft is pushed to the server (encrypted)
     * after a short debounce, so there is no Save & apply step and no draft kept
     * on the device at all.
     *
     * That removes the failure the device cache caused: localStorage is a 5 MB
     * budget and a picture icon is a whole base64 data URL, so a big pack could
     * genuinely not fit, and the icons then looked like they vanished between
     * reloads. The server slot is the real store (up to 4 MB of ciphertext), so
     * a pack that is too big is now named while you are editing it.
     */
    var _autosaveTimer = null;
    // Saves run one after another, never side by side: changing an icon again
    // while a PUT is still in flight queues the newer map behind it, so the
    // older request can never land last and overwrite the re-change.
    var _saveChain = Promise.resolve();
    function scheduleAutosave() {
        if (_autosaveTimer) clearTimeout(_autosaveTimer);
        noteAutosave('Saving to your server…', false);
        _autosaveTimer = setTimeout(function () {
            _autosaveTimer = null;
            var slot = _draftSlot;
            var map = _draft;
            _saveChain = _saveChain.then(function () {
                return saveSlot(slot, map).then(function (bytes) {
                    noteAutosave('Saved to slot ' + slot + ' (' + kb(bytes) + ' encrypted).', false);
                }).catch(function (e) {
                    noteAutosave('Auto-save failed: ' + (e && e.message ? e.message : 'unknown error'), true);
                });
            });
        }, 400);
    }

    /** Write an autosave message into the status line of the current render. */
    function noteAutosave(msg, isError) {
        var st = document.getElementById('icon-pack-status');
        if (!st) return;
        st.style.color = isError ? 'var(--danger,#ed4245)' : 'var(--accent,#4fc3f7)';
        st.textContent = msg;
    }

    // `icon()` lives in index.html and returns markup, not a node; the tab needs
    // nodes, so wrapping keeps the sprite as the single source of every icon.
    function icon(name, size) {
        var s = size || 16;
        return '<svg class="ui-icon" width="' + s + '" height="' + s + '" aria-hidden="true">' +
            '<use href="#icon-' + (symbolFor(name) ? name : DEFAULT_GRID_ICON) + '"/></svg>';
    }

    window.IconPacks = {
        init: init,
        renderTab: renderTab,
        applyMap: applyMap,
        resetToBuiltIn: resetToBuiltIn,
        parsePack: parsePack,
        sanitize: sanitize,
        iconNames: iconNames,
        applied: function () { return Object.keys(_applied); },
    };
})();
