/**
 * Hardware acceleration — Settings → Display and Settings → Voice → Live Captions.
 *
 * Two separate switches, because they do different things:
 *
 *   - Hardware acceleration for rendering (`hardware_acceleration`): lets the
 *     browser draw 2D canvases (app background animation, document previews,
 *     video call frames) on the graphics card. The page cannot flip the
 *     browser's own setting; it asks the browser by creating a WebGL context
 *     and reading the renderer. A software renderer (SwiftShader/llvmpipe)
 *     means the browser is on the CPU, so turning this on is refused. When the
 *     switch is off, the app asks its canvases for CPU drawing
 *     (`willReadFrequently: true`).
 *
 *   - GPU acceleration for Live Captions (`gpu_acceleration`): lets the speech
 *     model run on the GPU through WebGPU. The page asks with
 *     navigator.gpu.requestAdapter(); no adapter (or a software adapter) means
 *     turning it on is refused, and captions stay on the CPU.
 *
 * Both are off by default: the GPU uses memory and power, and a user who wants
 * it asks for it. Both are allowed by the desktop shell always (Windows/Wry
 * and Linux/CEF ask Chromium for the GPU and no `--disable-gpu`), so enabling
 * a switch in the page is all the user has to do there. In a browser, the
 * browser settings must allow it first.
 *
 * A switch is never cosmetic: `setEnabled(id, true)` probes first and refuses
 * (stays off, stores '0', says why) when the machine cannot do anything with
 * it.
 */
(function () {
    'use strict';

    var FEATURES = {
        hardware: {
            key: 'hardware_acceleration',
            toggleId: 'hardware-acceleration-toggle',
            statusId: 'hardware-acceleration-status',
            name: 'hardware acceleration for rendering',
        },
        gpu: {
            key: 'gpu_acceleration',
            toggleId: 'gpu-acceleration-toggle',
            statusId: 'gpu-acceleration-status',
            name: 'GPU acceleration for Live Captions',
        },
    };

    var _probe = {};   // id -> { available, detail, reason }

    function isShell() {
        try { return !!(window.__TAURI__ && window.__TAURI__.core); } catch (_) { return false; }
    }

    /** Default off: only an explicit stored '1' turns a feature on. */
    function stored(id) {
        try { return localStorage.getItem(FEATURES[id].key) === '1'; } catch (_) { return false; }
    }

    function save(id, on) {
        try { localStorage.setItem(FEATURES[id].key, on ? '1' : '0'); } catch (_) {}
    }

    /** Read the WebGL renderer; SwiftShader/llvmpipe means the browser is on the CPU. */
    function probeWebGl() {
        try {
            var canvas = document.createElement('canvas');
            var gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
            if (!gl) return { renderer: '', software: true };
            var ext = gl.getExtension('WEBGL_debug_renderer_info');
            var renderer = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)
                                      : (gl.getParameter(gl.RENDERER) || ''));
            var software = /swiftshader|llvmpipe|software|softpipe|basic render|microsoft basic/i.test(renderer);
            // Do not keep a GL context alive just to read its name.
            try { var lose = gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext(); } catch (_) {}
            return { renderer: renderer, software: software };
        } catch (_) {
            return { renderer: '', software: true };
        }
    }

    function probeHardware() {
        var gl = probeWebGl();
        var available = !gl.software && !!gl.renderer;
        var reason = '';
        if (!available) {
            reason = gl.renderer
                ? 'the browser is drawing in software (' + gl.renderer + ').'
                : 'the browser gave this page no graphics device.';
        }
        return Promise.resolve({ available: available, detail: gl.renderer || '', reason: reason });
    }

    function adapterLabel(info) {
        if (!info) return '';
        return [info.description, info.vendor, info.architecture]
            .filter(function (s) { return s; })
            .join(' ')
            .trim();
    }

    function probeGpu() {
        if (!(navigator.gpu && navigator.gpu.requestAdapter)) {
            return Promise.resolve({ available: false, detail: '', reason: 'this browser has no WebGPU.' });
        }
        return navigator.gpu.requestAdapter().then(function (adapter) {
            if (!adapter) {
                return { available: false, detail: '', reason: 'the browser gave this page no WebGPU adapter.' };
            }
            function finish(info) {
                var label = adapterLabel(info) || 'WebGPU adapter';
                var fallback = !!(info && (info.isFallbackAdapter || /swiftshader|llvmpipe|software|softpipe/i.test(label)));
                if (fallback) {
                    return { available: false, detail: label, reason: 'the WebGPU adapter is a software fallback (' + label + ').' };
                }
                return { available: true, detail: label, reason: '' };
            }
            var info = adapter.info;
            if (!info && typeof adapter.requestAdapterInfo === 'function') {
                return adapter.requestAdapterInfo().then(finish).catch(function () { return finish(null); });
            }
            return finish(info);
        }).catch(function () {
            return { available: false, detail: '', reason: 'the browser refused the WebGPU adapter request.' };
        });
    }

    function probe(id) {
        if (id) {
            if (id !== 'hardware' && id !== 'gpu') return Promise.resolve({ available: false, detail: '', reason: 'unknown feature.' });
            var run = id === 'hardware' ? probeHardware() : probeGpu();
            return run.then(function (res) {
                _probe[id] = res;
                // A stored '1' on a machine that can no longer do it must not
                // pretend to be on.
                if (!res.available && stored(id)) save(id, false);
                return res;
            });
        }
        return Promise.all([probe('hardware'), probe('gpu')]).then(function (all) {
            return { hardware: all[0], gpu: all[1] };
        });
    }

    /** On only when the user chose it AND the browser really gives it. */
    function enabled(id) {
        return stored(id) && !!(_probe[id] && _probe[id].available);
    }

    /** Options for a 2D canvas: GPU drawing when enabled, CPU when off. */
    function canvasOptions() {
        return { willReadFrequently: !enabled('hardware') };
    }

    function statusText(id, res) {
        var f = FEATURES[id];
        var on = stored(id) && res.available;
        if (id === 'hardware') {
            if (on) return 'Hardware acceleration is on — the browser draws with ' + res.detail + '.';
            if (res.available) {
                return 'Hardware acceleration is off. The browser can draw with ' + res.detail +
                    '; turn this on to let it. Off uses less GPU memory and power.';
            }
            return 'Cannot turn on hardware acceleration: ' + res.reason +
                ' In a browser, enable hardware acceleration in the browser settings (Chrome/Edge: Settings → System → ' +
                '"Use graphics acceleration when available"; Firefox: Settings → General → Performance → ' +
                '"Use hardware acceleration when available"), then reload this page. The desktop app always asks Chromium for it.' +
                (isShell() ? ' This machine offers no GPU to Chromium, so it stays off.' : '');
        }
        if (on) return 'GPU acceleration is on — Live Captions will run the speech model on ' + res.detail + ' (WebGPU).';
        if (res.available) {
            return 'GPU acceleration is off. WebGPU is available (' + res.detail +
                '); turn this on to run Live Captions on the GPU. Off keeps captions on the CPU and uses less memory and power.';
        }
        return 'Cannot turn on GPU acceleration: ' + res.reason +
            ' Live Captions stay on the CPU.' +
            (isShell() ? '' : ' Check that hardware acceleration is on in the browser settings and reload.');
    }

    function render(id, res) {
        var f = FEATURES[id];
        res = res || _probe[id];
        var toggle = document.getElementById(f.toggleId);
        var text = document.getElementById(f.statusId);
        if (toggle) toggle.checked = res ? (stored(id) && res.available) : false;
        if (text && res) text.textContent = statusText(id, res);
    }

    function notify(id) {
        if (id === 'gpu' && window.__captions && typeof window.__captions.applyHardwareAcceleration === 'function') {
            window.__captions.applyHardwareAcceleration();
        }
    }

    function setEnabled(id, on) {
        if (!FEATURES[id]) return Promise.resolve({ enabled: false, available: false, denied: true });
        if (!on) {
            save(id, false);
            notify(id);
            render(id);
            return probe(id).then(function (res) {
                render(id, res);
                return { enabled: false, available: res.available, denied: false };
            });
        }
        var text = document.getElementById(FEATURES[id].statusId);
        if (text) text.textContent = 'Asking the browser about ' + FEATURES[id].name + '…';
        return probe(id).then(function (res) {
            if (!res.available) {
                // Refuse: a switch that does nothing must not look on.
                save(id, false);
                render(id, res);
                if (text) text.textContent = 'Denied — ' + text.textContent;
                notify(id);
                return { enabled: false, available: false, denied: true, reason: res.reason };
            }
            save(id, true);
            render(id, res);
            notify(id);
            return { enabled: true, available: true, denied: false, detail: res.detail };
        });
    }

    window.HardwareAcceleration = {
        enabled: enabled,
        setEnabled: setEnabled,
        probe: probe,
        canvasOptions: canvasOptions,
        available: function (id) { return !!(_probe[id] && _probe[id].available); },
        lastProbe: function (id) { return id ? (_probe[id] || null) : _probe; },
    };

    document.addEventListener('DOMContentLoaded', function () {
        Object.keys(FEATURES).forEach(function (id) {
            var f = FEATURES[id];
            var toggle = document.getElementById(f.toggleId);
            var text = document.getElementById(f.statusId);
            if (!toggle && !text) return;
            if (toggle) {
                toggle.checked = false;   // default off until the probe says it can be on
                toggle.addEventListener('change', function () { setEnabled(id, this.checked); });
            }
            probe(id).then(function (res) {
                render(id, res);
                if (stored(id) && res.available) notify(id);
            });
        });
    });
})();
