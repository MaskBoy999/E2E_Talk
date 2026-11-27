import { test, expect, type Page } from '@playwright/test';
import { codeToken } from './code-helpers';

const BASE = 'https://localhost:3443';

function generateCode(len: number): string {
    const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < len; i++) code += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
    return code;
}

function makePng(): Buffer {
    const zlib = require('zlib');
    const w = 4, h = 4;
    const raw = Buffer.alloc(1 + w * h * 3);
    raw[0] = 0;
    for (let i = 1; i < raw.length; i++) raw[i] = i % 3 === 0 ? 90 : 40;
    function crc32(buf: Buffer): Buffer {
        let c = 0xffffffff;
        for (let i = 0; i < buf.length; i++) { c ^= buf[i]; for (let j = 0; j < 8; j++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0); }
        c = (c ^ 0xffffffff) >>> 0;
        const out = Buffer.alloc(4);
        out.writeUInt32BE(c);
        return out;
    }
    function chunk(type: Buffer, data: Buffer): Buffer {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length);
        const tad = Buffer.concat([type, data]);
        return Buffer.concat([len, tad, crc32(tad)]);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    return Buffer.concat([sig, chunk(Buffer.from('IHDR'), ihdr), chunk(Buffer.from('IDAT'), zlib.deflateSync(raw)), chunk(Buffer.from('IEND'), Buffer.alloc(0))]);
}

async function registerUser(page: Page, username: string) {
    await page.goto(`${BASE}/login.html`);
    await page.click('#show-register');
    await page.fill('#register-username', username);
    await page.fill('#register-password', 'password123');
    await page.fill('#register-confirm-password', 'password123');
    await page.click('#register-form button[type="submit"]');
    await page.waitForURL('**/index.html', { timeout: 20000 });
    await page.waitForSelector('#settings-btn', { state: 'visible', timeout: 15000 });
    await page.waitForTimeout(1500);
    return page.evaluate(() => ({
        token: localStorage.getItem('token'),
        user: JSON.parse(localStorage.getItem('user') || '{}'),
    }));
}

async function becomeFriends(page1: Page, page2: Page, token1: string, token2: string) {
    const code2 = await page2.evaluate(() => localStorage.getItem('e2e_friend_code'));
    expect(code2).toBeTruthy();
    const req = await page1.request.post(`${BASE}/api/friends/request`, {
        headers: { Authorization: `Bearer ${token1}`, 'Content-Type': 'application/json' },
        data: { friend_code_token: codeToken(code2)},
    });
    expect(req.ok()).toBeTruthy();
    const incoming = await (await page2.request.get(`${BASE}/api/friends/requests/incoming`, {
        headers: { Authorization: `Bearer ${token2}` },
    })).json();
    expect(incoming.length).toBeGreaterThanOrEqual(1);
    const acc = await page2.request.post(`${BASE}/api/friends/requests/accept`, {
        headers: { Authorization: `Bearer ${token2}`, 'Content-Type': 'application/json' },
        data: { request_id: incoming[0].id },
    });
    expect(acc.ok()).toBeTruthy();
}

test.describe('Attachment authorization is scoped to the conversation', () => {
    test('a co-member of an unrelated server cannot download a DM attachment', async ({ page, context }) => {
        test.setTimeout(240000);
        const ts = Date.now();

        // 1. A and B become friends, which creates their DM.
        const a = await registerUser(page, 'fauth_a_' + ts);
        const ctxB = await context.browser()!.newContext();
        const pageB = await ctxB.newPage();
        const b = await registerUser(pageB, 'fauth_b_' + ts);
        await becomeFriends(page, pageB, a.token, b.token);

        // 2. A posts an attachment in the DM with B.
        await page.click('#dm-strip-btn');
        await page.waitForSelector('.dm-item', { timeout: 15000 });
        await page.click('.dm-item');
        await page.waitForTimeout(1000);
        await page.waitForSelector('#message-input:not([disabled])', { timeout: 15000 });

        await page.locator('#file-input').setInputFiles({
            name: 'private.png',
            mimeType: 'image/png',
            buffer: makePng(),
        });
        await page.waitForSelector('#upload-modal', { state: 'visible', timeout: 10000 });
        await page.click('#confirm-upload');
        await expect(page.locator('#upload-modal')).not.toBeVisible({ timeout: 40000 });
        await page.waitForTimeout(1500);

        const fileId = await page.evaluate(() => {
            const card = document.querySelector('.file-card, .file-preview, .audio-file-card');
            return card ? card.getAttribute('data-file-id') : null;
        });
        expect(fileId).toBeTruthy();

        // A can fetch its own attachment.
        const own = await page.request.get(`${BASE}/api/files/${fileId}/download`, {
            headers: { Authorization: `Bearer ${a.token}` },
        });
        expect(own.status()).toBe(200);

        // 3. C shares a DIFFERENT server with A, and is not part of the DM.
        const ctxC = await context.browser()!.newContext();
        const pageC = await ctxC.newPage();
        const c = await registerUser(pageC, 'fauth_c_' + ts);
        const inviteCode = generateCode(16);
        const srv = await page.request.post(`${BASE}/api/servers`, {
            headers: { Authorization: `Bearer ${a.token}` },
            data: { name: 'Shared ' + ts, invite_code_token: codeToken(inviteCode)},
        });
        expect(srv.ok()).toBeTruthy();
        const join = await pageC.request.post(`${BASE}/api/invites/join`, {
            headers: { Authorization: `Bearer ${c.token}` },
            data: { code_token: codeToken(inviteCode) },
        });
        expect(join.ok()).toBeTruthy();

        // 4. C must not be able to read the DM attachment. Before the fix this was
        //    200, because the check only asked whether C shared *some* server with A.
        const other = await pageC.request.get(`${BASE}/api/files/${fileId}/download`, {
            headers: { Authorization: `Bearer ${c.token}` },
        });
        expect(other.status()).toBe(403);

        // B, who is in the DM, still can.
        const fromMember = await pageB.request.get(`${BASE}/api/files/${fileId}/download`, {
            headers: { Authorization: `Bearer ${b.token}` },
        });
        expect(fromMember.status()).toBe(200);

        await pageC.close();
        await ctxC.close();
        await pageB.close();
        await ctxB.close();
    });
});
