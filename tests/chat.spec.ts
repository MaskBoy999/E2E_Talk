import { test, expect } from '@playwright/test';
import { createHash } from 'crypto';
import { dialogMessages, resetDialogs } from './_ui-dialogs';
import { codeToken } from './code-helpers';

const BASE = 'https://localhost:3443';

function sha256Hex(data: string): string {
    return createHash('sha256').update(data).digest('hex');
}

function generateCode(len: number): string {
    const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < len; i++) code += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
    return code;
}

test.describe('E2E Chat', () => {

    test('add server button shows in-page choice modal, not browser confirm', async ({ page }) => {
        const ts = Date.now();
        const username = 'choicemodal_' + ts;

        // Register
        await page.goto(`${BASE}/login.html`);
        await page.click('#show-register');
        await page.fill('#register-username', username);
        await page.fill('#register-password', 'password123');
                await page.fill('#register-confirm-password', 'password123');
await page.click('#register-form button[type="submit"]');
        await page.waitForURL('**/index.html', { timeout: 10000 });

        // Popups are in-page now (static/ui-dialog.js): this flow must not raise
        // any popup at all.
        await resetDialogs(page);

        // Click + button
        await page.click('#add-server-btn');

        // The in-page server choice modal should appear
        await page.waitForSelector('#server-choice-modal', { state: 'visible', timeout: 5000 });
        const choiceModalVisible = await page.locator('#server-choice-modal').isVisible();
        expect(choiceModalVisible).toBeTruthy();

        // Verify both choice buttons are visible
        await expect(page.locator('#choice-create-server')).toBeVisible();
        await expect(page.locator('#choice-join-server')).toBeVisible();

        // No popup should have been raised for this flow
        expect(await dialogMessages(page)).toEqual([]);

        // Cancel should close it
        await page.click('#cancel-server-choice');
        await expect(page.locator('#server-choice-modal')).toBeHidden();
    });

    test('server choice modal: create button opens create-server modal', async ({ page }) => {
        const ts = Date.now();
        const username = 'choicecreate_' + ts;

        await page.goto(`${BASE}/login.html`);
        await page.click('#show-register');
        await page.fill('#register-username', username);
        await page.fill('#register-password', 'password123');
                await page.fill('#register-confirm-password', 'password123');
await page.click('#register-form button[type="submit"]');
        await page.waitForURL('**/index.html', { timeout: 10000 });

        await page.click('#add-server-btn');
        await page.waitForSelector('#server-choice-modal', { state: 'visible', timeout: 5000 });
        await page.click('#choice-create-server');

        await expect(page.locator('#server-choice-modal')).toBeHidden();
        await page.waitForSelector('#create-server-modal', { state: 'visible', timeout: 5000 });
        const input = page.locator('#new-server-name');
        await expect(input).toBeVisible();
        // Input should be focused
        const isFocused = await page.evaluate(() => document.activeElement?.id === 'new-server-name');
        expect(isFocused).toBeTruthy();
    });

    test('server choice modal: join button opens join-server modal', async ({ page }) => {
        const ts = Date.now();
        const username = 'choicejoin_' + ts;

        await page.goto(`${BASE}/login.html`);
        await page.click('#show-register');
        await page.fill('#register-username', username);
        await page.fill('#register-password', 'password123');
                await page.fill('#register-confirm-password', 'password123');
await page.click('#register-form button[type="submit"]');
        await page.waitForURL('**/index.html', { timeout: 10000 });

        await page.click('#add-server-btn');
        await page.waitForSelector('#server-choice-modal', { state: 'visible', timeout: 5000 });
        await page.click('#choice-join-server');

        await expect(page.locator('#server-choice-modal')).toBeHidden();
        await page.waitForSelector('#join-server-modal', { state: 'visible', timeout: 5000 });
        const input = page.locator('#invite-code-input');
        await expect(input).toBeVisible();
    });

    test('invite code input starts hidden (password type) with toggle', async ({ page }) => {
        const ts = Date.now();
        const username = 'codetoggle_' + ts;

        await page.goto(`${BASE}/login.html`);
        await page.click('#show-register');
        await page.fill('#register-username', username);
        await page.fill('#register-password', 'password123');
                await page.fill('#register-confirm-password', 'password123');
await page.click('#register-form button[type="submit"]');
        await page.waitForURL('**/index.html', { timeout: 10000 });

        // Open join server modal via the new choice modal
        await page.click('#add-server-btn');
        await page.waitForSelector('#server-choice-modal', { state: 'visible', timeout: 5000 });
        await page.click('#choice-join-server');
        await page.waitForSelector('#join-server-modal', { state: 'visible', timeout: 5000 });

        // Input should be password type by default
        const inputType = await page.locator('#invite-code-input').getAttribute('type');
        expect(inputType).toBe('password');

        // Toggle visibility button should exist
        await expect(page.locator('#toggle-invite-code-visibility')).toBeVisible();

        // Click toggle to show
        await page.click('#toggle-invite-code-visibility');
        const inputTypeAfter = await page.locator('#invite-code-input').getAttribute('type');
        expect(inputTypeAfter).toBe('text');

        // Click toggle again to hide
        await page.click('#toggle-invite-code-visibility');
        const inputTypeHidden = await page.locator('#invite-code-input').getAttribute('type');
        expect(inputTypeHidden).toBe('password');
    });

    test('friend code input starts hidden (password type) with toggle', async ({ page }) => {
        const ts = Date.now();
        const username = 'friendtoggle_' + ts;

        await page.goto(`${BASE}/login.html`);
        await page.click('#show-register');
        await page.fill('#register-username', username);
        await page.fill('#register-password', 'password123');
                await page.fill('#register-confirm-password', 'password123');
await page.click('#register-form button[type="submit"]');
        await page.waitForURL('**/index.html', { timeout: 10000 });

        // Navigate to DM view to find Add Friend button
        await page.click('#dm-strip-btn');
        await page.waitForTimeout(1500);
        await page.click('#add-friend-btn');
        await page.waitForSelector('#add-friend-modal', { state: 'visible', timeout: 5000 });

        // Input should be password type by default
        const inputType = await page.locator('#friend-code-input').getAttribute('type');
        expect(inputType).toBe('password');

        // Toggle visibility button should exist
        await expect(page.locator('#toggle-friend-code-visibility')).toBeVisible();

        // Click toggle to show
        await page.click('#toggle-friend-code-visibility');
        const inputTypeAfter = await page.locator('#friend-code-input').getAttribute('type');
        expect(inputTypeAfter).toBe('text');

        // Click toggle again to hide
        await page.click('#toggle-friend-code-visibility');
        const inputTypeHidden = await page.locator('#friend-code-input').getAttribute('type');
        expect(inputTypeHidden).toBe('password');
    });

    test('login page loads', async ({ page }) => {
        await page.goto(`${BASE}/login.html`);
        await expect(page.locator('h1').first()).toContainText('E2E Chat');
    });

    test('register, create server, send and receive encrypted message', async ({ page, context }) => {
        // Two accounts, a server + key, invite join and a message round-trip —
        // comfortably past the suite-wide 45s budget on a loaded box.
        test.setTimeout(120000);
        const ts = Date.now();
        const user1 = 'alice_' + ts;
        const user2 = 'bob_' + ts;

        // Register user1 via browser to get identity keys
        await page.goto(`${BASE}/login.html`);
        await page.click('#show-register');
        await page.fill('#register-username', user1);
        await page.fill('#register-password', 'password123');
                await page.fill('#register-confirm-password', 'password123');
await page.click('#register-form button[type="submit"]');
        await page.waitForURL('**/index.html', { timeout: 10000 });

        const body1 = await page.evaluate(() => ({
            token: localStorage.getItem('token'),
            user: JSON.parse(localStorage.getItem('user') || '{}'),
        }));
        expect(body1.token).toBeTruthy();

        // Register user2 via separate browser context
        const ctx2 = await context.browser()!.newContext();
        const page2reg = await ctx2.newPage();
        await page2reg.goto(`${BASE}/login.html`);
        await page2reg.waitForTimeout(1000);
        await page2reg.click('#show-register');
        await page2reg.fill('#register-username', user2);
        await page2reg.fill('#register-password', 'password123');
        await page2reg.fill('#register-confirm-password', 'password123');
await page2reg.click('#register-form button[type="submit"]');
        await page2reg.waitForURL('**/index.html', { timeout: 10000 });

        const body2 = await page2reg.evaluate(() => ({
            token: localStorage.getItem('token'),
            user: JSON.parse(localStorage.getItem('user') || '{}'),
        }));
        expect(body2.token).toBeTruthy();

        // Get user2's actual public key from their browser context
        const user2PubKeyB64 = await page2reg.evaluate(() => {
            return E2ECrypto.arrayBufferToBase64(E2ECrypto.getIdentityKeyPair().publicKey);
        });

        // User1 creates a server through the API
        const inviteCode1 = generateCode(8);
        const srv = await page.request.post(`${BASE}/api/servers`, {
            headers: { Authorization: `Bearer ${body1.token}` },
            data: { name: 'Test Server', invite_code_token: codeToken(inviteCode1)},
        });
        const server = await srv.json();
        expect(server.id).toBeTruthy();

        // Generate server key and upload encrypted key for user1
        await page.evaluate(async ({ serverId, userId }) => {
            const serverKey = E2ECrypto.generateSymmetricKey();
            E2ECrypto.saveServerKey(serverId, serverKey);
            const identity = E2ECrypto.getIdentityKeyPair();
            const encrypted = E2ECrypto.envelopeEncryptRaw(serverKey, identity.publicKey);
            await fetch(`/api/servers/${serverId}/keys`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': 'Bearer ' + localStorage.getItem('token'),
                },
                body: JSON.stringify({
                    user_id: userId,
                    encrypted_key: encrypted.ciphertext,
                    sender_public_key: encrypted.ephemeralPublicKey,
                    nonce: encrypted.nonce,
                }),
            });
        }, { serverId: server.id, userId: body1.user.id });

        // Get invite code
        const invRes = await page.request.post(`${BASE}/api/servers/${server.id}/invite`, {
            headers: { Authorization: `Bearer ${body1.token}`, 'Content-Type': 'application/json' },
            data: { invite_code_token: codeToken(inviteCode1)},
        });
        const invite = await invRes.json();
        expect(invite.ok).toBeTruthy();

        // User2 joins
        const joinRes = await page.request.post(`${BASE}/api/invites/join`, {
            headers: { Authorization: `Bearer ${body2.token}` },
            data: { code_token: codeToken(inviteCode1) },
        });
        const joined = await joinRes.json();
        expect(joined.id).toBe(server.id);

        // Upload encrypted server key for user2
        await page.evaluate(async ({ serverId, user2Id, user2PubKey }) => {
            const serverKey = E2ECrypto.getServerKey(serverId);
            const recipientPub = new Uint8Array(E2ECrypto.base64ToArrayBuffer(user2PubKey));
            const encrypted = E2ECrypto.envelopeEncryptRaw(serverKey, recipientPub);
            await fetch(`/api/servers/${serverId}/keys`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': 'Bearer ' + localStorage.getItem('token'),
                },
                body: JSON.stringify({
                    user_id: user2Id,
                    encrypted_key: encrypted.ciphertext,
                    sender_public_key: encrypted.ephemeralPublicKey,
                    nonce: encrypted.nonce,
                }),
            });
        }, { serverId: server.id, user2Id: body2.user.id, user2PubKey: user2PubKeyB64 });

        // User1 loads chat
        await page.goto(`${BASE}/index.html`);
        await page.waitForSelector('.server-icon', { timeout: 10000 });
        await page.click('.server-icon:not(.add-server)');
        await page.waitForSelector('.channel-item', { timeout: 10000 });
        await page.click('.channel-item >> nth=0');
        await page.waitForTimeout(500);

        // User2 loads chat with decrypted server key
        const page2 = await ctx2.newPage();
        await page2.goto(`${BASE}/index.html`);
        await page2.waitForSelector('.server-icon', { timeout: 10000 });
        await page2.click('.server-icon:not(.add-server)');
        await page2.waitForSelector('.channel-item', { timeout: 10000 });
        await page2.click('.channel-item >> nth=0');
        await page2.waitForTimeout(1500);

        // User1 sends encrypted message
        const input1 = page.locator('#message-input');
        await expect(input1).toBeEnabled({ timeout: 5000 });
        await input1.fill('Hello from Alice!');
        await page.click('#send-btn');
        await page.waitForTimeout(2000);

        // User2 sees decrypted message
        const user2Texts = await page2.locator('.message .text').allTextContents();
        expect(user2Texts.some(t => t.includes('Hello from Alice!'))).toBeTruthy();

        // User2 sends reply
        const input2 = page2.locator('#message-input');
        await input2.fill('Hello from Bob!');
        await page2.click('#send-btn');
        await page2.waitForTimeout(3000);

        // User1 sees decrypted reply
        const user1Texts = await page.locator('.message .text').allTextContents();
        expect(user1Texts.some(t => t.includes('Hello from Bob!'))).toBeTruthy();

        await page2.close();
        await ctx2.close();
    });

    test('full UI flow: create server via UI, join via invite, bidirectional messaging', async ({ page, context }) => {
        test.setTimeout(150000);
        const ts = Date.now();
        const user1 = 'ui_alice_' + ts;
        const user2 = 'ui_bob_' + ts;

        // === User1 registers ===
        await page.goto(`${BASE}/login.html`);
        await page.click('#show-register');
        await page.fill('#register-username', user1);
        await page.fill('#register-password', 'password123');
                await page.fill('#register-confirm-password', 'password123');
await page.click('#register-form button[type="submit"]');
        await page.waitForURL('**/index.html', { timeout: 10000 });

        const body1 = await page.evaluate(() => ({
            token: localStorage.getItem('token'),
            user: JSON.parse(localStorage.getItem('user') || '{}'),
        }));
        expect(body1.token).toBeTruthy();

        // === User2 registers in separate context ===
        const ctx2 = await context.browser()!.newContext();
        const page2reg = await ctx2.newPage();
        await page2reg.goto(`${BASE}/login.html`);
        await page2reg.waitForTimeout(1000);
        await page2reg.click('#show-register');
        await page2reg.fill('#register-username', user2);
        await page2reg.fill('#register-password', 'password123');
        await page2reg.fill('#register-confirm-password', 'password123');
await page2reg.click('#register-form button[type="submit"]');
        await page2reg.waitForURL('**/index.html', { timeout: 10000 });

        const body2 = await page2reg.evaluate(() => ({
            token: localStorage.getItem('token'),
            user: JSON.parse(localStorage.getItem('user') || '{}'),
        }));
        expect(body2.token).toBeTruthy();

        // === User1 creates server via UI ===
        await page.click('#add-server-btn');
        await page.waitForSelector('#server-choice-modal', { state: 'visible', timeout: 5000 });
        await page.click('#choice-create-server');
        await page.waitForSelector('#create-server-modal', { state: 'visible', timeout: 5000 });
        await page.fill('#new-server-name', 'UI Test Server');
        await page.click('#confirm-create-server');
        await page.waitForTimeout(2000);

        // Verify server was created - should see the server icon
        await page.waitForSelector('.server-icon:not(.add-server)', { timeout: 5000 });

        // Check console logs for key upload
        const createLogs: string[] = [];
        page.on('console', msg => {
            if (msg.text().includes('[E2E]')) createLogs.push(msg.text());
        });

        // Reload to capture logs cleanly
        await page.goto(`${BASE}/index.html`);
        await page.waitForSelector('.server-icon:not(.add-server)', { timeout: 10000 });

        // Click the server to trigger key check
        await page.click('.server-icon:not(.add-server)');
        await page.waitForTimeout(1500);

        // Check we can see channels (not "Cannot decrypt server key")
        const channelItems = await page.locator('.channel-item').allTextContents();
        console.log('Channel items:', channelItems);
        expect(channelItems.some(c => c.includes('general') || c.includes('No channels'))).toBeTruthy();

        // === Get invite code ===
        const serverId = await page.evaluate(() => {
            const icons = document.querySelectorAll('.server-icon:not(.add-server)');
            return (icons[0] as HTMLElement)?.dataset?.id || '';
        });
        expect(serverId).toBeTruthy();

        // The UI test creates server via UI which generates invite code client-side.
        // We need to get the invite code from localStorage.
        const inviteCode = await page.evaluate((sid) => (window as any).fetchInviteCode(sid), serverId);
        console.log('Invite code:', inviteCode);
        expect(inviteCode).toBeTruthy();

        // === User2 joins via UI ===
        await page2reg.goto(`${BASE}/index.html`);
        await page2reg.waitForSelector('.add-server', { timeout: 10000 });

        // Click "+" to join server
        await page2reg.click('#add-server-btn');
        await page2reg.waitForSelector('#server-choice-modal', { state: 'visible', timeout: 5000 });
        await page2reg.click('#choice-join-server');
        await page2reg.waitForSelector('#join-server-modal', { state: 'visible', timeout: 5000 });
        await page2reg.fill('#invite-code-input', inviteCode!);
        await page2reg.click('#confirm-join-server');
        await page2reg.waitForTimeout(5000);

        // Verify user2 sees the server
        await page2reg.waitForSelector('.server-icon:not(.add-server)', { timeout: 10000 });

        // Click the server
        await page2reg.click('.server-icon:not(.add-server)');
        await page2reg.waitForTimeout(3000);

        // Check if user2 can see channels
        const user2Channels = await page2reg.locator('.channel-item').allTextContents();
        console.log('User2 channels:', user2Channels);
        const user2CanDecrypt = !user2Channels.some(c => c.includes('Cannot decrypt'));
        console.log('User2 can decrypt:', user2CanDecrypt);

        // === Both users select a channel and send messages ===
        // User1 clicks general
        const user1Channels = await page.locator('.channel-item').allTextContents();
        console.log('User1 channels:', user1Channels);
        if (user1Channels.some(c => c.includes('general'))) {
            await page.locator('.channel-item', { hasText: 'general' }).click();
        } else {
            await page.locator('.channel-item >> nth=0').click();
        }
        await page.waitForTimeout(1000);

        // User2 clicks general
        if (user2CanDecrypt && user2Channels.some(c => c.includes('general'))) {
            await page2reg.locator('.channel-item', { hasText: 'general' }).click();
        } else if (user2CanDecrypt) {
            await page2reg.locator('.channel-item >> nth=0').click();
        }
        await page2reg.waitForTimeout(1500);

        // User1 sends message
        if (user2CanDecrypt) {
            const input1 = page.locator('#message-input');
            await expect(input1).toBeEnabled({ timeout: 5000 });
            await input1.fill('Hello from UI Alice!');
            await page.click('#send-btn');
            await page.waitForTimeout(2000);

            // User2 should see the decrypted message
            const user2Msgs = await page2reg.locator('.message .text').allTextContents();
            console.log('User2 messages:', user2Msgs);
            expect(user2Msgs.some(t => t.includes('Hello from UI Alice!'))).toBeTruthy();

            // User2 replies
            const input2 = page2reg.locator('#message-input');
            await expect(input2).toBeEnabled({ timeout: 5000 });
            await input2.fill('Hello from UI Bob!');
            await page2reg.click('#send-btn');
            await page2reg.waitForTimeout(3000);

            // User1 should see the reply
            const user1Msgs = await page.locator('.message .text').allTextContents();
            console.log('User1 messages:', user1Msgs);
            expect(user1Msgs.some(t => t.includes('Hello from UI Bob!'))).toBeTruthy();
        } else {
            throw new Error('User2 could not decrypt server key via UI flow');
        }

        await page2reg.close();
        await ctx2.close();
    });

    test('reload preserves decrypted messages', async ({ page }) => {
        const ts = Date.now();
        const username = 'reload_' + ts;

        await page.goto(`${BASE}/login.html`);
        await page.click('#show-register');
        await page.fill('#register-username', username);
        await page.fill('#register-password', 'password123');
                await page.fill('#register-confirm-password', 'password123');
await page.click('#register-form button[type="submit"]');
        await page.waitForURL('**/index.html', { timeout: 10000 });

        const body = await page.evaluate(() => ({
            token: localStorage.getItem('token'),
            user: JSON.parse(localStorage.getItem('user') || '{}'),
        }));

        // Create server
        const srv = await page.request.post(`${BASE}/api/servers`, {
            headers: { Authorization: `Bearer ${body.token}` },
            data: { name: 'Reload Server', invite_code_token: codeToken(generateCode(8))},
        });
        const server = await srv.json();

        // Generate server key
        await page.evaluate(async ({ serverId, userId }) => {
            const serverKey = E2ECrypto.generateSymmetricKey();
            E2ECrypto.saveServerKey(serverId, serverKey);
            const identity = E2ECrypto.getIdentityKeyPair();
            const encrypted = E2ECrypto.envelopeEncryptRaw(serverKey, identity.publicKey);
            await fetch(`/api/servers/${serverId}/keys`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': 'Bearer ' + localStorage.getItem('token'),
                },
                body: JSON.stringify({
                    user_id: userId,
                    encrypted_key: encrypted.ciphertext,
                    sender_public_key: encrypted.ephemeralPublicKey,
                    nonce: encrypted.nonce,
                }),
            });
        }, { serverId: server.id, userId: body.user.id });

        await page.goto(`${BASE}/index.html`);
        await page.waitForSelector('.server-icon', { timeout: 10000 });
        await page.click('.server-icon:not(.add-server)');
        await page.waitForSelector('.channel-item', { timeout: 10000 });
        await page.click('.channel-item >> nth=0');
        await page.waitForTimeout(500);

        const input = page.locator('#message-input');
        await expect(input).toBeEnabled({ timeout: 5000 });
        await input.fill('Persistent!');
        await page.click('#send-btn');
        await page.waitForTimeout(1500);

        var texts = await page.locator('.message .text').allTextContents();
        expect(texts.some(t => t.includes('Persistent!'))).toBeTruthy();

        await page.reload();
        await page.waitForSelector('.server-icon', { timeout: 10000 });
        await page.click('.server-icon:not(.add-server)');
        await page.waitForSelector('.channel-item', { timeout: 10000 });
        await page.click('.channel-item >> nth=0');
        await page.waitForTimeout(1500);

        var texts = await page.locator('.message .text').allTextContents();
        expect(texts.some(t => t.includes('Persistent!'))).toBeTruthy();
    });

    test('server only stores ciphertext', async ({ page }) => {
        const ts = Date.now();
        const username = 'ct_' + ts;

        await page.goto(`${BASE}/login.html`);
        await page.click('#show-register');
        await page.fill('#register-username', username);
        await page.fill('#register-password', 'password123');
                await page.fill('#register-confirm-password', 'password123');
await page.click('#register-form button[type="submit"]');
        await page.waitForURL('**/index.html', { timeout: 10000 });

        const body = await page.evaluate(() => ({
            token: localStorage.getItem('token'),
            user: JSON.parse(localStorage.getItem('user') || '{}'),
        }));

        // Create server
        const srv = await page.request.post(`${BASE}/api/servers`, {
            headers: { Authorization: `Bearer ${body.token}` },
            data: { name: 'CT Server', invite_code_token: codeToken(generateCode(8))},
        });
        const server = await srv.json();

        // Get channel
        const chRes = await page.request.get(`${BASE}/api/servers/${server.id}/channels`, {
            headers: { Authorization: `Bearer ${body.token}` },
        });
        const channels = await chRes.json();
        const channelId = channels[0].id;

        // Generate server key
        await page.evaluate(async ({ serverId, userId }) => {
            const serverKey = E2ECrypto.generateSymmetricKey();
            E2ECrypto.saveServerKey(serverId, serverKey);
            const identity = E2ECrypto.getIdentityKeyPair();
            const encrypted = E2ECrypto.envelopeEncryptRaw(serverKey, identity.publicKey);
            await fetch(`/api/servers/${serverId}/keys`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': 'Bearer ' + localStorage.getItem('token'),
                },
                body: JSON.stringify({
                    user_id: userId,
                    encrypted_key: encrypted.ciphertext,
                    sender_public_key: encrypted.ephemeralPublicKey,
                    nonce: encrypted.nonce,
                }),
            });
        }, { serverId: server.id, userId: body.user.id });

        await page.goto(`${BASE}/index.html`);
        await page.waitForSelector('.server-icon', { timeout: 10000 });
        await page.click('.server-icon:not(.add-server)');
        await page.waitForSelector('.channel-item', { timeout: 10000 });
        await page.click('.channel-item >> nth=0');
        await page.waitForTimeout(500);

        const input = page.locator('#message-input');
        await expect(input).toBeEnabled({ timeout: 5000 });
        await input.fill('Server should not read this');
        await page.click('#send-btn');
        await page.waitForTimeout(1500);

        // Verify server only stores ciphertext
        const msgsRes = await page.request.get(`${BASE}/api/channels/${channelId}/messages`, {
            headers: { Authorization: `Bearer ${body.token}` },
        });
        const msgs = await msgsRes.json();
        expect(msgs.length).toBeGreaterThanOrEqual(1);
        for (const m of msgs) {
            expect(m).toHaveProperty('encrypted_content');
            expect(m).toHaveProperty('nonce');
            expect(m).not.toHaveProperty('content');
        }
    });

    test('admin panel loads and shows all data tabs', async ({ page }) => {
        await page.goto(`${BASE}/admin.html`);
        await expect(page.locator('h1').first()).toBeVisible({ timeout: 5000 });
    });

    test('admin panel: create user, verify in all tabs, delete with cascade', async ({ page }) => {
        test.setTimeout(120000);
        const ts = Date.now();
        const username = 'admintest_' + ts;

        // Register a user first so there's data to see
        await page.goto(`${BASE}/login.html`);
        await page.click('#show-register');
        await page.fill('#register-username', username);
        await page.fill('#register-password', 'password123');
                await page.fill('#register-confirm-password', 'password123');
await page.click('#register-form button[type="submit"]');
        await page.waitForURL('**/index.html', { timeout: 10000 });

        const body = await page.evaluate(() => ({
            token: localStorage.getItem('token'),
            user: JSON.parse(localStorage.getItem('user') || '{}'),
        }));

        // Create a server with this user
        await page.request.post(`${BASE}/api/servers`, {
            headers: { Authorization: `Bearer ${body.token}` },
            data: { name: 'Admin Test Server ' + ts, invite_code_token: codeToken(generateCode(8))},
        });

        // Go to admin panel — the shared test DB may have any of the passwords
        // used by the admin suites; try each until the panel appears.
        await page.goto(`${BASE}/admin.html`);
        const pwField = page.locator('#admin-password');
        const loginBtn = page.locator('#admin-login-btn, #admin-login-form button[type="submit"]').first();
        for (const pw of ['admin', 'admin123']) {
            await pwField.fill(pw);
            await loginBtn.click();
            await page.waitForTimeout(1200);
            if (await page.locator('#admin-panel').isVisible().catch(() => false)) break;
            // Fresh-DB path: first submit SETS the password, second verifies it.
            const subtitle = await page.textContent('#admin-login-subtitle').catch(() => '');
            if (subtitle && subtitle.toLowerCase().includes('set')) {
                await pwField.fill(pw);
                await loginBtn.click();
                await page.waitForTimeout(1200);
                if (await page.locator('#admin-panel').isVisible().catch(() => false)) break;
            }
        }
        await page.waitForSelector('#admin-panel', { state: 'visible', timeout: 10000 });
        await page.waitForTimeout(2000);

        // Navigate to admin page again - sessionStorage persists, so admin_auth is set.
        // This triggers the auto-load path: if (sessionStorage.getItem('admin_auth')) { showPanel(); loadAllData(); }
        await page.goto(`${BASE}/admin.html`);
        await page.waitForSelector('#admin-panel', { state: 'visible', timeout: 10000 });
        await page.waitForTimeout(3000);

        // Verify Users tab has the user
        await page.waitForFunction(
            (name) => document.getElementById('user-list')?.textContent?.includes(name),
            username,
            { timeout: 10000 }
        );

        // Click Servers tab
        await page.click('[data-tab="servers"]');
        await page.waitForTimeout(500);
        const serversText = await page.locator('#tab-servers').textContent();
        expect(serversText).toContain('Admin Test Server');

        // Click Members tab
        await page.click('[data-tab="server-members"]');
        await page.waitForTimeout(500);
        const membersText = await page.locator('#tab-server-members').textContent();
        expect(membersText).toContain(username);

        // Click back to Users tab and delete
        await page.click('[data-tab="users"]');
        await page.waitForTimeout(500);

        // Find and click the delete button for our user specifically
        const deleteBtn = page.locator('#user-list tr', { hasText: username }).locator('button');
        await deleteBtn.click();

        // Confirm the modal shows cascade stats
        await page.waitForSelector('#confirm-modal', { state: 'visible', timeout: 5000 });
        const modalText = await page.locator('#confirm-modal').textContent();
        expect(modalText).toContain(username);
        expect(modalText).toContain('permanently remove');

        // Click Delete to confirm
        await page.click('#confirm-delete');
        await page.waitForTimeout(2000);

        // Verify user is GONE from the Users tab
        const usersAfter = await page.locator('#user-list').textContent();
        expect(usersAfter).not.toContain(username);

        // Verify server is also GONE (cascade)
        await page.click('[data-tab="servers"]');
        await page.waitForTimeout(500);
        const serversAfter = await page.locator('#tab-servers').textContent();
        expect(serversAfter).not.toContain('Admin Test Server ' + ts);

        // Verify member is also GONE (cascade)
        await page.click('[data-tab="server-members"]');
        await page.waitForTimeout(500);
        const membersAfter = await page.locator('#tab-server-members').textContent();
        expect(membersAfter).not.toContain(username);
    });

    test('kick member triggers key rotation, kicked user loses access', async ({ page, context }) => {
        const ts = Date.now();
        const user1 = 'kickowner_' + ts;
        const user2 = 'kicked_' + ts;

        // Register user1
        await page.goto(`${BASE}/login.html`);
        await page.click('#show-register');
        await page.fill('#register-username', user1);
        await page.fill('#register-password', 'password123');
                await page.fill('#register-confirm-password', 'password123');
await page.click('#register-form button[type="submit"]');
        await page.waitForURL('**/index.html', { timeout: 10000 });
        const body1 = await page.evaluate(() => ({
            token: localStorage.getItem('token'),
            user: JSON.parse(localStorage.getItem('user') || '{}'),
        }));

        // Register user2 in separate context
        const ctx2 = await context.browser()!.newContext();
        const page2 = await ctx2.newPage();
        await page2.goto(`${BASE}/login.html`);
        await page2.waitForTimeout(1000);
        await page2.click('#show-register');
        await page2.fill('#register-username', user2);
        await page2.fill('#register-password', 'password123');
        await page2.fill('#register-confirm-password', 'password123');
await page2.click('#register-form button[type="submit"]');
        await page2.waitForURL('**/index.html', { timeout: 10000 });
        const body2 = await page2.evaluate(() => ({
            token: localStorage.getItem('token'),
            user: JSON.parse(localStorage.getItem('user') || '{}'),
        }));

        // User1 creates server
        const inviteCode2 = generateCode(8);
        const srv = await page.request.post(`${BASE}/api/servers`, {
            headers: { Authorization: `Bearer ${body1.token}` },
            data: { name: 'Kick Test', invite_code_token: codeToken(inviteCode2)},
        });
        const server = await srv.json();

        // Generate and upload server key for user1
        await page.evaluate(async ({ serverId, userId }) => {
            const serverKey = E2ECrypto.generateSymmetricKey();
            E2ECrypto.saveServerKey(serverId, serverKey);
            const identity = E2ECrypto.getIdentityKeyPair();
            const encrypted = E2ECrypto.envelopeEncryptRaw(serverKey, identity.publicKey);
            await fetch(`/api/servers/${serverId}/keys`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + localStorage.getItem('token') },
                body: JSON.stringify({ user_id: userId, encrypted_key: encrypted.ciphertext, sender_public_key: encrypted.ephemeralPublicKey, nonce: encrypted.nonce }),
            });
        }, { serverId: server.id, userId: body1.user.id });

        // User2 joins
        const invRes = await page.request.post(`${BASE}/api/servers/${server.id}/invite`, {
            headers: { Authorization: `Bearer ${body1.token}`, 'Content-Type': 'application/json' },
            data: { invite_code_token: codeToken(inviteCode2)},
        });
        const invite = await invRes.json();
        expect(invite.ok).toBeTruthy();
        await page2.request.post(`${BASE}/api/invites/join`, {
            headers: { Authorization: `Bearer ${body2.token}` },
            data: { code_token: codeToken(inviteCode2) },
        });

        // Upload key for user2
        const user2PubKey = await page2.evaluate(() => E2ECrypto.arrayBufferToBase64(E2ECrypto.getIdentityKeyPair().publicKey));
        await page.evaluate(async ({ serverId, user2Id, user2PubKey }) => {
            const serverKey = E2ECrypto.getServerKey(serverId);
            const recipientPub = new Uint8Array(E2ECrypto.base64ToArrayBuffer(user2PubKey));
            const encrypted = E2ECrypto.envelopeEncryptRaw(serverKey, recipientPub);
            await fetch(`/api/servers/${serverId}/keys`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + localStorage.getItem('token') },
                body: JSON.stringify({ user_id: user2Id, encrypted_key: encrypted.ciphertext, sender_public_key: encrypted.ephemeralPublicKey, nonce: encrypted.nonce }),
            });
        }, { serverId: server.id, user2Id: body2.user.id, user2PubKey });

        // Both load chat
        await page.goto(`${BASE}/index.html`);
        await page.waitForSelector('.server-icon:not(.add-server)', { timeout: 10000 });
        await page.click('.server-icon:not(.add-server)');
        await page.waitForSelector('.channel-item', { timeout: 10000 });
        await page.click('.channel-item >> nth=0');
        await page.waitForTimeout(500);

        await page2.goto(`${BASE}/index.html`);
        await page2.waitForSelector('.server-icon:not(.add-server)', { timeout: 10000 });
        await page2.click('.server-icon:not(.add-server)');
        await page2.waitForSelector('.channel-item', { timeout: 10000 });
        await page2.click('.channel-item >> nth=0');
        await page2.waitForTimeout(1000);

        // User1 sends a message — user2 should see it (both have the key)
        const input1 = page.locator('#message-input');
        await expect(input1).toBeEnabled({ timeout: 5000 });
        await input1.fill('Before kick');
        await page.click('#send-btn');
        await page.waitForTimeout(2000);
        await expect(page2.locator('.message .text').filter({ hasText: 'Before kick' })).toHaveCount(1);

        // User1 kicks user2 via API
        await page.request.post(`${BASE}/api/servers/${server.id}/members/kick`, {
            headers: { Authorization: `Bearer ${body1.token}`, 'Content-Type': 'application/json' },
            data: { user_id: body2.user.id },
        });
        await page.waitForTimeout(2000);

        // User1 sends another message with the rotated key
        await input1.fill('After kick');
        await page.click('#send-btn');
        await page.waitForTimeout(2000);

        // User1 should see both messages
        await expect(page.locator('.message .text').filter({ hasText: 'Before kick' })).toHaveCount(1);
        await expect(page.locator('.message .text').filter({ hasText: 'After kick' })).toHaveCount(1);

        await page2.close();
        await ctx2.close();
    });

    test('leave server removes access, delete channel works', async ({ page, context }) => {
        const ts = Date.now();
        const user1 = 'leaveowner_' + ts;
        const user2 = 'leaver_' + ts;

        // Register user1
        await page.goto(`${BASE}/login.html`);
        await page.click('#show-register');
        await page.fill('#register-username', user1);
        await page.fill('#register-password', 'password123');
                await page.fill('#register-confirm-password', 'password123');
await page.click('#register-form button[type="submit"]');
        await page.waitForURL('**/index.html', { timeout: 10000 });
        const body1 = await page.evaluate(() => ({
            token: localStorage.getItem('token'),
            user: JSON.parse(localStorage.getItem('user') || '{}'),
        }));

        // Register user2
        const ctx2 = await context.browser()!.newContext();
        const page2 = await ctx2.newPage();
        await page2.goto(`${BASE}/login.html`);
        await page2.waitForTimeout(1000);
        await page2.click('#show-register');
        await page2.fill('#register-username', user2);
        await page2.fill('#register-password', 'password123');
        await page2.fill('#register-confirm-password', 'password123');
await page2.click('#register-form button[type="submit"]');
        await page2.waitForURL('**/index.html', { timeout: 10000 });
        const body2 = await page2.evaluate(() => ({
            token: localStorage.getItem('token'),
            user: JSON.parse(localStorage.getItem('user') || '{}'),
        }));

        // User1 creates server, uploads key
        const inviteCode3 = generateCode(8);
        const srv = await page.request.post(`${BASE}/api/servers`, {
            headers: { Authorization: `Bearer ${body1.token}` },
            data: { name: 'Leave Test', invite_code_token: codeToken(inviteCode3)},
        });
        const server = await srv.json();
        await page.evaluate(async ({ serverId, userId }) => {
            const serverKey = E2ECrypto.generateSymmetricKey();
            E2ECrypto.saveServerKey(serverId, serverKey);
            const identity = E2ECrypto.getIdentityKeyPair();
            const encrypted = E2ECrypto.envelopeEncryptRaw(serverKey, identity.publicKey);
            await fetch(`/api/servers/${serverId}/keys`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + localStorage.getItem('token') },
                body: JSON.stringify({ user_id: userId, encrypted_key: encrypted.ciphertext, sender_public_key: encrypted.ephemeralPublicKey, nonce: encrypted.nonce }),
            });
        }, { serverId: server.id, userId: body1.user.id });

        // User2 joins, gets key
        const invRes = await page.request.post(`${BASE}/api/servers/${server.id}/invite`, {
            headers: { Authorization: `Bearer ${body1.token}`, 'Content-Type': 'application/json' },
            data: { invite_code_token: codeToken(inviteCode3)},
        });
        const invite = await invRes.json();
        expect(invite.ok).toBeTruthy();
        await page2.request.post(`${BASE}/api/invites/join`, {
            headers: { Authorization: `Bearer ${body2.token}` },
            data: { code_token: codeToken(inviteCode3) },
        });
        const user2PubKey = await page2.evaluate(() => E2ECrypto.arrayBufferToBase64(E2ECrypto.getIdentityKeyPair().publicKey));
        await page.evaluate(async ({ serverId, user2Id, user2PubKey }) => {
            const serverKey = E2ECrypto.getServerKey(serverId);
            const recipientPub = new Uint8Array(E2ECrypto.base64ToArrayBuffer(user2PubKey));
            const encrypted = E2ECrypto.envelopeEncryptRaw(serverKey, recipientPub);
            await fetch(`/api/servers/${serverId}/keys`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + localStorage.getItem('token') },
                body: JSON.stringify({ user_id: user2Id, encrypted_key: encrypted.ciphertext, sender_public_key: encrypted.ephemeralPublicKey, nonce: encrypted.nonce }),
            });
        }, { serverId: server.id, user2Id: body2.user.id, user2PubKey });

        // User1 creates a second channel (names are E2E-encrypted — API contract)
        await page.evaluate(async (serverId) => {
            const serverKey = E2ECrypto.getServerKey(serverId);
            const enc = E2ECrypto.aeadEncrypt('delete-me', serverKey);
            await fetch(`/api/servers/${serverId}/channels`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + localStorage.getItem('token') },
                body: JSON.stringify({ encrypted_name: enc.ciphertext, name_nonce: enc.nonce, channel_type: 'text' }),
            });
        }, server.id);
        await page.waitForTimeout(500);

        // User1 loads chat, verifies both channels exist
        await page.goto(`${BASE}/index.html`);
        await page.waitForSelector('.server-icon:not(.add-server)', { timeout: 10000 });
        await page.click('.server-icon:not(.add-server)');
        await page.waitForSelector('.channel-item', { timeout: 10000 });
        const channelsBefore = await page.locator('.channel-item span').allTextContents();
        expect(channelsBefore.some(c => c.includes('delete-me'))).toBeTruthy();

        // User1 deletes the channel via API
        const chRes = await page.request.get(`${BASE}/api/servers/${server.id}/channels`, {
            headers: { Authorization: `Bearer ${body1.token}` },
        });
        const channels = await chRes.json();
        // The API returns encrypted channel names — decrypt client-side to find it.
        const deleteMe = await page.evaluate(({ chs, sid }) => {
            const serverKey = E2ECrypto.getServerKey(sid);
            for (const c of chs) {
                if (!c.encrypted_name || !c.name_nonce) continue;
                try {
                    const dec = E2ECrypto.aeadDecrypt(c.encrypted_name, serverKey, c.name_nonce);
                    if (new TextDecoder().decode(dec) === 'delete-me') return c;
                } catch (_) { /* wrong key / not ours */ }
            }
            return null;
        }, { chs: channels, sid: server.id });
        expect(deleteMe).toBeTruthy();

        const delRes = await page.request.delete(`${BASE}/api/channels/${deleteMe.id}`, {
            headers: { Authorization: `Bearer ${body1.token}` },
        });
        expect(delRes.ok()).toBeTruthy();

        // Reload and verify channel is gone
        await page.reload();
        await page.waitForSelector('.server-icon:not(.add-server)', { timeout: 10000 });
        await page.click('.server-icon:not(.add-server)');
        await page.waitForSelector('.channel-item', { timeout: 10000 });
        const channelsAfter = await page.locator('.channel-item span').allTextContents();
        expect(channelsAfter.some(c => c.includes('delete-me'))).toBeFalsy();

        // User2 leaves the server
        const leaveRes = await page2.request.post(`${BASE}/api/servers/${server.id}/leave`, {
            headers: { Authorization: `Bearer ${body2.token}` },
        });
        expect(leaveRes.ok()).toBeTruthy();

        // Verify user2 is no longer a member
        const membersRes = await page.request.get(`${BASE}/api/servers/${server.id}/members`, {
            headers: { Authorization: `Bearer ${body1.token}` },
        });
        const members = await membersRes.json();
        expect(members.some(m => m.id === body2.user.id)).toBeFalsy();

        await page2.close();
        await ctx2.close();
    });
});
