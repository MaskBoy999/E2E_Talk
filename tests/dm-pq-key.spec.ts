import { test, expect } from '@playwright/test';
import { codeToken } from './code-helpers';

const BASE = 'https://localhost:3443';

async function registerUser(page: any, username: string) {
    await page.goto(`${BASE}/login.html`);
    await page.waitForSelector('#show-register');
    await page.click('#show-register');
    await page.fill('#register-username', username);
    await page.fill('#register-password', 'password123');
    await page.fill('#register-confirm-password', 'password123');
    await page.click('#register-form button[type="submit"]');
    await page.waitForURL('**/index.html', { timeout: 15000 });
    await page.waitForSelector('#settings-btn', { state: 'visible', timeout: 10000 });
    return await page.evaluate(() => ({
        token: localStorage.getItem('token'),
        user: JSON.parse(localStorage.getItem('user') || '{}'),
    }));
}

async function loginUser(page: any, username: string) {
    await page.goto(`${BASE}/login.html`);
    await page.waitForSelector('#login-username');
    await page.fill('#login-username', username);
    await page.fill('#login-password', 'password123');
    await page.click('#login-form button[type="submit"]');
    await page.waitForURL('**/index.html', { timeout: 15000 });
    await page.waitForSelector('#settings-btn', { state: 'visible', timeout: 10000 });
    return await page.evaluate(() => ({
        token: localStorage.getItem('token'),
        user: JSON.parse(localStorage.getItem('user') || '{}'),
    }));
}

async function becomeFriends(pageA: any, pageB: any, tokenA: string, tokenB: string) {
    // user A sends the request
    const codeB = await pageB.evaluate(() => localStorage.getItem('e2e_friend_code'));
    const fr = await pageA.request.post(`${BASE}/api/friends/request`, {
        headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
        data: { friend_code_token: codeToken(codeB) },
    });
    expect(fr.ok()).toBeTruthy();
    const incoming = await (await pageB.request.get(`${BASE}/api/friends/requests/incoming`, {
        headers: { Authorization: `Bearer ${tokenB}` },
    })).json();
    expect(incoming.length).toBeGreaterThan(0);
    const acc = await pageB.request.post(`${BASE}/api/friends/requests/accept`, {
        headers: { Authorization: `Bearer ${tokenB}`, 'Content-Type': 'application/json' },
        data: { request_id: incoming[0].id },
    });
    expect(acc.ok()).toBeTruthy();
    const accData = await acc.json();
    expect(accData.dm_channel_id).toBeTruthy();
    return { dmChannelId: accData.dm_channel_id as string, fromUserId: incoming[0].from_user_id as string };
}

test.describe('DM post-quantum conversation key', () => {

    test('accepter creates a random DM key, hybrid-wrapped to both members and bound to the DM channel', async ({ browser }) => {
        test.setTimeout(90000);
        const ts = Date.now();
        const alice = 'dmkey_a_' + ts;
        const bob = 'dmkey_b_' + ts;

        const ctxA = await browser.newContext({ ignoreHTTPSErrors: true });
        const pageA = await ctxA.newPage();
        const a = await registerUser(pageA, alice);
        const ctxB = await browser.newContext({ ignoreHTTPSErrors: true });
        const pageB = await ctxB.newPage();
        const b = await registerUser(pageB, bob);

        const { dmChannelId, fromUserId } = await becomeFriends(pageA, pageB, a.token!, b.token!);

        // Accepter (Bob) is the conversation key creator and generates it on open.
        const bobKey = await pageB.evaluate(async ({ dmId, otherId }: { dmId: string; otherId: string }) => {
            const key = await ensureDmKey(dmId, otherId, 5000);
            const kp = E2ECrypto.getIdentityKeyPair();
            const enc = E2ECrypto.encryptDm('probe', dmId, kp.privateKey, null as any);
            const dec = E2ECrypto.decryptDm(enc.ciphertext, enc.nonce, dmId, kp.privateKey, null as any);
            return {
                keyB64: key ? E2ECrypto.arrayBufferToBase64(key) : null,
                version: E2ECrypto.getDmKeyVersion(dmId),
                senderPub: kp ? E2ECrypto.arrayBufferToBase64(kp.publicKey) : null,
                probe: dec,
                roundtrip: key ? key.length : 0,
            };
        }, { dmId: dmChannelId, otherId: a.user.id });
        expect(bobKey.keyB64).toBeTruthy();
        expect(bobKey.roundtrip).toBe(32);
        expect(bobKey.version).toBe(1);
        expect(bobKey.probe).toBe('probe');

        // Alice fetches her wrapped copy from the server and gets the same key.
        const aliceKey = await pageA.evaluate(async ({ dmId, otherId }: { dmId: string; otherId: string }) => {
            const key = await ensureDmKey(dmId, otherId, 5000);
            return key ? E2ECrypto.arrayBufferToBase64(key) : null;
        }, { dmId: dmChannelId, otherId: b.user.id });
        expect(aliceKey).toBe(bobKey.keyB64);

        // Server only has the two wrapped copies, each versioned, and never the raw key.
        const aliceEntries = await (await pageA.request.get(`${BASE}/api/dm/${dmChannelId}/keys`, {
            headers: { Authorization: `Bearer ${a.token}` },
        })).json();
        const bobEntries = await (await pageB.request.get(`${BASE}/api/dm/${dmChannelId}/keys`, {
            headers: { Authorization: `Bearer ${b.token}` },
        })).json();
        expect(aliceEntries.length).toBe(1);
        expect(bobEntries.length).toBe(1);
        expect(aliceEntries[0].version).toBe(1);
        expect(bobEntries[0].version).toBe(1);
        expect(aliceEntries[0].encrypted_key).not.toContain(bobKey.keyB64);
        expect(aliceEntries[0].encrypted_key).not.toBe(bobEntries[0].encrypted_key);
        // Different recipients must produce different envelopes.
        expect(aliceEntries[0].nonce).not.toBe(bobEntries[0].nonce);

        // Binding: the envelope only opens for the same DM channel id and version.
        const binding = await pageB.evaluate(({ dmId, entry, expected }: any) => {
            const kp = E2ECrypto.getIdentityKeyPair();
            const sender = new Uint8Array(E2ECrypto.base64ToArrayBuffer(entry.sender_public_key));
            const tryDecrypt = (binding: string) => {
                try { return E2ECrypto.envelopeDecrypt(entry.encrypted_key, kp.privateKey, sender, entry.nonce, null, binding); }
                catch (_) { return null; }
            };
            const correct = tryDecrypt(E2ECrypto.dmKeyBinding(dmId, 1));
            const wrongId = tryDecrypt(E2ECrypto.dmKeyBinding('other-dm-id', 1));
            const wrongVer = tryDecrypt(E2ECrypto.dmKeyBinding(dmId, 2));
            return {
                correct: correct ? E2ECrypto.arrayBufferToBase64(correct) : null,
                wrongId: !!wrongId,
                wrongVer: !!wrongVer,
                expected,
            };
        }, { dmId: dmChannelId, entry: bobEntries[0], expected: bobKey.keyB64 });
        expect(binding.correct).toBe(binding.expected);
        expect(binding.wrongId).toBe(false);
        expect(binding.wrongVer).toBe(false);

        // Local rollback/conflict protection mirrors server-key storage.
        const guards = await pageB.evaluate(({ dmId, keyB64 }: { dmId: string; keyB64: string }) => {
            const existing = new Uint8Array(E2ECrypto.base64ToArrayBuffer(keyB64));
            let sameVersionDiff = false;
            try {
                const other = E2ECrypto.generateSymmetricKey();
                E2ECrypto.saveDmKey(dmId, other, 1);
            } catch (_) { sameVersionDiff = true; }
            const v2 = E2ECrypto.saveDmKey(dmId, E2ECrypto.generateSymmetricKey(), 2);
            const older = E2ECrypto.saveDmKey(dmId, existing, 1);
            return { sameVersionDiff, older: v2 ? older : true };
        }, { dmId: dmChannelId, keyB64: bobKey.keyB64 });
        expect(guards.sameVersionDiff).toBe(true);
        expect(guards.older).toBe(false);

        // The non-creator (Alice) cannot upload a DM key at all.
        const forbiddenRes = await pageA.request.post(`${BASE}/api/dm/${dmChannelId}/keys`, {
            headers: { Authorization: `Bearer ${a.token}`, 'Content-Type': 'application/json' },
            data: {
                user_id: a.user.id,
                encrypted_key: Buffer.alloc(64, 7).toString('base64'),
                sender_public_key: Buffer.alloc(32, 9).toString('base64'),
                nonce: Buffer.alloc(24, 3).toString('base64'),
                version: 1,
            },
        });
        expect(forbiddenRes.status()).toBe(403);

        // Even the creator cannot add a key with a different sender identity at version 1.
        const conflictRes = await pageB.request.post(`${BASE}/api/dm/${dmChannelId}/keys`, {
            headers: { Authorization: `Bearer ${b.token}`, 'Content-Type': 'application/json' },
            data: {
                user_id: b.user.id,
                encrypted_key: Buffer.alloc(64, 7).toString('base64'),
                sender_public_key: Buffer.alloc(32, 9).toString('base64'),
                nonce: Buffer.alloc(24, 3).toString('base64'),
                version: 1,
            },
        });
        expect(conflictRes.status()).toBe(409);

        // Duplicate upload for the same user and version is rejected too.
        const dupRes = await pageB.request.post(`${BASE}/api/dm/${dmChannelId}/keys`, {
            headers: { Authorization: `Bearer ${b.token}`, 'Content-Type': 'application/json' },
            data: {
                user_id: b.user.id,
                encrypted_key: bobEntries[0].encrypted_key,
                sender_public_key: bobEntries[0].sender_public_key,
                nonce: bobEntries[0].nonce,
                version: 1,
            },
        });
        expect(dupRes.status()).toBe(409);

        await ctxA.close();
        await ctxB.close();
    });

    test('same account second device fetches the same DM key and decrypts a message from the first device', async ({ browser }) => {
        test.setTimeout(120000);
        const ts = Date.now();
        const alice = 'dmdev_a_' + ts;
        const bob = 'dmdev_b_' + ts;

        const ctxA = await browser.newContext({ ignoreHTTPSErrors: true });
        const pageA = await ctxA.newPage();
        const a = await registerUser(pageA, alice);
        const ctxB = await browser.newContext({ ignoreHTTPSErrors: true });
        const pageB = await ctxB.newPage();
        const b = await registerUser(pageB, bob);

        const { dmChannelId } = await becomeFriends(pageA, pageB, a.token!, b.token!);

        // Accepter creates and uploads the key.
        const bobKey = await pageB.evaluate(async ({ dmId, otherId }: any) => {
            const key = await ensureDmKey(dmId, otherId, 5000);
            return key ? E2ECrypto.arrayBufferToBase64(key) : null;
        }, { dmId: dmChannelId, otherId: a.user.id });
        expect(bobKey).toBeTruthy();

        // Device 1 (Alice) fetches the key and encrypts a DM message.
        const ciphertext = await pageA.evaluate(async ({ dmId, otherId }: any) => {
            const key = await ensureDmKey(dmId, otherId, 5000);
            if (!key) return null;
            const kp = E2ECrypto.getIdentityKeyPair();
            const myId = JSON.parse(localStorage.getItem('user') || '{}').id;
            const enc = E2ECrypto.encryptDm('from device one', dmId, kp.privateKey, null as any, E2ECrypto.messageAad('dm', dmId, myId));
            return { ciphertext: enc.ciphertext, nonce: enc.nonce, messageNonce: enc.messageNonce || null };
        }, { dmId: dmChannelId, otherId: b.user.id });
        expect(ciphertext).toBeTruthy();

        // Device 2 (same account, fresh browser context): log in, fetch the same key, decrypt.
        const ctxA2 = await browser.newContext({ ignoreHTTPSErrors: true });
        const pageA2 = await ctxA2.newPage();
        const a2 = await loginUser(pageA2, alice);
        expect(a2.token).toBeTruthy();

        const device2 = await pageA2.evaluate(async ({ dmId, otherId, cipher }: any) => {
            const key = await ensureDmKey(dmId, otherId, 5000);
            const kp = E2ECrypto.getIdentityKeyPair();
            const text = E2ECrypto.decryptDm(cipher.ciphertext, cipher.nonce, dmId, kp.privateKey, null as any, cipher.messageNonce, E2ECrypto.messageAad('dm', dmId, JSON.parse(localStorage.getItem('user') || '{}').id));
            return {
                keyB64: key ? E2ECrypto.arrayBufferToBase64(key) : null,
                text: text,
            };
        }, { dmId: dmChannelId, otherId: b.user.id, cipher: ciphertext });
        expect(device2.keyB64).toBe(bobKey);
        expect(device2.text).toBe('from device one');

        // Bob (other member) decrypts the same ciphertext with his own copy.
        const bobText = await pageB.evaluate(({ dmId, senderId, cipher }: any) => {
            const kp = E2ECrypto.getIdentityKeyPair();
            return E2ECrypto.decryptDm(cipher.ciphertext, cipher.nonce, dmId, kp.privateKey, null as any, cipher.messageNonce, E2ECrypto.messageAad('dm', dmId, senderId));
        }, { dmId: dmChannelId, senderId: a.user.id, cipher: ciphertext });
        expect(bobText).toBe('from device one');

        await ctxA.close();
        await ctxB.close();
        await ctxA2.close();
    });

    test('non-creator waits for the creator key and never creates one itself', async ({ browser }) => {
        test.setTimeout(120000);
        const ts = Date.now();
        const alice = 'dmwait_a_' + ts;
        const bob = 'dmwait_b_' + ts;

        // Bob registers (he will be the accepter/creator), then his browser is closed
        // so no client is online to upload the key yet.
        const ctxA = await browser.newContext({ ignoreHTTPSErrors: true });
        const pageA = await ctxA.newPage();
        const a = await registerUser(pageA, alice);
        const ctxB = await browser.newContext({ ignoreHTTPSErrors: true });
        const pageB = await ctxB.newPage();
        const b = await registerUser(pageB, bob);
        const bobCode = await pageB.evaluate(() => localStorage.getItem('e2e_friend_code'));
        await ctxB.close();

        // Alice sends the request; Bob accepts through the API (no client upload).
        const fr = await pageA.request.post(`${BASE}/api/friends/request`, {
            headers: { Authorization: `Bearer ${a.token}`, 'Content-Type': 'application/json' },
            data: { friend_code_token: codeToken(bobCode) },
        });
        expect(fr.ok()).toBeTruthy();
        const incoming = await (await pageA.request.get(`${BASE}/api/friends/requests/incoming`, {
            headers: { Authorization: `Bearer ${b.token}` },
        })).json();
        expect(incoming.length).toBeGreaterThan(0);
        const acc = await pageA.request.post(`${BASE}/api/friends/requests/accept`, {
            headers: { Authorization: `Bearer ${b.token}`, 'Content-Type': 'application/json' },
            data: { request_id: incoming[0].id },
        });
        expect(acc.ok()).toBeTruthy();
        const accData = await acc.json();
        const dmChannelId = accData.dm_channel_id as string;
        expect(dmChannelId).toBeTruthy();

        // Alice opens the app and the DM while the creator has no client online.
        await pageA.goto(`${BASE}/index.html`);
        await pageA.waitForSelector('#dm-strip-btn');
        await pageA.click('#dm-strip-btn');
        await pageA.waitForSelector('.dm-item', { timeout: 10000 });
        await pageA.click('.dm-item');
        await expect(pageA.locator('#message-list')).toContainText('Waiting for the conversation key', { timeout: 20000 });

        // No key was created by the non-creator, on the server or locally.
        const aliceKeys = await (await pageA.request.get(`${BASE}/api/dm/${dmChannelId}/keys`, {
            headers: { Authorization: `Bearer ${a.token}` },
        })).json();
        expect(aliceKeys.length).toBe(0);
        const localKey = await pageA.evaluate(({ dmId }: any) => E2ECrypto.getDmKey(dmId), { dmId: dmChannelId });
        expect(localKey).toBeNull();

        // Sending while waiting shows the waiting state and does not create a key.
        await pageA.fill('#message-input', 'should wait for key');
        await pageA.click('#send-btn');
        await pageA.waitForTimeout(500);
        const aliceKeysAfterSend = await (await pageA.request.get(`${BASE}/api/dm/${dmChannelId}/keys`, {
            headers: { Authorization: `Bearer ${a.token}` },
        })).json();
        expect(aliceKeysAfterSend.length).toBe(0);

        // Bob (creator) logs in and creates the key on open.
        const ctxB2 = await browser.newContext({ ignoreHTTPSErrors: true });
        const pageB2 = await ctxB2.newPage();
        await loginUser(pageB2, bob);
        await pageB2.waitForSelector('#dm-strip-btn');
        await pageB2.click('#dm-strip-btn');
        await expect.poll(async () => {
            const entries = await (await pageB2.request.get(`${BASE}/api/dm/${dmChannelId}/keys`, {
                headers: { Authorization: `Bearer ${b.token}` },
            })).json();
            return Array.isArray(entries) ? entries.length : 0;
        }, { timeout: 30000 }).toBeGreaterThanOrEqual(1);

        // Alice retries and receives the creator's key.
        const aliceKey = await pageA.evaluate(async ({ dmId, otherId }: any) => {
            const key = await ensureDmKey(dmId, otherId, 5000);
            return key ? E2ECrypto.arrayBufferToBase64(key) : null;
        }, { dmId: dmChannelId, otherId: b.user.id });
        const bobKey = await pageB2.evaluate(({ dmId }: any) => {
            const key = E2ECrypto.getDmKey(dmId);
            return key ? E2ECrypto.arrayBufferToBase64(key) : null;
        }, { dmId: dmChannelId });
        expect(aliceKey).toBeTruthy();
        expect(aliceKey).toBe(bobKey);

        await ctxA.close();
        await ctxB2.close();
    });
});
