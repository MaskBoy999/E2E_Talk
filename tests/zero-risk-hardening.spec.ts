// Zero-risk hardening wave: F9 (one hardened escaper), F12 (Argon2id escrow),
// F14a/b/c (RFC 5869 hkdf, strict HMAC, no purpose truncation) and F6 step 1
// (per-IP budget on the public identity lookup).
//
// Every one of these is supposed to change NOTHING for a legitimate caller, so
// each test asserts two things: the fix is in place, and the legacy behaviour it
// sits next to still works (v1 envelopes, the static-static DM key, the
// lenient HMAC used by invite codes, normal key-lookup fan-out).
import { test, expect, type Page } from '@playwright/test';
import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { serverBinaryPath } from './_server-binary';

const BASE = process.env.E2E_TEST_BASE_URL || 'https://localhost:3443';

async function registerUser(page: Page, prefix = 'zr') {
    const ts = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    await page.goto(`${BASE}/login.html`);
    await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
    await page.goto(`${BASE}/login.html`);
    await page.waitForSelector('#show-register', { timeout: 20000 });
    await page.click('#show-register');
    await page.waitForSelector('#register-confirm-password', { state: 'visible', timeout: 10000 });
    await page.fill('#register-username', `${prefix}_${ts}`);
    await page.fill('#register-password', 'testpass1234');
    await page.fill('#register-confirm-password', 'testpass1234');
    await page.click('#register-form button[type="submit"]');
    await page.waitForURL('**/index.html', { timeout: 60000 });
    await page.waitForSelector('#current-user', { timeout: 30000 });
}

/** Load just crypto.js (present on login.html) without needing an account. */
async function openCryptoPage(page: Page) {
    await page.goto(`${BASE}/login.html`);
    await page.waitForFunction(() => !!(window as any).E2ECrypto, null, { timeout: 30000 });
}

test.describe('F9 — exactly one hardened escaper per page', () => {
    test('chat.js defines escapeHtml/escapeAttr once, and both escape quotes', async ({ page }) => {
        test.setTimeout(180000);
        await registerUser(page, 'zresc');

        // Static half: a second definition anywhere in the file silently wins
        // (function declarations hoist), which is exactly the bug.
        const src = await (await page.request.get(`${BASE}/chat.js`)).text();
        expect((src.match(/function escapeHtml\(/g) || []).length,
            'chat.js must declare escapeHtml exactly once').toBe(1);
        expect((src.match(/function escapeAttr\(/g) || []).length,
            'chat.js must declare escapeAttr exactly once').toBe(1);

        const r = await page.evaluate(() => {
            const eh = (window as any).escapeHtml;
            const ea = (window as any).escapeAttr;
            const payload = 'x" onmouseover="window.__zrFired=1" data-injected="';
            const probe = document.createElement('div');
            probe.innerHTML = '<span title="' + ea(payload) + '">t</span>';
            const span = probe.firstElementChild as HTMLElement;
            const textProbe = document.createElement('div');
            textProbe.innerHTML = eh('a"b\'c<&>');
            return {
                textHtml: eh('a"b\'c<&>'),
                attr: ea('a"b\'c'),
                title: span.getAttribute('title'),
                hasHandler: span.hasAttribute('onmouseover'),
                hasInjected: span.hasAttribute('data-injected'),
                textRoundTrip: textProbe.textContent,
                undefinedRenders: eh(undefined),
            };
        });

        // All five characters, in text and in attributes.
        expect(r.textHtml).toBe('a&quot;b&#39;c&lt;&amp;&gt;');
        expect(r.attr).not.toMatch(/["']/);
        // A quoted attribute cannot be broken out of, and the value still reads
        // back unchanged through the parser (so nothing legitimate is rewritten).
        expect(r.title).toBe('x" onmouseover="window.__zrFired=1" data-injected="');
        expect(r.hasHandler, 'no event handler may be injected').toBe(false);
        expect(r.hasInjected, 'no attribute may be injected').toBe(false);
        expect(r.textRoundTrip).toBe('a"b\'c<&>');
        expect(r.undefinedRenders, 'undefined must render as empty, not the word').toBe('');
    });

    test('admin.js has the same hardened escaper', async ({ page }) => {
        const src = await (await page.request.get(`${BASE}/admin.js`)).text();
        expect((src.match(/function escapeHtml\(/g) || []).length).toBe(1);
        // It must contain the quote escapes, not the textContent round-trip.
        expect(src).toContain('.replace(/"/g, \'&quot;\')');
        expect(src).toContain('.replace(/\'/g, \'&#39;\')');
    });
});

test.describe('F12 — escrow KDF is memory-hard', () => {
    test('uses Argon2id, round-trips, rejects a wrong password', async ({ page }) => {
        test.setTimeout(180000);
        await openCryptoPage(page);

        const r = await page.evaluate(() => {
            const C = (window as any).E2ECrypto;
            const kp = C.generateIdentityKeyPair();
            const priv = C.arrayBufferToBase64(kp.privateKey);
            const t0 = performance.now();
            const enc = C.encryptKeyForEscrow(priv, 'correct horse battery staple');
            const ms = performance.now() - t0;
            const ok = C.decryptKeyFromEscrow(
                enc.encrypted_private_key, 'correct horse battery staple', enc.salt, enc.nonce);
            const bad = C.decryptKeyFromEscrow(
                enc.encrypted_private_key, 'wrong password', enc.salt, enc.nonce);
            return { kdf: enc.kdf, ms, ok: ok === priv, bad, budgetMs: 20 };
        });

        expect(r.kdf).toBe('argon2id13');
        // HKDF is microseconds; Argon2id at 256 MiB / 3 passes is hundreds of
        // milliseconds. This catches a silent revert to the old derivation.
        expect(r.ms, 'escrow KDF must be memory-hard, not a bare HKDF').toBeGreaterThan(r.budgetMs);
        expect(r.ok).toBe(true);
        expect(r.bad).toBeNull();
    });
});

test.describe('F14 — protocol hygiene, with the legacy paths untouched', () => {
    test('hkdf2 matches the RFC 5869 test vector', async ({ page }) => {
        await openCryptoPage(page);
        const r = await page.evaluate(() => {
            const C = (window as any).E2ECrypto;
            const ikm = new Uint8Array(22).fill(0x0b);
            const salt = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
            const info = new Uint8Array([0xf0, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9]);
            const okm = C.hkdf2(ikm, salt, info, 42);
            let hex = '';
            for (const b of okm) hex += b.toString(16).padStart(2, '0');
            return { hex, len: okm.length };
        });
        // RFC 5869 Appendix A.1 (SHA-256).
        expect(r.hex).toBe('3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf' +
            '34007208d5b887185865');
        expect(r.len).toBe(42);
    });

    test('hmacSHA256Strict refuses non-32-byte keys; the lenient one still accepts them', async ({ page }) => {
        await openCryptoPage(page);
        const r = await page.evaluate(() => {
            const C = (window as any).E2ECrypto;
            const msg = new TextEncoder().encode('hello');
            let threw = '';
            try { C.hmacSHA256Strict(new Uint8Array(16), msg); } catch (e: any) { threw = String(e.message); }
            const ok = C.hmacSHA256Strict(new Uint8Array(32).fill(7), msg);
            // Legacy hmacHex feeds invite/friend codes and must not start throwing.
            const legacy = C.hmacHex('short-key', 'data');
            return { threw, okLen: ok.length, legacyLen: legacy.length };
        });
        expect(r.threw).toContain('32-byte key');
        expect(r.okLen).toBe(32);
        expect(r.legacyLen).toBe(64);
    });

    test('envelope purposes are validated, never truncated', async ({ page }) => {
        await openCryptoPage(page);
        const r = await page.evaluate(() => {
            const C = (window as any).E2ECrypto;
            let threw = '';
            try { C.normalizeEnvelopePurpose('x'.repeat(17)); } catch (e: any) { threw = String(e.message); }
            return {
                threw,
                serverKey: C.normalizeEnvelopePurpose('Server-Key'),
                empty: C.normalizeEnvelopePurpose(''),
                sixteen: C.normalizeEnvelopePurpose('a'.repeat(16)),
            };
        });
        expect(r.threw).toContain('longer than 16');
        expect(r.serverKey).toBe('server-key');
        expect(r.empty).toBe('key');
        expect(r.sixteen).toBe('a'.repeat(16));
    });

    test('legacy hkdf consumers still round-trip (DM key + envelope v1)', async ({ page }) => {
        await openCryptoPage(page);
        const r = await page.evaluate(() => {
            const C = (window as any).E2ECrypto;
            const a = C.generateIdentityKeyPair();
            const b = C.generateIdentityKeyPair();
            const dmId = 'zr-dm-channel';

            const enc = C.encryptDm('hello dm', dmId, a.privateKey, b.publicKey);
            const dec = C.decryptDm(enc.ciphertext, enc.nonce, dmId, b.privateKey, a.publicKey);

            // No PQ key supplied → the legacy v1 envelope path, which is derived
            // with the old hkdf. This is what a change to hkdf would break.
            const env = C.envelopeEncrypt('legacy payload', b.publicKey, a.privateKey, null, 'key');
            const envDec = new TextDecoder().decode(
                C.envelopeDecrypt(env.ciphertext, b.privateKey, a.publicKey, env.nonce));

            return { dec, envDec };
        });
        expect(r.dec).toBe('hello dm');
        expect(r.envDec).toBe('legacy payload');
    });
});

test.describe('F6 step 1 — identity lookup is throttled, normal fan-out is not', () => {
    test('a normal burst from one client is not rate-limited', async ({ page }) => {
        test.setTimeout(120000);
        await registerUser(page, 'zrid');
        const statuses: number[] = [];
        for (let i = 0; i < 40; i++) {
            const id = '00000000-0000-0000-0000-' + String(i).padStart(12, '0');
            const res = await page.request.get(`${BASE}/api/identity/${id}`, {
                headers: { Authorization: `Bearer ${await page.evaluate(() => localStorage.getItem('token'))}` },
            });
            statuses.push(res.status());
        }
        expect(statuses.filter((s) => s === 429),
            `normal key lookups must not be throttled: ${JSON.stringify(statuses)}`).toHaveLength(0);
    });
});

// A dedicated server with a tiny budget, so the 429 is deterministic and the
// shared dev server's limits never leak into this suite. Same pattern as G2/G4.
test.describe('F6 step 1 — over-budget identity lookups get 429 (isolated server)', () => {
    let child: ChildProcess;
    let tmpDb: string;
    const ALT = 'https://localhost:3471';

    test.beforeAll(async () => {
        const serverDir = path.join(__dirname, '..', 'server');
        const bin = serverBinaryPath();
        if (!fs.existsSync(bin)) throw new Error('server binary not found at ' + bin);
        tmpDb = path.join(serverDir, `identity-limit-test-${Date.now()}.db`);
        child = spawn(bin, [], {
            cwd: serverDir,
            env: {
                ...process.env,
                PORT: '3470',
                HTTPS_PORT: '3471',
                DATABASE_URL: tmpDb,
                UPLOAD_DIR: tmpDb + '-uploads',
                LOGIN_IP_MAX: '100000',
                LOGIN_USER_MAX: '100000',
                AUTH_PARAMS_IP_MAX: '100000',
                HMAC_KEY_IP_MAX: '100000',
                // The knob this suite is about.
                IDENTITY_IP_MAX: '3',
                IDENTITY_WINDOW_SECS: '60',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let up = false;
        for (let i = 0; i < 100; i++) {
            const r = await fetch('http://localhost:3470/', { redirect: 'manual' }).catch(() => null);
            if (r) { up = true; break; }
            await new Promise((res) => setTimeout(res, 300));
        }
        expect(up, 'isolated identity-limit server came up').toBe(true);
    });

    test.afterAll(async () => {
        if (child) child.kill();
        await new Promise((r) => setTimeout(r, 500));
        if (tmpDb) {
            for (const suffix of ['', '-shm', '-wal']) {
                try { fs.unlinkSync(tmpDb + suffix); } catch (_) {}
            }
            try { fs.rmSync(tmpDb + '-uploads', { recursive: true, force: true }); } catch (_) {}
        }
    });

    test('4th lookup in the window is 429; the first three are not', async ({ request }) => {
        const id = '00000000-0000-0000-0000-0000000000aa';
        const got: number[] = [];
        for (let i = 0; i < 5; i++) {
            got.push((await request.get(`${ALT}/api/identity/${id}`)).status());
        }
        // Unauthenticated lookups are refused (401) but still counted by the
        // per-IP budget, which is checked before authentication.
        expect(got.slice(0, 3), `first three must be refused, not throttled: ${JSON.stringify(got)}`)
            .toEqual([401, 401, 401]);
        expect(got[3], `4th must be throttled: ${JSON.stringify(got)}`).toBe(429);
        expect(got[4], `5th must stay throttled: ${JSON.stringify(got)}`).toBe(429);
    });
});
