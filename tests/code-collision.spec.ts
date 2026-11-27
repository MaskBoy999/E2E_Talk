import { test, expect } from '@playwright/test';
import { codeToken } from './code-helpers';

// Codes are drawn at random, never typed by the user, and a code is the
// preimage of its lookup token — so a draw can land on a code another
// account or server already holds. That collision must never be reported to
// the person drawing: the client simply draws again. These tests force the
// collision by stubbing the draw and check the app recovers silently.
const BASE = 'https://localhost:3443';
const PASSWORD = 'password123';

/** A 16-char code unique to one test, used as the draw that is already taken. */
function takenCode(ts: number) {
    return ('TAKEN' + ts.toString(36).toUpperCase() + 'AAAAAAAA').slice(0, 16);
}

/** Make the registration friend-code draw return `first` once, then random. */
async function stubFirstFriendDraw(page: any, first: string) {
    await page.evaluate((c: string) => {
        const api = (window as any).E2ECrypto;
        const orig = api.randomCode;
        let n = 0;
        api.randomCode = (len: number) => (n++ === 0 ? c : orig(len));
    }, first);
}

/** Make chat.js' generateCode() return `first` once, then random. */
async function stubFirstGeneratedCode(page: any, first: string) {
    await page.evaluate((c: string) => {
        const orig = (window as any).generateCode;
        let n = 0;
        (window as any).generateCode = (len: number) => (n++ === 0 ? c : orig(len));
    }, first);
}

async function registerUser(page: any, username: string, firstDraw?: string) {
    await page.goto(`${BASE}/login.html`);
    await page.waitForSelector('#show-register');
    if (firstDraw) await stubFirstFriendDraw(page, firstDraw);
    await page.click('#show-register');
    await page.fill('#register-username', username);
    await page.fill('#register-password', PASSWORD);
    await page.fill('#register-confirm-password', PASSWORD);
    await page.click('#register-form button[type="submit"]');
    // The redirect URL is not part of what this test covers, and it varies
    // (query string / history rewrite), so wait for the session instead.
    await page.waitForFunction(() => !!localStorage.getItem('token'), undefined, { timeout: 20000 });
    await page.waitForTimeout(1500);
    return await page.evaluate(() => ({
        token: localStorage.getItem('token'),
        user: JSON.parse(localStorage.getItem('user') || '{}'),
        friendCode: localStorage.getItem('e2e_friend_code'),
    }));
}

async function invitePayload(page: any, code: string) {
    return await page.evaluate((c: string) => {
        const pw = (window as any).loadDecryptedPassword();
        if (!pw) throw new Error('no session password on this page');
        return (window as any).inviteCodePayload(c, pw);
    }, code);
}

async function decryptInvite(page: any, data: any) {
    return await page.evaluate((d: any) => (window as any).E2ECrypto.decryptWithPassword(
        d.encrypted_invite_code, d.password, d.salt, d.nonce,
    ), { ...data, password: PASSWORD });
}

async function createServerWithCode(page: any, token: string, code: string) {
    const res = await page.request.post(`${BASE}/api/servers`, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        data: { name: 'Collide_' + Date.now(), ...(await invitePayload(page, code)) },
    });
    expect(res.ok()).toBeTruthy();
    return (await res.json()).id as string;
}

async function inviteOf(page: any, token: string, serverId: string) {
    const res = await page.request.get(`${BASE}/api/servers/${serverId}/invite`, {
        headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.ok()).toBeTruthy();
    return await decryptInvite(page, await res.json());
}

async function serverIds(page: any, token: string): Promise<string[]> {
    const res = await page.request.get(`${BASE}/api/servers`, {
        headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.ok()).toBeTruthy();
    return (await res.json()).map((s: any) => s.id as string);
}

async function friendRequest(page: any, token: string, code: string) {
    return await page.request.post(`${BASE}/api/friends/request`, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        data: { friend_code_token: codeToken(code) },
    });
}

test.describe('A taken code is redrawn silently', () => {
    test('registration redraws a friend code that is already taken', async ({ page, context }) => {
        const ts = Date.now();
        const owner = await registerUser(page, 'col_owner_' + ts);
        expect(owner.friendCode).toBeTruthy();

        const ctx2 = await context.browser()!.newContext();
        const page2 = await ctx2.newPage();
        const taken = owner.friendCode!;
        const joiner = await registerUser(page2, 'col_joiner_' + ts, taken);

        // The stubbed draw was the owner's code, so ours is a fresh one.
        expect(joiner.friendCode).toBeTruthy();
        expect(joiner.friendCode).not.toBe(taken);
        expect(joiner.friendCode!.length).toBe(16);

        // The owner's code still resolves to the owner...
        const toOwner = await friendRequest(page2, joiner.token, taken);
        expect(toOwner.ok()).toBeTruthy();
        const incoming = await (await page.request.get(`${BASE}/api/friends/requests/incoming`, {
            headers: { Authorization: `Bearer ${owner.token}` },
        })).json();
        expect(incoming.some((r: any) => r.from_username === 'col_joiner_' + ts)).toBe(true);

        // ...and the redrawn code resolves to the new account.
        const toJoiner = await friendRequest(page, owner.token, joiner.friendCode!);
        expect(toJoiner.ok()).toBeTruthy();

        await page2.close();
        await ctx2.close();
    });

    test('creating a server redraws an invite code that is already taken', async ({ page, context }) => {
        const ts = Date.now();
        const owner = await registerUser(page, 'col_srv_' + ts);
        const taken = takenCode(ts);
        const firstServer = await createServerWithCode(page, owner.token, taken);

        // The first draw is the code the other server already holds.
        await stubFirstGeneratedCode(page, taken);
        const before = await serverIds(page, owner.token);
        await page.evaluate(() => { document.getElementById('new-server-name')!.value = 'ColNew'; });
        await page.evaluate(() => (window as any).createServer());

        let newId: string | null = null;
        for (let i = 0; i < 30 && !newId; i++) {
            newId = (await serverIds(page, owner.token)).find((id) => before.indexOf(id) === -1) || null;
            if (!newId) await page.waitForTimeout(500);
        }
        expect(newId).toBeTruthy();
        expect(newId).not.toBe(firstServer);

        // The new server owns a different code; the taken one is untouched.
        const newCode = await inviteOf(page, owner.token, newId!);
        expect(newCode).not.toBe(taken);
        expect(await inviteOf(page, owner.token, firstServer)).toBe(taken);

        // And the redrawn code really joins the new server.
        const ctx2 = await context.browser()!.newContext();
        const page2 = await ctx2.newPage();
        const joiner = await registerUser(page2, 'col_srv_join_' + ts);
        const join = await page2.request.post(`${BASE}/api/invites/join`, {
            headers: { Authorization: `Bearer ${joiner.token}`, 'Content-Type': 'application/json' },
            data: { code_token: codeToken(newCode) },
        });
        expect(join.ok()).toBeTruthy();
        expect((await join.json()).id).toBe(newId);

        await page2.close();
        await ctx2.close();
    });

    test('regenerating an invite redraws a taken draw', async ({ page }) => {
        const ts = Date.now();
        const owner = await registerUser(page, 'col_inv_' + ts);
        // `taken` belongs to a *different* server of the same account, so the
        // draw really collides (regenerating to one's own code would not).
        const taken = takenCode(ts);
        await createServerWithCode(page, owner.token, taken);
        const serverId = await createServerWithCode(page, owner.token, takenCode(ts + 1));

        await page.evaluate(() => (window as any).loadServers());
        await page.evaluate((sid: string) => (window as any).selectServer(sid), serverId);
        await page.waitForFunction(
            (sid: string) => (window as any).currentServerId === sid,
            serverId,
            { timeout: 15000 },
        );

        await stubFirstGeneratedCode(page, taken);
        await page.evaluate(() => { (window as any).uiConfirm = () => Promise.resolve(true); });
        await page.evaluate(async () => { await (window as any).regenerateInvite(); });

        // The stored code is a fresh one: the taken draw was never sent twice.
        const stored = await inviteOf(page, owner.token, serverId);
        expect(stored).toBeTruthy();
        expect(stored).not.toBe(taken);
        // The invite modal shows the redrawn code too.
        expect(await page.evaluate(() => document.getElementById('invite-code-display')!.dataset.value)).toBe(stored);
    });

    test('a friend-code regeneration redraws a taken draw', async ({ page, context }) => {
        const ts = Date.now();
        const owner = await registerUser(page, 'col_fc_' + ts);

        // Another account already holds the code the next draw will return.
        const ctx2 = await context.browser()!.newContext();
        const page2 = await ctx2.newPage();
        const other = await registerUser(page2, 'col_fc_other_' + ts);
        const taken = other.friendCode!;
        expect(taken).toBeTruthy();

        await stubFirstGeneratedCode(page, taken);
        await page.evaluate(() => { (window as any).uiConfirm = () => Promise.resolve(true); });
        await page.evaluate(async (pw: string) => {
            await (window as any).handleFriendCodeRegenerate(pw);
        }, PASSWORD);

        const after = await page.evaluate(() => localStorage.getItem('e2e_friend_code'));
        expect(after).toBeTruthy();
        expect(after).not.toBe(taken);

        // The redrawn code reaches this account...
        expect((await friendRequest(page2, other.token, after!)).ok()).toBeTruthy();
        const incoming = await (await page.request.get(`${BASE}/api/friends/requests/incoming`, {
            headers: { Authorization: `Bearer ${owner.token}` },
        })).json();
        expect(incoming.some((r: any) => r.from_username === 'col_fc_other_' + ts)).toBe(true);

        // ...and the other account still owns the code that was drawn first:
        // a third account reaching `taken` lands on `other`, not on us.
        const ctx3 = await context.browser()!.newContext();
        const page3 = await ctx3.newPage();
        const third = await registerUser(page3, 'col_fc_third_' + ts);
        expect((await friendRequest(page3, third.token, taken)).ok()).toBeTruthy();
        const otherIncoming = await (await page2.request.get(`${BASE}/api/friends/requests/incoming`, {
            headers: { Authorization: `Bearer ${other.token}` },
        })).json();
        expect(otherIncoming.some((r: any) => r.from_username === 'col_fc_third_' + ts)).toBe(true);
        const ownerIncoming = await (await page.request.get(`${BASE}/api/friends/requests/incoming`, {
            headers: { Authorization: `Bearer ${owner.token}` },
        })).json();
        expect(ownerIncoming.some((r: any) => r.from_username === 'col_fc_third_' + ts)).toBe(false);

        await page3.close();
        await ctx3.close();
        await page2.close();
        await ctx2.close();
    });

    test('the server-generated friend code is allocated and resolves', async ({ page, context }) => {
        const ts = Date.now();
        const owner = await registerUser(page, 'col_gen_' + ts);

        const res = await page.request.post(`${BASE}/api/friend-code/regenerate`, {
            headers: { Authorization: `Bearer ${owner.token}` },
        });
        expect(res.ok()).toBeTruthy();
        const { friend_code } = await res.json();
        expect(typeof friend_code).toBe('string');
        expect(friend_code.length).toBe(8);

        const ctx2 = await context.browser()!.newContext();
        const page2 = await ctx2.newPage();
        const other = await registerUser(page2, 'col_gen_other_' + ts);
        expect((await friendRequest(page2, other.token, friend_code)).ok()).toBeTruthy();

        await page2.close();
        await ctx2.close();
    });
});
