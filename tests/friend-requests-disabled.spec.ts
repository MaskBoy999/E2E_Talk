import { test, expect } from '@playwright/test';
import { codeToken } from './code-helpers';

const BASE = 'https://localhost:3443';

test.describe('Friend Requests Disabled Setting', () => {

    async function registerUser(page: any, username: string) {
        await page.goto(`${BASE}/login.html`);
        await page.waitForSelector('#show-register');
        await page.click('#show-register');
        await page.fill('#register-username', username);
        await page.fill('#register-password', 'password123');
        await page.fill('#register-confirm-password', 'password123');
        await page.click('#register-form button[type="submit"]');
        await page.waitForURL('**/index.html', { timeout: 10000 });
        await page.waitForSelector('#settings-btn', { state: 'visible', timeout: 10000 });
        return await page.evaluate(() => ({
            token: localStorage.getItem('token'),
            user: JSON.parse(localStorage.getItem('user') || '{}'),
            friendCode: localStorage.getItem('e2e_friend_code'),
        }));
    }

    // POST the same hashed value the settings UI sends: the server only ever
    // sees HMAC(hmac_key, user_id + ':fr_disabled:' + '1'/'0') and derives the
    // boolean from it, so a bare { disabled: true } body is rejected.
    async function setDisabled(page: any, token: string, disabled: boolean) {
        const disabledHash = await page.evaluate(async (val: string) => {
            const hmacKey = await (window as any).ensureHmacKey();
            const uid = JSON.parse(localStorage.getItem('user') || '{}').id;
            return (window as any).E2ECrypto.hmacHex(hmacKey, uid + ':fr_disabled:' + val);
        }, disabled ? '1' : '0');
        return await page.request.post(`${BASE}/api/friends/requests/disabled`, {
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            data: { disabled_hash: disabledHash },
        });
    }

    // The setting as the server reports it.
    async function getDisabled(page: any, token: string) {
        const res = await page.request.get(`${BASE}/api/friends/requests/disabled`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        return (await res.json()).friend_requests_disabled;
    }

    test('a disabled_hash that is neither toggle variant is refused, not stored', async ({ page }) => {
        const ts = Date.now();
        await registerUser(page, 'frblock_bogus_' + ts);
        const token = (await page.evaluate(() => localStorage.getItem('token')))!;

        // A hash the client can never produce for this account: the '2' variant.
        // The server accepts only ':fr_disabled:1' and ':fr_disabled:0', so this
        // must be refused instead of stored and read back as "enabled".
        const bogus = await page.evaluate(async () => {
            const hmacKey = await (window as any).ensureHmacKey();
            const uid = JSON.parse(localStorage.getItem('user') || '{}').id;
            return (window as any).E2ECrypto.hmacHex(hmacKey, uid + ':fr_disabled:2');
        });
        const post = () => page.request.post(`${BASE}/api/friends/requests/disabled`, {
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            data: { disabled_hash: bogus },
        });

        // With nothing stored: refused, and the setting still reads "enabled".
        const first = await post();
        expect(first.status()).toBe(400);
        expect((await first.json()).error).toContain('disabled_hash');
        expect(await getDisabled(page, token)).toBe(false);

        // With the block on: the same bogus value must not clear it (the old
        // behaviour stored it and reported false).
        expect((await setDisabled(page, token, true)).ok()).toBeTruthy();
        expect(await getDisabled(page, token)).toBe(true);
        const second = await post();
        expect(second.status()).toBe(400);
        expect(await getDisabled(page, token)).toBe(true);
    });

    test('toggle block incoming friend requests via settings UI', async ({ page }) => {
        const ts = Date.now();
        const username = 'frblock_toggle_' + ts;
        await registerUser(page, username);

        // Open settings
        await page.click('#settings-btn');
        await page.waitForSelector('#settings-modal', { state: 'visible', timeout: 5000 });

        // The toggle label (the checkbox input is visually hidden, so click the label)
        const toggleLabel = page.locator('label').filter({ hasText: 'Block incoming friend requests' });
        await expect(toggleLabel).toBeVisible();

        // Verify it starts unchecked
        const toggle = page.locator('#disable-friend-requests-toggle');
        expect(await toggle.isChecked()).toBe(false);

        // Toggle it on by clicking the label
        await toggleLabel.click();
        await page.waitForTimeout(500);

        // Verify it's now checked
        expect(await toggle.isChecked()).toBe(true);

        // Verify via API that the setting was saved
        const token = await page.evaluate(() => localStorage.getItem('token'));
        const getRes = await (await page.request.get(`${BASE}/api/friends/requests/disabled`, {
            headers: { Authorization: `Bearer ${token}` },
        })).json();
        expect(getRes.friend_requests_disabled).toBe(true);

        // Toggle it off by clicking the label again
        await toggleLabel.click();
        await page.waitForTimeout(500);

        // Verify it's unchecked
        expect(await toggle.isChecked()).toBe(false);

        // Verify via API that the setting was saved
        const getRes2 = await (await page.request.get(`${BASE}/api/friends/requests/disabled`, {
            headers: { Authorization: `Bearer ${token}` },
        })).json();
        expect(getRes2.friend_requests_disabled).toBe(false);

        await page.click('#close-settings');
    });

    test('cannot send friend request when recipient has blocked incoming requests', async ({ page, context }) => {
        const ts = Date.now();
        const user1 = 'frblock_sender_' + ts;
        const user2 = 'frblock_recipient_' + ts;

        const body1 = await registerUser(page, user1);
        const ctx2 = await context.browser()!.newContext();
        const page2 = await ctx2.newPage();
        const body2 = await registerUser(page2, user2);

        // User2 enables block via the hashed-value contract the UI uses
        const blockRes = await setDisabled(page2, body2.token, true);
        expect(blockRes.ok()).toBeTruthy();

        // User1 tries to send friend request to User2
        const friendCode2 = await page2.evaluate(() => localStorage.getItem('e2e_friend_code'));
        const sendRes = await page.request.post(`${BASE}/api/friends/request`, {
            headers: { Authorization: `Bearer ${body1.token}`, 'Content-Type': 'application/json' },
            data: { friend_code_token: codeToken(friendCode2)},
        });

        // Should fail with an error
        expect(sendRes.ok()).toBeFalsy();
        const sendErr = await sendRes.json();
        expect(sendErr.error).toContain('not accepting friend requests');

        // User2 should have no pending requests
        const incoming = await (await page2.request.get(`${BASE}/api/friends/requests/incoming`, {
            headers: { Authorization: `Bearer ${body2.token}` },
        })).json();
        expect(Array.isArray(incoming)).toBe(true);
        expect(incoming.length).toBe(0);

        await page2.close();
        await ctx2.close();
    });

    test('can send friend request after recipient unblocks', async ({ page, context }) => {
        const ts = Date.now();
        const user1 = 'frblock_unblock1_' + ts;
        const user2 = 'frblock_unblock2_' + ts;

        const body1 = await registerUser(page, user1);
        const ctx2 = await context.browser()!.newContext();
        const page2 = await ctx2.newPage();
        const body2 = await registerUser(page2, user2);

        // User2 enables block
        await setDisabled(page2, body2.token, true);

        // User1 tries to send — should fail
        const friendCode2 = await page2.evaluate(() => localStorage.getItem('e2e_friend_code'));
        const failRes = await page.request.post(`${BASE}/api/friends/request`, {
            headers: { Authorization: `Bearer ${body1.token}`, 'Content-Type': 'application/json' },
            data: { friend_code_token: codeToken(friendCode2)},
        });
        expect(failRes.ok()).toBeFalsy();

        // User2 disables the block
        const unblockRes = await setDisabled(page2, body2.token, false);
        expect(unblockRes.ok()).toBeTruthy();

        // User1 tries again — should succeed now
        const successRes = await page.request.post(`${BASE}/api/friends/request`, {
            headers: { Authorization: `Bearer ${body1.token}`, 'Content-Type': 'application/json' },
            data: { friend_code_token: codeToken(friendCode2)},
        });
        expect(successRes.ok()).toBeTruthy();

        // Verify User2 has a pending request now
        const incoming = await (await page2.request.get(`${BASE}/api/friends/requests/incoming`, {
            headers: { Authorization: `Bearer ${body2.token}` },
        })).json();
        expect(Array.isArray(incoming)).toBe(true);
        expect(incoming.length).toBe(1);

        await page2.close();
        await ctx2.close();
    });

    test('block setting persists across page reload', async ({ page }) => {
        const ts = Date.now();
        const username = 'frblock_persist_' + ts;
        await registerUser(page, username);

        // Enable via the hashed-value API directly (more reliable than clicking
        // the UI toggle)
        const token = await page.evaluate(() => localStorage.getItem('token'));
        const setRes = await setDisabled(page, token!, true);
        expect(setRes.ok()).toBeTruthy();

        // Verify via API that it was saved
        const getRes = await (await page.request.get(`${BASE}/api/friends/requests/disabled`, {
            headers: { Authorization: `Bearer ${token}` },
        })).json();
        expect(getRes.friend_requests_disabled).toBe(true);

        // Reload the page
        await page.reload();
        await page.waitForSelector('#settings-btn', { state: 'visible', timeout: 15000 });

        // Open settings and verify the toggle reflects the saved setting
        await page.click('#settings-btn');
        await page.waitForSelector('#settings-modal', { state: 'visible', timeout: 5000 });
        await page.waitForTimeout(1000); // wait for loadFriendRequestsDisabledSetting() API call
        const toggleAfterReload = page.locator('#disable-friend-requests-toggle');
        expect(await toggleAfterReload.isChecked()).toBe(true);

        await page.click('#close-settings');
    });

    test('existing friendships are unaffected by block setting', async ({ page, context }) => {
        const ts = Date.now();
        const user1 = 'frblock_friend1_' + ts;
        const user2 = 'frblock_friend2_' + ts;

        const body1 = await registerUser(page, user1);
        const ctx2 = await context.browser()!.newContext();
        const page2 = await ctx2.newPage();
        const body2 = await registerUser(page2, user2);

        // Become friends first
        const friendCode2 = await page2.evaluate(() => localStorage.getItem('e2e_friend_code'));
        const fr = await page.request.post(`${BASE}/api/friends/request`, {
            headers: { Authorization: `Bearer ${body1.token}`, 'Content-Type': 'application/json' },
            data: { friend_code_token: codeToken(friendCode2)},
        });
        expect(fr.ok()).toBeTruthy();

        const incoming = await (await page2.request.get(`${BASE}/api/friends/requests/incoming`, {
            headers: { Authorization: `Bearer ${body2.token}` },
        })).json();
        const acc = await page2.request.post(`${BASE}/api/friends/requests/accept`, {
            headers: { Authorization: `Bearer ${body2.token}`, 'Content-Type': 'application/json' },
            data: { request_id: incoming[0].id },
        });
        expect(acc.ok()).toBeTruthy();

        // Verify they are friends
        const friends = await (await page.request.get(`${BASE}/api/friends`, {
            headers: { Authorization: `Bearer ${body1.token}` },
        })).json();
        expect(Array.isArray(friends)).toBe(true);
        expect(friends.some((f: any) => f.username === user2)).toBeTruthy();

        // User2 enables block
        await setDisabled(page2, body2.token, true);

        // Verify they are still friends
        const friendsAfter = await (await page.request.get(`${BASE}/api/friends`, {
            headers: { Authorization: `Bearer ${body1.token}` },
        })).json();
        expect(Array.isArray(friendsAfter)).toBe(true);
        expect(friendsAfter.some((f: any) => f.username === user2)).toBeTruthy();

        await page2.close();
        await ctx2.close();
    });
});
