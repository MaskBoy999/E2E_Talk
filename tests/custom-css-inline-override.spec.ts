import { test, expect, type Page } from '@playwright/test';

const BASE = 'https://localhost:3443';

async function registerAndLogin(page: Page) {
    const ts = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const username = 'css_' + ts;
    await page.goto(`${BASE}/login.html`);
    await page.evaluate(() => { localStorage.clear(); });
    await page.goto(`${BASE}/login.html`);
    await page.waitForSelector('#show-register', { timeout: 15000 });
    await page.click('#show-register');
    await page.fill('#register-username', username);
    await page.fill('#register-password', 'test1234');
    await page.fill('#register-confirm-password', 'test1234');
    await page.click('#register-form button[type="submit"]');
    await page.waitForURL('**/index.html**', { timeout: 30000 });
    await page.waitForFunction(() => {
        const el = document.getElementById('loading-overlay');
        return !el || el.style.display === 'none' || el.style.opacity === '0' || !el.offsetParent;
    }, { timeout: 15000 }).catch(() => {});
    await page.evaluate(() => { var el = document.getElementById('loading-overlay'); if (el) el.remove(); });
    return username;
}

async function openCssTab(page: Page) {
    await page.evaluate(() => {
        document.querySelectorAll('.modal').forEach((m) => {
            const el = m as HTMLElement;
            if (m.id !== 'settings-modal' && m.id !== 'css-pw-modal') el.style.display = 'none';
        });
    });
    await page.click('#settings-btn');
    await page.waitForSelector('#settings-modal', { state: 'visible', timeout: 5000 });
    await page.click('.settings-tab[data-tab="custom-css-settings"]');
    await page.waitForSelector('#custom-css-editor-container [data-css-slot]', { timeout: 15000 });
}

async function selectSlot(page: Page, slot: number) {
    await page.click(`[data-css-slot="${slot}"]`);
    await page.waitForFunction((s) => {
        const el = document.querySelector(`[data-css-slot="${s}"]`) as HTMLElement | null;
        return !!el && el.style.borderColor !== '#333';
    }, slot, { timeout: 15000 });
    await page.waitForSelector(slot > 0 ? '#css-edit-slot, #css-save-slot' : '#css-refresh', { timeout: 10000 });
}

async function startEditing(page: Page) {
    await page.click('#css-edit-slot');
    await page.waitForSelector('#css-save-slot', { timeout: 10000 });
}

async function saveActiveSlot(page: Page, css: string) {
    await startEditing(page);
    await page.fill('#custom-css-textarea', css);
    await page.click('#css-save-slot');
    await page.waitForSelector('#css-edit-slot', { timeout: 15000 });
}

test('custom CSS overrides inline styles without user !important', async ({ page }) => {
    test.setTimeout(120000);
    await registerAndLogin(page);

    await page.evaluate(() => {
        const el = document.createElement('div');
        el.className = 'tmp-inline-override-target';
        el.style.color = 'rgb(255, 0, 0)';
        el.style.backgroundColor = 'rgb(0, 0, 255)';
        el.style.fontSize = '10px';
        el.style.borderRadius = '0px';
        el.textContent = 'override me';
        document.body.appendChild(el);
    });

    await openCssTab(page);
    await selectSlot(page, 1);
    await saveActiveSlot(page, [
        '.tmp-inline-override-target {',
        '  color: rgb(1, 2, 3);',
        '  background-color: rgb(4, 5, 6);',
        '  font-size: 20px;',
        '  border-radius: 9px;',
        '}',
    ].join('\n'));

    await expect.poll(async () => page.locator('.tmp-inline-override-target').evaluate((el) => getComputedStyle(el).color), { timeout: 10000 }).toBe('rgb(1, 2, 3)');
    await expect.poll(async () => page.locator('.tmp-inline-override-target').evaluate((el) => getComputedStyle(el).backgroundColor), { timeout: 10000 }).toBe('rgb(4, 5, 6)');
    await expect.poll(async () => page.locator('.tmp-inline-override-target').evaluate((el) => getComputedStyle(el).fontSize), { timeout: 10000 }).toBe('20px');
    await expect.poll(async () => page.locator('.tmp-inline-override-target').evaluate((el) => getComputedStyle(el).borderRadius), { timeout: 10000 }).toBe('9px');
});

