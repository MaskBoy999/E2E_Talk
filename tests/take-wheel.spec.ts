import { test, expect, devices } from '@playwright/test';
import { codeToken } from './code-helpers';

const BASE = 'https://localhost:3443';

/**
 * Take the wheel, end to end, through the real app — and through the native
 * half the app installs.
 *
 * The point of this spec is that the wheel now drives the **machine**, not the
 * page: an accepted session calls the `desktop-control` plugin's `arm`, and the
 * driver's pointer/key events arrive there as `inject` batches. A headless
 * browser cannot move a real pointer, so the native bridge is the one thing
 * stubbed (`window.__TAURI__.core.invoke`) — everything above it is production
 * code: the data channel, the hand-over protocol, the owner gate, the batching
 * and the coordinate contract.
 *
 * Covered:
 *
 *   1. a browser-only owner is told hand-over needs the app (and cannot arm),
 *   2. a desktop owner arms natively, a browser driver gets real inject batches
 *      (moves, press/release, wheel, typed text, named keys),
 *   3. a phone-shaped owner driven from a desktop,
 *   4. a desktop owner driven from a phone-shaped client,
 *   5. Stop by the driver disarms the machine.
 *
 * The pointer is never moved on the machine running the tests.
 */

async function mockMedia(page: any, surface?: 'monitor' | 'window' | 'browser') {
    await page.addInitScript(({ surface }: any) => {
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
            const stream: any = (canvas as any).captureStream(15);
            // What the browser's own picker answered. Chrome reports the surface
            // it captured; a native Android capture reports nothing at all.
            if (surface) {
                const track = stream.getVideoTracks()[0];
                track.getSettings = () => ({ width: 640, height: 360, displaySurface: surface });
            }
            return stream;
        };
    }, { surface });
}

/**
 * Stand in for the shell: `desktop-control` is the only command family this
 * spec answers, and every call is recorded so the test can read exactly what
 * would have been injected.
 */
async function mockDesktopControl(
    page: any,
    display: any = { id: 'main', x: 0, y: 0, width: 1280, height: 800 },
    captureSources?: any[],
) {
    const displays = Array.isArray(display) ? display : [display];
    await page.addInitScript(({ displays, captureSources }: any) => {
        const calls: any[] = [];
        (window as any).__twCalls = calls;
        // A 1×1 PNG: the page decodes whatever it is sent and stretches it.
        const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
        const base = async (cmd: string, args: any) => {
            calls.push({ cmd, args });
            if (cmd === 'plugin:desktop-control|displays') return displays;
            if (cmd === 'plugin:desktop-control|arm') {
                const picked = (args && args.display)
                    ? displays.find((d: any) => d.id === args.display) || displays[0]
                    : displays[0];
                return { token: 'tws-test-token', display: picked };
            }
            if (cmd === 'plugin:desktop-control|inject') {
                return { applied: (args.events || []).length, dropped: 0, errors: 0 };
            }
            if (cmd === 'plugin:desktop-control|disarm') return true;
            return null;
        };
        const core: any = { invoke: base };

        // With a source list, the page shares through the app instead of
        // `getDisplayMedia` (a Linux desktop has one but nothing behind it), so
        // it gets a `Channel` and the capture commands too.
        if (captureSources) {
            class Channel {
                onmessage: any = null;
            }
            core.Channel = Channel;
            core.invoke = async (cmd: string, args: any) => {
                if (cmd === 'plugin:desktop-control|sources') {
                    calls.push({ cmd, args });
                    return captureSources;
                }
                if (cmd === 'plugin:desktop-control|startScreenCapture') {
                    calls.push({ cmd, args });
                    const ch = args.onFrame;
                    const windowed = String(args.source || '').indexOf('window-') === 0;
                    setTimeout(() => {
                        ch.onmessage({ type: 'started', surface: windowed ? 'window' : 'monitor', w: 64, h: 36, fps: 10 });
                        ch.onmessage({ type: 'frame', mime: 'image/png', jpeg: PNG, w: 64, h: 36 });
                    }, 50);
                    return null;
                }
                if (cmd === 'plugin:desktop-control|stopScreenCapture') {
                    calls.push({ cmd, args });
                    return true;
                }
                return base(cmd, args);
            };
        }

        (window as any).__TAURI__ = { core };
    }, { displays, captureSources });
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

const twState = (page: any) => page.evaluate(
    () => (window as any).VoiceManager._debug.twState());

/** Every event the owner's app was asked to inject, flattened. */
const injected = (page: any) => page.evaluate(
    () => ((window as any).__twCalls || [])
        .filter((c: any) => c.cmd === 'plugin:desktop-control|inject')
        .flatMap((c: any) => ((c.args && c.args.events) || []) as any[]));

const calls = (page: any, suffix: string) => page.evaluate(
    (s: string) => ((window as any).__twCalls || []).filter((c: any) => c.cmd === 'plugin:desktop-control|' + s),
    suffix);

/**
 * Dispatch a pointer event on the driver's capture tile at a *fraction* of the
 * tile, so the same helper works for a 1280×800 window, a phone and a tablet —
 * the tile sends normalised coordinates, which is the whole point.
 */
async function driveAt(driver: any, fx: number, fy: number, kind: 'move' | 'click' | 'wheel') {
    await driver.evaluate(({ fx, fy, kind }: any) => {
        const tile = document.querySelector(
            '.remote-video-tile[data-kind="screen"].tw-driving') as HTMLVideoElement;
        if (!tile) throw new Error('no .tw-driving tile');
        // Fractions are of the PICTURE, not the box: while the wheel lifts the
        // tile to fullscreen it is letterboxed, and the app maps to the picture.
        const r = tile.getBoundingClientRect();
        const vw = tile.videoWidth || 0;
        const vh = tile.videoHeight || 0;
        let box = { left: r.left, top: r.top, width: r.width, height: r.height };
        if (vw > 0 && vh > 0) {
            const aspect = vw / vh;
            if (aspect > r.width / r.height) {
                const h = r.width / aspect;
                box = { left: r.left, top: r.top + (r.height - h) / 2, width: r.width, height: h };
            } else {
                const w = r.height * aspect;
                box = { left: r.left + (r.width - w) / 2, top: r.top, width: w, height: r.height };
            }
        }
        const x = box.left + fx * box.width;
        const y = box.top + fy * box.height;
        const at = (type: string, buttons: number) => tile.dispatchEvent(new PointerEvent(type, {
            bubbles: true, cancelable: true, composed: true, pointerId: 1, isPrimary: true,
            pointerType: 'mouse', button: 0, buttons,
            clientX: x, clientY: y,
        }));
        if (kind === 'wheel') {
            tile.dispatchEvent(new WheelEvent('wheel', {
                bubbles: true, cancelable: true, deltaX: 0, deltaY: 120, clientX: x, clientY: y,
            }));
            return;
        }
        at('pointermove', 0);
        if (kind === 'click') {
            at('pointerdown', 1);
            at('pointerup', 0);
        }
    }, { fx, fy, kind });
}

async function pressKey(driver: any, key: string, code?: string) {
    await driver.evaluate(({ key, code }: any) => {
        const tile = document.querySelector(
            '.remote-video-tile[data-kind="screen"].tw-driving') as HTMLElement;
        if (!tile) throw new Error('no .tw-driving tile');
        // The physical code is what the owner's machine injects, so the helper
        // always fills it: `KeyH` for `h`, the name itself for a named key.
        const c = code || (key.length === 1 ? 'Key' + key.toUpperCase() : key);
        for (const type of ['keydown', 'keyup']) {
            tile.dispatchEvent(new KeyboardEvent(type, {
                key, code: c, bubbles: true, cancelable: true,
            }));
        }
    }, { key, code });
}

/** The key events the owner's app was asked to inject, as `code↓/↑`. */
const injectedKeys = async (page: any) => ((await injected(page)) as any[])
    .filter((e: any) => e.k === 'key')
    .map((e: any) => e.code + (e.down ? '↓' : '↑'));

/** Two accounts, a friendship, a DM call and (optionally) the owner's share. */
async function openDmCall(ownerPage: any, driverPage: any, tag: string, share: boolean) {
    const ts = Date.now();
    const owner = await registerUser(ownerPage, `tw_o_${tag}_${ts}`);
    const driver = await registerUser(driverPage, `tw_d_${tag}_${ts}`);
    await becomeFriends(ownerPage, driverPage, owner.token, driver.token);

    const driverInfo = await (await ownerPage.request.get(`${BASE}/api/user/${driver.user.username}`, {
        headers: { Authorization: `Bearer ${owner.token}` },
    })).json();
    const dm = await (await ownerPage.request.post(`${BASE}/api/dm/${driverInfo.id}`, {
        headers: { Authorization: `Bearer ${owner.token}` },
    })).json();
    expect(dm.id).toBeTruthy();

    await waitForWs(ownerPage);
    await waitForWs(driverPage);

    await ownerPage.evaluate(({ dmId, uid, uname }: any) => {
        (window as any).VoiceManager.startDmCall(dmId, uid, uname);
    }, { dmId: dm.id, uid: driverInfo.id, uname: driver.user.username });

    await driverPage.waitForSelector('#incoming-call-accept:visible', { timeout: 30000 });
    await driverPage.click('#incoming-call-accept');
    await driverPage.waitForTimeout(3000);
    await ownerPage.waitForSelector('.dm-call-tile', { timeout: 20000 });

    if (share) {
        await ownerPage.evaluate(() => (window as any).VoiceManager.toggleScreen());
        await expect.poll(() => ownerPage.evaluate(
            () => (window as any).VoiceManager.getState().screenOn), { timeout: 20000 }).toBe(true);
        // The driver must SEE the share before being offered control of it.
        await expect.poll(() => driverPage.evaluate(() => {
            const st: any = (window as any).VoiceManager.getState();
            return Object.keys(st.members).some((u) => !!(st.members[u] && st.members[u].screen));
        }), { timeout: 25000 }).toBe(true);
    }
}

/** Owner arms, driver requests, owner grants; returns nothing, asserts the pair. */
async function handOver(ownerPage: any, driverPage: any) {
    await ownerPage.waitForSelector('#tw-bar #tw-toggle', { timeout: 15000 });
    await expect(ownerPage.locator('#tw-toggle')).not.toBeChecked();
    await ownerPage.click('#tw-toggle');
    await expect.poll(async () => (await twState(ownerPage)).enabled, { timeout: 15000 }).toBe(true);
    // The switch records the owner's intent; the native grant is per session and
    // only exists once a request has been accepted (a session needs a driver).
    expect((await twState(ownerPage)).native.armed).toBe(false);

    await driverPage.waitForSelector('#tw-bar #tw-request', { timeout: 20000 });
    await expect.poll(async () => (await twState(driverPage)).channels, { timeout: 20000 })
        .toContain('open');
    await driverPage.click('#tw-request');

    await ownerPage.waitForSelector('#tw-accept', { timeout: 20000 });
    await ownerPage.click('#tw-accept');

    await expect.poll(async () => {
        const s = await twState(ownerPage);
        return s.session ? s.session.role + ':' + s.session.status : 'none';
    }, { timeout: 20000 }).toBe('owner:active');
    await expect.poll(async () => {
        const s = await twState(driverPage);
        return s.session ? s.session.role + ':' + s.session.status : 'none';
    }, { timeout: 20000 }).toBe('requester:active');

    // ... and only now is this machine actually armed: the shell accepted the
    // session and returned the token every injected batch must carry.
    await expect.poll(async () => (await twState(ownerPage)).native.armed,
        { timeout: 15000 }).toBe(true);

    // The driver's tile is now an input surface.
    await expect.poll(() => driverPage.locator(
        '.remote-video-tile[data-kind="screen"].tw-driving').count(), { timeout: 15000 }).toBe(1);
}

test.describe('Take the wheel — real OS control', () => {
    test('a desktop owner is driven by a browser: real inject batches, not DOM events', async ({ browser }) => {
        test.setTimeout(240000);

        const ownerCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const ownerPage = await ownerCtx.newPage();
        await mockMedia(ownerPage);
        await mockDesktopControl(ownerPage);

        const driverCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const driverPage = await driverCtx.newPage();
        await mockMedia(driverPage);

        await openDmCall(ownerPage, driverPage, 'dd', true);

        // ── the bar belongs to the app owner, and only it can hand over ───
        await expect(ownerPage.locator('#tw-bar #tw-request')).toHaveCount(0);
        await expect(driverPage.locator('#tw-bar #tw-toggle')).toHaveCount(0);
        expect((await twState(ownerPage)).enabled, 'sharing alone does not arm').toBe(false);
        // Nothing has been armed natively just because a share started.
        expect(await calls(ownerPage, 'arm')).toHaveLength(0);

        await handOver(ownerPage, driverPage);

        // Arm was a real call, carrying the session and an HMAC — not a user id.
        const armed = await calls(ownerPage, 'arm');
        expect(armed.length).toBe(1);
        expect(armed[0].args.session).toBeTruthy();
        expect(armed[0].args.driver).toBeTruthy();
        expect(armed[0].args.driver).not.toContain('@');

        // ── pointer: normalised coordinates cross the wire ────────────────
        await driveAt(driverPage, 0.5, 0.5, 'move');
        await expect.poll(async () => {
            const evs = await injected(ownerPage);
            const m = evs.filter((e: any) => e.k === 'm').pop();
            return m ? [Math.round(m.x * 100), Math.round(m.y * 100)] : null;
        }, { timeout: 15000 }).toEqual([50, 50]);

        await driveAt(driverPage, 0.25, 0.75, 'move');
        await expect.poll(async () => {
            const evs = await injected(ownerPage);
            const m = evs.filter((e: any) => e.k === 'm').pop();
            return m ? [Math.round(m.x * 100), Math.round(m.y * 100)] : null;
        }, { timeout: 15000 }).toEqual([25, 75]);

        // ── press + release (the OS derives the click) ───────────────────
        await driveAt(driverPage, 0.5, 0.5, 'click');
        await expect.poll(async () => {
            const evs = await injected(ownerPage);
            return evs.filter((e: any) => e.k === 'd' || e.k === 'u').length;
        }, { timeout: 15000 }).toBeGreaterThanOrEqual(2);
        const pressRelease = (await injected(ownerPage)).filter((e: any) => e.k === 'd' || e.k === 'u');
        expect(pressRelease.map((e: any) => e.k).join('')).toContain('du');
        const press = pressRelease.find((e: any) => e.k === 'd');
        expect(Math.round(press.x * 100)).toBe(50);
        expect(Math.round(press.y * 100)).toBe(50);

        // ── wheel ────────────────────────────────────────────────────────
        await driveAt(driverPage, 0.5, 0.5, 'wheel');
        await expect.poll(async () => {
            const evs = await injected(ownerPage);
            const w = evs.filter((e: any) => e.k === 'w').pop();
            return w ? Math.sign(w.dy) : 0;
        }, { timeout: 15000 }).toBe(1);

        // ── typing: the physical key, press AND release ──────────────────
        await pressKey(driverPage, 'h');
        await pressKey(driverPage, 'i');
        await expect.poll(() => injectedKeys(ownerPage), { timeout: 15000 })
            .toEqual(['KeyH↓', 'KeyH↑', 'KeyI↓', 'KeyI↑']);

        // ── named keys keep their name (no layout guess) ─────────────────
        await pressKey(driverPage, 'ArrowLeft');
        await expect.poll(async () => (await injectedKeys(ownerPage)).slice(-1)[0],
            { timeout: 15000 }).toBe('ArrowLeft↑');

        // ── a chord is real presses and releases, in order ────────────────
        await driverPage.evaluate(() => {
            const tile = document.querySelector(
                '.remote-video-tile[data-kind="screen"].tw-driving') as HTMLElement;
            const fire = (type: string, key: string, code: string) => tile.dispatchEvent(
                new KeyboardEvent(type, { key, code, bubbles: true, cancelable: true }));
            fire('keydown', 'Control', 'ControlLeft');
            fire('keydown', 'c', 'KeyC');
            fire('keyup', 'c', 'KeyC');
            fire('keyup', 'Control', 'ControlLeft');
        });
        await expect.poll(async () => (await injectedKeys(ownerPage)).slice(-4).join(' '),
            { timeout: 15000 }).toBe('ControlLeft↓ KeyC↓ KeyC↑ ControlLeft↑');

        // ── the ctrl/shift/alt toggles hold the modifier on the owner ────
        // A phone has no modifier keys: the bar presses and releases them on
        // the owner's machine, and the state survives until toggled off.
        await expect(driverPage.locator('.tw-mod-bar .tw-mod')).toHaveCount(3);
        await driverPage.click('.tw-mod[data-mod="ctrl"]');
        await expect.poll(async () => (await injectedKeys(ownerPage)).slice(-1)[0],
            { timeout: 15000 }).toBe('ControlLeft↓');
        await expect.poll(async () => (await twState(driverPage)).mods.ctrl,
            { timeout: 5000 }).toBe(true);
        await driverPage.click('.tw-mod[data-mod="ctrl"]');
        await expect.poll(async () => (await injectedKeys(ownerPage)).slice(-1)[0],
            { timeout: 15000 }).toBe('ControlLeft↑');
        await expect.poll(async () => (await twState(driverPage)).mods.ctrl,
            { timeout: 5000 }).toBe(false);

        // ── a driver click is input, not a local fullscreen ──────────────
        // The tile IS lifted for the duration of the wheel — that is what makes
        // every input land on the picture — but it is the wheel's wrapper, not
        // a stray click on the tile.
        await expect(driverPage.locator('.voice-fs-wrap.tw-driver-fs')).toHaveCount(1);
        await expect(driverPage.locator('.remote-video-tile.tw-driving')).toHaveCount(1);

        // ── the page-level mirror is gone: the real pointer moved instead ─
        await expect(ownerPage.locator('#tw-cursor')).toHaveCount(0);

        // ── letterboxed video: the pointer maps to the picture, not the box ─
        // An 800px-tall tile showing 720p leaves 40px black bars top and bottom.
        // Normalising against the element's box put clicks in those bars; a
        // point at the element's 10% height must land ~5.6% into the picture.
        const letterbox = await driverPage.evaluate(() => {
            const tile = document.querySelector(
                '.remote-video-tile[data-kind="screen"].tw-driving') as HTMLElement;
            // 640×400 box (aspect 1.6) showing 1280×720 (aspect 1.78) leaves
            // 20px black bars top and bottom.
            tile.style.width = '640px';
            tile.style.height = '400px';
            Object.defineProperty(tile, 'videoWidth', { value: 1280, configurable: true });
            Object.defineProperty(tile, 'videoHeight', { value: 720, configurable: true });
            const r = tile.getBoundingClientRect();
            const contentH = r.width / (1280 / 720);
            const top = r.top + (r.height - contentH) / 2;
            const cy = r.top + 0.10 * r.height;
            const want = (cy - top) / contentH;
            tile.dispatchEvent(new PointerEvent('pointermove', {
                bubbles: true, cancelable: true, pointerId: 1, isPrimary: true,
                pointerType: 'mouse', buttons: 0,
                clientX: r.left + 0.5 * r.width, clientY: cy,
            }));
            return { want };
        });
        // The frame really is in play: the picture fraction is not the element's.
        expect(Math.abs(letterbox.want - 0.10)).toBeGreaterThan(0.02);
        await expect.poll(async () => {
            const evs = await injected(ownerPage) as any[];
            const m = evs.filter((e: any) => e.k === 'm').pop();
            return m ? Math.abs(m.y - letterbox.want) < 0.002 : false;
        }, { timeout: 15000 }).toBe(true);

        // ... and a touch in the black band clamps to the edge of the picture.
        await driverPage.evaluate(() => {
            const tile = document.querySelector(
                '.remote-video-tile[data-kind="screen"].tw-driving') as HTMLElement;
            const r = tile.getBoundingClientRect();
            tile.dispatchEvent(new PointerEvent('pointermove', {
                bubbles: true, cancelable: true, pointerId: 1, isPrimary: true,
                pointerType: 'mouse', buttons: 0,
                clientX: r.left + 0.5 * r.width, clientY: r.top + 2,
            }));
        });
        await expect.poll(async () => {
            const evs = await injected(ownerPage) as any[];
            const m = evs.filter((e: any) => e.k === 'm').pop();
            return m ? m.y : null;
        }, { timeout: 15000 }).toBe(0);

        // ── the armed state is visible with the call panel closed ────────
        const miniOf = (page: any) => page.evaluate(() => {
            const box = document.getElementById('dm-mini-bar-tw') as HTMLElement;
            const label = document.getElementById('dm-mini-bar-tw-label') as HTMLElement;
            return box ? {
                shown: getComputedStyle(box).display !== 'none',
                label: label ? label.textContent : '',
            } : null;
        });
        await driverPage.click('#dm-call-close');
        await expect(driverPage.locator('#dm-call-panel')).toBeHidden();
        await expect.poll(async () => (await miniOf(driverPage))!.shown, { timeout: 5000 }).toBe(true);
        expect((await miniOf(driverPage))!.label).toBe('You have control');
        const ownerMini = await miniOf(ownerPage);
        expect(ownerMini!.shown).toBe(true);
        expect(ownerMini!.label).toContain('has control');

        // ── the driver can end it from outside the panel, and that disarms ─
        await driverPage.click('#dm-mini-bar-tw-end');
        await expect.poll(async () => (await miniOf(driverPage))!.shown,
            { timeout: 15000 }).toBe(false);
        await expect.poll(async () => (await calls(ownerPage, 'disarm')).length,
            { timeout: 15000 }).toBeGreaterThanOrEqual(1);
        await expect.poll(async () => {
            const s = await twState(ownerPage);
            return { session: s.session, armed: s.native.armed, enabled: s.enabled };
        }, { timeout: 15000 }).toEqual({ session: null, armed: false, enabled: true });
        await expect(ownerPage.locator('#tw-toggle')).toBeChecked();
        await expect.poll(async () => (await twState(driverPage)).driving, { timeout: 15000 }).toBe(false);
        // ... and the screen drops back out of fullscreen with the session.
        await expect(driverPage.locator('.voice-fs-wrap')).toHaveCount(0);
        await expect(driverPage.locator('.tw-mod-bar')).toHaveCount(0);
        await expect.poll(async () => (await miniOf(ownerPage))!.shown, { timeout: 15000 }).toBe(false);

        // ── ending the share removes the bar and the grant ────────────────
        await ownerPage.evaluate(() => (window as any).VoiceManager.toggleScreen());
        await expect.poll(() => ownerPage.evaluate(
            () => (window as any).VoiceManager.getState().screenOn), { timeout: 20000 }).toBe(false);
        await expect(ownerPage.locator('#tw-bar')).toHaveCount(0);
        await expect.poll(() => driverPage.locator('#tw-bar').count(), { timeout: 20000 }).toBe(0);

        await ownerCtx.close();
        await driverCtx.close();
    });

    test('a phone-shaped owner is driven from a desktop', async ({ browser }) => {
        test.setTimeout(240000);

        const phone = devices['iPhone 13'];
        const ownerCtx = await browser.newContext({
            viewport: phone.viewport,
            userAgent: phone.userAgent,
            hasTouch: true,
            isMobile: true,
        });
        const ownerPage = await ownerCtx.newPage();
        await mockMedia(ownerPage);
        // The phone-shaped host runs the app: same native contract as a desktop.
        await mockDesktopControl(ownerPage, { id: 'main', x: 0, y: 0, width: 1170, height: 2532 });

        const driverCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const driverPage = await driverCtx.newPage();
        await mockMedia(driverPage);

        await openDmCall(ownerPage, driverPage, 'pd', true);
        await handOver(ownerPage, driverPage);

        // A desktop driver's pointer, in the phone's own normalised frame.
        await driveAt(driverPage, 0.4, 0.6, 'move');
        await expect.poll(async () => {
            const evs = await injected(ownerPage);
            const m = evs.filter((e: any) => e.k === 'm').pop();
            return m ? [Math.round(m.x * 100), Math.round(m.y * 100)] : null;
        }, { timeout: 15000 }).toEqual([40, 60]);

        // The phone reports the display it armed on, and it is the phone's.
        const st = await twState(ownerPage);
        expect(st.native.display).toEqual({ id: 'main', x: 0, y: 0, width: 1170, height: 2532 });

        await driverPage.click('#tw-end');
        await expect.poll(async () => (await calls(ownerPage, 'disarm')).length,
            { timeout: 15000 }).toBeGreaterThanOrEqual(1);

        await ownerCtx.close();
        await driverCtx.close();
    });

    test('a desktop owner is driven from a phone-shaped client', async ({ browser }) => {
        test.setTimeout(240000);

        const ownerCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const ownerPage = await ownerCtx.newPage();
        await mockMedia(ownerPage);
        await mockDesktopControl(ownerPage);

        const phone = devices['iPhone 13'];
        const driverCtx = await browser.newContext({
            viewport: phone.viewport,
            userAgent: phone.userAgent,
            hasTouch: true,
            isMobile: true,
        });
        const driverPage = await driverCtx.newPage();
        await mockMedia(driverPage);

        await openDmCall(ownerPage, driverPage, 'dp', true);
        await handOver(ownerPage, driverPage);

        // ── what a phone actually has to be able to touch ────────────────
        // Dispatching an event proves the handler, not that a finger can reach
        // it. The wheel window must cover the viewport and the ctrl/shift/alt
        // bar must win the hit test at its own centre: a bar sitting under the
        // call panel would leave a phone with no way to hold a modifier.
        const reach = await driverPage.evaluate(() => {
            const wrap = document.querySelector('.voice-fs-wrap.tw-driver-fs') as HTMLElement | null;
            const btn = document.querySelector('.tw-mod[data-mod="ctrl"]') as HTMLElement | null;
            if (!wrap || !btn) return null;
            const wr = wrap.getBoundingClientRect();
            const br = btn.getBoundingClientRect();
            const hit = document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2);
            return {
                covers: Math.round(wr.width) === window.innerWidth
                    && Math.round(wr.height) === window.innerHeight,
                inView: br.top >= 0 && br.left >= 0
                    && br.bottom <= window.innerHeight && br.right <= window.innerWidth,
                onTop: hit === btn || !!btn.contains(hit),
            };
        });
        expect(reach).toEqual({ covers: true, inView: true, onTop: true });

        // A tap on the phone is a press + release on the desktop, at the tapped
        // spot — the phone never needs to know the desktop's resolution.
        await driveAt(driverPage, 0.8, 0.2, 'click');
        await expect.poll(async () => {
            const evs = await injected(ownerPage);
            const d = evs.filter((e: any) => e.k === 'd').pop();
            return d ? [Math.round(d.x * 100), Math.round(d.y * 100)] : null;
        }, { timeout: 15000 }).toEqual([80, 20]);

        await driverPage.click('#tw-end');
        await expect.poll(async () => (await twState(ownerPage)).native.armed,
            { timeout: 15000 }).toBe(false);

        await ownerCtx.close();
        await driverCtx.close();
    });

    test('a browser-only owner is told hand-over needs the app, and cannot arm', async ({ browser }) => {
        test.setTimeout(240000);

        const ownerCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const ownerPage = await ownerCtx.newPage();
        await mockMedia(ownerPage); // no desktop-control bridge: a plain browser

        const driverCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const driverPage = await driverCtx.newPage();
        await mockMedia(driverPage);

        await openDmCall(ownerPage, driverPage, 'bd', true);

        // No switch to arm, and no lie about it: the bar says why.
        await expect(ownerPage.locator('#tw-toggle')).toHaveCount(0);
        await expect(ownerPage.locator('#tw-bar')).toContainText('needs the desktop app');
        expect((await twState(ownerPage)).native.available).toBe(false);
        expect((await twState(ownerPage)).enabled).toBe(false);

        // A request is declined rather than left hanging on a page that could
        // never drive the machine.
        await driverPage.waitForSelector('#tw-bar #tw-request', { timeout: 20000 });
        await driverPage.click('#tw-request');
        await expect.poll(async () => (await twState(driverPage)).session,
            { timeout: 20000 }).toBe(null);

        await ownerCtx.close();
        await driverCtx.close();
    });

    test('a multi-monitor owner sees every screen and arms the one picked', async ({ browser }) => {
        test.setTimeout(240000);

        const ownerCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const ownerPage = await ownerCtx.newPage();
        await mockMedia(ownerPage, 'monitor');
        // 1280x800 is 1.6, 1280x720 is 1.78 — exactly the shape of the 640x360
        // share, so the default has to be the second one.
        await mockDesktopControl(ownerPage, [
            { id: 'HDMI-0', x: 0, y: 0, width: 1280, height: 800 },
            { id: 'DP-1', x: 1280, y: 0, width: 1280, height: 720 },
        ]);

        const driverCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const driverPage = await driverCtx.newPage();
        await mockMedia(driverPage);

        await openDmCall(ownerPage, driverPage, 'mm', true);

        // Every monitor the shell reported is in the picker.
        await ownerPage.waitForSelector('#tw-screen', { timeout: 15000 });
        expect(await ownerPage.locator('#tw-screen option').evaluateAll(
            (els: any[]) => els.map((e) => e.textContent))).toEqual([
                'HDMI-0 · 1280×800',
                'DP-1 · 1280×720',
            ]);
        const st = await twState(ownerPage);
        expect(st.monitors.map((d: any) => d.id)).toEqual(['HDMI-0', 'DP-1']);
        // The share's aspect ratio picks the default, not the first entry.
        expect(st.displayId).toBe('DP-1');
        expect(await ownerPage.inputValue('#tw-screen')).toBe('DP-1');

        // Pick the other one: the choice is what `arm` is asked for.
        await ownerPage.selectOption('#tw-screen', 'HDMI-0');
        await expect.poll(async () => (await twState(ownerPage)).displayId,
            { timeout: 5000 }).toBe('HDMI-0');

        await handOver(ownerPage, driverPage);

        const armed = await calls(ownerPage, 'arm');
        expect(armed.length).toBe(1);
        expect(armed[0].args.display).toBe('HDMI-0');
        const display = (await twState(ownerPage)).native.display;
        expect(display).toEqual({ id: 'HDMI-0', x: 0, y: 0, width: 1280, height: 800 });

        // A single-monitor machine gets no picker at all.
        await ownerPage.evaluate(() => (window as any).VoiceManager.toggleScreen());
        await expect.poll(() => ownerPage.evaluate(
            () => (window as any).VoiceManager.getState().screenOn), { timeout: 20000 }).toBe(false);
        await ownerPage.evaluate(() => (window as any).VoiceManager.toggleScreen());
        await expect.poll(async () => (await twState(ownerPage)).monitors.length,
            { timeout: 15000 }).toBe(2);

        await ownerCtx.close();
        await driverCtx.close();
    });

    test('a window or tab share is refused: control only follows a whole screen', async ({ browser }) => {
        test.setTimeout(240000);

        const ownerCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const ownerPage = await ownerCtx.newPage();
        await mockMedia(ownerPage, 'window'); // the picker answered "a window"
        await mockDesktopControl(ownerPage);

        const driverCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const driverPage = await driverCtx.newPage();
        await mockMedia(driverPage);

        await openDmCall(ownerPage, driverPage, 'ww', true);

        // The bar explains instead of offering a switch that would drive the
        // desktop behind a window share.
        await expect(ownerPage.locator('#tw-toggle')).toHaveCount(0);
        await expect(ownerPage.locator('#tw-screen')).toHaveCount(0);
        await expect(ownerPage.locator('#tw-bar')).toContainText('whole screen');
        expect(await calls(ownerPage, 'arm')).toHaveLength(0);

        // And a request is declined rather than left hanging.
        await driverPage.waitForSelector('#tw-bar #tw-request', { timeout: 20000 });
        await driverPage.click('#tw-request');
        await expect.poll(async () => (await twState(driverPage)).session,
            { timeout: 20000 }).toBe(null);
        await expect(driverPage.locator('.global-toast')).toContainText('not offering control');

        await ownerCtx.close();
        await driverCtx.close();
    });

    test('the desktop picker offers the screen and its windows, and only the screen can be handed over', async ({ browser }) => {
        test.setTimeout(240000);

        const ownerCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const ownerPage = await ownerCtx.newPage();
        await mockMedia(ownerPage);
        // A source list is also what makes the page share through the app, which
        // is the only path that has a picker on a portal-less desktop.
        await mockDesktopControl(ownerPage, undefined, [
            { id: 'screen', kind: 'screen', name: 'Entire screen', width: 1920, height: 1080 },
            { id: 'window-2a0000b', kind: 'window', name: 'Notes — a window', width: 800, height: 600 },
        ]);

        const driverCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const driverPage = await driverCtx.newPage();
        await mockMedia(driverPage);

        await openDmCall(ownerPage, driverPage, 'pk', false);

        // ── the picker ───────────────────────────────────────────────────
        await ownerPage.evaluate(() => (window as any).VoiceManager.toggleScreen());
        await ownerPage.waitForSelector('#screen-share-sheet', { timeout: 20000 });
        await expect(ownerPage.locator('#share-sources .share-source')).toHaveCount(2);
        await expect(ownerPage.locator('.share-source-name').first()).toContainText('Entire screen');
        // The whole screen is what is selected before anything is chosen: it is
        // the only surface that can be handed over.
        await expect(ownerPage.locator('input[name="share-source"][value="screen"]')).toBeChecked();

        // ── this time choose a window ────────────────────────────────────
        await ownerPage.locator('input[name="share-source"][value="window-2a0000b"]').check();
        await ownerPage.click('#share-sheet-start');
        await expect.poll(async () => (await calls(ownerPage, 'startScreenCapture'))
            .map((c: any) => c.args.source), { timeout: 15000 }).toEqual(['window-2a0000b']);
        await expect(ownerPage.locator('.share-sheet-overlay')).toHaveCount(0);
        await expect.poll(() => ownerPage.evaluate(
            () => (window as any).VoiceManager.getState().screenOn), { timeout: 20000 }).toBe(true);

        // A window share is watch-only: the switch is not there, and the bar says why.
        await expect(ownerPage.locator('#tw-bar')).toContainText('whole screen');
        await expect(ownerPage.locator('#tw-toggle')).toHaveCount(0);
        expect(await calls(ownerPage, 'arm')).toHaveLength(0);

        // ── stop, then share the whole screen instead ────────────────────
        await ownerPage.evaluate(() => (window as any).VoiceManager.toggleScreen());
        await expect.poll(() => ownerPage.evaluate(
            () => (window as any).VoiceManager.getState().screenOn), { timeout: 20000 }).toBe(false);
        await ownerPage.evaluate(() => (window as any).VoiceManager.toggleScreen());
        await ownerPage.waitForSelector('#screen-share-sheet', { timeout: 20000 });
        await ownerPage.locator('input[name="share-source"][value="screen"]').check();
        await ownerPage.click('#share-sheet-start');
        await expect.poll(async () => (await calls(ownerPage, 'startScreenCapture'))
            .map((c: any) => c.args.source), { timeout: 15000 }).toEqual(['window-2a0000b', 'screen']);

        // ... and now the wheel is on offer again.
        await ownerPage.waitForSelector('#tw-bar #tw-toggle', { timeout: 20000 });

        await ownerCtx.close();
        await driverCtx.close();
    });

    test('a refusal puts the driver on a 30 s cooldown, and a no is not re-asked', async ({ browser }) => {
        test.setTimeout(240000);

        const ownerCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const ownerPage = await ownerCtx.newPage();
        await mockMedia(ownerPage, 'monitor');
        await mockDesktopControl(ownerPage);

        const driverCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const driverPage = await driverCtx.newPage();
        await mockMedia(driverPage);

        await openDmCall(ownerPage, driverPage, 'cc', true);

        await ownerPage.waitForSelector('#tw-bar #tw-toggle', { timeout: 15000 });
        await ownerPage.click('#tw-toggle');
        await expect.poll(async () => (await twState(ownerPage)).enabled, { timeout: 15000 }).toBe(true);

        await driverPage.waitForSelector('#tw-bar #tw-request', { timeout: 20000 });
        await driverPage.click('#tw-request');
        await ownerPage.waitForSelector('#tw-accept', { timeout: 20000 });
        await ownerPage.click('#tw-decline');

        // The driver is told, and the page starts its own 30 s clock.
        await expect(driverPage.locator('.global-toast')).toContainText('ask again in 30s');
        const cd = (await twState(driverPage)).cooldownUntil;
        expect(cd - Date.now()).toBeGreaterThan(25000);
        expect(cd - Date.now()).toBeLessThanOrEqual(30000);

        // Asking again inside the window is refused locally: no message is sent,
        // so the owner's bar never shows a second prompt.
        await driverPage.waitForSelector('#tw-bar #tw-request', { timeout: 15000 });
        await driverPage.click('#tw-request');
        await expect(driverPage.locator('.global-toast').last()).toContainText('try again in');
        await driverPage.waitForTimeout(1500);
        await expect(ownerPage.locator('#tw-accept')).toHaveCount(0);
        expect((await twState(driverPage)).session).toBe(null);

        await ownerCtx.close();
        await driverCtx.close();
    });
});
