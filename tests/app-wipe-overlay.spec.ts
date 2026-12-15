import { test, expect } from '@playwright/test';

/**
 * The app-only "Clear all app data" control.
 *
 * The shell owns the 60-second offline rule (src-tauri/src/lib.rs,
 * watch_host_reachability): after the saved server has been unreachable for
 * one minute, it navigates the main window to the bundled `offline.html`. That
 * page draws the button from the start and has no timer of its own. Outside the
 * shell (`window.__TAURI__` absent) the button does not exist, so the website
 * never shows it.
 *
 * Pressing "Erase everything" asks the box-shell plugin to wipe the WebView's
 * browsing data, then asks the shell to forget the saved connection and put
 * the setup screen back.
 *
 * The app's own pages (login, chat, setup) draw no button at all any more.
 */

const BASE = process.env.E2E_TEST_BASE_URL || 'https://localhost:3443';

const SHELL_STUB = () => {
    (window as any).__calls = [];
    (window as any).__TAURI__ = {
        core: {
            invoke: async (cmd: string) => {
                (window as any).__calls.push(cmd);
                if (cmd === 'get_config') return { server_url: 'https://127.0.0.1:1' };
                return null;
            },
        },
        event: { emit: async () => {} },
    };
};

const NO_SHELL = () => {
    delete (window as any).__TAURI__;
};

test.describe('the clear-all-data control is app-only and shell-driven', () => {
    test('in a plain browser the offline page shows no wipe button', async ({ page }) => {
        await page.addInitScript(NO_SHELL);
        await page.goto(`${BASE}/offline.html`);
        await expect(page.locator('#app-wipe-button')).toHaveCount(0);
        await expect(page.locator('#browser-note')).toBeVisible();

        for (const path of ['/login.html', '/box-setup.html']) {
            await page.goto(`${BASE}${path}`);
            await expect(page.locator('#app-wipe-button')).toHaveCount(0);
        }
    });

    test('app pages draw no wipe button, even when the navigator is offline', async ({ page }) => {
        await page.addInitScript(() => {
            const stub = () => {
                (window as any).__TAURI__ = {
                    core: { invoke: async () => ({ server_url: 'https://127.0.0.1:1' }) },
                    event: { emit: async () => {} },
                };
                Object.defineProperty(navigator, 'onLine', { get: () => false, configurable: true });
            };
            stub();
        });

        await page.goto(`${BASE}/login.html`);
        await page.waitForSelector('#show-register', { timeout: 20000 });
        await expect(page.locator('#app-wipe-button')).toHaveCount(0);
        // No page-side timer may add one later either.
        await page.waitForTimeout(1000);
        await expect(page.locator('#app-wipe-button')).toHaveCount(0);

        await page.goto(`${BASE}/box-setup.html`);
        await page.waitForTimeout(1000);
        await expect(page.locator('#app-wipe-button')).toHaveCount(0);
    });

    test('the offline page draws the button at once and erases through the shell', async ({ page }) => {
        await page.addInitScript(SHELL_STUB);
        await page.goto(`${BASE}/offline.html`);

        // No timer: the shell already waited the 60 seconds before navigating here.
        await expect(page.locator('#app-wipe-button')).toBeVisible({ timeout: 5000 });
        await expect(page.locator('#offline-address')).toHaveText('https://127.0.0.1:1');

        await page.click('#app-wipe-button');
        await expect(page.locator('#app-wipe-panel')).toBeVisible();

        // Two presses: the first only arms.
        await page.click('#app-wipe-erase');
        await expect(page.locator('#app-wipe-erase')).toContainText('Really erase everything?');
        expect(await page.evaluate(() => (window as any).__calls)).not.toContain('reset_connection');

        await page.click('#app-wipe-erase');

        await expect.poll(() => page.evaluate(() => (window as any).__calls)).toContain('reset_connection');
        const calls: string[] = await page.evaluate(() => (window as any).__calls);
        const wipeAt = calls.indexOf('plugin:box-shell|wipeAllBrowsingData');
        const resetAt = calls.indexOf('reset_connection');
        expect(wipeAt, 'the WebView storage wipe must run').toBeGreaterThanOrEqual(0);
        expect(resetAt, 'the connection reset must run').toBeGreaterThan(wipeAt);
    });

    test('the shared page wipe still clears local storage', async ({ page }) => {
        await page.addInitScript(NO_SHELL);
        await page.goto(`${BASE}/login.html`);
        await page.waitForSelector('#show-register', { timeout: 20000 });

        const left = await page.evaluate(async () => {
            localStorage.setItem('token', 'x');
            localStorage.setItem('probe_key', 'left-behind');
            localStorage.setItem('session_duration_seconds', '3600');
            sessionStorage.setItem('probe_session', '1');
            await (window as any).__appWipe.wipe();
            return {
                token: localStorage.getItem('token'),
                probe: localStorage.getItem('probe_key'),
                kept: localStorage.getItem('session_duration_seconds'),
                session: sessionStorage.getItem('probe_session'),
            };
        });
        expect(left.token).toBeNull();
        expect(left.probe).toBeNull();
        expect(left.session).toBeNull();
        expect(left.kept).toBe('3600');
    });
});
