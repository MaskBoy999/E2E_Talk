import { test, expect, type Page, type BrowserContext } from '@playwright/test';

const BASE = 'https://localhost:3443';

async function register(page: Page): Promise<{ username: string; password: string }> {
    const ts = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const username = `lsdk_${ts}`;
    const password = 'testpass123';
    await page.goto(`${BASE}/login.html`);
    await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
    await page.goto(`${BASE}/login.html`);
    await page.waitForSelector('#show-register', { timeout: 10000 });
    await page.click('#show-register');
    await page.waitForSelector('#register-confirm-password', { state: 'visible', timeout: 5000 });
    await page.fill('#register-username', username);
    await page.fill('#register-password', password);
    await page.fill('#register-confirm-password', password);
    await page.click('#register-form button[type="submit"]');
    await page.waitForURL('**/index.html', { timeout: 20000 });
    await page.waitForFunction(() => {
        const ws = (window as any).ws;
        return ws && ws.readyState === 1;
    }, { timeout: 20000 });
    return { username, password };
}

function withoutKeyCopy(state: any) {
    const clone = JSON.parse(JSON.stringify(state));
    for (const origin of clone.origins || []) {
        for (const item of origin.localStorage || []) {
            if (item.name === 'e2e_local_storage_key') item.value = '';
        }
        // An empty value is still a present key; drop the entry outright.
        origin.localStorage = (origin.localStorage || []).filter(
            (i: any) => i.name !== 'e2e_local_storage_key'
        );
    }
    return clone;
}

test.describe('Local storage is sealed by the device key', () => {
    test('sensitive values are ciphertext at rest and the device key is the source', async ({ page }) => {
        await register(page);

        const read = await page.evaluate(() => {
            const raw = (window as any)._secGetRaw;
            const status = (window as any)._secVaultStatus ? (window as any)._secVaultStatus() : null;
            return {
                tokenRaw: raw ? raw('token') : null,
                userRaw: raw ? raw('user') : null,
                hmacRaw: raw ? raw('e2e_hmac_key') : null,
                deviceKey: localStorage.getItem('e2e_device_key'),
                keyCopy: raw ? raw('e2e_local_storage_key') : null,
                asksPassword: status ? status.asksPassword : null,
                tokenPlain: localStorage.getItem('token'),
                userPlain: localStorage.getItem('user'),
            };
        });

        // Ciphertext, not the session token itself.
        expect(read.tokenRaw).toBeTruthy();
        expect(read.tokenRaw!.startsWith('~')).toBe(true);
        expect(read.tokenPlain).toBeTruthy();
        expect(read.tokenRaw).not.toContain(read.tokenPlain!);
        expect(read.userRaw!.startsWith('~')).toBe(true);
        expect(read.userPlain).toContain('id');
        // The device key is the key source, and it is kept on the device.
        expect(read.deviceKey).toBeTruthy();
        expect(read.keyCopy).toBeTruthy();
        // Nothing is gated behind a password any more.
        expect(read.asksPassword).toBe(false);
    });

    test('a simulated restart (no sessionStorage) stays signed in without the password', async ({ page, context, browser }) => {
        await register(page);
        const state = await context.storageState();
        // A restart loses sessionStorage. It must NOT lose the session: the
        // device key alone has to release the stored key.
        const fresh = await browser.newContext({ storageState: state });
        const p2 = await fresh.newPage();
        await p2.goto(`${BASE}/index.html`);
        await p2.waitForSelector('#app, #messages, .channel-item, #dm-list', { timeout: 20000 });
        expect(p2.url()).toContain('index.html');
        const token = await p2.evaluate(() => localStorage.getItem('token'));
        expect(token).toBeTruthy();
        await fresh.close();
    });

    test('the session survives even when the device-local key copy is missing', async ({ page, context, browser }) => {
        await register(page);
        const state = withoutKeyCopy(await context.storageState());
        const fresh = await browser.newContext({ storageState: state });
        const p2 = await fresh.newPage();
        await p2.goto(`${BASE}/index.html`);
        // The key is re-derived from e2e_device_key, so the token decrypts and
        // the app boots instead of falling back to the login page.
        await p2.waitForSelector('#app, #messages, .channel-item, #dm-list', { timeout: 20000 });
        expect(p2.url()).toContain('index.html');
        const token = await p2.evaluate(() => localStorage.getItem('token'));
        expect(token).toBeTruthy();
        // ...and it re-creates the copy for the next cold start.
        const copy = await p2.evaluate(() => {
            const raw = (window as any)._secGetRaw;
            return raw ? raw('e2e_local_storage_key') : null;
        });
        expect(copy).toBeTruthy();
        await fresh.close();
    });

    test('a plain browser profile with no device key still boots', async ({ browser }) => {
        const fresh = await browser.newContext();
        const p = await fresh.newPage();
        await p.goto(`${BASE}/login.html`);
        await p.waitForSelector('#login-form', { timeout: 10000 });
        // No lock screen, no crash: a fresh device is simply signed out.
        expect(await p.locator('#vault-lock-screen').count()).toBe(0);
        await fresh.close();
    });
});
