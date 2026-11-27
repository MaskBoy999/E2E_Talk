import { test, expect } from '@playwright/test';
import { codeToken } from './code-helpers';

const BASE = 'https://localhost:3443';

/**
 * Take the wheel, end to end, through the real app.
 *
 * Two real accounts, a real friendship, a real DM call, a real screen share
 * (the picker is stubbed to a canvas stream — headless Chromium has no display
 * to capture). Then:
 *
 *   1. the bar only exists for the tab that actually owns the share,
 *   2. the owner arms the wheel with an explicit opt-in switch (arming is not
 *      implied by sharing),
 *   3. the friend requests, the owner grants,
 *   4. the friend's pointer is mirrored on the owner's window and a forwarded
 *      click lands on the element under the point — not merely at the same
 *      coordinates,
 *   5. typing lands in the field the forwarded click focused,
 *   6. ending clears both sides, the mirror and the input surface.
 *
 * Everything below the picker is the production path: the `take-wheel` data
 * channel on the peer connection the call already has, and the DOM events the
 * owner actually receives. No server route is involved in any of it.
 */

async function mockMedia(page: any) {
    await page.addInitScript(() => {
        const origGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        (navigator.mediaDevices as any).getUserMedia = async (constraints: any) => {
            if (constraints && constraints.video) {
                const canvas = document.createElement('canvas');
                canvas.width = 320; canvas.height = 240;
                const ctx = canvas.getContext('2d')!;
                ctx.fillStyle = '#123456';
                ctx.fillRect(0, 0, 320, 240);
                return (canvas as any).captureStream(15);
            }
            return origGUM(constraints);
        };
        (navigator.mediaDevices as any).getDisplayMedia = async () => {
            const canvas = document.createElement('canvas');
            canvas.width = 640; canvas.height = 360;
            const ctx = canvas.getContext('2d')!;
            let i = 0;
            setInterval(() => {
                ctx.fillStyle = `rgb(${(i * 20) % 255},120,80)`;
                ctx.fillRect(0, 0, 640, 360);
                i++;
            }, 100);
            return (canvas as any).captureStream(15);
        };
    });
}

async function registerUser(page: any, username: string) {
    await page.goto(`${BASE}/login.html`);
    await page.waitForTimeout(500);
    await page.click('#show-register');
    await page.fill('#register-username', username);
    await page.fill('#register-password', 'password123');
    await page.fill('#register-confirm-password', 'password123');
    await page.click('#register-form button[type="submit"]');
    await page.waitForURL('**/index.html', { timeout: 30000 });
    await page.waitForSelector('#settings-btn', { state: 'visible', timeout: 15000 });
    return await page.evaluate(() => ({
        token: localStorage.getItem('token') as string,
        user: JSON.parse(localStorage.getItem('user') || '{}'),
    }));
}

async function waitForWs(page: any) {
    await page.evaluate(() => new Promise<void>((resolve) => {
        let tries = 0;
        const check = () => {
            tries++;
            if (typeof (window as any).ws !== 'undefined' && (window as any).ws
                && (window as any).ws.readyState === WebSocket.OPEN) resolve();
            else if (tries >= 100) resolve();
            else setTimeout(check, 200);
        };
        setTimeout(check, 400);
    }));
}

async function becomeFriends(page1: any, page2: any, t1: string, t2: string) {
    const fc2 = await page2.evaluate(() => localStorage.getItem('e2e_friend_code'));
    const fr = await page1.request.post(`${BASE}/api/friends/request`, {
        headers: { Authorization: `Bearer ${t1}`, 'Content-Type': 'application/json' },
        data: { friend_code_token: codeToken(fc2) },
    });
    expect(fr.ok(), 'friend request sent').toBeTruthy();
    const incoming = await (await page2.request.get(`${BASE}/api/friends/requests/incoming`, {
        headers: { Authorization: `Bearer ${t2}` },
    })).json();
    const acc = await page2.request.post(`${BASE}/api/friends/requests/accept`, {
        headers: { Authorization: `Bearer ${t2}`, 'Content-Type': 'application/json' },
        data: { request_id: incoming[0].id },
    });
    expect(acc.ok(), 'friend request accepted').toBeTruthy();
}

const W = 1280, H = 800;
// Owner-viewport pixel → normalised coordinate the tile sends.
const nx = (px: number) => px / (W - 1);
const ny = (py: number) => py / (H - 1);

const twState = (page: any) => page.evaluate(
    () => (window as any).VoiceManager._debug.twState());

/** Dispatch a pointer move/click on the driver's screen tile at a point that is
 *  (px,py) on the OWNER's viewport. */
async function driveAt(driver: any, px: number, py: number, kind: 'move' | 'click') {
    await driver.evaluate(({ x, y, kind }: any) => {
        const tile = document.querySelector(
            '.remote-video-tile[data-kind="screen"].tw-driving') as HTMLElement;
        if (!tile) throw new Error('no .tw-driving tile');
        const r = tile.getBoundingClientRect();
        const at = (type: string, buttons: number) => tile.dispatchEvent(new PointerEvent(type, {
            bubbles: true, cancelable: true, composed: true, pointerId: 1, isPrimary: true,
            pointerType: 'mouse', button: 0, buttons,
            clientX: r.left + x * r.width, clientY: r.top + y * r.height,
        }));
        at('pointermove', 0);
        if (kind === 'click') {
            at('pointerdown', 1);
            at('pointerup', 0);
        }
    }, { x: nx(px), y: ny(py), kind });
}

async function typeChar(driver: any, key: string) {
    await driver.evaluate(({ key }: any) => {
        const tile = document.querySelector(
            '.remote-video-tile[data-kind="screen"].tw-driving') as HTMLElement;
        if (!tile) throw new Error('no .tw-driving tile');
        tile.dispatchEvent(new KeyboardEvent('keydown', {
            key, code: key.length === 1 ? 'Key' + key.toUpperCase() : key,
            bubbles: true, cancelable: true,
        }));
    }, { key });
}

test.describe('Take the wheel', () => {
    test('arms only on the sharing tab, mirrors the driver cursor and applies real clicks', async ({ page, context }) => {
        test.setTimeout(240000);
        const ts = Date.now();

        await mockMedia(page);
        const owner = await registerUser(page, 'tw_owner_' + ts);

        const ctx2 = await context.browser()!.newContext({ viewport: { width: W, height: H } });
        const page2 = await ctx2.newPage();
        await mockMedia(page2);
        const driver = await registerUser(page2, 'tw_driver_' + ts);
        await page.setViewportSize({ width: W, height: H });

        await becomeFriends(page, page2, owner.token, driver.token);

        const driverInfo = await (await page.request.get(`${BASE}/api/user/${driver.user.username}`, {
            headers: { Authorization: `Bearer ${owner.token}` },
        })).json();
        const dm = await (await page.request.post(`${BASE}/api/dm/${driverInfo.id}`, {
            headers: { Authorization: `Bearer ${owner.token}` },
        })).json();
        expect(dm.id).toBeTruthy();

        await waitForWs(page);
        await waitForWs(page2);

        // ── DM call ──────────────────────────────────────────────────────
        await page.evaluate(({ dmId, uid, uname }) => {
            (window as any).VoiceManager.startDmCall(dmId, uid, uname);
        }, { dmId: dm.id, uid: driverInfo.id, uname: driver.user.username });

        await page2.waitForSelector('#incoming-call-accept:visible', { timeout: 30000 });
        await page2.click('#incoming-call-accept');
        await page2.waitForTimeout(3000);
        await page.waitForSelector('.dm-call-tile', { timeout: 20000 });

        expect(await page.evaluate(
            () => !!(window as any).VoiceManager.getState().dmCallPartner), 'owner has a DM partner').toBe(true);

        // ── no share yet: the bar must not exist on either side ──────────
        await expect(page.locator('#tw-bar')).toHaveCount(0);
        await expect(page2.locator('#tw-bar')).toHaveCount(0);

        // ── screen share starts ──────────────────────────────────────────
        await page.evaluate(() => (window as any).VoiceManager.toggleScreen());
        await expect.poll(() => page.evaluate(
            () => (window as any).VoiceManager.getState().screenOn), { timeout: 20000 }).toBe(true);

        // The driver must SEE the share before being offered control of it.
        await expect.poll(() => page2.evaluate(() => {
            const st: any = (window as any).VoiceManager.getState();
            return Object.keys(st.members).some((u) => !!(st.members[u] && st.members[u].screen));
        }), { timeout: 25000 }).toBe(true);

        // ── the bar belongs to the tab that owns the share ───────────────
        // Owner: a switch, not a request button.
        await page.waitForSelector('#tw-bar #tw-toggle', { timeout: 15000 });
        await expect(page.locator('#tw-bar #tw-request')).toHaveCount(0);
        await expect(page.locator('#tw-toggle')).not.toBeChecked();

        // Driver: a request button, never a switch (they do not own the share).
        await page2.waitForSelector('#tw-bar #tw-request', { timeout: 20000 });
        await expect(page2.locator('#tw-bar #tw-toggle')).toHaveCount(0);

        // ── arming is an explicit owner action ───────────────────────────
        expect((await twState(page)).enabled, 'sharing alone does not arm').toBe(false);
        await page.click('#tw-toggle');
        await expect.poll(async () => (await twState(page)).enabled, { timeout: 15000 }).toBe(true);

        // ── request → accept ─────────────────────────────────────────────
        // The control channel must already be open, or the request has nowhere
        // to go (the page refuses rather than queueing a stale request).
        await expect.poll(async () => (await twState(page2)).channels, { timeout: 20000 })
            .toContain('open');
        await page2.click('#tw-request');
        // Driver waits, owner is asked.
        await expect.poll(async () => (await twState(page2)).session?.status, { timeout: 20000 })
            .toBe('pending');
        await page.waitForSelector('#tw-accept', { timeout: 20000 });
        await page.click('#tw-accept');

        await expect.poll(async () => {
            const s = await twState(page);
            return s.session ? s.session.role + ':' + s.session.status : 'none';
        }, { timeout: 20000 }).toBe('owner:active');
        await expect.poll(async () => {
            const s = await twState(page2);
            return s.session ? s.session.role + ':' + s.session.status : 'none';
        }, { timeout: 20000 }).toBe('requester:active');

        // The control channel has to be open before any input can flow.
        await expect.poll(async () => (await twState(page2)).channels, { timeout: 20000 })
            .toContain('open');

        // The driver's own tile becomes the input surface.
        await expect.poll(() => page2.locator(
            '.remote-video-tile[data-kind="screen"].tw-driving').count(), { timeout: 15000 }).toBe(1);

        // ── the owner's window: probes + an untrusted-event recorder ─────
        await page.evaluate(() => {
            const probe = document.createElement('input');
            probe.id = 'tw-probe';
            probe.style.cssText = 'position:fixed;left:0;top:0;width:400px;height:80px;z-index:2147483647;';
            document.body.appendChild(probe);

            const target = document.createElement('button');
            target.id = 'tw-target';
            target.textContent = 'remote target';
            target.style.cssText = 'position:fixed;left:600px;top:400px;width:200px;height:60px;z-index:2147483647;';
            (window as any).__twTargetClicks = 0;
            target.addEventListener('click', () => { (window as any).__twTargetClicks++; });
            document.body.appendChild(target);

            (window as any).__twSeen = { keys: [] };
            document.addEventListener('keydown', (e: any) => {
                if (!e.isTrusted) (window as any).__twSeen.keys.push(e.key);
            }, true);
        });

        // ── remote cursor ────────────────────────────────────────────────
        await driveAt(page2, W / 2, H / 2, 'move');
        await expect.poll(() => page.locator('#tw-cursor').count(), { timeout: 15000 }).toBe(1);
        const cursorAt = await page.evaluate(() => {
            const c = document.getElementById('tw-cursor')!;
            return { x: Number(c.dataset.x), y: Number(c.dataset.y) };
        });
        expect(Math.abs(cursorAt.x - W / 2), 'mirror x follows the driver').toBeLessThanOrEqual(2);
        expect(Math.abs(cursorAt.y - H / 2), 'mirror y follows the driver').toBeLessThanOrEqual(2);

        // It moves again rather than staying at the first point.
        await driveAt(page2, 200, 120, 'move');
        await expect.poll(() => page.evaluate(
            () => Number(document.getElementById('tw-cursor')!.dataset.x)), { timeout: 15000 }).toBe(200);

        // ── a forwarded click lands on the element, not just the point ───
        await driveAt(page2, 700, 430, 'click');
        await expect.poll(() => page.evaluate(
            () => (window as any).__twTargetClicks), { timeout: 15000 }).toBe(1);
        expect(await page.evaluate(() => document.activeElement?.id), 'the click focused its target')
            .toBe('tw-target');
        // The mirror sits on the press point.
        expect(await page.evaluate(() => Number(document.getElementById('tw-cursor')!.dataset.x)))
            .toBe(700);

        // ── click focuses a field; typing lands in that field ────────────
        await driveAt(page2, 100, 40, 'click');
        await expect.poll(() => page.evaluate(
            () => document.activeElement?.id), { timeout: 15000 }).toBe('tw-probe');

        await typeChar(page2, 'h');
        await typeChar(page2, 'i');
        await expect.poll(() => page.evaluate(
            () => (document.getElementById('tw-probe') as HTMLInputElement).value), { timeout: 15000 })
            .toBe('hi');

        // Non-printing keys arrive as real KeyboardEvents.
        await page2.evaluate(() => {
            document.querySelector('.remote-video-tile[data-kind="screen"].tw-driving')!.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'ArrowLeft', code: 'ArrowLeft', bubbles: true, cancelable: true }));
        });
        await expect.poll(() => page.evaluate(
            () => (window as any).__twSeen.keys), { timeout: 15000 }).toContain('ArrowLeft');

        // ── one driver at a time ─────────────────────────────────────────
        // While the wheel is held, the driver is offered no second request.
        await expect(page2.locator('#tw-request')).toHaveCount(0);
        expect((await twState(page2)).driving).toBe(true);

        // ── end ──────────────────────────────────────────────────────────
        await page2.click('#tw-end');
        // The driver dropping the wheel ends the session but not the owner's
        // decision: the switch stays armed until the OWNER disarms or the share
        // ends, so the owner can hand it over again without re-arming.
        await expect.poll(async () => {
            const s = await twState(page);
            return { session: s.session, enabled: s.enabled, driving: s.driving };
        }, { timeout: 15000 }).toEqual({ session: null, enabled: true, driving: false });
        await expect(page.locator('#tw-toggle')).toBeChecked();
        await expect.poll(async () => {
            const s = await twState(page2);
            return { session: s.session, enabled: s.enabled, driving: s.driving };
        }, { timeout: 15000 }).toEqual({ session: null, enabled: false, driving: false });

        await expect(page.locator('#tw-cursor')).toHaveCount(0);
        await expect.poll(() => page2.locator('.tw-driving').count(), { timeout: 15000 }).toBe(0);

        // ── the share ends: no bar anywhere ──────────────────────────────
        await page.evaluate(() => (window as any).VoiceManager.toggleScreen());
        await expect.poll(() => page.evaluate(
            () => (window as any).VoiceManager.getState().screenOn), { timeout: 20000 }).toBe(false);
        await expect(page.locator('#tw-bar')).toHaveCount(0);
        await expect.poll(() => page2.locator('#tw-bar').count(), { timeout: 20000 }).toBe(0);
    });
});