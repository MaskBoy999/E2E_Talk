// Security hardening regression tests for the rity-audit findings that needed
// crypto changes:
//
//   A4 — envelope v3 binds a purpose label *inside* the authenticated header, so
//        an envelope harvested from one field cannot be replayed into another.
//        v2 envelopes must keep decrypting (recorded history is v2).
//   A6 — the published ML-KEM-768 key carries an Ed25519 possession proof made
//        with the account's login key; the server refuses a swap otherwise
//        (covered server-side; here we prove the proof is what we think it is).
//
// These run against a real server because that is where crypto.js actually
// executes (classic script, libsodium + vendored ML-KEM load paths).
import { test, expect } from '@playwright/test';

const BASE = 'https://localhost:3443';

test.describe('security hardening', () => {
    test('A4: v3 envelopes round-trip and reject a replayed purpose label', async ({ page }) => {
        await page.goto(BASE + '/login.html');

        const out = await page.evaluate(async () => {
            const E = (window as any).E2ECrypto;
            await E.pqReady();

            const alice = E.generateIdentityKeyPair();
            const bob = E.generateIdentityKeyPair();
            const bobPqB64 = E.getIdentityPqPublicKeyB64(bob.privateKey);
            const bobPq = E.pqPublicKeyFromB64(bobPqB64);

            const wrap = (purpose: string) =>
                E.envelopeEncrypt('secret', bob.publicKey, alice.privateKey, bobPq, purpose);

            const serverKey = wrap('server-key');
            const decoded = new TextDecoder().decode(
                E.envelopeDecrypt(serverKey.ciphertext, bob.privateKey, alice.publicKey, serverKey.nonce)
            );

            // Version marker says v3, and the plaintext survives.
            const packed = new Uint8Array(E.base64ToArrayBuffer(serverKey.ciphertext));
            const magic = String.fromCharCode(...packed.slice(0, 8));

            // Tamper with the purpose field: the AD changes, so the tag must fail.
            const tampered = packed.slice();
            tampered[8] = 'x'.charCodeAt(0);
            let tamperFailed = false;
            try {
                E.envelopeDecrypt(
                    E.arrayBufferToBase64(tampered.buffer),
                    bob.privateKey,
                    alice.publicKey,
                    serverKey.nonce
                );
            } catch (_) {
                tamperFailed = true;
            }

            // Different purposes must not produce the same ciphertext bytes.
            const fileKey = wrap('file-key');

            return {
                decoded,
                magic,
                tamperFailed,
                purposeReported: serverKey.purpose,
                distinct: serverKey.ciphertext !== fileKey.ciphertext,
            };
        });

        expect(out.magic).toBe('E2EPQv3|');
        expect(out.decoded).toBe('secret');
        expect(out.purposeReported).toBe('server-key');
        expect(out.tamperFailed).toBe(true);
        expect(out.distinct).toBe(true);
    });

    // Backward compatibility for RECORDED history. The 'v2 round-trips' test in
    // pq-envelopes.spec.ts calls envelopeEncrypt, which now writes v3, so it no
    // longer exercises the v2 decoder at all. Every key wrapped before the v3
    // rollout is a v2 envelope; if isPqEnvelope/envelopeDecryptV2 regress, users
    // silently lose old messages and server keys. This builds a real v2 envelope
    // with the legacy encoder and opens it the way history is opened.
    test('v2 envelopes still decrypt through envelopeDecrypt', async ({ page }) => {
        await page.goto(BASE + '/login.html');

        const out = await page.evaluate(async () => {
            const E = (window as any).E2ECrypto;
            await E.pqReady();

            const alice = E.generateIdentityKeyPair();
            const bob = E.generateIdentityKeyPair();
            const bobPq = E.pqPublicKeyFromB64(E.getIdentityPqPublicKeyB64(bob.privateKey));

            const v2 = E.envelopeEncryptV2('recorded-history', bob.publicKey, alice.privateKey, bobPq);
            const packed = new Uint8Array(E.base64ToArrayBuffer(v2.ciphertext));

            // Decrypt exactly like the app does: no version hint, detection is
            // in the bytes.
            const decoded = new TextDecoder().decode(
                E.envelopeDecrypt(v2.ciphertext, bob.privateKey, alice.publicKey, v2.nonce)
            );

            // Wrong recipient must still fail (the tag, not a version check).
            let wrongKeyFailed = false;
            try {
                E.envelopeDecrypt(v2.ciphertext, alice.privateKey, alice.publicKey, v2.nonce);
            } catch (_) {
                wrongKeyFailed = true;
            }

            return {
                magic: String.fromCharCode(...packed.slice(0, 8)),
                decoded,
                wrongKeyFailed,
            };
        });

        expect(out.magic).toBe('E2EPQv2|');
        expect(out.decoded).toBe('recorded-history');
        expect(out.wrongKeyFailed).toBe(true);
    });

    test('A6: a signed publish is verified and an unsigned swap is refused', async ({ page }) => {
        const uname = 'pqpop_' + Date.now();
        await page.goto(BASE + '/login.html');
        await page.waitForSelector('#show-register', { timeout: 20000 });
        await page.click('#show-register');
        await page.waitForSelector('#register-form', { state: 'visible' });
        await page.fill('#register-username', uname);
        await page.fill('#register-password', 'password123');
        await page.fill('#register-confirm-password', 'password123');
        await page.click('#register-form button[type="submit"]');
        await page.waitForURL('**/index.html', { timeout: 30000 });

        const out = await page.evaluate(async () => {
            const E = (window as any).E2ECrypto;
            await E.pqReady();
            const me = JSON.parse(localStorage.getItem('user') || '{}');
            const authKeyB64 = localStorage.getItem('e2e_auth_key');
            const pw = (typeof (window as any).loadDecryptedPassword === 'function')
                ? (window as any).loadDecryptedPassword()
                : null;
            const identity = E.getIdentityKeyPair();
            const myPq = E.getIdentityPqPublicKeyB64(identity.privateKey);

            const hashKey = new Uint8Array(E.base64ToArrayBuffer(authKeyB64));
            const sig = E.signPqKeyPossession(hashKey, pw, me.id, myPq);
            const first = await (await (window as any).authFetch('/api/identity/pq-key', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ identity_pq_public_key: myPq, pq_key_signature: sig }),
            })).json();

            // A second, valid ML-KEM-768 key from another identity. Swapping to it
            // without a signature must be refused now that the first was verified.
            const other = E.generateIdentityKeyPair();
            const otherPq = E.getIdentityPqPublicKeyB64(other.privateKey);
            const swap = await (window as any).authFetch('/api/identity/pq-key', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ identity_pq_public_key: otherPq }),
            });

            return { first, swapStatus: swap.status };
        });
        expect(out.first.ok).toBe(true);
        expect(out.first.verified).toBe(true);
        expect(out.swapStatus).toBe(409);
    });

    test('A6: possession proof is deterministic and bound to the account', async ({ page }) => {
        await page.goto(BASE + '/login.html');

        const out = await page.evaluate(async () => {
            const E = (window as any).E2ECrypto;
            await E.pqReady();
            const hashKey = new Uint8Array(32).fill(5);
            const password = 'password123';
            const pq = E.getIdentityPqPublicKeyB64(E.generateIdentityKeyPair().privateKey);

            const msg = E.pqKeyPossessionMessage('user-1', pq);
            const sig = E.signPqKeyPossession(hashKey, password, 'user-1', pq);
            const sigAgain = E.signPqKeyPossession(hashKey, password, 'user-1', pq);

            // The login keypair is deterministic, so every device signs the same
            // bytes — which is why the server can verify without storing anything.
            return {
                msg,
                sameSignature: sig === sigAgain,
                prefixOk: msg.indexOf('e2e-pq-key-v1|user-1|') === 0,
                sigLen: E.base64ToArrayBuffer(sig).byteLength,
            };
        });

        expect(out.prefixOk).toBe(true);
        expect(out.sameSignature).toBe(true);
        expect(out.sigLen).toBe(64);
    });
});
