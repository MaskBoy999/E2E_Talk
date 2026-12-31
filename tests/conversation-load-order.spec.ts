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

async function waitForWs(page: any) {
    return await page.evaluate(() => new Promise((resolve) => {
        let tries = 0;
        const check = () => {
            tries++;
            if (typeof ws !== 'undefined' && ws && ws.readyState === WebSocket.OPEN) resolve(true);
            else if (tries >= 100) resolve(false);
            else setTimeout(check, 100);
        };
        check();
    }));
}

async function createServerAndKey(page: any, token: string, userId: string) {
    const inviteCode = generateCode(8);
    const encName = await page.evaluate(() => {
        const key = E2ECrypto.generateSymmetricKey();
        return {
            keyB64: E2ECrypto.arrayBufferToBase64(key),
            encName: E2ECrypto.encryptMessage('Load Test Server', key),
            encChName: E2ECrypto.encryptMessage('general', key),
        };
    });
    const res = await page.request.post(`${BASE}/api/servers`, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        data: {
            invite_code_token: codeToken(inviteCode),
            encrypted_name: encName.encName.ciphertext,
            name_nonce: encName.encName.nonce,
            channel_encrypted_name: encName.encChName.ciphertext,
            channel_name_nonce: encName.encChName.nonce,
        },
    });
    const server = await res.json();
    await page.evaluate(async ({ serverId, userId, keyB64 }: { serverId: string; userId: string; keyB64: string }) => {
        const serverKey = new Uint8Array(E2ECrypto.base64ToArrayBuffer(keyB64));
        E2ECrypto.saveServerKey(serverId, serverKey);
        const identity = E2ECrypto.getIdentityKeyPair();
        const encrypted = E2ECrypto.envelopeEncryptRaw(serverKey, identity.publicKey);
        await fetch(`/api/servers/${serverId}/keys`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('token') },
            body: JSON.stringify({ user_id: userId, encrypted_key: encrypted.ciphertext, sender_public_key: encrypted.ephemeralPublicKey, nonce: encrypted.nonce }),
        });
    }, { serverId: server.id, userId, keyB64: encName.keyB64 });
    const channels = await (await page.request.get(`${BASE}/api/servers/${server.id}/channels`, {
        headers: { Authorization: `Bearer ${token}` },
    })).json();
    return { serverId: server.id, channelId: channels[0].id };
}

async function clearOverlays(page: any) {
    await page.evaluate(() => {
        const ids = ['soundboard-overlay'];
        for (const id of ids) {
            const el = document.getElementById(id);
            if (el) el.remove();
        }
        // close any open modals by clicking their close/cancel buttons is risky; just remove overlays
    });
}

test.describe('conversation load order', () => {
    test('many messages render in order without freeze', async ({ page }) => {
        test.setTimeout(180000);
        const username = 'load_' + Date.now();
        const body = await registerUser(page, username);
        const { serverId, channelId } = await createServerAndKey(page, body.token, body.user.id);

        await waitForWs(page);

        const N = 15;
        const sent = await page.evaluate(async ({ channelId, serverId, N }) => {
            const key = E2ECrypto.getServerKey(serverId);
            if (!key) return 'no_key';
            for (let i = 0; i < N; i++) {
                const enc = E2ECrypto.encryptMessage('msg-' + i, key);
                ws.send(JSON.stringify({
                    type: 'message_send',
                    channel_id: channelId,
                    encrypted_content: enc.ciphertext,
                    nonce: enc.nonce,
                    message_nonce: enc.messageNonce || null,
                }));
                await new Promise(r => setTimeout(r, 40));
            }
            return 'sent';
        }, { channelId, serverId, N });
        expect(sent).toBe('sent');

        await page.waitForTimeout(2000);

        // Reload so the UI picks up the server created via API.
        await page.reload();
        await page.waitForSelector('#settings-btn', { state: 'visible', timeout: 20000 });
        await page.waitForTimeout(3000);

        await clearOverlays(page);

        // Click server icon via JS to bypass overlays.
        await page.evaluate(() => {
            const el = document.querySelector('.server-icon:not(.add-server):not(.dm-strip-btn)') as HTMLElement | null;
            if (el) el.click();
        });
        await page.waitForSelector('.channel-item', { timeout: 15000 });
        await clearOverlays(page);

        // Click channel via JS.
        await page.evaluate(() => {
            const el = document.querySelector('.channel-item') as HTMLElement | null;
            if (el) el.click();
        });

        await page.waitForFunction((n) => document.querySelectorAll('.message').length >= n, N, { timeout: 60000 });

        const texts = await page.evaluate(() =>
            Array.from(document.querySelectorAll('.message')).map((m) => (m.textContent || '').trim())
        );
        expect(texts.length).toBeGreaterThanOrEqual(N);
        for (let i = 0; i < N; i++) {
            expect(texts[i]).toContain('msg-' + i);
        }
    });
});
