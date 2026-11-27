// The one loader for the post-quantum layer (ML-KEM-768 / ML-DSA-65).
//
// index.html loads this as a deferred module script, and a module script must
// finish before DOMContentLoaded — so `window.NoblePQ` exists before any app
// handler can run. That closes a real race: `envelopeEncrypt` refuses to write a
// classical-only envelope for a peer that has a PQ key (`PQ_NOT_READY`), and the
// first action after the login → index.html redirect (create a server, send a
// message) could otherwise land in the window where the import had not resolved.
//
// Pages that do not preload (login.html, pairing) get this same module from
// `E2ECrypto.pqReady()`'s dynamic import, so there is one loader and one shape.
import { ml_kem768 } from './libs/noble-post-quantum-0.7.1-ml-kem.js';
import { ml_dsa65 } from './libs/noble-post-quantum-0.7.1-ml-dsa.js';

window.NoblePQ = { ml_kem768, ml_dsa65 };
