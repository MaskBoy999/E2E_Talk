import { test, expect } from '@playwright/test';

// F13: the key blob states its own Argon2id cost.
//
// The point of the header is that the work factor can be raised later without a
// flag day, so the reader must take the number from the blob — and must refuse
// a blob that states a cost this build never writes (a downgraded one, or a
// memory bomb). There is one form: a blob without the header is not something
// this build wrote, and reading it as "use the default cost" would be exactly
// the downgrade the header exists to stop.
const BASE = 'https://localhost:3443';

test.describe('key blob KDF header', () => {
    test('encrypt writes the header, decrypt reads it, and only one form is accepted', async ({ page }) => {
        test.setTimeout(120000);
        await page.goto(`${BASE}/login.html`);
        await page.waitForFunction(() => !!(window as any).E2ECrypto, null, { timeout: 15000 });

        const res = await page.evaluate(() => {
            const E = (window as any).E2ECrypto;
            const out: any = {};

            const bundle = { v: 4, e2e_hmac_key: 'k', custom_css_text: '#x{}' };
            const enc = E.encryptKeyBundle(bundle, 'pw-for-kdf-test');
            out.blob = enc.encrypted_private_key;
            const firstPipe = enc.encrypted_private_key.indexOf('|');
            out.header = enc.encrypted_private_key.slice(0, enc.encrypted_private_key.indexOf('|', firstPipe + 1) + 1);

            // Round-trip: the cost comes from the header, not from a constant.
            const back = E.decryptKeyBundle(enc.encrypted_private_key, 'pw-for-kdf-test', enc.salt, enc.nonce);
            out.roundTrip = back && back.e2e_hmac_key === 'k' && back.custom_css_text === '#x{}';
            out.wrongPassword = E.decryptKeyBundle(enc.encrypted_private_key, 'nope', enc.salt, enc.nonce);

            // Parsing rules, end to end through the public helpers.
            out.parseOk = (() => {
                const p = E.parseKeyBlob(enc.encrypted_private_key);
                return !!p && p.kdf.m === 268435456 && p.kdf.t === 3 && p.body.length > 0;
            })();

            const body = enc.encrypted_private_key.slice(enc.encrypted_private_key.indexOf('|', enc.encrypted_private_key.indexOf('|') + 1) + 1);
            out.headerless = E.decryptKeyBundle(body, 'pw-for-kdf-test', enc.salt, enc.nonce);
            out.headerlessParse = E.parseKeyBlob(body);

            // A weaker cost than this build ever writes (downgrade attempt).
            out.downgraded = E.decryptKeyBundle('kdf2|m=1024,t=1|' + body, 'pw-for-kdf-test', enc.salt, enc.nonce);
            // A stronger cost than the clamp allows (login memory bomb).
            out.oversized = E.decryptKeyBundle('kdf2|m=4294967296,t=3|' + body, 'pw-for-kdf-test', enc.salt, enc.nonce);
            // An unknown scheme: same bytes, different writer.
            out.unknownScheme = E.decryptKeyBundle('kdf1|m=268435456,t=3|' + body, 'pw-for-kdf-test', enc.salt, enc.nonce);
            // A header claiming the right cost but a truncated body.
            out.truncated = E.decryptKeyBundle('kdf2|m=268435456,t=3|', 'pw-for-kdf-test', enc.salt, enc.nonce);

            return out;
        });

        expect(res.header).toBe('kdf2|m=268435456,t=3|');
        expect(res.roundTrip).toBe(true);
        expect(res.wrongPassword).toBeNull();
        expect(res.parseOk).toBe(true);

        // One form only: no header, no decrypt.
        expect(res.headerlessParse).toBeNull();
        expect(res.headerless).toBeNull();

        // Cost is taken from the blob and clamped in both directions.
        expect(res.downgraded).toBeNull();
        expect(res.oversized).toBeNull();
        expect(res.unknownScheme).toBeNull();
        expect(res.truncated).toBeNull();
    });

    test('encryptWithPassword keeps its headerless shape (other consumers unchanged)', async ({ page }) => {
        await page.goto(`${BASE}/login.html`);
        await page.waitForFunction(() => !!(window as any).E2ECrypto, null, { timeout: 15000 });

        const res = await page.evaluate(() => {
            const E = (window as any).E2ECrypto;
            // The admin backup, hash key and friend code all still use this
            // shape; only the key blob carries the KDF header.
            const enc = E.encryptWithPassword('hash-key-blob', 'pw');
            const back = E.decryptWithPassword(enc.encrypted_private_key, 'pw', enc.salt, enc.nonce);
            return { startsWithScheme: /^[a-z]/.test(enc.encrypted_private_key), back };
        });

        expect(res.startsWithScheme).toBe(false);
        expect(res.back).toBe('hash-key-blob');
    });
});
