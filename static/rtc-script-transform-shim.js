// =====================================================================
// rtc-script-transform-shim.js — RTCRtpScriptTransform polyfill for
// browsers that only implement Chrome's legacy createEncodedStreams()
// (Chrome/Edge before 141). The app itself always uses the standard
// RTCRtpScriptTransform; this bridge lets the same e2ee-worker.js run
// there via the shim message protocol ({ rtctransform: ... }).
//
// Based on the adapter shim by Jan-Ivar Bruaroey (webrtcHacks/adapter
// #1145, W3C webrtc-encoded-transform). No-ops when the standard API
// exists (Chrome 141+, Firefox 117+, Safari 15.4+) or when the engine
// has neither API (fail-closed E2EE stays in effect).
// =====================================================================
(function () {
    'use strict';
    var w = window;
    if (w.RTCRtpScriptTransform) return;
    if (!w.RTCRtpSender || !w.RTCRtpReceiver) return;
    if (typeof w.RTCRtpSender.prototype.createEncodedStreams !== 'function') return;
    if (('transform' in w.RTCRtpSender.prototype) || ('transform' in w.RTCRtpReceiver.prototype)) return;

    w.__e2eRtpScriptTransformShim = true;

    w.RTCRtpScriptTransform = function RTCRtpScriptTransform(worker, options, transfer) {
        this._worker = worker;
        this._options = options;
        this._transfer = transfer;
    };

    var prop = {
        get: function () {
            return this._transform || null;
        },
        set: function (transform) {
            if (transform && !(transform instanceof w.RTCRtpScriptTransform)) {
                throw new TypeError('expected RTCRtpScriptTransform');
            }
            this._transform = transform || null;
            if (!transform) return;
            var streams = this.createEncodedStreams();
            transform._worker.postMessage({
                rtctransform: {
                    readable: streams.readable,
                    writable: streams.writable,
                    options: transform._options,
                },
            }, [streams.readable, streams.writable].concat(transform._transfer || []));
        },
    };
    Object.defineProperty(w.RTCRtpSender.prototype, 'transform', prop);
    Object.defineProperty(w.RTCRtpReceiver.prototype, 'transform', prop);
})();
