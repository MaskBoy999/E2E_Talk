// crypto-worker.js — runs libsodium + crypto.js off the main thread.
// Loaded via new Worker('crypto-worker.js'). Receives messages:
//   { id, op: 'encrypt', fileKey, chunk, chunkIndex, fileId, totalChunks }
//   { id, op: 'decrypt', fileKey, chunk, chunkIndex, fileId, totalChunks }
// Replies with { id, ok: true, result: Uint8Array } or { id, ok: false, error }.
// crypto.js references `window` at module load; in a worker, `self` is the
// global scope, so alias window -> self before loading it.
self.window = self;
importScripts('libsodium-sumo.js', 'libsodium-wrappers.js', 'crypto.js');

self.onmessage = async function (e) {
    const msg = e.data;
    try {
        // libsodium-wrappers requires sodium.ready before any API call.
        if (typeof sodium !== 'undefined' && sodium.ready && typeof sodium.ready.then === 'function') {
            await sodium.ready;
        }
        let result;
        if (msg.op === 'encrypt') {
            result = E2ECrypto.encryptFileChunk(msg.fileKey, msg.chunk, msg.chunkIndex, msg.fileId, msg.totalChunks);
        } else if (msg.op === 'decrypt') {
            result = E2ECrypto.decryptFileChunk(msg.fileKey, msg.chunk, msg.chunkIndex, msg.fileId, msg.totalChunks);
        } else {
            throw new Error('unknown op: ' + msg.op);
        }
        // Transfer the result buffer to avoid copying.
        self.postMessage({ id: msg.id, ok: true, result: result }, [result.buffer]);
    } catch (err) {
        self.postMessage({ id: msg.id, ok: false, error: (err && err.message) ? err.message : String(err) });
    }
};
