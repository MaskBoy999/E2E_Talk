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
            const bobPqKp = E.generatePqIdentityKeyPair();
            const bobPq = bobPqKp.publicKey;

            const wrap = (purpose: string) =>
                E.envelopeEncrypt('secret', bob.publicKey, alice.privateKey, bobPq, purpose);

            const serverKey = wrap('server-key');
            const decoded = new TextDecoder().decode(
                E.envelopeDecrypt(serverKey.ciphertext, bob.privateKey, alice.publicKey, serverKey.nonce, bobPqKp.secretKey)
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
                    serverKey.nonce,
                    bobPqKp.secretKey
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

    // The app is pre-release and keeps ONE envelope format. Older v2 bytes are
    // refused instead of being kept readable through a second decode path.
    test('older v2 envelopes are refused', async ({ page }) => {
        await page.goto(BASE + '/login.html');

        const out = await page.evaluate(async () => {
            const E = (window as any).E2ECrypto;
            await E.pqReady();

            const alice = E.generateIdentityKeyPair();
            const bob = E.generateIdentityKeyPair();
            const bobPqKp = E.generatePqIdentityKeyPair();

            const v2 = E.envelopeEncryptV2('old-history', bob.publicKey, alice.privateKey, bobPqKp.publicKey);
            const packed = new Uint8Array(E.base64ArrayBuffer ? E.base64ArrayBuffer(v2.ciphertext) : E.base64ToArrayBuffer(v2.ciphertext));
            let refused = false;
            let message = '';
            try {
                E.envelopeDecrypt(v2.ciphertext, bob.privateKey, alice.publicKey, v2.nonce, bobPqKp.secretKey);
            } catch (e) { refused = true; message = String(e && e.message || e); }

            return {
                magic: String.fromCharCode(...packed.slice(0, 8)),
                refused,
                message,
            };
        });

        expect(out.magic).toBe('E2EPQv2|');
        expect(out.refused).toBe(true);
        expect(out.message).toContain('hybrid v3 required');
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
            const myPq = E.getIdentityPqPublicKeyB64();

            const hashKey = new Uint8Array(E.base64ToArrayBuffer(authKeyB64));
            const sig = E.signPqKeyPossession(hashKey, pw, me.id, myPq);
            const pqSig = E.signPqKeyPossessionPq(hashKey, pw, me.id, myPq);
            const identity = E.getIdentityKeyPair();
            const idSig = E.signIdentityBundle(
                hashKey, pw, me.username, E.arrayBufferToBase64(identity.publicKey), myPq
            );
            const first = await (await (window as any).authFetch('/api/identity/pq-key', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ identity_pq_public_key: myPq, pq_key_signature: sig, pq_key_pq_signature: pqSig, identity_signature: idSig }),
            })).json();

            // A second ML-KEM-768 key from another identity. Swapping to it
            // without signatures must be refused.
            const otherPq = E.arrayBufferToBase64(E.generatePqIdentityKeyPair().publicKey);
            const swap = await (window as any).authFetch('/api/identity/pq-key', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ identity_pq_public_key: otherPq }),
            });
            const edOnly = await (window as any).authFetch('/api/identity/pq-key', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ identity_pq_public_key: otherPq, pq_key_signature: sig }),
            });

            return { first, swapStatus: swap.status, edOnlyStatus: edOnly.status };
        });
        expect(out.first.ok).toBe(true);
        expect(out.first.verified).toBe(true);
        expect(out.swapStatus).toBe(403);
        expect(out.edOnlyStatus).toBe(403);
    });

    test('A6: possession proof is deterministic and bound to the account', async ({ page }) => {
        await page.goto(BASE + '/login.html');

        const out = await page.evaluate(async () => {
            const E = (window as any).E2ECrypto;
            await E.pqReady();
            const hashKey = new Uint8Array(32).fill(5);
            const password = 'password123';
            const pq = E.arrayBufferToBase64(E.generatePqIdentityKeyPair().publicKey);

            const msg = E.pqKeyPossessionMessage('user-1', pq);
            const sig = E.signPqKeyPossession(hashKey, password, 'user-1', pq);
            const sigAgain = E.signPqKeyPossession(hashKey, password, 'user-1', pq);
            const pqSig = E.signPqKeyPossessionPq(hashKey, password, 'user-1', pq);
            const PQ = (window as any).NoblePQ;
            const loginPq = E.deriveLoginPqKeypair(hashKey, password);
            const pqVerified = PQ.ml_dsa65.verify(
                new Uint8Array(E.base64ToArrayBuffer(pqSig)),
                new TextEncoder().encode(msg),
                loginPq.publicKey,
            );
            const pqOtherAccount = PQ.ml_dsa65.verify(
                new Uint8Array(E.base64ToArrayBuffer(pqSig)),
                new TextEncoder().encode(E.pqKeyPossessionMessage('user-2', pq)),
                loginPq.publicKey,
            );

            // The login keypair is deterministic, so every device signs the same
            // bytes — which is why the server can verify without storing anything.
            return {
                msg,
                sameSignature: sig === sigAgain,
                pqVerified,
                pqOtherAccount,
                prefixOk: msg.indexOf('e2e-pq-key-v1|user-1|') === 0,
                sigLen: E.base64ToArrayBuffer(sig).byteLength,
                pqSigLen: E.base64ToArrayBuffer(pqSig).byteLength,
            };
        });

        expect(out.prefixOk).toBe(true);
        expect(out.sameSignature).toBe(true);
        expect(out.pqVerified).toBe(true);
        expect(out.pqOtherAccount).toBe(false);
        expect(out.sigLen).toBe(64);
        expect(out.pqSigLen).toBe(3309);
    });
});
