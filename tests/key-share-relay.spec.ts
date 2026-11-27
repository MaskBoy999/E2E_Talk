import { test, expect } from '@playwright/test';
import { codeToken } from './code-helpers';

const BASE = 'https://localhost:3443';

function generateCode(len: number): string {
    const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < len; i++) code += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
    return code;
}

async function registerUser(page: any, username: string) {
    await page.goto(`${BASE}/login.html`);
    await page.click('#show-register');
    await page.fill('#register-username', username);
    await page.fill('#register-password', 'password123');
    await page.fill('#register-confirm-password', 'password123');
    await page.click('#register-form button[type="submit"]');
    await page.waitForURL('**/index.html', { timeout: 20000 });
    await page.waitForTimeout(1500);
    return page.evaluate(() => ({
        token: localStorage.getItem('token'),
        user: JSON.parse(localStorage.getItem('user') || '{}'),
    }));
}

// Runs the app's own upload path (uploadServerKeyForUser) for one member, so the
// envelopes here are the same ones the product writes.
async function shareKeyWith(page: any, serverId: string, targetUserId: string) {
    return page.evaluate(
        async ({ sid, uid }: { sid: string; uid: string }) => uploadServerKeyForUser(sid, uid),
        { sid: serverId, uid: targetUserId },
    );
}

async function hasServerKey(page: any, serverId: string) {
    return page.evaluate((sid: string) => !!E2ECrypto.getServerKey(sid), serverId);
}

test.describe('Server key relay', () => {
    test('a member who is online hands the key to a joiner while the owner is offline', async ({ page, context }) => {
        test.setTimeout(240000);
        const ts = Date.now();
        const inviteCode = generateCode(16);

        // 1. Owner creates a server with an encrypted name (the name is the canary
        //    the joiner can only open with the real key) and gets its key into escrow.
        const owner = await registerUser(page, 'relay_owner_' + ts);
        const serverName = 'Relay ' + ts;
        const setup = await page.evaluate((name: string) => {
            const key = E2ECrypto.generateSymmetricKey();
            const enc = E2ECrypto.aeadEncrypt(name, key);
            return { keyB64: E2ECrypto.arrayBufferToBase64(key), ciphertext: enc.ciphertext, nonce: enc.nonce };
        }, serverName);
        const srvRes = await page.request.post(`${BASE}/api/servers`, {
            headers: { Authorization: `Bearer ${owner.token}` },
            data: {
                name: serverName,
                encrypted_name: setup.ciphertext,
                name_nonce: setup.nonce,
                invite_code_token: codeToken(inviteCode),
            },
        });
        expect(srvRes.ok()).toBeTruthy();
        const server = await srvRes.json();
        expect(server.id).toBeTruthy();

        const ownerKeyed = await page.evaluate(async ({ sid, keyB64 }: { sid: string; keyB64: string }) => {
            E2ECrypto.saveServerKey(sid, new Uint8Array(E2ECrypto.base64ToArrayBuffer(keyB64)));
            return uploadServerKeyForUser(sid, JSON.parse(localStorage.getItem('user') || '{}').id);
        }, { sid: server.id, keyB64: setup.keyB64 });
        expect(ownerKeyed).toBeTruthy();

        // 2. A second member joins and receives the key from the owner.
        const ctxMember = await context.browser()!.newContext();
        const pageMember = await ctxMember.newPage();
        const member = await registerUser(pageMember, 'relay_member_' + ts);
        await pageMember.request.post(`${BASE}/api/invites/join`, {
            headers: { Authorization: `Bearer ${member.token}` },
            data: { code_token: codeToken(inviteCode) },
        });
        expect(await shareKeyWith(page, server.id, member.user.id)).toBeTruthy();

        // The member is online (its chat page is loaded) and holds the key.
        await pageMember.goto(`${BASE}/index.html`);
        await pageMember.waitForSelector('.server-icon:not(.add-server)', { timeout: 20000 });
        expect(await hasServerKey(pageMember, server.id)).toBeTruthy();

        // 3. The owner goes away entirely.
        await page.close();

        // 4. A third account joins while the owner is offline.
        const ctxJoiner = await context.browser()!.newContext();
        const pageJoiner = await ctxJoiner.newPage();
        const joiner = await registerUser(pageJoiner, 'relay_joiner_' + ts);
        const joinRes = await pageJoiner.request.post(`${BASE}/api/invites/join`, {
            headers: { Authorization: `Bearer ${joiner.token}` },
            data: { code_token: codeToken(inviteCode) },
        });
        expect(joinRes.ok()).toBeTruthy();

        // 5. The joiner loads the app; the member who is online answers the
        //    key_needed request and the key arrives without the owner.
        await pageJoiner.goto(`${BASE}/index.html`);
        let got = false;
        for (let attempt = 0; attempt < 20; attempt++) {
            got = await hasServerKey(pageJoiner, server.id);
            if (got) break;
            await pageJoiner.waitForTimeout(1000);
        }
        expect(got).toBeTruthy();

        // 6. The joiner can decrypt the server name with the key it just received.
        const named = await pageJoiner.evaluate(async (sid: string) => {
            const res = await fetch('/api/servers', { headers: { Authorization: 'Bearer ' + localStorage.getItem('token') } });
            const list = await res.json();
            const srv = (Array.isArray(list) ? list : []).find((s: any) => s.id === sid);
            if (!srv || !srv.encrypted_name || !srv.name_nonce) return null;
            const raw = E2ECrypto.decryptWithAnyServerKey(srv.encrypted_name, srv.name_nonce, sid);
            return raw ? new TextDecoder().decode(new Uint8Array(raw)) : null;
        }, server.id);
        expect(named).toContain(serverName);

        await pageJoiner.close();
        await ctxJoiner.close();
        await pageMember.close();
        await ctxMember.close();
    });

    test('a non-member cannot upload a key for a member', async ({ page, context }) => {
        test.setTimeout(120000);
        const ts = Date.now();
        const inviteCode = generateCode(16);

        const owner = await registerUser(page, 'relay2_owner_' + ts);
        const srvRes = await page.request.post(`${BASE}/api/servers`, {
            headers: { Authorization: `Bearer ${owner.token}` },
            data: { name: 'Relay2 ' + ts, invite_code_token: codeToken(inviteCode)},
        });
        const server = await srvRes.json();

        const ctxOutsider = await context.browser()!.newContext();
        const pageOutsider = await ctxOutsider.newPage();
        const outsider = await registerUser(pageOutsider, 'relay2_out_' + ts);

        const res = await pageOutsider.request.post(`${BASE}/api/servers/${server.id}/keys`, {
            headers: { Authorization: `Bearer ${outsider.token}`, 'Content-Type': 'application/json' },
            data: {
                user_id: owner.user.id,
                encrypted_key: 'AAAA',
                sender_public_key: 'AAAA',
                nonce: 'AAAA',
            },
        });
        expect(res.status()).toBe(403);

        await pageOutsider.close();
        await ctxOutsider.close();
    });
});
