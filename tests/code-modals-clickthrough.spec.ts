import { test, expect } from '@playwright/test';
import { codeToken } from './code-helpers';
import * as fs from 'fs';
import * as path from 'path';

// Clicks through the two code surfaces the way a person does — no app
// function is called directly except where a state would otherwise take
// minutes to reach — and screenshots every step:
//
//   * the friend-code strip in the DM sidebar,
//   * the invite-code modal opened from the server header,
//   * the member who is refused the invite code,
//   * the ownership hand-over, where the new owner "takes the wheel" and the
//     code is adopted through the identity-key envelope, not re-typed.
//
// It also records the capability diff between the two surfaces: the same
// reveal / copy / QR / hide / export / regenerate behaviour, with the friend
// panel's extra password-recovery button and the invite modal's Close button.
const BASE = 'https://localhost:3443';
const PASSWORD = 'password123';
const SHOTS = path.join('test-results', 'code-modal-shots');

function shotPath(name: string) {
    fs.mkdirSync(SHOTS, { recursive: true });
    return path.join(SHOTS, name);
}

async function shot(page: any, name: string) {
    await page.screenshot({ path: shotPath(name) });
}

async function registerUser(page: any, username: string) {
    await page.goto(`${BASE}/login.html`);
    await page.waitForSelector('#show-register');
    await page.click('#show-register');
    await page.fill('#register-username', username);
    await page.fill('#register-password', PASSWORD);
    await page.fill('#register-confirm-password', PASSWORD);
    await page.click('#register-form button[type="submit"]');
    await page.waitForFunction(() => !!localStorage.getItem('token'), undefined, { timeout: 25000 });
    await page.waitForTimeout(1500);
    return await page.evaluate(() => ({
        token: localStorage.getItem('token') as string,
        user: JSON.parse(localStorage.getItem('user') || '{}'),
        friendCode: localStorage.getItem('e2e_friend_code') as string,
    }));
}

/** Wait until the sidebar friend-code strip has been rendered. */
async function waitForFriendPanel(page: any) {
    await page.waitForFunction(
        () => !!document.getElementById('my-friend-code')
            && document.querySelectorAll('#channel-list .identity-key-box .key-action-btn').length >= 5,
        undefined,
        { timeout: 25000 },
    );
}

/** Encrypt a code with the page's unlocked account password (app format). */
async function invitePayload(page: any, code: string) {
    return await page.evaluate((c: string) => {
        const pw = (window as any).loadDecryptedPassword();
        if (!pw) throw new Error('no session password on this page');
        return (window as any).inviteCodePayload(c, pw);
    }, code);
}

async function createServerWithCode(page: any, token: string, code: string) {
    const res = await page.request.post(`${BASE}/api/servers`, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        data: { name: 'Click_' + Date.now(), ...(await invitePayload(page, code)) },
    });
    expect(res.ok()).toBeTruthy();
    return (await res.json()).id as string;
}

async function inviteOf(page: any, token: string, serverId: string) {
    const res = await page.request.get(`${BASE}/api/servers/${serverId}/invite`, {
        headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.ok()).toBeTruthy();
    const data = await res.json();
    return await page.evaluate((d: any) => (window as any).E2ECrypto.decryptWithPassword(
        d.encrypted_invite_code, d.password, d.salt, d.nonce,
    ), { ...data, password: PASSWORD });
}

async function openServer(page: any, serverId: string) {
    await page.evaluate(() => (window as any).loadServers());
    await page.evaluate((sid: string) => (window as any).selectServer(sid), serverId);
    await page.waitForFunction(
        (sid: string) => (window as any).currentServerId === sid,
        serverId,
        { timeout: 20000 },
    );
}

async function joinServer(page: any, token: string, code: string) {
    return await page.request.post(`${BASE}/api/invites/join`, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        data: { code_token: codeToken(code) },
    });
}

/** The sprite icon a button currently draws, e.g. '#icon-eye-off'. */
async function iconHref(page: any, id: string) {
    return await page.evaluate((btnId: string) => {
        const use = document.querySelector('#' + btnId + ' use');
        return use ? use.getAttribute('href') : null;
    }, id);
}

/** The button capabilities each surface exposes, keyed by capability. */
async function capabilities(page: any, ids: Record<string, string>) {
    return await page.evaluate((map: Record<string, string>) => {
        const out: Record<string, boolean> = {};
        Object.keys(map).forEach(function (key) {
            const el = document.getElementById(map[key]);
            out[key] = !!el && el.offsetParent !== null;
        });
        return out;
    }, ids);
}

test.describe('Code modals: click-through', () => {

    test('friend code strip: reveal, copy, QR, export and regenerate all work', async ({ page, context }) => {
        test.setTimeout(150000);
        await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
        const ts = Date.now();
        const me = await registerUser(page, 'ct_fc_' + ts);
        expect(me.friendCode).toBeTruthy();
        await waitForFriendPanel(page);
        await shot(page, 'friend-01-collapsed.png');

        // Both code surfaces draw the same QR glyph, never a camera.
        expect(await iconHref(page, 'friend-qr-btn')).toBe('#icon-qrcode');

        // The panel starts masked: the code is never on screen until asked for.
        const code = me.friendCode;
        const display = page.locator('#my-friend-code');
        await expect(display).toHaveText('••••••••••••••••');
        expect(await display.getAttribute('data-value')).toBe(code);

        // Reveal / hide toggles the same element, like the invite modal's eye,
        // and swaps the eye for a crossed-out eye while the code is visible.
        expect(await iconHref(page, 'toggle-friend-code-btn')).toBe('#icon-eye');
        await page.click('#toggle-friend-code-btn');
        await expect(display).toHaveText(code);
        expect(await iconHref(page, 'toggle-friend-code-btn')).toBe('#icon-eye-off');
        await shot(page, 'friend-02-revealed.png');
        await page.click('#toggle-friend-code-btn');
        await expect(display).toHaveText('••••••••••••••••');
        expect(await iconHref(page, 'toggle-friend-code-btn')).toBe('#icon-eye');

        // Copy puts the real code on the clipboard and flashes a check icon.
        await page.click('#copy-friend-code-btn');
        await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(code);

        // QR: one confirm, then a scannable SVG whose only payload is the code.
        await page.click('#friend-qr-btn');
        await page.waitForSelector('#friend-qr-container', { state: 'visible' });
        await expect(page.locator('#friend-qr-canvas svg')).toHaveCount(1);
        await expect(page.locator('#friend-qr-container .qr-warning')).toContainText('Only show to trusted people');
        await shot(page, 'friend-03-qr.png');

        const downloadPromise = page.waitForEvent('download');
        await page.click('#export-friend-qr-btn');
        const download = await downloadPromise;
        expect(download.suggestedFilename()).toBe('e2e-chat-friend-code-qr.png');
        const saved = await download.path();
        expect(fs.statSync(saved).size).toBeGreaterThan(100);

        await page.click('#hide-friend-qr-btn');
        await expect(page.locator('#friend-qr-container')).toBeHidden();

        // Regenerate: the confirm is answered, the code is replaced, and the
        // old one stops resolving while the new one works.
        await page.click('#regen-friend-code-btn');
        await page.waitForFunction((old: string) => {
            const v = localStorage.getItem('e2e_friend_code');
            return !!v && v !== old;
        }, code, { timeout: 30000 });
        const fresh = await page.evaluate(() => localStorage.getItem('e2e_friend_code') as string);
        await expect.poll(() => display.getAttribute('data-value')).toBe(fresh);
        await shot(page, 'friend-04-regenerated.png');

        const ctx2 = await context.browser()!.newContext();
        const page2 = await ctx2.newPage();
        const other = await registerUser(page2, 'ct_fc_other_' + ts);
        const toOld = await page2.request.post(`${BASE}/api/friends/request`, {
            headers: { Authorization: `Bearer ${other.token}`, 'Content-Type': 'application/json' },
            data: { friend_code_token: codeToken(code) },
        });
        expect(toOld.status()).toBe(400);
        const toNew = await page2.request.post(`${BASE}/api/friends/request`, {
            headers: { Authorization: `Bearer ${other.token}`, 'Content-Type': 'application/json' },
            data: { friend_code_token: codeToken(fresh) },
        });
        expect(toNew.ok()).toBeTruthy();

        // Nothing in these flows raised a dialog except the two confirmations.
        const log = await page.evaluate(() => (window as any).__uiDialogLog || []);
        expect(log.filter((e: any) => e.type === 'alert')).toHaveLength(0);

        await page2.close();
        await ctx2.close();
    });

    test('invite modal: same buttons as the friend panel, invite-specific regenerate', async ({ page, context }) => {
        test.setTimeout(150000);
        await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
        const ts = Date.now();
        const me = await registerUser(page, 'ct_inv_' + ts);
        await waitForFriendPanel(page);

        // The friend strip only exists in the DM view, so its capabilities are
        // read before a server is selected.
        const friendCaps = await capabilities(page, {
            toggle: 'toggle-friend-code-btn',
            copy: 'copy-friend-code-btn',
            qr: 'friend-qr-btn',
            recover: 'get-friend-code-btn',
            regenerate: 'regen-friend-code-btn',
        });
        expect(friendCaps).toEqual({
            toggle: true, copy: true, qr: true, recover: true, regenerate: true,
        });

        // Create the server through the real rail → choice → create dialogs.
        const before = await page.evaluate(async (t: string) => {
            const r = await (window as any).authFetch('/api/servers');
            const list = await r.json();
            return list.map((s: any) => s.id);
        }, me.token);
        await page.click('#add-server-btn');
        await page.waitForSelector('#server-choice-modal', { state: 'visible' });
        await page.click('#choice-create-server');
        await page.waitForSelector('#create-server-modal', { state: 'visible' });
        await page.fill('#new-server-name', 'ClickServer_' + ts);
        await page.click('#confirm-create-server');
        await page.waitForFunction(async (old: string[]) => {
            const r = await (window as any).authFetch('/api/servers');
            const list = await r.json();
            return list.some((s: any) => old.indexOf(s.id) === -1);
        }, before, { timeout: 40000 });
        const serverId = await page.evaluate(async (old: string[]) => {
            const r = await (window as any).authFetch('/api/servers');
            const list = await r.json();
            const found = list.filter((s: any) => old.indexOf(s.id) === -1);
            return found.length ? found[0].id : null;
        }, before);
        expect(serverId).toBeTruthy();
        await openServer(page, serverId!);

        // Both surfaces expose the same actions; only the friend panel has a
        // password-recovery button and only the invite modal has a Close.
        await page.click('#invite-btn');
        await page.waitForSelector('#invite-modal', { state: 'visible' });
        await shot(page, 'invite-01-modal.png');

        const inviteCaps = await capabilities(page, {
            toggle: 'toggle-invite-btn',
            copy: 'copy-invite-btn',
            qr: 'invite-qr-btn',
            hideQr: 'hide-invite-qr-btn',
            exportQr: 'export-invite-qr-btn',
            regenerate: 'regenerate-invite',
            close: 'close-invite',
        });
        expect(inviteCaps).toEqual({
            toggle: true, copy: true, qr: true, hideQr: false, exportQr: false,
            regenerate: true, close: true,
        });

        const display = page.locator('#invite-code-display');
        await expect(display).toHaveText('••••••••••••••••');
        const code = await display.getAttribute('data-value');
        expect(code).toBeTruthy();
        expect(await inviteOf(page, me.token, serverId!)).toBe(code);

        // Same glyph set as the friend strip, in the same states.
        expect(await iconHref(page, 'invite-qr-btn')).toBe('#icon-qrcode');
        expect(await iconHref(page, 'toggle-invite-btn')).toBe('#icon-eye');
        await page.click('#toggle-invite-btn');
        await expect(display).toHaveText(code!);
        expect(await iconHref(page, 'toggle-invite-btn')).toBe('#icon-eye-off');
        await shot(page, 'invite-02-revealed.png');
        await page.click('#copy-invite-btn');
        await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(code);

        await page.click('#invite-qr-btn');
        await page.waitForSelector('#invite-qr-container', { state: 'visible' });
        await expect(page.locator('#invite-qr-canvas svg')).toHaveCount(1);
        await expect(page.locator('#invite-qr-container .qr-warning')).toContainText('Only show to trusted people');
        await shot(page, 'invite-03-qr.png');

        const downloadPromise = page.waitForEvent('download');
        await page.click('#export-invite-qr-btn');
        const download = await downloadPromise;
        expect(download.suggestedFilename()).toBe('e2e-chat-invite-code-qr.png');
        expect(fs.statSync(await download.path()).size).toBeGreaterThan(100);

        await page.click('#hide-invite-qr-btn');
        await expect(page.locator('#invite-qr-container')).toBeHidden();

        // Regenerate rotates the code in place, hides the QR and re-masks.
        await page.click('#regenerate-invite');
        await page.waitForFunction((old: string) => {
            const el = document.getElementById('invite-code-display');
            return !!el && el.dataset.value && el.dataset.value !== old;
        }, code!, { timeout: 30000 });
        const rotated = await display.getAttribute('data-value');
        await expect(display).toHaveText('••••••••••••••••');
        // Re-masked means the eye is back to the plain open eye.
        expect(await iconHref(page, 'toggle-invite-btn')).toBe('#icon-eye');
        expect(await inviteOf(page, me.token, serverId!)).toBe(rotated);
        await shot(page, 'invite-04-regenerated.png');

        // The member path is not this modal's: rotating now requires ownership.
        const ctx2 = await context.browser()!.newContext();
        const page2 = await ctx2.newPage();
        const joiner = await registerUser(page2, 'ct_inv_join_' + ts);
        expect((await joinServer(page2, joiner.token, rotated!)).ok()).toBeTruthy();
        const memberRotate = await page2.request.post(`${BASE}/api/servers/${serverId}/invite`, {
            headers: { Authorization: `Bearer ${joiner.token}`, 'Content-Type': 'application/json' },
            data: await invitePayload(page2, 'NOPE' + ts),
        });
        expect(memberRotate.status()).toBe(403);

        await page2.close();
        await ctx2.close();
    });

    test('a member cannot reveal the invite code and gets no ownership controls', async ({ page, context }) => {
        test.setTimeout(150000);
        const ts = Date.now();
        const owner = await registerUser(page, 'ct_mem_owner_' + ts);
        const code = 'MEM' + ts.toString(36).toUpperCase();
        const serverId = await createServerWithCode(page, owner.token, code);

        const ctx2 = await context.browser()!.newContext();
        const page2 = await ctx2.newPage();
        const member = await registerUser(page2, 'ct_mem_' + ts);
        expect((await joinServer(page2, member.token, code)).ok()).toBeTruthy();
        await openServer(page2, serverId);
        await shot(page2, 'member-01-server-view.png');

        // Without PERM_INVITE_MEMBERS the header button is hidden; the function
        // itself still refuses, which is the path a granted permission takes.
        expect(await page2.locator('#invite-btn').isVisible()).toBe(false);

        // Show the refusal for real (automation would otherwise answer it
        // invisibly) so the screenshot is what a member actually sees.
        await page2.evaluate(() => { (window as any).__uiDialogForceShow = true; });
        await page2.evaluate(async () => { await (window as any).showInviteModal(); });
        await page2.waitForSelector('#ui-dialog-overlay', { state: 'visible' });
        await expect(page2.locator('#ui-dialog-overlay .ui-dialog-message')).toContainText('Only the server owner');
        await shot(page2, 'member-02-invite-refused.png');
        await page2.click('#ui-dialog-overlay .ui-dialog-ok');
        await expect(page2.locator('#ui-dialog-overlay')).toHaveCount(0);
        await page2.evaluate(() => { (window as any).__uiDialogForceShow = false; });
        await expect(page2.locator('#invite-modal')).toBeHidden();
        const log = await page2.evaluate(() => (window as any).__uiDialogLog || []);
        expect(log.length).toBeGreaterThan(0);
        expect(String(log[log.length - 1].message)).toContain('Only the server owner');

        // Either settings is reachable and shows no ownership section, or the
        // member has no settings at all — the API refuses both reads either way.
        if (await page2.locator('#server-settings-btn').isVisible()) {
            await page2.click('#server-settings-btn');
            await page2.waitForSelector('#server-settings-modal', { state: 'visible' });
            expect(await page2.locator('#server-ownership-section').isVisible()).toBe(false);
            await shot(page2, 'member-03-settings.png');
        } else {
            expect(await page2.locator('#server-ownership-section').isVisible()).toBe(false);
            await shot(page2, 'member-03-no-settings.png');
        }
        const memberGet = await page2.request.get(`${BASE}/api/servers/${serverId}/invite`, {
            headers: { Authorization: `Bearer ${member.token}` },
        });
        expect(memberGet.status()).toBe(403);

        await page2.close();
        await ctx2.close();
    });

    test('ownership hand-over: the new owner takes the wheel and inherits the code', async ({ page, context }) => {
        test.setTimeout(180000);
        const ts = Date.now();
        const oldOwner = await registerUser(page, 'ct_tr_old_' + ts);
        const code = 'TRW' + ts.toString(36).toUpperCase();
        const serverId = await createServerWithCode(page, oldOwner.token, code);

        // The incoming owner is registered and live, which is the normal case:
        // the hand-off envelope is adopted the next time they open the server.
        const ctx2 = await context.browser()!.newContext();
        const page2 = await ctx2.newPage();
        const newOwner = await registerUser(page2, 'ct_tr_new_' + ts);
        expect((await joinServer(page2, newOwner.token, code)).ok()).toBeTruthy();
        await openServer(page2, serverId);

        await openServer(page, serverId);
        await page.click('#server-settings-btn');
        await page.waitForSelector('#server-settings-modal', { state: 'visible' });
        expect(await page.locator('#server-ownership-section').isVisible()).toBe(true);
        await page.waitForFunction(
            () => document.querySelectorAll('#ownership-member-list .ownership-member').length >= 1,
            undefined,
            { timeout: 20000 },
        );
        await shot(page, 'ownership-01-picker.png');

        const row = page.locator('#ownership-member-list .ownership-member').first();
        await expect(row.locator('.ownership-name')).toContainText('ct_tr_new_' + ts);
        await row.click();
        await expect(page.locator('#ownership-confirm-row')).toBeVisible();
        await shot(page, 'ownership-02-armed.png');
        await page.click('#ownership-confirm-btn');

        // The old owner's screen collapses to a member surface.
        await page.waitForFunction(async (sid: string) => {
            const r = await (window as any).authFetch(`/api/servers/${sid}/members`);
            const list = await r.json();
            const owner = list.find((m: any) => m.role === 'owner');
            return !!owner && owner.username !== JSON.parse(localStorage.getItem('user') || '{}').username;
        }, serverId, { timeout: 40000 });
        await page.evaluate(() => (window as any).hideModal('server-settings-modal'));
        await openServer(page, serverId);
        expect(await page.locator('#invite-btn').isVisible()).toBe(false);
        await shot(page, 'ownership-03-old-owner-member.png');

        // The new owner's client adopts the envelope and re-wraps it under its
        // own password; the modal then shows the very same code.
        await openServer(page2, serverId);
        await page2.waitForFunction(() => {
            const el = document.getElementById('invite-btn');
            return !!el && el.style.display !== 'none';
        }, undefined, { timeout: 30000 });
        await page2.click('#invite-btn');
        await page2.waitForSelector('#invite-modal', { state: 'visible' });
        const display = page2.locator('#invite-code-display');
        await expect.poll(() => display.getAttribute('data-value'), { timeout: 30000 }).toBe(code);
        await page2.click('#toggle-invite-btn');
        await expect(display).toHaveText(code);
        await shot(page2, 'ownership-04-new-owner-code.png');

        // The stored copy is the new owner's password ciphertext now.
        expect(await inviteOf(page2, newOwner.token, serverId)).toBe(code);
        await expect.poll(async () => {
            const r = await page2.request.get(`${BASE}/api/servers/${serverId}/invite`, {
                headers: { Authorization: `Bearer ${newOwner.token}` },
            });
            return r.status();
        }).toBe(200);
        const handoffDone = await page2.request.get(`${BASE}/api/servers/${serverId}/invite-handoff`, {
            headers: { Authorization: `Bearer ${oldOwner.token}` },
        });
        expect(handoffDone.status()).toBe(403);

        // And the inherited code still joins a brand-new member.
        const ctx3 = await context.browser()!.newContext();
        const page3 = await ctx3.newPage();
        const third = await registerUser(page3, 'ct_tr_third_' + ts);
        expect((await joinServer(page3, third.token, code)).ok()).toBeTruthy();

        await page3.close();
        await ctx3.close();
        await page2.close();
        await ctx2.close();
    });
});
