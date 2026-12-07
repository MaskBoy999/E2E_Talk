// Captions are a view of a call. When the call ends the overlay must go with
// it — the old code left the last lines on screen after leaving — while the
// setting stays on so the next call's audio taps resume captions by themselves.
import { test, expect, type Page } from '@playwright/test';

const BASE = process.env.E2E_TEST_BASE_URL || 'https://localhost:3443';

async function register(page: Page) {
    const username = `capend_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    await page.goto(`${BASE}/login.html`);
    await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
    await page.goto(`${BASE}/login.html`);
    await page.waitForSelector('#show-register', { timeout: 20000 });
    await page.click('#show-register');
    await page.waitForSelector('#register-form', { state: 'visible' });
    await page.fill('#register-username', username);
    await page.fill('#register-password', 'testpass1234');
    await page.fill('#register-confirm-password', 'testpass1234');
    await page.click('#register-form button[type="submit"]');
    await page.waitForURL('**/index.html', { timeout: 60000 });
    await page.waitForSelector('#current-user', { timeout: 20000 });
}

test.describe('captions end with the call', () => {
    test('hide() clears the overlay and lines but leaves captions on', async ({ page }) => {
        await register(page);
        const on = await page.evaluate(() => {
            const c = (window as any).__captions;
            c.start();
            c._pushLine('Alice', 'the last thing said', true);
            return {
                running: c.isRunning(),
                lines: c.lines().length,
                open: document.getElementById('captions-panel')!.classList.contains('captions-open'),
            };
        });
        expect(on.running).toBe(true);
        expect(on.lines).toBe(1);
        expect(on.open).toBe(true);

        const after = await page.evaluate(() => {
            const c = (window as any).__captions;
            c.hide();
            return {
                running: c.isRunning(),
                lines: c.lines().length,
                open: document.getElementById('captions-panel')!.classList.contains('captions-open'),
                speakers: c.speakers().length,
            };
        });
        expect(after.lines).toBe(0);
        expect(after.open).toBe(false);
        expect(after.speakers).toBe(0);
        // Still running: the next call's attach() brings them back without a
        // second toggle.
        expect(after.running).toBe(true);
    });
});
