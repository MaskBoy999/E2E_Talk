import { test, expect } from '@playwright/test';
import { codeToken } from './code-helpers';

// Covers the single code-lookup path (token + bucket) and the invite-code
// encryption / ownership-transfer features:
//   * raw codes are refused, tokens resolve (both friend and invite);
//   * the invite code is stored encrypted with the owner's password and only
//     the owner can read or rotate it;
//   * a member with PERM_INVITE_MEMBERS sees it exists but cannot decrypt it;
//   * ownership transfer swaps owner powers, hands the code over through an
//     identity-key envelope, and keeps the same invite code joinable.
const BASE = 'https://localhost:3443';
const PASSWORD = 'password123';

async function registerUser(page: any, username: string) {
    await page.goto(`${BASE}/login.html`);
    await page.waitForSelector('#show-register');
    await page.click('#show-register');
    await page.fill('#register-username', username);
    await page.fill('#register-password', PASSWORD);
    await page.fill('#register-confirm-password', PASSWORD);
    await page.click('#register-form button[type="submit"]');
    await page.waitForURL('**/index.html', { timeout: 20000 });
    await page.waitForTimeout(1500);
    return await page.evaluate(() => ({
        token: localStorage.getItem('token'),
        user: JSON.parse(localStorage.getItem('user') || '{}'),
        friendCode: localStorage.getItem('e2e_friend_code'),
    }));
}

/** Encrypt a code with the page's session password, in the app's own format. */
async function invitePayload(page: any, code: string) {
    return await page.evaluate((c: string) => {
        const pw = (window as any).loadDecryptedPassword();
        if (!pw) throw new Error('no session password on this page');
        return (window as any).inviteCodePayload(c, pw);
    }, code);
}

async function decryptInvite(page: any, data: any, password = PASSWORD) {
    return await page.evaluate(async (d: any) => {
        return (window as any).E2ECrypto.decryptWithPassword(
            d.encrypted_invite_code, d.password, d.salt, d.nonce,
        );
    }, { ...data, password });
}

async function createServer(page: any, token: string, code: string) {
    const payload = await invitePayload(page, code);
    const res = await page.request.post(`${BASE}/api/servers`, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        data: { name: 'CodeTest_' + Date.now(), ...payload },
    });
    expect(res.ok()).toBeTruthy();
    const body = await res.json();
    return body.id as string;
}

async function joinServer(page: any, token: string, invite: string) {
    return await page.request.post(`${BASE}/api/invites/join`, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        data: { code_token: codeToken(invite) },
    });
}

async function members(page: any, token: string, serverId: string) {
    const res = await page.request.get(`${BASE}/api/servers/${serverId}/members`, {
        headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.ok()).toBeTruthy();
    return await res.json();
}

test.describe('Code tokens and server ownership', () => {
    test('raw codes are refused and tokens resolve for both code kinds', async ({ page, context }) => {
        const ts = Date.now();
        const u1 = await registerUser(page, 'ct_owner_' + ts);
        const ctx2 = await context.browser()!.newContext();
        const page2 = await ctx2.newPage();
        const u2 = await registerUser(page2, 'ct_join_' + ts);
        expect(u1.friendCode).toBeTruthy();

        // Friend code: the plaintext is not a lookup key any more.
        const rawFriend = await page2.request.post(`${BASE}/api/friends/request`, {
            headers: { Authorization: `Bearer ${u2.token}`, 'Content-Type': 'application/json' },
            data: { friend_code: u1.friendCode },
        });
        // The retired field is not a lookup key: either it fails deserialization
        // or it fails the token check — never a successful lookup.
        expect(rawFriend.ok()).toBeFalsy();
        expect(rawFriend.status()).toBeGreaterThanOrEqual(400);

        // A raw code in the token field is rejected by the token check itself.
        const rawAsToken = await page2.request.post(`${BASE}/api/friends/request`, {
            headers: { Authorization: `Bearer ${u2.token}`, 'Content-Type': 'application/json' },
            data: { friend_code_token: u1.friendCode },
        });
        expect(rawAsToken.status()).toBe(400);

        const tokenFriend = await page2.request.post(`${BASE}/api/friends/request`, {
            headers: { Authorization: `Bearer ${u2.token}`, 'Content-Type': 'application/json' },
            data: { friend_code_token: codeToken(u1.friendCode) },
        });
        expect(tokenFriend.ok()).toBeTruthy();

        // Invite code: same rule.
        const invite = 'CODE' + ts.toString(36).toUpperCase();
        const serverId = await createServer(page, u1.token, invite);

        const rawJoin = await page2.request.post(`${BASE}/api/invites/join`, {
            headers: { Authorization: `Bearer ${u2.token}`, 'Content-Type': 'application/json' },
            data: { code: invite },
        });
        expect(rawJoin.ok()).toBeFalsy();
        expect(rawJoin.status()).toBeGreaterThanOrEqual(400);

        const rawJoinAsToken = await page2.request.post(`${BASE}/api/invites/join`, {
            headers: { Authorization: `Bearer ${u2.token}`, 'Content-Type': 'application/json' },
            data: { code_token: invite },
        });
        expect(rawJoinAsToken.status()).toBe(400);

        // Tokens are normalized server-side, so an upper-cased token resolves too.
        const tokenJoin = await page2.request.post(`${BASE}/api/invites/join`, {
            headers: { Authorization: `Bearer ${u2.token}`, 'Content-Type': 'application/json' },
            data: { code_token: codeToken(invite).toUpperCase() },
        });
        expect(tokenJoin.ok()).toBeTruthy();
        expect((await tokenJoin.json()).id).toBe(serverId);

        await page2.close();
        await ctx2.close();
    });

    test('invite code is owner-password encrypted and only the owner can rotate it', async ({ page, context }) => {
        const ts = Date.now();
        const u1 = await registerUser(page, 'enc_owner_' + ts);
        const invite = 'ENC' + ts.toString(36).toUpperCase();
        const serverId = await createServer(page, u1.token, invite);

        // Owner can decrypt exactly the code that was created.
        const ownerRes = await page.request.get(`${BASE}/api/servers/${serverId}/invite`, {
            headers: { Authorization: `Bearer ${u1.token}` },
        });
        expect(ownerRes.ok()).toBeTruthy();
        const ownerData = await ownerRes.json();
        expect(ownerData.server_id).toBe(serverId);
        expect(ownerData.encrypted_invite_code).toBeTruthy();
        expect(await decryptInvite(page, ownerData)).toBe(invite);

        // A code is the token's preimage, so it must be globally unique: a
        // second server cannot claim a code that already resolves to one.
        const duplicate = await page.request.post(`${BASE}/api/servers`, {
            headers: { Authorization: `Bearer ${u1.token}`, 'Content-Type': 'application/json' },
            data: { name: 'Dup', ...(await invitePayload(page, invite)) },
        });
        expect(duplicate.status()).toBe(409);

        // A plain member cannot even fetch the ciphertext (no PERM_INVITE_MEMBERS
        // by default) and cannot rotate it.
        const ctx2 = await context.browser()!.newContext();
        const page2 = await ctx2.newPage();
        const u2 = await registerUser(page2, 'enc_member_' + ts);
        expect((await joinServer(page2, u2.token, invite)).ok()).toBeTruthy();

        const memberGet = await page2.request.get(`${BASE}/api/servers/${serverId}/invite`, {
            headers: { Authorization: `Bearer ${u2.token}` },
        });
        expect(memberGet.status()).toBe(403);

        const newCode = 'NEW' + ts.toString(36).toUpperCase();
        const memberRotate = await page2.request.post(`${BASE}/api/servers/${serverId}/invite`, {
            headers: { Authorization: `Bearer ${u2.token}`, 'Content-Type': 'application/json' },
            data: await invitePayload(page2, newCode),
        });
        expect(memberRotate.status()).toBe(403);

        // Owner rotates: old token stops resolving, new one joins.
        const rotate = await page.request.post(`${BASE}/api/servers/${serverId}/invite`, {
            headers: { Authorization: `Bearer ${u1.token}`, 'Content-Type': 'application/json' },
            data: await invitePayload(page, newCode),
        });
        expect(rotate.ok()).toBeTruthy();

        expect((await joinServer(page2, u2.token, invite)).status()).toBe(400);
        expect((await joinServer(page2, u2.token, newCode)).ok()).toBeTruthy();

        // A re-encryption of the current code is allowed; anything else is a
        // rotation and must go through the rotate endpoint.
        const mismatch = await page.request.post(`${BASE}/api/servers/${serverId}/invite/store-encrypted`, {
            headers: { Authorization: `Bearer ${u1.token}`, 'Content-Type': 'application/json' },
            data: await invitePayload(page, 'WRONGCODE' + ts),
        });
        expect(mismatch.status()).toBe(409);

        await page2.close();
        await ctx2.close();
    });

    test('server settings shows the ownership picker with every member listed', async ({ page, context }) => {
        const ts = Date.now();
        const u1 = await registerUser(page, 'ui_owner_' + ts);
        const invite = 'UI' + ts.toString(36).toUpperCase();
        const serverId = await createServer(page, u1.token, invite);

        const ctx2 = await context.browser()!.newContext();
        const page2 = await ctx2.newPage();
        const u2 = await registerUser(page2, 'ui_member_' + ts);
        const u2Joined = await joinServer(page, u2.token, invite);
        expect(u2Joined.ok()).toBeTruthy();

        // Owner: open server settings → the picker lists the other member with
        // name + role, and selecting one arms the confirm row.
        await page.evaluate(() => (window as any).loadServers());
        await page.waitForTimeout(500);
        await page.evaluate((sid: string) => (window as any).selectServer(sid), serverId);
        await page.waitForTimeout(1200);
        await page.click('#server-settings-btn');
        await page.waitForSelector('#server-settings-modal', { state: 'visible' });
        expect(await page.locator('#server-ownership-section').isVisible()).toBe(true);
        await page.waitForFunction(
            () => document.querySelectorAll('#ownership-member-list .ownership-member').length >= 1,
            undefined,
            { timeout: 15000 },
        );
        const row = page.locator('#ownership-member-list .ownership-member').first();
        await expect(row.locator('.ownership-name')).toContainText('ui_member_' + ts);
        await expect(row.locator('.ownership-role')).toHaveText('Member');
        await row.click();
        expect(await page.locator('#ownership-confirm-row').isVisible()).toBe(true);
        await expect(page.locator('#ownership-target-name')).toContainText('ui_member_' + ts);

        await page2.close();
        await ctx2.close();
    });

    test('a password change re-wraps the invite code under the new password', async ({ page }) => {
        const ts = Date.now();
        const u1 = await registerUser(page, 'pc_owner_' + ts);
        const invite = 'PC' + ts.toString(36).toUpperCase();
        const serverId = await createServer(page, u1.token, invite);
        // Make sure the page's in-memory server list knows this server is ours,
        // because the password-change flow re-wraps the invite code of every
        // server the account owns.
        await page.evaluate(() => (window as any).loadServers());
        await page.waitForTimeout(500);

        // Drive the real Settings → Security → Change Password flow, the same
        // path a user takes (it is the flow that re-wraps owned invite codes).
        await page.click('#settings-btn');
        await page.click('.settings-tab[data-tab="security-settings"]');
        await page.waitForSelector('#change-pw-btn');
        await page.click('#change-pw-btn');
        await page.fill('#change-pw-current', 'password123');
        await page.fill('#change-pw-new', 'newpass456');
        await page.fill('#change-pw-confirm', 'newpass456');
        await page.click('#change-pw-confirm-btn');
        await page.waitForSelector('#change-pw-confirm-modal', { state: 'visible', timeout: 5000 });
        await page.click('#change-pw-confirm-yes');
        await page.waitForFunction(() => {
            const el = document.getElementById('change-pw-status');
            return el && el.textContent && el.textContent.includes('Password changed');
        }, undefined, { timeout: 25000 });

        const res = await page.request.get(`${BASE}/api/servers/${serverId}/invite`, {
            headers: { Authorization: `Bearer ${u1.token}` },
        });
        expect(res.ok()).toBeTruthy();
        const data = await res.json();
        expect(await decryptInvite(page, data, 'newpass456')).toBe(invite);
        expect(await decryptInvite(page, data, 'password123')).toBeNull();
    });

    test('ownership transfer swaps owner powers and hands the invite code over', async ({ page, context }) => {
        const ts = Date.now();
        const u1 = await registerUser(page, 'tr_old_' + ts);
        const invite = 'TR' + ts.toString(36).toUpperCase();
        const serverId = await createServer(page, u1.token, invite);

        // Register the incoming owner, capture the identity key, then close the
        // page: no live client means the handoff must be completed by hand,
        // which is exactly the offline path a real transfer can hit.
        const ctx2 = await context.browser()!.newContext();
        const page2 = await ctx2.newPage();
        const u2 = await registerUser(page2, 'tr_new_' + ts);
        const u2IdentityPrivate = await page2.evaluate((uid: string) => localStorage.getItem('e2e_identity_private_' + uid), u2.user.id);
        expect(u2IdentityPrivate).toBeTruthy();
        await page2.close();
        await ctx2.close();

        expect((await joinServer(page, u2.token, invite)).ok()).toBeTruthy();

        const ctx3 = await context.browser()!.newContext();
        const page3 = await ctx3.newPage();
        const u3 = await registerUser(page3, 'tr_other_' + ts);

        // Only the owner may transfer, and only to a member.
        const byMember = await page.request.post(`${BASE}/api/servers/${serverId}/transfer-ownership`, {
            headers: { Authorization: `Bearer ${u2.token}`, 'Content-Type': 'application/json' },
            data: { new_owner_id: u3.user.id, handoff_ciphertext: 'x', handoff_nonce: 'y', handoff_sender_public_key: 'z' },
        });
        expect(byMember.status()).toBe(403);

        const toOutsider = await page.request.post(`${BASE}/api/servers/${serverId}/transfer-ownership`, {
            headers: { Authorization: `Bearer ${u1.token}`, 'Content-Type': 'application/json' },
            data: { new_owner_id: u3.user.id, handoff_ciphertext: 'x', handoff_nonce: 'y', handoff_sender_public_key: 'z' },
        });
        expect(toOutsider.status()).toBe(400);

        // The outgoing owner wraps the code to the new owner's identity key.
        const identity = await page.request.get(`${BASE}/api/identity/${u2.user.id}`, {
            headers: { Authorization: `Bearer ${u1.token}` },
        });
        expect(identity.ok()).toBeTruthy();
        const idData = await identity.json();
        const handoff = await page.evaluate(async (args: any) => {
            const identityKey = (window as any).E2ECrypto.getIdentityKeyPair();
            const pub = new Uint8Array((window as any).E2ECrypto.base64ToArrayBuffer(args.pub));
            const pq = args.pq ? (window as any).E2ECrypto.pqPublicKeyFromB64(args.pq) : null;
            const env = (window as any).E2ECrypto.envelopeEncrypt(args.code, pub, identityKey.privateKey, pq, 'invite-handoff');
            return { env, sender: (window as any).E2ECrypto.arrayBufferToBase64(identityKey.publicKey) };
        }, { pub: idData.identity_public_key, pq: idData.identity_pq_public_key, code: invite });

        const transfer = await page.request.post(`${BASE}/api/servers/${serverId}/transfer-ownership`, {
            headers: { Authorization: `Bearer ${u1.token}`, 'Content-Type': 'application/json' },
            data: {
                new_owner_id: u2.user.id,
                handoff_ciphertext: handoff.env.ciphertext,
                handoff_nonce: handoff.env.nonce,
                handoff_sender_public_key: handoff.sender,
            },
        });
        expect(transfer.ok()).toBeTruthy();

        // Membership roles swapped; old owner is a regular member again.
        const list = await members(page, u1.token, serverId);
        const oldOwner = list.find((m: any) => m.id === u1.user.id);
        const newOwner = list.find((m: any) => m.id === u2.user.id);
        expect(oldOwner.role).toBe('member');
        expect(newOwner.role).toBe('owner');

        // Owner-only powers moved with ownership.
        const oldRotate = await page.request.post(`${BASE}/api/servers/${serverId}/invite`, {
            headers: { Authorization: `Bearer ${u1.token}`, 'Content-Type': 'application/json' },
            data: await invitePayload(page, 'OLDPOWERS' + ts),
        });
        expect(oldRotate.status()).toBe(403);

        const handoffOld = await page.request.get(`${BASE}/api/servers/${serverId}/invite-handoff`, {
            headers: { Authorization: `Bearer ${u1.token}` },
        });
        expect(handoffOld.status()).toBe(403);

        // New owner takes the handed-off code, decrypts it, and re-wraps it
        // under their own password — after which the same code still joins.
        const handoffRes = await page.request.get(`${BASE}/api/servers/${serverId}/invite-handoff`, {
            headers: { Authorization: `Bearer ${u2.token}` },
        });
        expect(handoffRes.ok()).toBeTruthy();
        const handoffData = await handoffRes.json();
        const handed = await page.evaluate(async (d: any) => {
            const priv = new Uint8Array((window as any).E2ECrypto.base64ToArrayBuffer(d.priv));
            const sender = new Uint8Array((window as any).E2ECrypto.base64ToArrayBuffer(d.sender_public_key));
            const plain = (window as any).E2ECrypto.envelopeDecrypt(d.ciphertext, priv, sender, d.nonce);
            return new TextDecoder().decode(plain);
        }, { ...handoffData, priv: u2IdentityPrivate });
        expect(handed).toBe(invite);

        const store = await page.request.post(`${BASE}/api/servers/${serverId}/invite/store-encrypted`, {
            headers: { Authorization: `Bearer ${u2.token}`, 'Content-Type': 'application/json' },
            data: await invitePayload(page, handed),
        });
        expect(store.ok()).toBeTruthy();

        const newOwnerView = await page.request.get(`${BASE}/api/servers/${serverId}/invite`, {
            headers: { Authorization: `Bearer ${u2.token}` },
        });
        expect(newOwnerView.ok()).toBeTruthy();
        expect(await decryptInvite(page, await newOwnerView.json())).toBe(invite);

        // The very same code still joins a new member after the handover.
        expect((await joinServer(page3, u3.token, invite)).ok()).toBeTruthy();

        await page3.close();
        await ctx3.close();
    });
});
