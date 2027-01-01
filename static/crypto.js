console.log('crypto.js v8 loaded - libsodium-wrappers-sumo (Streamlined E2EE)');
var E2ECrypto = (() => {
    // ---- sodium initialization ----
    // libsodium is loaded from static/libsodium-sumo.js and libsodium-wrappers.js BEFORE crypto.js.
    // sodium.ready resolves on the microtask queue, so by the time any
    // event handler runs, libsodium is fully initialized.

    // ---- Base64 helpers ----
    function arrayBufferToBase64(buffer) {
        const bytes = new Uint8Array(buffer);
        let binary = '';
        for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
        return btoa(binary);
    }
    function base64ToArrayBuffer(base64) {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return bytes.buffer;
    }
    function concatBuffers() {
        const bufs = [];
        for (let i = 0; i < arguments.length; i++) bufs.push(new Uint8Array(arguments[i]));
        let total = 0;
        for (const b of bufs) total += b.length;
        const r = new Uint8Array(total);
        let off = 0;
        for (const b of bufs) { r.set(b, off); off += b.length; }
        return r;
    }
    function equalBytes(a, b) {
        if (a.length !== b.length) return false;
        let diff = 0;
        for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
        return diff === 0;
    }

    // ---- Secure memory erasure (S7) ----
    // Zero out a Uint8Array/ArrayBuffer to prevent casual recovery via
    // devtools memory snapshots. JavaScript doesn't guarantee memory zeroing,
    // but fill(0) is the best we can do for defensive-in-depth.
    function _secureZero(arr) {
        if (!arr) return;
        if (arr instanceof ArrayBuffer) arr = new Uint8Array(arr);
        if (arr.fill) arr.fill(0);
    }

    // ---- Random bytes ----
    function randomBytes(n) {
        return sodium.randombytes_buf(n);
    }

    // ---- SHA-256 ----
    function sha256(message) {
        const msg = typeof message === 'string' ? new TextEncoder().encode(message) : new Uint8Array(message);
        return sodium.crypto_hash_sha256(msg);
    }
    function sha256Hex(data) {
        const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
        const hash = sha256(bytes);
        let hex = '';
        for (let i = 0; i < hash.length; i++) hex += hash[i].toString(16).padStart(2, '0');
        return hex;
    }

    // ---- Code tokens (friend / invite codes) ----
    // A code is never sent to the server. The client derives this deterministic
    // token over the code and a public domain separator; the server stores it
    // with its first 8 chars as the indexed bucket, so a lookup is one row
    // compare instead of a scan. The prefix is not a secret — possession of the
    // code is what grants access — and the token cannot be turned back into it.
    const CODE_TOKEN_PREFIX = 'E2Ecodev1|';
    function codeToken(code) {
        return sha256Hex(CODE_TOKEN_PREFIX + String(code || '').trim().toUpperCase());
    }
    function codeBucket(token) {
        return String(token || '').slice(0, 8);
    }

    // ---- HMAC-SHA256 (via libsodium) ----
    // libsodium's crypto_auth_hmacsha256 requires a 32-byte key.
    // If the key is shorter or longer, hash it down to 32 bytes first.
    function hmacSHA256(keyBytes, msgBytes) {
        let k = new Uint8Array(keyBytes);
        // Normalize key to 32 bytes (libsodium's one-shot API requires exactly 32 bytes)
        if (k.length !== 32) {
            if (window.__DEV_LOGS) {
                console.warn('hmacSHA256: non-32-byte key rehashed; new code should use hmacSHA256Strict');
            }
            k = sha256(k);
        }
        const m = new Uint8Array(msgBytes);
        return sodium.crypto_auth_hmacsha256(m, k);
    }

    // ---- HKDF-SHA256 (built on HMAC-SHA256) ----
    function hkdf(ikm, salt, info, len) {
        const prk = hmacSHA256(ikm, salt);
        const infoBytes = new TextEncoder().encode(info || '');
        let t = new Uint8Array(0);
        const lenNum = len || 32;
        const result = new Uint8Array(lenNum);
        let offset = 0;
        for (let i = 1; offset < lenNum; i++) {
            const input = new Uint8Array(t.length + infoBytes.length + 1);
            input.set(t);
            input.set(infoBytes, t.length);
            input[input.length - 1] = i;
            t = hmacSHA256(prk, input);
            const toCopy = Math.min(t.length, lenNum - offset);
            result.set(t.slice(0, toCopy), offset);
            offset += toCopy;
        }
        _secureZero(prk);
        return result.slice(0, lenNum);
    }

    // RFC 5869 HKDF-SHA256, for NEW derivations only.
    //
    // The legacy `hkdf` above computes prk = HMAC(key = IKM, msg = salt), which
    // is not what RFC 5869 specifies (prk = HMAC(key = salt, msg = IKM)). It
    // cannot be corrected in place: every DM key, envelope, PQ identity seed and
    // the legacy escrow key are a function of its output, so changing it would
    // re-key every account and make all stored history unreadable. New labels
    // use this one instead, so a future derivation is standard from day one.
    //
    // HMAC with an arbitrary-length key: libsodium's one-shot
    // crypto_auth_hmacsha256 requires exactly 32 bytes, and re-hashing a short
    // key is not HMAC. The streaming API takes any key length.
    function hmacAnyKey(keyBytes, msgBytes) {
        var st = sodium.crypto_auth_hmacsha256_init(new Uint8Array(keyBytes));
        sodium.crypto_auth_hmacsha256_update(st, new Uint8Array(msgBytes));
        return sodium.crypto_auth_hmacsha256_final(st);
    }

    function hkdf2(ikm, salt, info, len) {
        var ikmBytes = new Uint8Array(ikm);
        var saltBytes = salt == null ? new Uint8Array(32) : new Uint8Array(salt);
        var infoBytes = info instanceof Uint8Array ? info : new TextEncoder().encode(info || '');
        var prk = hmacAnyKey(saltBytes, ikmBytes);
        var lenNum = len || 32;
        var result = new Uint8Array(lenNum);
        var t = new Uint8Array(0);
        var offset = 0;
        for (var i = 1; offset < lenNum; i++) {
            var input = new Uint8Array(t.length + infoBytes.length + 1);
            input.set(t);
            input.set(infoBytes, t.length);
            input[input.length - 1] = i;
            t = hmacSHA256Strict(prk, input);
            var toCopy = Math.min(t.length, lenNum - offset);
            result.set(t.slice(0, toCopy), offset);
            offset += toCopy;
        }
        _secureZero(prk);
        return result.slice(0, lenNum);
    }

    // Same primitive as hmacSHA256, but refuses anything that is not a 32-byte
    // key instead of silently hashing it down. Use it in new call sites; the
    // legacy function stays lenient because invite/friend codes depend on it.
    function hmacSHA256Strict(key32, msgBytes) {
        var k = new Uint8Array(key32);
        if (k.length !== 32) {
            throw new Error('hmacSHA256Strict requires a 32-byte key (got ' + k.length + ')');
        }
        return sodium.crypto_auth_hmacsha256(new Uint8Array(msgBytes), k);
    }

    // ---- X25519 Key Generation ----
    function x25519GenerateKeyPair() {
        const kp = sodium.crypto_box_keypair();
        return { privateKey: new Uint8Array(kp.privateKey), publicKey: new Uint8Array(kp.publicKey) };
    }
    function x25519DerivePublicKey(privateKeyBytes) {
        return new Uint8Array(sodium.crypto_scalarmult_base(new Uint8Array(privateKeyBytes)));
    }
    function x25519SharedSecret(privateKeyBytes, publicKeyBytes) {
        return new Uint8Array(sodium.crypto_scalarmult(new Uint8Array(privateKeyBytes), new Uint8Array(publicKeyBytes)));
    }

    // ---- XChaCha20-Poly1305 AEAD (via libsodium) ----
    function _aeadEncryptRaw(plaintext, key, aad, nonce) {
        const p = plaintext instanceof Uint8Array ? plaintext : new Uint8Array(plaintext);
        const k = key instanceof Uint8Array ? key : new Uint8Array(key);
        const ad = aad instanceof Uint8Array ? aad : (aad ? new TextEncoder().encode(String(aad)) : null);
        const n = nonce || randomBytes(24);
        const ctWithTag = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(p, ad, null, n, k);
        return { ciphertext: new Uint8Array(ctWithTag), nonce: new Uint8Array(n) };
    }

    function _aeadDecryptRaw(combinedCiphertext, key, aad, nonce) {
        const ct = combinedCiphertext instanceof Uint8Array ? combinedCiphertext : new Uint8Array(combinedCiphertext);
        const k = key instanceof Uint8Array ? key : new Uint8Array(key);
        const ad = aad instanceof Uint8Array ? aad : (aad ? new TextEncoder().encode(String(aad)) : null);
        const n = nonce instanceof Uint8Array ? nonce : new Uint8Array(nonce);
        return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ct, ad, n, k);
    }

    // ---- Envelope Encryption (Static ECDH — Authenticated) ----
    // Classical ephemeral envelope helpers, used only by test fixtures to seed
    // server keys. Production key wrapping always uses envelopeEncrypt (hybrid v3).
    function envelopeEncryptRaw(plaintextBytes, recipientPublicKey) {
        const eph = x25519GenerateKeyPair();
        const shared = x25519SharedSecret(eph.privateKey, recipientPublicKey);
        _secureZero(eph.privateKey);
        const key = hkdf(shared, shared, 'e2e-envelope-v1', 32);
        _secureZero(shared);
        const enc = _aeadEncryptRaw(plaintextBytes, key, null, null);
        _secureZero(key);
        return {
            ciphertext: arrayBufferToBase64(enc.ciphertext),
            nonce: arrayBufferToBase64(enc.nonce),
            ephemeralPublicKey: arrayBufferToBase64(eph.publicKey)
        };
    }
    function envelopeDecryptRaw(ciphertextB64, nonceB64, ephemeralPublicKeyB64, recipientPrivateKey) {
        const ct = new Uint8Array(base64ToArrayBuffer(ciphertextB64));
        const n = new Uint8Array(base64ToArrayBuffer(nonceB64));
        const ephPub = new Uint8Array(base64ToArrayBuffer(ephemeralPublicKeyB64));
        const priv = new Uint8Array(recipientPrivateKey);
        const shared = x25519SharedSecret(priv, ephPub);
        _secureZero(priv);
        const key = hkdf(shared, shared, 'e2e-envelope-v1', 32);
        _secureZero(shared);
        const pt = _aeadDecryptRaw(ct, key, null, n);
        _secureZero(key);
        return pt;
    }

    // Authenticated hybrid envelope. There is no classical-only fallback: a
    // sender must have the recipient's ML-KEM identity key, and the receiver
    // accepts only the current hybrid format.
    function envelopeEncrypt(plaintext, recipientPublicKey, senderPrivateKey, recipientPqPublicKey, purpose, binding) {
        var selfWrap = false;
        try {
            var ownPub = x25519DerivePublicKey(senderPrivateKey);
            selfWrap = equalBytes(ownPub, new Uint8Array(recipientPublicKey));
        } catch (_) {}
        if (!recipientPqPublicKey && selfWrap) {
            if (!pqAvailable()) throw pqNotReadyError();
            recipientPqPublicKey = getIdentityPqKeyPair().publicKey;
        }
        if (!recipientPqPublicKey) {
            var required = new Error('Recipient has no ML-KEM identity key; refusing a classical-only envelope');
            required.code = 'PQ_REQUIRED';
            throw required;
        }
        if (!pqAvailable()) throw pqNotReadyError();
        return envelopeEncryptV3(plaintext, recipientPublicKey, senderPrivateKey, recipientPqPublicKey, purpose, binding);
    }

    function envelopeDecrypt(ciphertextB64, recipientPrivateKey, senderPublicKey, nonceB64, recipientPqSecretKey, binding) {
        var packed = new Uint8Array(base64ToArrayBuffer(ciphertextB64));
        if (!isPqEnvelopeV3(packed)) {
            throw new Error('Unsupported envelope format: hybrid v3 required');
        }
        if (!recipientPqSecretKey) {
            recipientPqSecretKey = getIdentityPqSecretKey();
        }
        return envelopeDecryptV3(packed, recipientPrivateKey, senderPublicKey, recipientPqSecretKey, binding);
    }

    // ================= Post-quantum hybrid layer (FIPS 203 ML-KEM-768) =================
    // The vendored @noble/post-quantum modules are ES modules, so they are
    // loaded by pq-preload.js — as a preloaded module script on the app document,
    // or through the dynamic import() in pqReady() below — and cached on
    // window.NoblePQ. They are served from this origin (static/libs/*), so the
    // page CSP applies and no third-party origin ever sees a key operation. The
    // import is kicked off at load time and re-tried on use.
    var PQ_IDENTITY_LABEL = 'e2e:pq-identity-seed:v1';
    // Envelope v2 is refused by envelopeDecrypt; only hybrid v3 is accepted.
    // The v2 magic and encoder remain only so the regression suite can build a
    // real v2 envelope and prove that it is rejected.
    var PQ_ENVELOPE_MAGIC = new Uint8Array([0x45, 0x32, 0x45, 0x50, 0x51, 0x76, 0x32, 0x7c]); // "E2EPQv2|"
    // v3 (audit A4) adds a purpose label *inside* the header, so the key that
    // wraps a server key cannot open the same bytes replayed as, say, a file key
    // or a DM key. Embedding the label means no decrypt call site has to know
    // what it is opening: the envelope tells it. Only v3 is accepted; v2
    // envelopes are refused.
    var PQ_ENVELOPE_MAGIC_V3 = new Uint8Array([0x45, 0x32, 0x45, 0x50, 0x51, 0x76, 0x33, 0x7c]); // "E2EPQv3|"
    var PQ_ENVELOPE_PURPOSE_BYTES = 16;
    var PQ_ENVELOPE_BINDING_BYTES = 32;

    function hasMagic(packed, magic) {
        if (!packed || packed.length < magic.length) return false;
        for (var i = 0; i < magic.length; i++) {
            if (packed[i] !== magic[i]) return false;
        }
        return true;
    }

    // ASCII, lower-case, bounded: the purpose is authenticated data, not a
    // command, so anything that sanitizes to nothing collapses to a safe 'key'.
    //
    // The field is 16 bytes and is authenticated by the envelope tag, so the
    // value must never be truncated: two future labels sharing the first 16
    // bytes would become interchangeable (the same key could open one as the
    // other). Today's labels are all much shorter, so rejecting the over-long
    // case only catches a mistake at development time.
    function normalizeEnvelopePurpose(purpose) {
        var s = String(purpose || 'key').toLowerCase().replace(/[^a-z0-9-]/g, '');
        if (!s) return 'key';
        if (s.length > PQ_ENVELOPE_PURPOSE_BYTES) {
            throw new Error('envelope purpose longer than ' + PQ_ENVELOPE_PURPOSE_BYTES + ' bytes: ' + s);
        }
        return s;
    }
    var PQ_MLKEM768_CT_BYTES = 1088;
    var _pqImportPromise = null;
    var _pqIdentityCacheKey = null;
    var _pqIdentityCache = null;

    function pqReady() {
        if (window.NoblePQ && window.NoblePQ.ml_kem768) return Promise.resolve(window.NoblePQ);
        // pq-preload.js is the one place that knows which vendored modules make up
        // the layer and what shape it is exposed under. index.html loads it as a
        // deferred module script so it has already run before the app does; every
        // other page (login, pairing) reaches the same file through this import.
        // One loader means a page that preloads and a page that does not cannot
        // end up with different modules or a different object shape.
        if (!_pqImportPromise) {
            _pqImportPromise = import('./pq-preload.js').then(function () {
                if (!window.NoblePQ || !window.NoblePQ.ml_kem768) {
                    throw new Error('pq-preload.js did not install window.NoblePQ');
                }
                return window.NoblePQ;
            }).catch(function (e) {
                _pqImportPromise = null;
                throw e;
            });
        }
        return _pqImportPromise;
    }
    function pqAvailable() {
        return !!(window.NoblePQ && window.NoblePQ.ml_kem768);
    }
    try { pqReady().catch(function () {}); } catch (_) {}

    // ML-KEM identity keypair. Generated once with independent randomness at
    // registration and carried in the password-encrypted key blob to the
    // account's other devices. It must NOT be derived from the X25519 private
    // key: a quantum computer that recovers X25519 would then recover the PQ
    // secret too and open every recorded hybrid envelope.
    function generatePqIdentityKeyPair() {
        if (!pqAvailable()) throw new Error('Post-quantum library not loaded yet');
        var kp = window.NoblePQ.ml_kem768.keygen();
        return {
            publicKey: new Uint8Array(kp.publicKey),
            secretKey: new Uint8Array(kp.secretKey)
        };
    }
    function pqIdentityStorageKeys(accountId) {
        var suffix = identityStorageSuffix(accountId);
        if (!suffix) return null;
        return {
            priv: 'e2e_identity_pq_private_' + suffix,
            pub: 'e2e_identity_pq_public_' + suffix
        };
    }
    function saveIdentityPqKeyPair(kp, accountId) {
        var keys = pqIdentityStorageKeys(accountId);
        if (!keys) throw new Error('Cannot save PQ identity key without account id');
        if (!kp || !kp.publicKey || !kp.secretKey) throw new Error('Invalid PQ identity keypair');
        localStorage.setItem(keys.priv, arrayBufferToBase64(kp.secretKey));
        localStorage.setItem(keys.pub, arrayBufferToBase64(kp.publicKey));
        _pqIdentityCacheKey = null;
        _pqIdentityCache = null;
    }
    function getIdentityPqKeyPair(accountId) {
        if (!pqAvailable()) throw new Error('Post-quantum library not loaded yet');
        var keys = pqIdentityStorageKeys(accountId);
        if (!keys) throw new Error('No account selected for PQ identity key');
        var pubB64 = localStorage.getItem(keys.pub);
        var privB64 = localStorage.getItem(keys.priv);
        if (!pubB64 || !privB64) throw new Error('PQ identity key is not available on this device');
        var cacheKey = pubB64;
        if (_pqIdentityCacheKey === cacheKey && _pqIdentityCache) return _pqIdentityCache;
        _pqIdentityCacheKey = cacheKey;
        _pqIdentityCache = {
            publicKey: new Uint8Array(base64ToArrayBuffer(pubB64)),
            secretKey: new Uint8Array(base64ToArrayBuffer(privB64))
        };
        return _pqIdentityCache;
    }
    function getIdentityPqPublicKeyB64(accountId) {
        return arrayBufferToBase64(getIdentityPqKeyPair(accountId).publicKey);
    }
    function getIdentityPqSecretKey(accountId) {
        return getIdentityPqKeyPair(accountId).secretKey;
    }

    function isPqEnvelope(packed) {
        if (!packed || packed.length < PQ_ENVELOPE_MAGIC.length + PQ_MLKEM768_CT_BYTES + 24 + 16) return false;
        return hasMagic(packed, PQ_ENVELOPE_MAGIC);
    }

    function isPqEnvelopeV3(packed) {
        if (!packed || packed.length < PQ_ENVELOPE_MAGIC_V3.length + PQ_ENVELOPE_PURPOSE_BYTES + PQ_ENVELOPE_BINDING_BYTES + PQ_MLKEM768_CT_BYTES + 24 + 16) return false;
        return hasMagic(packed, PQ_ENVELOPE_MAGIC_V3);
    }

    // Hybrid envelope key. Both sides compute:
    //   dh = X25519 leg (sender static private × recipient static public) —
    //        this is what authenticates the sender
    //   ss = ML-KEM-768 encapsulation to the recipient's PQ public key —
    //        this is what keeps a recorded envelope safe from a future
    //        quantum computer that breaks X25519 alone
    //   ikm = dh || ss || kemCiphertext || senderPub || recipientPub
    // The KEM ciphertext and both public keys are bound into the KDF, so the
    // halves cannot be mixed and matched between envelopes.
    function _pqEnvelopeKey(dh, ss, kemCt, senderPub, recipientPub) {
        var ikm = concatBuffers(dh, ss, kemCt, senderPub, recipientPub);
        var salt = new TextEncoder().encode('e2e-envelope-v2');
        var key = hkdf(ikm, salt, 'e2e-envelope-v2', 32);
        _secureZero(ikm);
        return key;
    }

    function _pqEnvelopeKeyV3(dh, ss, kemCt, senderPub, recipientPub, purpose, bindingHash) {
        var ikm = concatBuffers(dh, ss, kemCt, senderPub, recipientPub);
        var bhex = '';
        for (var i = 0; i < bindingHash.length; i++) bhex += ('0' + bindingHash[i].toString(16)).slice(-2);
        var label = 'e2e-envelope-v3|' + purpose + '|' + bhex;
        var salt = new TextEncoder().encode(label);
        var key = hkdf(ikm, salt, label, 32);
        _secureZero(ikm);
        return key;
    }

    // Optional context binding (e.g. server id + key version). It is hashed
    // into a 32-byte header and mixed into the KDF, so an envelope cannot be
    // replayed under a different server or key version.
    function _envelopeBindingHash(binding) {
        var out = new Uint8Array(PQ_ENVELOPE_BINDING_BYTES);
        if (binding) {
            var digest = sodium.crypto_hash_sha256(new TextEncoder().encode(String(binding)));
            out.set(digest.subarray(0, PQ_ENVELOPE_BINDING_BYTES), 0);
        }
        return out;
    }
    function serverKeyBinding(serverId, version) {
        if (!serverId || !Number.isInteger(version) || version < 1) {
            throw new Error('serverKeyBinding requires a server id and positive key version');
        }
        return 'server-key|' + serverId + '|' + version;
    }
    function dmKeyBinding(dmChannelId, version) {
        if (!dmChannelId || !Number.isInteger(version) || version < 1) {
            throw new Error('dmKeyBinding requires a DM channel id and positive key version');
        }
        return 'dm-key|' + dmChannelId + '|' + version;
    }

    function _purposeHeaderBytes(purpose) {
        var out = new Uint8Array(PQ_ENVELOPE_PURPOSE_BYTES);
        var enc = new TextEncoder().encode(purpose);
        out.set(enc.slice(0, PQ_ENVELOPE_PURPOSE_BYTES));
        return out;
    }

    // v2 wire format. This encoder is test-only: it builds v2 envelopes so the
    // regression suite can prove envelopeDecrypt refuses them.
    //   magic(8) || ML-KEM-768 ciphertext(1088) || nonce(24) || AEAD ciphertext
    function envelopeEncryptV2(plaintext, recipientPublicKey, senderPrivateKey, recipientPqPublicKey) {
        if (!pqAvailable()) throw new Error('Post-quantum library not loaded yet');
        var senderPub = x25519DerivePublicKey(senderPrivateKey);
        var dh = x25519SharedSecret(senderPrivateKey, recipientPublicKey);
        var enc = window.NoblePQ.ml_kem768.encapsulate(recipientPqPublicKey);
        var kemCt = new Uint8Array(enc.cipherText);
        var ss = new Uint8Array(enc.sharedSecret);
        if (kemCt.length !== PQ_MLKEM768_CT_BYTES) throw new Error('Unexpected ML-KEM ciphertext size');
        var key = _pqEnvelopeKey(dh, ss, kemCt, senderPub, recipientPublicKey);
        _secureZero(dh);
        _secureZero(ss);
        var pt = typeof plaintext === 'string' ? new TextEncoder().encode(plaintext) : new Uint8Array(plaintext);
        var nonce = randomBytes(24);
        var aead = _aeadEncryptRaw(pt, key, null, nonce);
        _secureZero(key);
        var packed = concatBuffers(PQ_ENVELOPE_MAGIC, kemCt, nonce, aead.ciphertext);
        return {
            ciphertext: arrayBufferToBase64(packed),
            nonce: arrayBufferToBase64(nonce),
            pq: true
        };
    }

    // v3 wire format:
    //   magic(8) || purpose(16, NUL-padded ASCII) || ML-KEM ct(1088) || nonce(24) || AEAD ct
    // The purpose is inside the authenticated key derivation, not merely parsed:
    // an envelope replayed into another field derives a different key and fails
    // the AEAD tag.
    function envelopeEncryptV3(plaintext, recipientPublicKey, senderPrivateKey, recipientPqPublicKey, purpose, binding) {
        if (!pqAvailable()) throw new Error('Post-quantum library not loaded yet');
        var normalized = normalizeEnvelopePurpose(purpose);
        var bindingHash = _envelopeBindingHash(binding);
        var senderPub = x25519DerivePublicKey(senderPrivateKey);
        var dh = x25519SharedSecret(senderPrivateKey, recipientPublicKey);
        var enc = window.NoblePQ.ml_kem768.encapsulate(recipientPqPublicKey);
        var kemCt = new Uint8Array(enc.cipherText);
        var ss = new Uint8Array(enc.sharedSecret);
        if (kemCt.length !== PQ_MLKEM768_CT_BYTES) throw new Error('Unexpected ML-KEM ciphertext size');
        var key = _pqEnvelopeKeyV3(dh, ss, kemCt, senderPub, recipientPublicKey, normalized, bindingHash);
        _secureZero(dh);
        _secureZero(ss);
        var pt = typeof plaintext === 'string' ? new TextEncoder().encode(plaintext) : new Uint8Array(plaintext);
        var nonce = randomBytes(24);
        var aead = _aeadEncryptRaw(pt, key, null, nonce);
        _secureZero(key);
        var packed = concatBuffers(PQ_ENVELOPE_MAGIC_V3, _purposeHeaderBytes(normalized), bindingHash, kemCt, nonce, aead.ciphertext);
        return {
            ciphertext: arrayBufferToBase64(packed),
            nonce: arrayBufferToBase64(nonce),
            pq: true,
            purpose: normalized
        };
    }

    function envelopeDecryptV3(packed, recipientPrivateKey, senderPublicKey, recipientPqSecretKey, binding) {
        if (!pqAvailable()) throw new Error('Post-quantum library not loaded yet');
        var off = PQ_ENVELOPE_MAGIC_V3.length;
        var purposeBytes = packed.slice(off, off + PQ_ENVELOPE_PURPOSE_BYTES);
        off += PQ_ENVELOPE_PURPOSE_BYTES;
        var purpose = new TextDecoder().decode(purposeBytes).replace(/\u0000+$/, '');
        var bindingHash = packed.slice(off, off + PQ_ENVELOPE_BINDING_BYTES);
        off += PQ_ENVELOPE_BINDING_BYTES;
        var expectedBinding = _envelopeBindingHash(binding);
        var bindingOk = true;
        for (var bi = 0; bi < PQ_ENVELOPE_BINDING_BYTES; bi++) {
            if (bindingHash[bi] !== expectedBinding[bi]) { bindingOk = false; break; }
        }
        if (!bindingOk) throw new Error('Envelope binding mismatch');
        var kemCt = packed.slice(off, off + PQ_MLKEM768_CT_BYTES);
        off += PQ_MLKEM768_CT_BYTES;
        var nonce = packed.slice(off, off + 24);
        off += 24;
        var ct = packed.slice(off);
        var dh = x25519SharedSecret(recipientPrivateKey, senderPublicKey);
        var ss = new Uint8Array(window.NoblePQ.ml_kem768.decapsulate(kemCt, recipientPqSecretKey));
        var recipientPub = x25519DerivePublicKey(recipientPrivateKey);
        var key = _pqEnvelopeKeyV3(dh, ss, kemCt, senderPublicKey, recipientPub, purpose, bindingHash);
        _secureZero(dh);
        _secureZero(ss);
        var pt = _aeadDecryptRaw(ct, key, null, nonce);
        _secureZero(key);
        return pt;
    }

    // Defensive wrappers for call sites. These never throw: a peer with no
    // published PQ key is reported as such (there is no classical-only
    // fallback), while a *present* key is returned even before the library
    // loads, so envelopeEncrypt can refuse the downgrade instead of guessing.
    var PQ_MLKEM768_PUB_BYTES = 1184;
    function pqPublicKeyFromB64(b64) {
        // Deliberately not gated on pqAvailable(): whether a recipient is
        // PQ-capable is a property of their account, not of this tab's load
        // progress. Gating it here would make a still-loading library look
        // exactly like a peer with no PQ key.
        if (!b64) return null;
        try {
            var bytes = new Uint8Array(base64ToArrayBuffer(b64));
            return bytes.length === PQ_MLKEM768_PUB_BYTES ? bytes : null;
        } catch (_) { return null; }
    }

    // Thrown when the PQ layer is not ready. Callers surface it as "try again"
    // rather than sending a classical-only envelope.
    function pqNotReadyError() {
        var err = new Error('Post-quantum layer not ready — refusing to send a classical-only envelope');
        err.code = 'PQ_NOT_READY';
        return err;
    }

    // How a peer's published key reads from here: 'hybrid' when the account has
    // an ML-KEM-768 key, 'legacy' when it has none. envelopeEncrypt refuses to
    // create an envelope for a peer without a PQ key.
    function pqPeerState(pqPublicKeyB64) {
        return pqPublicKeyFromB64(pqPublicKeyB64) ? 'hybrid' : 'legacy';
    }
    function identityPqPublicKeyOrNull() {
        if (!pqAvailable()) return null;
        try { return getIdentityPqPublicKeyB64(); } catch (_) { return null; }
    }
    function identityPqSecretKeyOrNull() {
        if (!pqAvailable()) return null;
        try { return getIdentityPqSecretKey(); } catch (_) { return null; }
    }

    // ---- Offline notification escrow (server → identity key) ----
    // v2: v2:epk_b64:kem_ct_b64:nonce_b64:ct_b64    key = SHA-256(label || dh
    //      || ss || kem_ct || epk || recipient_pub) — hybrid X25519 + ML-KEM.
    // Only v2 is accepted. The expression is byte-for-byte the one Rust
    // computes in db.rs::encrypt_notification_payload; a mixed-and-matched KEM
    // ciphertext fails the AEAD tag.
    function decryptEscrowPayload(encryptedPayload, identityKeyPair, identityPqSecretKey) {
        if (!encryptedPayload || typeof encryptedPayload !== 'string') return null;
        if (!identityKeyPair || !identityKeyPair.privateKey || !identityKeyPair.publicKey) return null;
        var parts = encryptedPayload.split(':');
        try {
            if (parts[0] !== 'v2' || parts.length < 5 || !identityPqSecretKey || !pqAvailable()) return null;
            var epk = new Uint8Array(base64ToArrayBuffer(parts[1]));
            var kemCt = new Uint8Array(base64ToArrayBuffer(parts[2]));
            var nonceB64 = parts[3];
            var ctB64 = parts.slice(4).join(':');
            var dh = x25519SharedSecret(identityKeyPair.privateKey, epk);
            var ss = new Uint8Array(window.NoblePQ.ml_kem768.decapsulate(kemCt, identityPqSecretKey));
            var ikm = concatBuffers(
                new TextEncoder().encode('e2e-escrow-v2|'), dh, ss, kemCt, epk,
                new Uint8Array(identityKeyPair.publicKey)
            );
            var key = sha256(ikm);
            _secureZero(dh);
            _secureZero(ss);
            _secureZero(ikm);
            var raw = aeadDecrypt(ctB64, key, nonceB64);
            _secureZero(key);
            return raw ? new TextDecoder().decode(raw) : null;
        } catch (e) {
            return null;
        }
    }

    // ---- Simplified AEAD with AAD support ----
    function aeadEncrypt(plaintext, key, aad) {
        const pt = typeof plaintext === 'string' ? new TextEncoder().encode(plaintext) : new Uint8Array(plaintext);
        const k = key instanceof Uint8Array ? key : new Uint8Array(key);
        const enc = _aeadEncryptRaw(pt, k, aad || null, null);
        return { ciphertext: arrayBufferToBase64(enc.ciphertext), nonce: arrayBufferToBase64(enc.nonce) };
    }

    function aeadDecrypt(ciphertextB64, key, nonceB64, aad) {
        const ct = new Uint8Array(base64ToArrayBuffer(ciphertextB64));
        const k = key instanceof Uint8Array ? key : new Uint8Array(key);
        const n = new Uint8Array(base64ToArrayBuffer(nonceB64));
        return _aeadDecryptRaw(ct, k, aad || null, n);
    }

    // ---- Soundboard byte-level encryption (server key) ----
    // encryptBytesForServer: encrypt raw bytes (Uint8Array) with server key
    function encryptBytesForServer(plaintext, serverId) {
        const key = getServerKey(serverId);
        if (!key) throw new Error('No server key for ' + serverId);
        const pt = plaintext instanceof Uint8Array ? plaintext : new Uint8Array(plaintext);
        const k = key instanceof Uint8Array ? key : new Uint8Array(key);
        const enc = _aeadEncryptRaw(pt, k, null, null);
        return { ciphertext: arrayBufferToBase64(enc.ciphertext), nonce: arrayBufferToBase64(enc.nonce) };
    }

    // decryptBytesForServer: decrypt ciphertext bytes with server key, returns Uint8Array
    function decryptBytesForServer(ciphertextB64, nonceB64, serverId) {
        const key = getServerKey(serverId);
        if (!key) throw new Error('No server key for ' + serverId);
        const ct = new Uint8Array(base64ToArrayBuffer(ciphertextB64));
        const k = key instanceof Uint8Array ? key : new Uint8Array(key);
        const n = new Uint8Array(base64ToArrayBuffer(nonceB64));
        return _aeadDecryptRaw(ct, k, null, n);
    }

    // ---- Key Generation ----
    function generateIdentityKeyPair() { return x25519GenerateKeyPair(); }
    // Human-typable code alphabet: no 0/O/1/I, so a code can be read aloud.
    // Codes are random draws, never user choices, which is why a draw that is
    // already taken is silently redrawn instead of reported.
    var CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    function randomCode(len) {
        var rnd = randomBytes(len);
        var out = '';
        for (var i = 0; i < len; i++) out += CODE_ALPHABET[rnd[i] % CODE_ALPHABET.length];
        return out;
    }

    function generateSymmetricKey() { return randomBytes(32); }

    // ---- Media Frame Encryption (WebRTC Insertable Streams) ----
    function encryptMediaFrame(frameData, key, frameId) {
        const aad = typeof frameId === 'number'
            ? new Uint8Array([frameId & 0xff, (frameId >> 8) & 0xff])
            : new TextEncoder().encode(String(frameId));
        const enc = _aeadEncryptRaw(frameData, key, aad, null);
        return concatBuffers(enc.nonce, enc.ciphertext);
    }

    function decryptMediaFrame(encryptedFrame, key, frameId) {
        if (encryptedFrame.length < 40) throw new Error('Encrypted frame too short');
        const nonce = encryptedFrame.slice(0, 24);
        const ct = encryptedFrame.slice(24);
        const aad = typeof frameId === 'number'
            ? new Uint8Array([frameId & 0xff, (frameId >> 8) & 0xff])
            : new TextEncoder().encode(String(frameId));
        return _aeadDecryptRaw(ct, key, aad, nonce);
    }

    // ---- Encrypt with Password (Argon2id + AEAD) ----
    // The Argon2id cost is a parameter, not a hardcoded constant, because the
    // key blob carries it (see encryptKeyBundle). Everything else — hash key,
    // friend code, vault ticket, appearance payload, admin backup — keeps the
    // MODERATE cost and the same on-disk shape, so those formats are untouched.
    // libsodium fixes Argon2's parallelism at 1, so there is no `p` to store.
    // Getters, not values: libsodium-wrappers fills its constants in only after
    // `sodium.ready`, so reading them at script load yields undefined.
    const PW_KDF_MODERATE = {
        get m() { return sodium.crypto_pwhash_MEMLIMIT_MODERATE; },
        get t() { return sodium.crypto_pwhash_OPSLIMIT_MODERATE; }
    };

    function _encryptWithPwhash(plaintext, password, kdf) {
        const salt = randomBytes(16);
        const pwdBytes = new TextEncoder().encode(password);
        const key = sodium.crypto_pwhash(
            32, pwdBytes, salt,
            kdf.t,
            kdf.m,
            sodium.crypto_pwhash_ALG_ARGON2ID13
        );
        _secureZero(pwdBytes);
        const ptB64 = arrayBufferToBase64(new TextEncoder().encode(plaintext).buffer);
        const ptBytes = new TextEncoder().encode(ptB64);
        const enc = _aeadEncryptRaw(ptBytes, key, null, null);
        _secureZero(key);
        return {
            encrypted_private_key: arrayBufferToBase64(enc.ciphertext),
            salt: arrayBufferToBase64(salt),
            nonce: arrayBufferToBase64(enc.nonce)
        };
    }

    function _decryptWithPwhash(encryptedB64, password, saltB64, nonceB64, kdf) {
        const ct = new Uint8Array(base64ToArrayBuffer(encryptedB64));
        const n = new Uint8Array(base64ToArrayBuffer(nonceB64));
        const salt = new Uint8Array(base64ToArrayBuffer(saltB64));
        const pwdBytes = new TextEncoder().encode(password);
        const key = sodium.crypto_pwhash(
            32, pwdBytes, salt,
            kdf.t,
            kdf.m,
            sodium.crypto_pwhash_ALG_ARGON2ID13
        );
        _secureZero(pwdBytes);
        _secureZero(salt);
        try {
            const ptBytes = _aeadDecryptRaw(ct, key, null, n);
            _secureZero(key);
            _secureZero(ct);
            _secureZero(n);
            return new TextDecoder().decode(new Uint8Array(base64ToArrayBuffer(new TextDecoder().decode(ptBytes))));
        } catch (_) { _secureZero(key); _secureZero(ct); _secureZero(n); return null; }
    }

    function encryptWithPassword(plaintext, password) {
        return _encryptWithPwhash(plaintext, password, PW_KDF_MODERATE);
    }

    function decryptWithPassword(encryptedB64, password, saltB64, nonceB64) {
        return _decryptWithPwhash(encryptedB64, password, saltB64, nonceB64, PW_KDF_MODERATE);
    }

    // ---- Profile Data Key (for sharing encrypted profile data) ----
    function generateProfileDataKey() {
        return randomBytes(32);
    }

    function encryptProfileData(jsonString, key) {
        const pt = new TextEncoder().encode(jsonString);
        const enc = _aeadEncryptRaw(pt, key, null, null);
        return { ciphertext: arrayBufferToBase64(enc.ciphertext), nonce: arrayBufferToBase64(enc.nonce) };
    }

    function decryptProfileData(ciphertextB64, nonceB64, key) {
        const ct = new Uint8Array(base64ToArrayBuffer(ciphertextB64));
        const n = new Uint8Array(base64ToArrayBuffer(nonceB64));
        const k = key instanceof Uint8Array ? key : new Uint8Array(key);
        const pt = _aeadDecryptRaw(ct, k, null, n);
        _secureZero(ct);
        _secureZero(n);
        if (!pt) return null;
        return JSON.parse(new TextDecoder().decode(pt));
    }

    // ---- HMAC hex (for invite/friend codes) ----
    function hmacHex(keyBytesOrB64, dataString) {
        let keyBytes;
        let _ownedKey = false;
        if (typeof keyBytesOrB64 === 'string' && keyBytesOrB64.length > 32 && /[+\/=]/.test(keyBytesOrB64)) {
            // Base64-encoded key (contains base64-specific chars)
            keyBytes = new Uint8Array(base64ToArrayBuffer(keyBytesOrB64));
            _ownedKey = true;
        } else if (keyBytesOrB64 instanceof Uint8Array) {
            keyBytes = keyBytesOrB64;
        } else {
            keyBytes = new TextEncoder().encode(keyBytesOrB64);
            _ownedKey = true;
        }
        const dataBytes = new TextEncoder().encode(dataString);
        const hash = hmacSHA256(keyBytes, dataBytes);
        if (_ownedKey) _secureZero(keyBytes);
        let hex = '';
        for (let i = 0; i < hash.length; i++) hex += hash[i].toString(16).padStart(2, '0');
        return hex;
    }

    // ---- F3: replay-resistant login signing ----
    // The legacy login credential is K = HMAC-SHA256(hash_key, password) and was
    // sent verbatim on every login, so one captured request was a permanent
    // password-equivalent. Supported clients now derive a deterministic Ed25519
    // keypair from the same secret instead:
    //     seed = HMAC-SHA256(key = K, msg = "e2e:login-signing-seed:v1")
    // Every device that can already log in (it has hash_key + password) derives
    // the same keypair, so the multi-device one-account model is unchanged. The
    // server stores only the PUBLIC half and challenges every login with a
    // single-use nonce, which the client signs — a captured login request
    // carries nothing replayable.
    var LOGIN_SIGNING_SEED_LABEL = 'e2e:login-signing-seed:v1';
    // PQ Phase 2 — ML-DSA-65 half of the hybrid login signature. A separate
    // domain-separation label so the PQ seed never equals the Ed25519 seed.
    var LOGIN_PQ_SIGNING_SEED_LABEL = 'e2e:login-signing-seed:pq:v1';
    var LOGIN_PQ_PUBLIC_KEY_BYTES = 1952;

    function loginSigningSeed(hashKeyBytes, password) {
        // libsodium's hmacsha256 takes exactly a 32-byte key; K is 32 bytes.
        var k = hmacSHA256(hashKeyBytes, new TextEncoder().encode(password));
        var seed = hmacSHA256(k, new TextEncoder().encode(LOGIN_SIGNING_SEED_LABEL));
        _secureZero(k);
        return seed;
    }

    function deriveLoginKeypair(hashKeyBytes, password) {
        var seed = loginSigningSeed(hashKeyBytes, password);
        var kp = sodium.crypto_sign_seed_keypair(seed);
        _secureZero(seed);
        return {
            publicKey: arrayBufferToBase64(kp.publicKey),
            privateKey: new Uint8Array(kp.privateKey)
        };
    }

    function deriveLoginPublicKey(hashKeyBytes, password) {
        var kp = deriveLoginKeypair(hashKeyBytes, password);
        _secureZero(kp.privateKey);
        return kp.publicKey;
    }

    // Deterministic ML-DSA-65 login keypair from (hash_key, password). Same
    // property as the Ed25519 half: every device of one account derives the
    // same key without syncing anything, and the server stores only the public
    // half. Throws when the vendored library has not loaded — callers await
    // pqReady() first, and a missing library is a hard failure for v2 accounts
    // (there is no silent downgrade to Ed25519-only).
    function deriveLoginPqKeypair(hashKeyBytes, password) {
        if (!pqAvailable()) throw new Error('Post-quantum library not loaded yet');
        var k = hmacSHA256(hashKeyBytes, new TextEncoder().encode(password));
        var seed = hmacSHA256(k, new TextEncoder().encode(LOGIN_PQ_SIGNING_SEED_LABEL));
        _secureZero(k);
        var kp = window.NoblePQ.ml_dsa65.keygen(seed);
        _secureZero(seed);
        return {
            publicKey: new Uint8Array(kp.publicKey),
            secretKey: new Uint8Array(kp.secretKey)
        };
    }

    // The `login_public_key` wire shape: a JSON blob with both halves. It is
    // the only accepted form — registration, password change and the server's
    // login verifier all require it.
    function deriveLoginPublicKeyBundle(hashKeyBytes, password) {
        var pq = deriveLoginPqKeypair(hashKeyBytes, password);
        if (pq.publicKey.length !== LOGIN_PQ_PUBLIC_KEY_BYTES) {
            throw new Error('Unexpected ML-DSA-65 public key size');
        }
        var bundle = JSON.stringify({
            v: 2,
            ed25519: deriveLoginPublicKey(hashKeyBytes, password),
            ml_dsa_65: arrayBufferToBase64(pq.publicKey)
        });
        _secureZero(pq.secretKey);
        return bundle;
    }

    function loginChallengeMessage(username, nonce) {
        return 'e2e-login-v1|' + username + '|' + nonce;
    }

    function signLoginChallenge(hashKeyBytes, password, username, nonce) {
        var kp = deriveLoginKeypair(hashKeyBytes, password);
        var sig = sodium.crypto_sign_detached(
            new TextEncoder().encode(loginChallengeMessage(username, nonce)),
            kp.privateKey
        );
        _secureZero(kp.privateKey);
        return arrayBufferToBase64(sig);
    }

    // Audit A6 — prove we hold the secret half of the ML-KEM-768 key we are
    // publishing. Signed with the same login (Ed25519) key the server already
    // verifies on every login, so a stolen session token cannot swap our PQ key
    // and black-hole the hybrid envelopes other people send us.
    function pqKeyPossessionMessage(userId, pqPublicKeyB64) {
        return 'e2e-pq-key-v1|' + userId + '|' + pqPublicKeyB64;
    }

    function signPqKeyPossession(hashKeyBytes, password, userId, pqPublicKeyB64) {
        var kp = deriveLoginKeypair(hashKeyBytes, password);
        var sig = sodium.crypto_sign_detached(
            new TextEncoder().encode(pqKeyPossessionMessage(userId, pqPublicKeyB64)),
            kp.privateKey
        );
        _secureZero(kp.privateKey);
        return arrayBufferToBase64(sig);
    }

    function signPqKeyPossessionPq(hashKeyBytes, password, userId, pqPublicKeyB64) {
        if (!pqAvailable()) throw new Error('Post-quantum library not loaded yet');
        var kp = deriveLoginPqKeypair(hashKeyBytes, password);
        var sig = window.NoblePQ.ml_dsa65.sign(
            new TextEncoder().encode(pqKeyPossessionMessage(userId, pqPublicKeyB64)),
            kp.secretKey
        );
        _secureZero(kp.secretKey);
        return arrayBufferToBase64(sig);
    }

    function signLoginChallengePq(hashKeyBytes, password, username, nonce) {
        if (!pqAvailable()) throw new Error('Post-quantum library not loaded yet');
        var kp = deriveLoginPqKeypair(hashKeyBytes, password);
        var sig = window.NoblePQ.ml_dsa65.sign(
            new TextEncoder().encode(loginChallengeMessage(username, nonce)),
            kp.secretKey
        );
        _secureZero(kp.secretKey);
        return arrayBufferToBase64(sig);
    }

    // Build the /api/login body for the current protocol. Never throws and
    // never carries the raw password: the account signs a fresh single-use
    // nonce with the Ed25519 key derived from (hash_key, password). If the
    // hash_key can't be obtained (wrong password, unknown username, or an
    // auth-params outage) the body is just the username — a normal failed
    // login the server refuses. The kill-switch path sends its decrypted proof
    // instead. The raw password is the client-side root of every key and never
    // leaves the client (SECURITY_REVIEW_FIXES.md §6.3).
    async function loginRequestBody(username, password) {
        var body = { username: username };
        var params = null;
        var hashKeyBytes = null;
        try {
            var res = await fetch('/api/auth-params/' + encodeURIComponent(username));
            if (res.ok) {
                params = await res.json();
                if (params.encrypted_hash_key && params.hash_key_salt && params.hash_key_nonce) {
                    var b64 = decryptWithPassword(
                        params.encrypted_hash_key, password,
                        params.hash_key_salt, params.hash_key_nonce
                    );
                    if (b64) {
                        hashKeyBytes = new Uint8Array(base64ToArrayBuffer(b64));
                        // auth.js caches the decrypted hash_key after a successful
                        // login (e2e_auth_key, for reauth); keep that contract.
                        window._loginAuthKeyB64 = b64;
                    }
                }
            }
        } catch (_) {}
        if (hashKeyBytes) {
            // Signed account: nonce-bound proof, no reusable credential.
            if (params.login_public_key && params.login_nonce) {
                body.login_nonce = params.login_nonce;
                body.login_signature = signLoginChallenge(hashKeyBytes, password, username, params.login_nonce);
                // Hybrid account: the ML-DSA-65 signature over the same
                // message is required too. Failing to produce it fails the
                // login — never a silent downgrade to Ed25519-only.
                await pqReady();
                body.login_pq_signature = signLoginChallengePq(hashKeyBytes, password, username, params.login_nonce);
            }
            _secureZero(hashKeyBytes);
            return body;
        }
        // Kill switch: the real password didn't decrypt the hash_key. Send the
        // client-decrypted verifier as the proof — never the raw kill-switch
        // password.
        if (params && params.has_kill_switch && params.kill_switch_verifier_encrypted
            && params.kill_switch_wrap_salt && params.kill_switch_wrap_nonce) {
            var v = decryptWithPassword(
                params.kill_switch_verifier_encrypted, password,
                params.kill_switch_wrap_salt, params.kill_switch_wrap_nonce
            );
            if (v) {
                body.kill_switch_proof = v;
                return body;
            }
        }
        // Nothing to prove: the body is just the username, and the server
        // refuses it. The raw password never leaves the client.
        return body;
    }

    // ---- Signed identity bundle ----
    // Both identity halves (X25519 and ML-KEM-768) are signed by the account's
    // hybrid login key over a message bound to the username. Peers verify this
    // before trusting either key, so a server or MITM cannot mix one account's
    // X25519 key with another account's PQ key, or inject unsigned keys.
    function identityBundleMessage(username, x25519B64, pqB64) {
        return 'e2e-identity-v1|' + String(username || '') + '|' + String(x25519B64 || '') + '|' + String(pqB64 || '');
    }
    function signIdentityBundle(hashKeyBytes, password, username, x25519B64, pqB64) {
        if (!pqAvailable()) throw new Error('Post-quantum library not loaded yet');
        var message = identityBundleMessage(username, x25519B64, pqB64);
        var msgBytes = new TextEncoder().encode(message);
        var edKp = deriveLoginKeypair(hashKeyBytes, password);
        var edSig = sodium.crypto_sign_detached(msgBytes, edKp.privateKey);
        _secureZero(edKp.privateKey);
        var pqKp = deriveLoginPqKeypair(hashKeyBytes, password);
        var pqSig = window.NoblePQ.ml_dsa65.sign(msgBytes, pqKp.secretKey);
        _secureZero(pqKp.secretKey);
        return JSON.stringify({
            v: 1,
            ed25519: arrayBufferToBase64(edSig),
            ml_dsa_65: arrayBufferToBase64(pqSig)
        });
    }
    async function verifyIdentityBundle(data) {
        try {
            if (!data || !data.identity_public_key || !data.identity_pq_public_key) return false;
            if (!data.identity_signature || !data.login_public_key || !data.username) return false;
            var xBytes = new Uint8Array(base64ToArrayBuffer(data.identity_public_key));
            var pqBytes = new Uint8Array(base64ToArrayBuffer(data.identity_pq_public_key));
            if (xBytes.length !== 32 || pqBytes.length !== PQ_MLKEM768_PUB_BYTES) return false;
            var login = typeof data.login_public_key === 'string' ? JSON.parse(data.login_public_key) : data.login_public_key;
            if (!login || !login.ed25519 || !login.ml_dsa_65) return false;
            var sig = typeof data.identity_signature === 'string' ? JSON.parse(data.identity_signature) : data.identity_signature;
            if (!sig || !sig.ed25519 || !sig.ml_dsa_65) return false;
            await pqReady();
            var msgBytes = new TextEncoder().encode(identityBundleMessage(
                data.username, data.identity_public_key, data.identity_pq_public_key
            ));
            var edOk = false;
            try {
                edOk = sodium.crypto_sign_verify_detached(
                    new Uint8Array(base64ToArrayBuffer(sig.ed25519)),
                    msgBytes,
                    new Uint8Array(base64ToArrayBuffer(login.ed25519))
                );
            } catch (_) { edOk = false; }
            if (!edOk) return false;
            var pqOk = false;
            try {
                pqOk = window.NoblePQ.ml_dsa65.verify(
                    new Uint8Array(base64ToArrayBuffer(sig.ml_dsa_65)),
                    msgBytes,
                    new Uint8Array(base64ToArrayBuffer(login.ml_dsa_65))
                );
            } catch (_) { pqOk = false; }
            return !!pqOk;
        } catch (_) { return false; }
    }
    function computeIdentityFingerprint(x25519B64, pqB64) {
        var x = new Uint8Array(base64ToArrayBuffer(x25519B64));
        var pq = new Uint8Array(base64ToArrayBuffer(pqB64));
        var out = new Uint8Array(19 + x.length + pq.length);
        out.set(new TextEncoder().encode('e2e-identity-fp-v1|'), 0);
        out.set(x, 19);
        out.set(pq, 19 + x.length);
        var hash = sodium.crypto_hash_sha256(out);
        var hex = '';
        for (var i = 0; i < 32; i++) {
            hex += ('0' + hash[i].toString(16)).slice(-2);
        }
        return hex.match(/.{1,4}/g).join('-');
    }

    // ---- E2E search blind-index tokens ----
    // Each searchable keyword of a message becomes HMAC-SHA256(key, "search-index-v1:" + word),
    // keyed by the channel/DM encryption key (or its rotation history). The
    // server stores these tokens but never sees the key, so it can match
    // keyword queries without reading plaintext and cannot dictionary-attack
    // them. Tokens are hex (safe for query strings).
    // Query-side tokens: ONE token per query word (the full word), so multi-word
    // AND semantics survive the server's per-query token budget. Substring
    // matching still works: the index stores every substring of every word, so
    // hmac("ligh") exists in a message's token set whenever any word in it
    // contains "ligh" — the query just needs that single token to hit.
    function searchQueryTokens(query, keys) {
        var words = String(query || '').toLowerCase().match(/[\p{L}\p{N}_]+/gu);
        if (!words || !words.length || !keys || !keys.length) return [];
        var seen = {};
        var out = [];
        for (var i = 0; i < words.length && out.length < 8; i++) {
            var w = words[i];
            if (w.length < 2 || w.length > 64) continue;
            if (seen[w]) continue;
            seen[w] = true;
            for (var k = 0; k < keys.length; k++) {
                var t = hmacHex(keys[k], 'search-index-v1:' + w);
                if (seen[t]) continue;
                seen[t] = true;
                out.push(t);
            }
        }
        return out;
    }

    function searchTokensForText(text, keys) {
        var words = String(text || '').toLowerCase().match(/[\p{L}\p{N}_]+/gu);
        if (!words || !words.length || !keys || !keys.length) return [];
        var seenWords = {};
        var seenSubs = {};
        var seenTokens = {};
        var out = [];
        for (var i = 0; i < words.length && out.length < 400; i++) {
            var w = words[i];
            if (seenWords[w]) continue;
            seenWords[w] = true;
            // Substring (contains) search: index EVERY substring of length >= 2
            // up to the full word, so typing "ligh" finds "lighthouse". Tokens
            // are HMAC'd with the conversation key the server never sees, so
            // short substrings are no more readable to the host than full words.
            // Cap per word (120) so a pathological long word can't bloat the index.
            var subs = [];
            var L = w.length;
            for (var start = 0; start < L; start++) {
                for (var len = 2; len <= L - start; len++) {
                    var sub = w.substring(start, start + len);
                    if (seenSubs[sub]) continue;
                    seenSubs[sub] = true;
                    subs.push(sub);
                    if (subs.length >= 120) break;
                }
                if (subs.length >= 120) break;
            }
            for (var s = 0; s < subs.length; s++) {
                for (var k = 0; k < keys.length; k++) {
                    // Dedupe identical tokens (e.g. duplicate history keys) — the
                    // server matches with COUNT(DISTINCT token) = #tokens, so
                    // sending the same token twice would break AND semantics.
                    var t = hmacHex(keys[k], 'search-index-v1:' + subs[s]);
                    if (seenTokens[t]) continue;
                    seenTokens[t] = true;
                    out.push(t);
                }
            }
        }
        return out;
    }

    // ---- Message Padding (P3 — hide plaintext length) ----
    // Pads plaintext to nearest 256 bytes so ciphertext size doesn't
    // reveal message content length. Prepends a 2-byte original length
    // and appends random padding bytes.
    var PADDING_BLOCK = 256;
    function padPlaintext(pt) {
        var bytes = pt instanceof Uint8Array ? pt : new TextEncoder().encode(pt);
        var origLen = bytes.length;
        if (origLen > 65535) return bytes;
        var paddedLen = origLen + 2;
        var rem = paddedLen % PADDING_BLOCK;
        var totalLen = rem === 0 ? paddedLen : paddedLen + (PADDING_BLOCK - rem);
        var result = new Uint8Array(totalLen);
        result[0] = (origLen >> 8) & 0xff;
        result[1] = origLen & 0xff;
        result.set(bytes, 2);
        if (totalLen > origLen + 2) {
            var padBytes = sodium.randombytes_buf(totalLen - origLen - 2);
            result.set(padBytes, origLen + 2);
        }
        return result;
    }
    function unpadPlaintext(padded) {
        if (padded.length < 2) return padded;
        var origLen = (padded[0] << 8) | padded[1];
        if (origLen + 2 > padded.length) return padded;
        return padded.slice(2, 2 + origLen);
    }

    // AAD for chat message ciphertexts: binds the conversation, the claimed
    // sender and the conversation type. Replaying a ciphertext in another
    // channel/DM, or relabelling its sender, fails the AEAD tag.
    function messageAad(kind, conversationId, senderId) {
        if (!kind || !conversationId || !senderId) {
            throw new Error('message AAD requires a kind, a conversation id and a sender id');
        }
        return new TextEncoder().encode('E2Emsgv1|' + kind + '|' + conversationId + '|' + senderId);
    }

    // ---- Simplified Channel Encryption (with message padding) ----
    function encryptMessage(plaintext, channelKey, aad) {
        var padded = padPlaintext(plaintext);
        return aeadEncrypt(padded, channelKey, aad || null);
    }
    function decryptMessage(ciphertextB64, nonceB64, channelKey, aad) {
        var raw = aeadDecrypt(ciphertextB64, channelKey, nonceB64, aad || null);
        if (!raw) return null;
        var unpadded = unpadPlaintext(new Uint8Array(raw));
        return new TextDecoder().decode(unpadded);
    }

    // ---- DM Encryption (stored random per-conversation key, hybrid-wrapped) ----
    // The DM key is a random 32-byte key created once by the conversation's
    // creator and uploaded wrapped in hybrid envelopes to both members (see
    // /api/dm/:id/keys). Each device stores its own copy here. The extra
    // arguments in getDmKey/encryptDm/decryptDm are kept for call-site
    // compatibility but the key is read from storage, not derived from X25519.
    function getDmKey(dmChannelId) {
        const raw = localStorage.getItem('e2e_dm_' + dmChannelId);
        if (!raw) return null;
        return new Uint8Array(base64ToArrayBuffer(raw));
    }
    function getDmKeyVersion(dmChannelId) {
        const raw = parseInt(localStorage.getItem('e2e_dm_version_' + dmChannelId) || '0', 10);
        return Number.isFinite(raw) && raw > 0 ? raw : 0;
    }
    function saveDmKey(dmChannelId, key, version) {
        const newB64 = arrayBufferToBase64(key);
        const oldKey = localStorage.getItem('e2e_dm_' + dmChannelId);
        const oldVer = getDmKeyVersion(dmChannelId);
        let v = version;
        if (v === undefined || v === null) v = oldVer + 1;
        if (!Number.isInteger(v) || v < 1) throw new Error('Invalid DM key version');
        if (oldKey) {
            // Rollback protection: never let an older version replace the key
            // we already hold, and never accept two different keys at the same
            // version.
            if (oldVer && v < oldVer) return false;
            if (oldVer && v === oldVer) {
                if (oldKey === newB64) return true;
                throw new Error('DM key version conflict');
            }
            const history = JSON.parse(localStorage.getItem('e2e_dm_history_' + dmChannelId) || '[]');
            const historyVersions = JSON.parse(localStorage.getItem('e2e_dm_history_versions_' + dmChannelId) || '[]');
            history.push(oldKey);
            historyVersions.push(oldVer);
            localStorage.setItem('e2e_dm_history_' + dmChannelId, JSON.stringify(history));
            localStorage.setItem('e2e_dm_history_versions_' + dmChannelId, JSON.stringify(historyVersions));
        }
        localStorage.setItem('e2e_dm_' + dmChannelId, newB64);
        localStorage.setItem('e2e_dm_version_' + dmChannelId, String(v));
        return true;
    }
    function getAllDmKeys(dmChannelId) {
        const keys = [];
        const current = getDmKey(dmChannelId);
        if (current) keys.push(current);
        const history = JSON.parse(localStorage.getItem('e2e_dm_history_' + dmChannelId) || '[]');
        for (let i = 0; i < history.length; i++) keys.push(new Uint8Array(base64ToArrayBuffer(history[i])));
        return keys;
    }
    function getAllDmKeyVersions(dmChannelId) {
        const versions = [getDmKeyVersion(dmChannelId)];
        const historyVersions = JSON.parse(localStorage.getItem('e2e_dm_history_versions_' + dmChannelId) || '[]');
        for (let i = 0; i < historyVersions.length; i++) versions.push(Number(historyVersions[i]) || 0);
        return versions;
    }
    function removeDmKey(dmChannelId) {
        localStorage.removeItem('e2e_dm_' + dmChannelId);
        localStorage.removeItem('e2e_dm_history_' + dmChannelId);
        localStorage.removeItem('e2e_dm_version_' + dmChannelId);
        localStorage.removeItem('e2e_dm_history_versions_' + dmChannelId);
    }
    function encryptDm(plaintext, dmChannelId, _myPrivateKey, _otherPublicKey, aad) {
        const dmKey = getDmKey(dmChannelId);
        if (!dmKey) throw new Error('DM key is not available');
        var padded = padPlaintext(plaintext);
        var result = aeadEncrypt(padded, dmKey, aad || null);
        _secureZero(dmKey);
        return result;
    }
    function decryptDm(ciphertextB64, nonceB64, dmChannelId, _myPrivateKey, _otherPublicKey, messageNonce, aad) {
        const dmKey = getDmKey(dmChannelId);
        if (!dmKey) return null;
        var raw = aeadDecrypt(ciphertextB64, dmKey, nonceB64, aad || null);
        _secureZero(dmKey);
        if (!raw) return null;
        var unpadded = unpadPlaintext(new Uint8Array(raw));
        return new TextDecoder().decode(unpadded);
    }

    // ---- File Encryption (XChaCha20-Poly1305 chunked) ----
    function generateFileKey() { return randomBytes(32); }

    // F10 — bind each chunk to the file it belongs to and to that file's total
    // chunk count. With only `chunk:<i>` as AAD, every chunk still verified after
    // a truncation (any whole number of chunks) or a middle-chunk drop, because
    // nothing said how many chunks the file was supposed to have or which file
    // they came from. Both values are known before the upload loop starts:
    // /api/files/init returns the file id, and the caller computes the chunk
    // count from the plaintext size.
    var FILE_CHUNK_AAD_LABEL = 'E2Efilev2|';
    // Plaintext size of one file chunk. Every upload and download path uses
    // this one size, so the chunk count in the AAD always matches.
    const FILE_CHUNK_PLAINTEXT = 512 * 1024;
    // The AAD of a file chunk binds, in order: the file id, the file's total
    // chunk count and the chunk index. There is exactly one form — no
    // compatibility path for ciphertext written before the binding existed
    // (the app is in development; see AGENTS.md). A chunk therefore cannot be
    // moved to another file, and a file cannot be truncated to a whole number
    // of surviving chunks, without the tag failing.
    function fileChunkAad(chunkIndex, fileId, totalChunks) {
        if (chunkIndex == null || !fileId || !totalChunks) {
            throw new Error('file chunk AAD requires a chunk index, a file id and the total chunk count');
        }
        return new TextEncoder().encode(
            FILE_CHUNK_AAD_LABEL + fileId + '|' + totalChunks + '|' + chunkIndex
        );
    }

    function encryptFileChunk(fileKey, plaintextChunk, chunkIndex, fileId, totalChunks) {
        // The file id must exist before the file is encrypted: either the id the
        // upload init handed out, or one the caller generates first (the vault).
        const enc = _aeadEncryptRaw(plaintextChunk, fileKey, fileChunkAad(chunkIndex, fileId, totalChunks), null);
        return concatBuffers(enc.nonce, enc.ciphertext);
    }
    function decryptFileChunk(fileKey, encryptedChunk, chunkIndex, fileId, totalChunks) {
        if (encryptedChunk.length < 40) throw new Error('Encrypted chunk too short');
        const nonce = encryptedChunk.slice(0, 24);
        const ct = encryptedChunk.slice(24);
        return _aeadDecryptRaw(ct, fileKey, fileChunkAad(chunkIndex, fileId, totalChunks), nonce);
    }

    // Decrypt a complete file (all chunks concatenated) with the given file key.
    // Each encrypted chunk is [24-byte nonce] + [ciphertext + 16-byte tag].
    // Encrypted full chunk = plaintext chunk + 16-byte tag + 24-byte nonce.
    function decryptFile(fileKey, encryptedData, fileId) {
        const CHUNK_PLAINTEXT = FILE_CHUNK_PLAINTEXT;
        const CHUNK_ENCRYPTED_FULL = CHUNK_PLAINTEXT + 16 + 24;
        if (!fileId) throw new Error('decryptFile requires the file id the chunks are bound to');
        const encBytes = encryptedData instanceof Uint8Array ? encryptedData : new Uint8Array(encryptedData);
        // Same count the encryptor used (every chunk is full except the last), so
        // the decrypt is bound to the file and to its length.
        const totalChunks = Math.ceil(encBytes.length / CHUNK_ENCRYPTED_FULL);
        // Decrypt into one output buffer rather than holding every decrypted
        // chunk in an array and then copying them into a second allocation —
        // that doubled peak memory for no benefit on a weak device.
        const result = new Uint8Array(encBytes.length);
        let offset = 0;
        for (let i = 0; i < totalChunks; i++) {
            const start = i * CHUNK_ENCRYPTED_FULL;
            const chunkData = (i < totalChunks - 1)
                ? encBytes.subarray(start, start + CHUNK_ENCRYPTED_FULL)
                : encBytes.subarray(start);
            if (chunkData.length < 40) throw new Error('Encrypted chunk too short');
            const decrypted = decryptFileChunk(fileKey, chunkData, i, fileId, totalChunks);
            result.set(decrypted, offset);
            offset += decrypted.length;
        }
        return result.subarray(0, offset);
    }

    // ---- Key storage in localStorage ----
    function identityStorageSuffix(accountId) {
        if (accountId) return accountId;
        try {
            const currentUser = JSON.parse(localStorage.getItem('user') || 'null');
            return currentUser && currentUser.id ? currentUser.id : null;
        } catch (_) { return null; }
    }
    function getIdentityKeyPair(accountId) {
        const suffix = identityStorageSuffix(accountId);
        if (!suffix) return null;
        const priv = localStorage.getItem('e2e_identity_private_' + suffix);
        const pub = localStorage.getItem('e2e_identity_public_' + suffix);
        if (!priv || !pub) return null;
        return { privateKey: new Uint8Array(base64ToArrayBuffer(priv)), publicKey: new Uint8Array(base64ToArrayBuffer(pub)) };
    }
    function saveIdentityKeyPair(kp, accountId) {
        const suffix = identityStorageSuffix(accountId);
        if (!suffix) throw new Error('Cannot save identity key without account id');
        localStorage.setItem('e2e_identity_private_' + suffix, arrayBufferToBase64(kp.privateKey));
        localStorage.setItem('e2e_identity_public_' + suffix, arrayBufferToBase64(kp.publicKey));
    }

    // ---- Server key storage ----
    function getServerKey(serverId) {
        const key = localStorage.getItem('e2e_server_' + serverId);
        if (!key) return null;
        return new Uint8Array(base64ToArrayBuffer(key));
    }
    function getServerKeyVersion(serverId) {
        const raw = parseInt(localStorage.getItem('e2e_server_version_' + serverId) || '0', 10);
        return Number.isFinite(raw) && raw > 0 ? raw : 0;
    }
    function saveServerKey(serverId, key, version) {
        const newB64 = arrayBufferToBase64(key);
        const oldKey = localStorage.getItem('e2e_server_' + serverId);
        const oldVer = getServerKeyVersion(serverId);
        let v = version;
        if (v === undefined || v === null) v = oldVer + 1;
        if (!Number.isInteger(v) || v < 1) throw new Error('Invalid server key version');
        if (oldKey) {
            // Rollback protection: never let an older version replace the key
            // we already hold, and never accept two different keys at the same
            // version.
            if (oldVer && v < oldVer) return false;
            if (oldVer && v === oldVer) {
                if (oldKey === newB64) return true;
                throw new Error('Server key version conflict');
            }
            const history = JSON.parse(localStorage.getItem('e2e_server_history_' + serverId) || '[]');
            const historyVersions = JSON.parse(localStorage.getItem('e2e_server_history_versions_' + serverId) || '[]');
            history.push(oldKey);
            historyVersions.push(oldVer);
            localStorage.setItem('e2e_server_history_' + serverId, JSON.stringify(history));
            localStorage.setItem('e2e_server_history_versions_' + serverId, JSON.stringify(historyVersions));
        }
        localStorage.setItem('e2e_server_' + serverId, newB64);
        localStorage.setItem('e2e_server_version_' + serverId, String(v));
        return true;
    }
    function getAllServerKeys(serverId) {
        const keys = [];
        const current = getServerKey(serverId);
        if (current) keys.push(current);
        const history = JSON.parse(localStorage.getItem('e2e_server_history_' + serverId) || '[]');
        for (let i = 0; i < history.length; i++) keys.push(new Uint8Array(base64ToArrayBuffer(history[i])));
        return keys;
    }
    function getAllServerKeyVersions(serverId) {
        const versions = [getServerKeyVersion(serverId)];
        const historyVersions = JSON.parse(localStorage.getItem('e2e_server_history_versions_' + serverId) || '[]');
        for (let i = 0; i < historyVersions.length; i++) versions.push(Number(historyVersions[i]) || 0);
        return versions;
    }
    function removeServerKey(serverId) {
        localStorage.removeItem('e2e_server_' + serverId);
        localStorage.removeItem('e2e_server_history_' + serverId);
        localStorage.removeItem('e2e_server_version_' + serverId);
        localStorage.removeItem('e2e_server_history_versions_' + serverId);
    }
    function decryptWithAnyServerKey(ciphertextB64, nonceB64, serverId) {
        const keys = getAllServerKeys(serverId);
        for (let i = 0; i < keys.length; i++) {
            try {
                const dec = aeadDecrypt(ciphertextB64, keys[i], nonceB64);
                if (dec) return dec;
            } catch (_) {}
        }
        return null;
    }

    // ---- File Key Storage helpers (backward compat for auth.js/chat.js) ----
    function encryptFileKeyForStorage(fileKeyB64, symmetricKey) {
        const fileKeyBytes = new Uint8Array(base64ToArrayBuffer(fileKeyB64));
        const enc = _aeadEncryptRaw(fileKeyBytes, symmetricKey, null, null);
        _secureZero(fileKeyBytes);
        return { ciphertext: arrayBufferToBase64(enc.ciphertext), nonce: arrayBufferToBase64(enc.nonce) };
    }
    function decryptFileKeyFromStorage(ciphertextB64, nonceB64, symmetricKey) {
        const combined = new Uint8Array(base64ToArrayBuffer(ciphertextB64));
        const n = new Uint8Array(base64ToArrayBuffer(nonceB64));
        const pt = _aeadDecryptRaw(combined, symmetricKey, null, n);
        _secureZero(combined);
        _secureZero(n);
        return arrayBufferToBase64(pt);
    }
    function encodeEncryptedFileKey(fileKeyB64, symmetricKey) {
        const result = encryptFileKeyForStorage(fileKeyB64, symmetricKey);
        return result.nonce + ':' + result.ciphertext;
    }
    function decodeEncryptedFileKey(combinedB64, symmetricKey) {
        if (!combinedB64 || typeof combinedB64 !== 'string') return null;
        const parts = combinedB64.split(':');
        if (parts.length === 2 && parts[0].length > 20 && parts[1].length > 20) {
            try { return decryptFileKeyFromStorage(parts[1], parts[0], symmetricKey); }
            catch (_) {}
        }
        return null;
    }

    // ---- Key Escrow ----
    // Argon2id, same work factor as the key blob. This used to be a bare HKDF
    // password derivation, i.e. brute-forceable at HKDF speed if an escrow blob
    // ever existed. Nothing in the app calls these any more (the password-wrapped
    // key blob is the live recovery path), but an exported API must not stay a
    // footgun.
    function deriveEscrowKey(password, salt) {
        const pwdBytes = new TextEncoder().encode(password);
        const saltBytes = salt instanceof Uint8Array ? salt : new Uint8Array(base64ToArrayBuffer(salt));
        const key = sodium.crypto_pwhash(
            32, pwdBytes, saltBytes,
            sodium.crypto_pwhash_OPSLIMIT_MODERATE,
            sodium.crypto_pwhash_MEMLIMIT_MODERATE,
            sodium.crypto_pwhash_ALG_ARGON2ID13
        );
        _secureZero(pwdBytes);
        return key;
    }
    function encryptKeyForEscrow(privateKeyB64, password) {
        const salt = randomBytes(16);
        const key = deriveEscrowKey(password, salt);
        const plaintext = new Uint8Array(base64ToArrayBuffer(privateKeyB64));
        const enc = _aeadEncryptRaw(plaintext, key, null, null);
        _secureZero(key);
        _secureZero(plaintext);
        return {
            encrypted_private_key: arrayBufferToBase64(enc.ciphertext),
            salt: arrayBufferToBase64(salt),
            nonce: arrayBufferToBase64(enc.nonce),
            kdf: 'argon2id13'
        };
    }
    function decryptKeyFromEscrow(encryptedKeyB64, password, saltB64, nonceB64) {
        const combined = new Uint8Array(base64ToArrayBuffer(encryptedKeyB64));
        const n = new Uint8Array(base64ToArrayBuffer(nonceB64));
        const key = deriveEscrowKey(password, saltB64);
        try {
            const plaintext = _aeadDecryptRaw(combined, key, null, n);
            _secureZero(key);
            _secureZero(combined);
            _secureZero(n);
            return plaintext ? arrayBufferToBase64(plaintext) : null;
        } catch (_) { _secureZero(key); _secureZero(combined); _secureZero(n); return null; }
    }

    // ---- Key Bundle (password-encrypted key backup for full recovery) ----
    // Bump BUNDLE_VERSION whenever NEW key types are added to the bundle so
    // stale blobs (saved by an older build without those keys) can be detected
    // on restore and rebuilt with the complete key set.
    // v3: + user_display_name_cache (display names + raw profile pic/banner
    // keys), so a complete localStorage clear on a new device restores the
    // media caches instantly instead of waiting for conversation re-fetches.
    // v4: + the shared local app state (server folders + assignments, mutes,
    // per-user volumes, soundboard prefs, themes and other settings), so every
    // device of one account converges instead of each keeping its own copy.
    // v5: invite codes moved to the server-side, owner-password-encrypted blob
    // (they are no longer local state at all), and empty values are no longer
    // written into the bundle. The format follows the app instead of reserving
    // slots for keys the app does not produce.
    // v6: independent ML-KEM identity key (private + public) so the PQ secret
    // survives multi-device login, pairing and backup restore instead of being
    // derived from the X25519 key.
    const BUNDLE_VERSION = 6;

    // All encryption/identity key types that must be recoverable. Kept as a
    // single source of truth so every key kind added in the future is simply
    // listed here (and the version bumped) to be auto-included on next save.
    const BUNDLE_KEY_TYPES = [
        'e2e_identity_private_',
        'e2e_identity_public_',
        'e2e_identity_pq_private_',
        'e2e_identity_pq_public_',
        'e2e_server_',
        'e2e_server_history_',
        'e2e_file_key_',
        'fkc_',
        // Shared local app state (per account, mirrored by the blob).
        'e2e_server_groups_',            // server folders: name, color, order, nesting
        'e2e_server_group_assignments_', // which server sits in which folder
        'voice_volume_',                 // per-user mic volume
        'voice_sb_volume_',              // per-user soundboard volume
        'voice_screen_volume_',          // per-user screen-share volume
    ];
    const BUNDLE_EXACT_KEYS = [
        'profile_key_cache',
        // Display-name cache: display names, colors, AND the raw profile
        // pic/banner keys it mirrors from conversation-profile fetches. Without
        // it a fresh device loses every avatar/name until profiles re-sync.
        'user_display_name_cache',
        'e2e_hmac_key',
        'e2e_auth_key',
        'e2e_friend_code',
        // Mutes (servers / channels / DMs / folders) and soundboard prefs.
        'muted_servers', 'muted_channels', 'muted_dms', 'muted_folders',
        'sb_muted', 'sb_disabled_global', 'sb_loop',
        // Voice settings and other account-level preferences.
        'voice_settings', 'session_duration_seconds', 'dm_call_panel_h',
        'streamerMode', 'theme_mode', 'theme_color', 'theme_bg_color',
        'show_msg_times', 'show_msg_status', 'autoLoadPreviews',
        'notif_volume', 'notif_background_only',
        'ringtone_name', 'ringtone_volume',
        'notification_sound_name', 'notification_sound_url',
        'custom_css_text', 'custom_shortcuts',
        'last_dm_channel_id',
    ];

    /** Is this localStorage key part of the synced key bundle? */
    function isBundleKey(k) {
        if (!k) return false;
        for (let i = 0; i < BUNDLE_EXACT_KEYS.length; i++) {
            if (k === BUNDLE_EXACT_KEYS[i]) return true;
        }
        for (let i = 0; i < BUNDLE_KEY_TYPES.length; i++) {
            if (k.indexOf(BUNDLE_KEY_TYPES[i]) === 0) return true;
        }
        return false;
    }

    // Keys an earlier build wrote that this one no longer produces. The app is
    // pre-release, so they are not migrated and never read: they are deleted
    // wherever they turn up — on this device, or inside a blob that build saved.
    // v5 dropped invite codes (`e2e_invite_<server>`) in favour of the
    // server-side, owner-password-encrypted copy.
    const DROPPED_KEY_PREFIXES = ['e2e_invite_'];

    /** Delete keys this build no longer produces; returns the removed names. */
    function purgeDroppedKeys() {
        const removed = [];
        for (let i = localStorage.length - 1; i >= 0; i--) {
            const k = localStorage.key(i);
            if (!k) continue;
            for (let j = 0; j < DROPPED_KEY_PREFIXES.length; j++) {
                if (k.indexOf(DROPPED_KEY_PREFIXES[j]) === 0) {
                    localStorage.removeItem(k);
                    removed.push(k);
                    break;
                }
            }
        }
        return removed;
    }

    function buildKeyBundle() {
        const bundle = { v: BUNDLE_VERSION };
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (!isBundleKey(k)) continue;
            const val = localStorage.getItem(k);
            // No empty slots: a key with no value has nothing to restore, and
            // padding the blob with it only makes every save bigger.
            if (val === null || val === '') continue;
            bundle[k] = val;
        }
        return bundle;
    }

    // F13: the key blob states its own Argon2id cost, so the work factor can be
    // raised later without a flag day — decrypt reads the number instead of
    // trusting a constant this build happens to have. The header is mandatory:
    // a blob without it was not written by this build, and treating "no header"
    // as "use the default cost" is exactly the downgrade a stored parameter is
    // meant to prevent. The bounds are clamp rails, not policy: a blob asking
    // for more than 512 MiB (or more than 8 passes) would turn a login into a
    // memory bomb, and one asking for less than 64 MiB / 2 passes is a weaker
    // blob than this build ever writes.
    const KEY_BLOB_KDF = PW_KDF_MODERATE;
    const KEY_BLOB_KDF_MIN = { m: 64 * 1024 * 1024, t: 2 };
    const KEY_BLOB_KDF_MAX = { m: 512 * 1024 * 1024, t: 8 };
    const KEY_BLOB_HEADER_RE = /^kdf2\|m=([0-9]{1,10}),t=([0-9]{1,2})\|/;

    function keyBlobHeader(kdf) {
        return 'kdf2|m=' + kdf.m + ',t=' + kdf.t + '|';
    }

    /** Split a stored key blob into {kdf, body}, or null when it is not this form. */
    function parseKeyBlob(encryptedBlob) {
        if (typeof encryptedBlob !== 'string') return null;
        const match = KEY_BLOB_HEADER_RE.exec(encryptedBlob);
        if (!match) return null;
        const kdf = { m: Number(match[1]), t: Number(match[2]) };
        if (kdf.m < KEY_BLOB_KDF_MIN.m || kdf.m > KEY_BLOB_KDF_MAX.m) return null;
        if (kdf.t < KEY_BLOB_KDF_MIN.t || kdf.t > KEY_BLOB_KDF_MAX.t) return null;
        const body = encryptedBlob.slice(match[0].length);
        return body ? { kdf: kdf, body: body } : null;
    }

    function encryptKeyBundle(bundle, password) {
        const enc = _encryptWithPwhash(JSON.stringify(bundle), password, KEY_BLOB_KDF);
        enc.encrypted_private_key = keyBlobHeader(KEY_BLOB_KDF) + enc.encrypted_private_key;
        return enc;
    }

    function decryptKeyBundle(encryptedBlob, password, saltB64, nonceB64) {
        const parsed = parseKeyBlob(encryptedBlob);
        if (!parsed) return null;
        const json = _decryptWithPwhash(parsed.body, password, saltB64, nonceB64, parsed.kdf);
        if (!json) return null;
        try { return JSON.parse(json); } catch (_) { return null; }
    }

    function restoreKeyBundle(bundle) {
        if (!bundle || typeof bundle !== 'object') return;
        // A restore is a PULL, not a local edit: suppress the local-state mirror
        // while it writes, or every applied blob would immediately schedule
        // another push (an endless echo between the devices of one account).
        const prevSuppressed = window._localMirrorSuppressed;
        window._localMirrorSuppressed = true;
        try {
            // Leftovers from a build that kept keys this one dropped (invite
            // codes) are deleted first, so a restore can never leave the device
            // holding state the app no longer has.
            purgeDroppedKeys();
            for (const k in bundle) {
                // Skip metadata keys (bundle version) — only restore real keys.
                if (k === 'v') continue;
                // The bundle is exactly this build's key set: a blob written by
                // an older build can still carry an e2e_invite_* entry, and
                // writing it back is the leftover this purge exists to prevent.
                if (!isBundleKey(k)) continue;
                if (bundle.hasOwnProperty(k) && bundle[k] != null) {
                    localStorage.setItem(k, bundle[k]);
                }
            }
        } finally {
            window._localMirrorSuppressed = prevSuppressed;
        }
    }

    // Expose the current bundle version so auth.js can detect stale blobs
    // restored from an older client (missing newer key types).
    window._BUNDLE_VERSION = BUNDLE_VERSION;

    // ---- Device identity (loaded by BOTH login.html and index.html) ----
    // One browser, one device. `e2e_device_key` is the persistent random key
    // that identifies this device in the session list; `getWsDeviceId()` is the
    // non-reversible HMAC of it sent over the wire.
    //
    // These live here rather than in auth.js because auth.js is only loaded on
    // the login page: on the app page the helpers were undefined, so the callers'
    // `typeof getWsDeviceId === 'function'` guards silently fell back to sending
    // the RAW device key while the session row stored the HMAC. The two ids never
    // matched, so anything targeted at a device (force-kick notices, per-device
    // voice scoping, "which device wrote this blob") could not find its socket.
    function getDeviceId() {
        var k = localStorage.getItem('e2e_device_key');
        if (!k) {
            k = arrayBufferToBase64(randomBytes(32));
            localStorage.setItem('e2e_device_key', k);
        }
        return k;
    }

    /** Stable, non-reversible id for this browser ('' when unavailable). */
    function getWsDeviceId() {
        var devKey = localStorage.getItem('e2e_device_key');
        if (!devKey) {
            // A fresh browser must identify itself BEFORE its first request:
            // an empty device id made every browser look like the same device,
            // so signing in on a second one deleted the first one's session.
            try { devKey = getDeviceId(); } catch (_) { devKey = null; }
        }
        if (!devKey) return '';
        try {
            var keyBytes = base64ToArrayBuffer(devKey);
            var domain = new TextEncoder().encode('ws-device-id-v1');
            var tag = sodium.crypto_auth_hmacsha256(domain, new Uint8Array(keyBytes));
            return arrayBufferToBase64(tag.buffer).substring(0, 22);
        } catch (_) {
            return devKey.substring(0, 22);
        }
    }

    /** Short human-readable name for this browser, e.g. "Chrome on Windows". */
    function getDeviceName() {
        try {
            var ua = navigator.userAgent;
            var browser = 'Browser';
            if (/Edg\//.test(ua)) browser = 'Edge';
            else if (/OPR\//.test(ua) || /Opera/.test(ua)) browser = 'Opera';
            else if (/Chrome\//.test(ua)) browser = 'Chrome';
            else if (/Firefox\//.test(ua)) browser = 'Firefox';
            else if (/Safari\//.test(ua)) browser = 'Safari';
            else if (/MSIE|Trident/.test(ua)) browser = 'IE';
            var os = 'Device';
            if (/Windows/.test(ua)) os = 'Windows';
            else if (/Android/.test(ua)) os = 'Android';
            else if (/iPhone|iPad|iPod/.test(ua)) os = 'iOS';
            else if (/Mac OS X/.test(ua)) os = 'macOS';
            else if (/Linux/.test(ua)) os = 'Linux';
            return browser + ' on ' + os;
        } catch (_) { return 'Unknown device'; }
    }

    window.getDeviceId = getDeviceId;
    window.getWsDeviceId = getWsDeviceId;
    window.getDeviceName = getDeviceName;

    // ---- Web Worker offload (optional) ----
    // Offload encrypt/decrypt to a worker when available, to keep the main
    // thread responsive during large file transfers. Falls back to sync.
    var _cryptoWorker = null;
    var _cryptoWorkerReady = false;
    var _workerSeq = 0;
    var _workerPending = {};
    function _ensureCryptoWorker() {
        if (_cryptoWorker) return _cryptoWorker;
        if (typeof Worker === 'undefined') return null;
        try {
            _cryptoWorker = new Worker('crypto-worker.js');
            _cryptoWorker.onmessage = function (e) {
                var msg = e.data;
                var cb = _workerPending[msg.id];
                if (!cb) return;
                delete _workerPending[msg.id];
                if (msg.ok) cb.resolve(new Uint8Array(msg.result));
                else cb.reject(new Error(msg.error));
            };
            _cryptoWorker.onerror = function (e) { console.error('crypto worker error:', e.message); _cryptoWorker = null; _cryptoWorkerReady = false; };
            _cryptoWorkerReady = true;
        } catch (_) { _cryptoWorker = null; }
        return _cryptoWorker;
    }
    function _workerCall(op, fileKey, chunk, chunkIndex, fileId, totalChunks) {
        var w = _ensureCryptoWorker();
        if (!w) {
            // Fallback to sync.
            if (op === 'encrypt') return Promise.resolve(encryptFileChunk(fileKey, chunk, chunkIndex, fileId, totalChunks));
            return Promise.resolve(decryptFileChunk(fileKey, chunk, chunkIndex, fileId, totalChunks));
        }
        return new Promise(function (resolve, reject) {
            var id = ++_workerSeq;
            var settled = false;
            var timer = setTimeout(function () {
                if (settled) return;
                settled = true;
                delete _workerPending[id];
                // Worker unresponsive — fall back to sync.
                try {
                    if (op === 'encrypt') resolve(encryptFileChunk(fileKey, chunk, chunkIndex, fileId, totalChunks));
                    else resolve(decryptFileChunk(fileKey, chunk, chunkIndex, fileId, totalChunks));
                } catch (e) { reject(e); }
            }, 100);
            _workerPending[id] = { resolve: function (v) { if (settled) return; settled = true; clearTimeout(timer); resolve(v); }, reject: function (e) { if (settled) return; settled = true; clearTimeout(timer); reject(e); } };
            // Post a copy of the chunk (do not transfer, so the main thread
            // keeps its data if the worker fails or times out).
            var chunkCopy = chunk instanceof Uint8Array ? new Uint8Array(chunk) : chunk;
            w.postMessage({ id: id, op: op, fileKey: fileKey, chunk: chunkCopy, chunkIndex: chunkIndex, fileId: fileId, totalChunks: totalChunks });
        });
    }
    function encryptFileChunkAsync(fileKey, plaintextChunk, chunkIndex, fileId, totalChunks) {
        return _workerCall('encrypt', fileKey, plaintextChunk, chunkIndex, fileId, totalChunks);
    }
    function decryptFileChunkAsync(fileKey, encryptedChunk, chunkIndex, fileId, totalChunks) {
        return _workerCall('decrypt', fileKey, encryptedChunk, chunkIndex, fileId, totalChunks);
    }

    // ---- Build public API ----
    return {
        // Core primitives (Step 1)
        generateIdentityKeyPair: generateIdentityKeyPair,
        generateSymmetricKey: generateSymmetricKey,
        randomCode: randomCode,
        aeadEncrypt: aeadEncrypt,
        aeadDecrypt: aeadDecrypt,
        messageAad: messageAad,
        envelopeEncrypt: envelopeEncrypt,
        envelopeDecrypt: envelopeDecrypt,
        serverKeyBinding: serverKeyBinding,
        dmKeyBinding: dmKeyBinding,
        // Exposed for the envelope-purpose regression test (pure function).
        normalizeEnvelopePurpose: normalizeEnvelopePurpose,
        // Test-only encoder, exposed ONLY so the regression suite can build a
        // real v2 envelope and prove envelopeDecrypt refuses it. Production
        // always calls envelopeEncrypt (v3).
        envelopeEncryptV2: envelopeEncryptV2,
        // Post-quantum layer (envelope v3 + deterministic PQ identity)
        pqReady: pqReady,
        pqAvailable: pqAvailable,
        generatePqIdentityKeyPair: generatePqIdentityKeyPair,
        saveIdentityPqKeyPair: saveIdentityPqKeyPair,
        getIdentityPqKeyPair: getIdentityPqKeyPair,
        pqPublicKeyFromB64: pqPublicKeyFromB64,
        signPqKeyPossession: signPqKeyPossession,
        signPqKeyPossessionPq: signPqKeyPossessionPq,
        pqKeyPossessionMessage: pqKeyPossessionMessage,
        identityBundleMessage: identityBundleMessage,
        signIdentityBundle: signIdentityBundle,
        verifyIdentityBundle: verifyIdentityBundle,
        computeIdentityFingerprint: computeIdentityFingerprint,
        pqPeerState: pqPeerState,
        identityPqPublicKeyOrNull: identityPqPublicKeyOrNull,
        identityPqSecretKeyOrNull: identityPqSecretKeyOrNull,
        decryptEscrowPayload: decryptEscrowPayload,
        getIdentityPqPublicKeyB64: getIdentityPqPublicKeyB64,
        getIdentityPqSecretKey: getIdentityPqSecretKey,
        envelopeEncryptRaw: envelopeEncryptRaw,
        envelopeDecryptRaw: envelopeDecryptRaw,
        encryptMediaFrame: encryptMediaFrame,
        decryptMediaFrame: decryptMediaFrame,
        encryptWithPassword: encryptWithPassword,
        decryptWithPassword: decryptWithPassword,
        hmacHex: hmacHex,
        hmacSHA256Strict: hmacSHA256Strict,
        hkdf2: hkdf2,
        sha256Hex: sha256Hex,
        CODE_TOKEN_PREFIX: CODE_TOKEN_PREFIX,
        codeToken: codeToken,
        codeBucket: codeBucket,
        // F3 — replay-resistant login signing + /api/login body builder
        deriveLoginKeypair: deriveLoginKeypair,
        deriveLoginPublicKey: deriveLoginPublicKey,
        deriveLoginPqKeypair: deriveLoginPqKeypair,
        deriveLoginPublicKeyBundle: deriveLoginPublicKeyBundle,
        signLoginChallenge: signLoginChallenge,
        signLoginChallengePq: signLoginChallengePq,
        loginChallengeMessage: loginChallengeMessage,
        loginRequestBody: loginRequestBody,
        searchTokensForText: searchTokensForText,
        searchQueryTokens: searchQueryTokens,

        // Key Bundle (password-encrypted key backup)
        buildKeyBundle: buildKeyBundle,
        isBundleKey: isBundleKey,
        encryptKeyBundle: encryptKeyBundle,
        decryptKeyBundle: decryptKeyBundle,
        parseKeyBlob: parseKeyBlob,
        keyBlobHeader: keyBlobHeader,
        restoreKeyBundle: restoreKeyBundle,
        purgeDroppedKeys: purgeDroppedKeys,

        // Helper utilities
        arrayBufferToBase64: arrayBufferToBase64,
        base64ToArrayBuffer: base64ToArrayBuffer,
        randomBytes: randomBytes,
        getDeviceId: getDeviceId,
        getWsDeviceId: getWsDeviceId,
        getDeviceName: getDeviceName,

        // X25519
        x25519GenerateKeyPair: x25519GenerateKeyPair,
        x25519DerivePublicKey: x25519DerivePublicKey,
        x25519SharedSecret: x25519SharedSecret,

        // Simplified channel/DM encryption
        encryptMessage: encryptMessage,
        decryptMessage: decryptMessage,
        getDmKey: getDmKey,
        getDmKeyVersion: getDmKeyVersion,
        getAllDmKeys: getAllDmKeys,
        getAllDmKeyVersions: getAllDmKeyVersions,
        saveDmKey: saveDmKey,
        removeDmKey: removeDmKey,
        dmKeyBinding: dmKeyBinding,
        encryptDm: encryptDm,
        decryptDm: decryptDm,

        // Identity key storage
        getIdentityKeyPair: getIdentityKeyPair,
        saveIdentityKeyPair: saveIdentityKeyPair,

        // Server key storage
        getServerKey: getServerKey,
        getServerKeyVersion: getServerKeyVersion,
        getAllServerKeys: getAllServerKeys,
        getAllServerKeyVersions: getAllServerKeyVersions,
        saveServerKey: saveServerKey,
        removeServerKey: removeServerKey,
        decryptWithAnyServerKey: decryptWithAnyServerKey,

        // File encryption
        FILE_CHUNK_PLAINTEXT: FILE_CHUNK_PLAINTEXT,
        generateFileKey: generateFileKey,
        encryptFileChunk: encryptFileChunk,
        decryptFileChunk: decryptFileChunk,
        decryptFile: decryptFile,
        encryptFileChunkAsync: encryptFileChunkAsync,
        decryptFileChunkAsync: decryptFileChunkAsync,

        // File Key Storage
        encodeEncryptedFileKey: encodeEncryptedFileKey,
        decodeEncryptedFileKey: decodeEncryptedFileKey,

        // Profile Data Key
        generateProfileDataKey: generateProfileDataKey,
        encryptProfileData: encryptProfileData,
        decryptProfileData: decryptProfileData,

        // Message padding (P3 — traffic analysis protection)
        padPlaintext: padPlaintext,
        unpadPlaintext: unpadPlaintext,

        // Sender username encryption (P3 — encrypt sender_username with channel/server key)
        encryptSenderUsername: function(username, channelKey) {
            return aeadEncrypt(username, channelKey);
        },
        decryptSenderUsername: function(ciphertextB64, nonceB64, channelKey) {
            try {
                var raw = aeadDecrypt(ciphertextB64, channelKey, nonceB64);
                return new TextDecoder().decode(raw);
            } catch (_) {
                return null;
            }
        },
        // Secure memory erasure (S7)
        secureZero: _secureZero,

        // Identity key fingerprints (TOFU verification)
        computeFingerprint: function(publicKeyBytes) {
            // SHA-256 of the public key, formatted as groups of 4 hex chars
            var hash = sodium.crypto_hash_sha256(publicKeyBytes instanceof Uint8Array ? publicKeyBytes : new Uint8Array(publicKeyBytes));
            var hex = '';
            for (var i = 0; i < 32; i++) {
                hex += ('0' + hash[i].toString(16)).slice(-2);
            }
            // Format as 8 groups of 4 chars: AAAA-BBBB-CCCC-...
            return hex.match(/.{1,4}/g).join('-');
        },
        verifyFingerprint: function(userId, fingerprint) {
            try {
                var key = 'e2e_verified_fp_' + userId;
                localStorage.setItem(key, fingerprint);
            } catch (_) {}
        },
        getVerifiedFingerprint: function(userId) {
            try {
                return localStorage.getItem('e2e_verified_fp_' + userId) || null;
            } catch (_) { return null; }
        },
        checkFingerprint: function(userId, publicKeyBytes) {
            var verified = localStorage.getItem('e2e_verified_fp_' + userId);
            if (!verified) return null; // no prior verification
            var current = E2ECrypto.computeFingerprint(publicKeyBytes);
            return verified === current;
        },

        // Soundboard byte-level encryption
        encryptBytesForServer: encryptBytesForServer,
        decryptBytesForServer: decryptBytesForServer,

        // Key Escrow
        encryptKeyForEscrow: encryptKeyForEscrow,
        decryptKeyFromEscrow: decryptKeyFromEscrow,
    };
})();
