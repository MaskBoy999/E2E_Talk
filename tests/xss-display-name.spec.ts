// XSS regression: hostile DISPLAY NAME and display-name COLOR rendered through
// the real mention picker, which is the render path the audit found unescaped.
//
// Display names and colors are user-chosen profile data that arrives decrypted
// on every member's client, so they are attacker-controlled from the viewer's
// point of view. Two distinct escapes are needed and both are asserted here:
//   * the name itself must render as TEXT (no element, no handler),
//   * the color lands inside a quoted style attribute, so a value that closes
//     the quote and adds `onmouseover=` must be dropped entirely.
import { test, expect } from '@playwright/test';

const BASE = 'https://localhost:3443';

const HOSTILE_NAME = '<img src=x onerror="window.__xss=1">';
// Closes the style attribute and attaches an event handler.
const HOSTILE_COLOR = 'red" onmouseover="window.__xss=1';

async function register(page: any) {
    const uname = 'xss_' + Date.now() + Math.floor(Math.random() * 1000);
    await page.goto(BASE + '/login.html');
    await page.waitForSelector('#show-register', { timeout: 20000 });
    await page.click('#show-register');
    await page.waitForSelector('#register-form', { state: 'visible' });
    await page.fill('#register-username', uname);
    await page.fill('#register-password', 'password123');
    await page.fill('#register-confirm-password', 'password123');
    await page.click('#register-form button[type="submit"]');
    await page.waitForURL('**/index.html', { timeout: 30000 });
    return uname;
}

test.describe('E1 — hostile display name in the mention picker', () => {
    test('renders as text, drops the injected handler, and rejects a bad color', async ({ page }) => {
        await register(page);
        await page.waitForSelector('#message-input', { state: 'attached', timeout: 20000 });

        // Feed the picker a member whose decrypted profile is hostile. These are
        // the same globals updateDropdown() reads (server member list + the
        // display-name cache that holds decrypted profile fields).
        const injected = await page.evaluate(({ name, color }) => {
            const g: any = window;
            const evil = { id: 'evil-member-id', username: 'eviluser', display_name: name };
            try {
                // eslint-disable-next-line no-eval
                (0, eval)("viewMode = 'servers'");
                // eslint-disable-next-line no-eval
                (0, eval)('currentServerMemberList = ' + JSON.stringify([evil]));
                // eslint-disable-next-line no-eval
                (0, eval)('userDisplayNameCache = userDisplayNameCache || {}');
                (0, eval)(
                    'userDisplayNameCache["evil-member-id"] = ' + JSON.stringify({
                        display_name: name,
                        username_color: color,
                        username_border_color: color,
                        profile_picture_file_id: null,
                    })
                );
            } catch (e) {
                return { ok: false, error: String(e) };
            }
            const input = document.getElementById('message-input') as HTMLTextAreaElement;
            // A fresh login has no channel selected, so the composer is disabled;
            // the mention listener is bound regardless and is what we exercise.
            input.disabled = false;
            input.value = '@evil';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            return { ok: true, error: '' };
        }, { name: HOSTILE_NAME, color: HOSTILE_COLOR });

        expect(injected.ok, `state injection failed: ${injected.error}`).toBe(true);

        const dropdown = page.locator('.mention-dropdown');
        await expect(dropdown).toBeVisible({ timeout: 5000 });
        const item = dropdown.locator('.mention-item').first();
        await expect(item).toBeVisible();

        const result = await page.evaluate(() => {
            const dd = document.querySelector('.mention-dropdown') as HTMLElement;
            const nameEl = dd.querySelector('.mention-item-name') as HTMLElement | null;
            const wrap = dd.querySelector('.mention-item') as HTMLElement | null;
            const styleAttr = nameEl ? nameEl.getAttribute('style') || '' : '';
            const gloss = (window as any).getDisplayNameTextShadow
                ? (window as any).getDisplayNameTextShadow('red" onmouseover="x', null)
                : 'n/a';
            return {
                xssRan: (window as any).__xss === 1,
                injectedElement: !!dd.querySelector('img[onerror]'),
                // Look for real handler ATTRIBUTES on elements. The hostile name
                // is now text, so its literal `onerror=` characters must not count.
                handlerAttrs: Array.from(dd.querySelectorAll('*')).reduce((n, el) => {
                    return n + Array.from(el.attributes).filter((a) => /^on/i.test(a.name)).length;
                }, 0),
                nameText: nameEl ? nameEl.textContent || '' : '',
                styleAttr,
                shadowSanitized: gloss === '' || gloss === 'n/a',
            };
        });

        // Nothing executed and nothing was parsed as markup.
        expect(result.xssRan).toBe(false);
        expect(result.injectedElement).toBe(false);
        expect(result.handlerAttrs).toBe(0);
        // The hostile name survives verbatim as text.
        expect(result.nameText).toBe(HOSTILE_NAME);
        // The hostile color was dropped, so no handler can hide in the style.
        expect(result.styleAttr).not.toContain('onmouseover');
        expect(result.styleAttr === '' || /color:\s*(#[0-9a-fA-F]{3,8}|rgba?\()/.test(result.styleAttr)).toBe(true);
        // And the shadow helper refuses a non-color outright.
        expect(result.shadowSanitized).toBe(true);
    });

    test('a legitimate hex color still renders', async ({ page }) => {
        await register(page);
        await page.waitForSelector('#message-input', { state: 'attached', timeout: 20000 });

        await page.evaluate(({ name }) => {
            const evil = { id: 'good-member-id', username: 'gooduser', display_name: name };
            (0, eval)("viewMode = 'servers'");
            (0, eval)('currentServerMemberList = ' + JSON.stringify([evil]));
            (0, eval)('userDisplayNameCache = userDisplayNameCache || {}');
            (0, eval)(
                'userDisplayNameCache["good-member-id"] = ' + JSON.stringify({
                    display_name: name,
                    username_color: '#4fc3f7',
                    username_border_color: '#123456',
                    profile_picture_file_id: null,
                })
            );
            const input = document.getElementById('message-input') as HTMLTextAreaElement;
            input.disabled = false;
            input.value = '@good';
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }, { name: 'Good Name' });

        const dropdown = page.locator('.mention-dropdown');
        await expect(dropdown).toBeVisible({ timeout: 5000 });
        const style = await dropdown.locator('.mention-item-name').first().getAttribute('style');
        expect(style || '').toContain('#4fc3f7');
    });
});
