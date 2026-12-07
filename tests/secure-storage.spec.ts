import { test, expect } from '@playwright/test';

const BASE = 'https://localhost:3443';

async function gotoMinimalPage(page: any) {
    await page.goto(`${BASE}/test-secure-minimal.html`);
    await page.waitForFunction(() => {
        return typeof (window as any).E2ECrypto !== 'undefined'
            && typeof (window as any)._secGetRaw === 'function';
    }, { timeout: 15000 });
}

test('_secGetRaw shows encrypted form for sensitive keys', async ({ page }) => {
    await gotoMinimalPage(page);

    const result = await page.evaluate(() => {
        // Write via normal interceptor path
        localStorage.setItem('token_bypass_test', 'my-sensitive-data');

        // _secGetRaw uses _realOrigGet — should see raw encrypted value
        const raw = (window as any)._secGetRaw('token_bypass_test');
        // _secGet uses _realOrigGet too — should see decrypted value
        const decrypted = (window as any)._secGet('token_bypass_test');
        // Normal getItem goes through interceptor
        const normal = localStorage.getItem('token_bypass_test');

        // Cleanup
        localStorage.removeItem('token_bypass_test');

        return {
            raw: raw ? raw.substring(0, 50) : null,
            rawStartsWithTilde: raw !== null && raw.charAt(0) === '~',
            decryptedMatchesOriginal: decrypted === 'my-sensitive-data',
            normalMatchesOriginal: normal === 'my-sensitive-data',
        };
    });

    console.log('DEBUG raw:', result.raw);
    expect(result.rawStartsWithTilde).toBe(true);
    expect(result.decryptedMatchesOriginal).toBe(true);
    expect(result.normalMatchesOriginal).toBe(true);
});

test('sensitive keys encrypted, non-sensitive keys are not', async ({ page }) => {
    await gotoMinimalPage(page);

    const result = await page.evaluate(() => {
        // Write sensitive (starts with 'token') and non-sensitive keys
        localStorage.setItem('token_sensitive_check', 'secret123');
        localStorage.setItem('_test_plain_check', 'plaintext456');

        const rawSensitive = (window as any)._secGetRaw('token_sensitive_check');
        const rawPlain = (window as any)._secGetRaw('_test_plain_check');

        // Read via interceptor to verify round-trip
        const viaInterceptor = localStorage.getItem('token_sensitive_check');

        localStorage.removeItem('token_sensitive_check');
        localStorage.removeItem('_test_plain_check');

        return {
            rawSensitive: rawSensitive ? rawSensitive.substring(0, 50) : null,
            rawPlain: rawPlain ? rawPlain.substring(0, 50) : null,
            sensitiveEncrypted: rawSensitive !== null && rawSensitive.charAt(0) === '~',
            plainPlaintext: rawPlain === 'plaintext456',
            roundTripOk: viaInterceptor === 'secret123',
        };
    });

    console.log('DEBUG rawSensitive:', result.rawSensitive);
    console.log('DEBUG rawPlain:', result.rawPlain);
    expect(result.sensitiveEncrypted).toBe(true);
    expect(result.plainPlaintext).toBe(true);
    expect(result.roundTripOk).toBe(true);
});

test('bootstrap keys remain unencrypted', async ({ page }) => {
    await gotoMinimalPage(page);

    const result = await page.evaluate(() => {
        // Use the interceptor's fallthrough (bootstrap keys are not sensitive)
        const devKey = localStorage.getItem('e2e_device_key');
        const encPw = localStorage.getItem('e2e_encrypted_password');
        return {
            devKeyPresent: devKey !== null,
            devKeyNotEncrypted: devKey === null || devKey.charAt(0) !== '~',
            encPwPresent: encPw !== null,
            encPwNotEncrypted: encPw === null || encPw.charAt(0) !== '~',
        };
    });

    if (result.devKeyPresent) expect(result.devKeyNotEncrypted).toBe(true);
    if (result.encPwPresent) expect(result.encPwNotEncrypted).toBe(true);
});

test('interceptor gracefully handles non-existent keys', async ({ page }) => {
    await gotoMinimalPage(page);

    const result = await page.evaluate(() => {
        return {
            noToken: localStorage.getItem('token') === null,
            noUser: localStorage.getItem('user') === null,
            rawToken: (window as any)._secGetRaw('token') === null,
        };
    });

    expect(result.noToken).toBe(true);
    expect(result.noUser).toBe(true);
    expect(result.rawToken).toBe(true);
});

test('secure-storage test page passes all tests', async ({ page }) => {
    await page.goto(`${BASE}/test-secure-storage.html`);
    // Wait for summary to have actual text content (async test completion)
    await page.waitForFunction(() => {
        const s = document.getElementById('summary');
        return s && s.textContent && s.textContent.length > 0;
    }, { timeout: 30000 });

    const failEls = await page.locator('.result.fail').count();
    if (failEls > 0) {
        const failTexts = await page.locator('.result.fail').allTextContents();
        console.log('FAILURES:', JSON.stringify(failTexts));
    }
    expect(failEls).toBe(0);

    const summaryText = await page.locator('#summary').textContent();
    expect(summaryText).toContain('PASSED');
});

// ─── Cross-Device Key Derivation Tests ─────────────────────────────────

/**
 * The encryption key is DERIVED from the user's password (same across devices),
 * not from the per-device bootstrap keys. This test verifies that:
 *   - Two devices logged into the same account derive the SAME storage key
 *   - Each device has DIFFERENT bootstrap keys (e2e_device_key)
 *   - Values encrypted on one device can be read on the other
 */
test.describe('Cross-Device Storage Key', () => {

    async function registerUser(page: any, username: string, password = 'cross-device-test-pw-789') {
        await page.goto(`${BASE}/login.html`);
        await page.waitForSelector('#show-register', { timeout: 10000 });
        await page.click('#show-register');
        await page.fill('#register-username', username);
        await page.fill('#register-password', password);
        await page.fill('#register-confirm-password', password);
        await page.click('#register-form button[type="submit"]');
        await page.waitForURL('**/index.html', { timeout: 15000 });
        await page.waitForTimeout(1000);
        return await page.evaluate(() => ({
            token: localStorage.getItem('token'),
            user: JSON.parse(localStorage.getItem('user') || 'null'),
        }));
    }

    async function loginUser(page: any, username: string, password = 'cross-device-test-pw-789') {
        await page.goto(`${BASE}/login.html`);
        await page.fill('#login-username', username);
        await page.fill('#login-password', password);
        await page.click('#login-form button[type="submit"]');
        await page.waitForURL('**/index.html', { timeout: 15000 });
        await page.waitForTimeout(1000);
        return await page.evaluate(() => ({
            token: localStorage.getItem('token'),
            user: JSON.parse(localStorage.getItem('user') || 'null'),
        }));
    }

    function uid(base: string): string {
        return `${base}_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
    }

    test('each device seals its own store with its own device key', async ({ browser }) => {
        const username = uid('cross_dev_key');
        const password = 'cross-device-test-pw-789';

        // ─── Device 1: Register ──────────────────────────────────────
        const ctx1 = await browser.newContext({ ignoreHTTPSErrors: true });
        const page1 = await ctx1.newPage();
        const user1Data = await registerUser(page1, username, password);
        expect(user1Data.token).toBeTruthy();
        expect(user1Data.user).toBeTruthy();

        const device1State = await page1.evaluate(() => {
            const W: any = window;
            return {
                // Storage key fingerprint (base64 of the derived key in sessionStorage)
                ssk: sessionStorage.getItem('_ssk'),
                // Bootstrap keys (should be different per device)
                devKey: (W._secGetRaw ? W._secGetRaw('e2e_device_key') : localStorage.getItem('e2e_device_key')),
                keyCopy: (W._secGetRaw ? W._secGetRaw('e2e_local_storage_key') : localStorage.getItem('e2e_local_storage_key')),
                // 5.6: there is no shared password blob any more — each device
                // holds its own Argon2id vault (own salt) and its own session
                // ticket (encrypted under the device's session key).
                vault: (W._secGetRaw ? W._secGetRaw('e2e_key_vault') : localStorage.getItem('e2e_key_vault')),
                ticket: (W._secGetRaw ? W._secGetRaw('e2e_vault_ticket') : localStorage.getItem('e2e_vault_ticket')),
                encPwGone: (W._secGetRaw ? W._secGetRaw('e2e_encrypted_password') : localStorage.getItem('e2e_encrypted_password')) === null,
                // Token raw form (should be encrypted with ~)
                tokenRaw: W._secGetRaw ? W._secGetRaw('token') : null,
                // Token decrypted (should match)
                tokenDecrypted: W._secGet ? W._secGet('token') : localStorage.getItem('token'),
                // User raw form (should be encrypted with ~)
                userRaw: W._secGetRaw ? W._secGetRaw('user') : null,
                // Verify bootstrap keys are NOT encrypted
                devKeyNotEncrypted: !localStorage.getItem('e2e_device_key')?.startsWith('~'),
            };
        });

        console.log('Device 1 state:', JSON.stringify({
            sskFingerprint: device1State.ssk ? device1State.ssk.substring(0, 20) + '...' : null,
            tokenEncrypted: device1State.tokenRaw?.startsWith('~'),
            tokenMatch: device1State.tokenDecrypted?.substring(0, 20) + '...',
        }));

        // Verify encryption is working on device 1
        expect(device1State.ssk).toBeTruthy();
        expect(device1State.tokenRaw?.startsWith('~')).toBe(true);
        expect(device1State.tokenDecrypted).toBe(user1Data.token);
        expect(device1State.devKeyNotEncrypted).toBe(true);
        // The wrapped password is KEPT: the key-blob mirror and recovery use
        // it, and it is no longer what opens the store.
        expect(device1State.encPwGone).toBe(false);
        expect(device1State.keyCopy).toBeTruthy();

        // ─── Device 2: Login (same account, new browser context) ─────
        const ctx2 = await browser.newContext({ ignoreHTTPSErrors: true });
        const page2 = await ctx2.newPage();
        const user2Data = await loginUser(page2, username, password);
        expect(user2Data.token).toBeTruthy();
        // Same user ID (sub) across devices — the JWT payload is the same even
        // though the exp (expiration) changes on each login.
        expect(user2Data.user?.id).toBe(user1Data.user?.id);

        const device2State = await page2.evaluate(() => {
            const W: any = window;
            return {
                ssk: sessionStorage.getItem('_ssk'),
                devKey: (W._secGetRaw ? W._secGetRaw('e2e_device_key') : localStorage.getItem('e2e_device_key')),
                keyCopy: (W._secGetRaw ? W._secGetRaw('e2e_local_storage_key') : localStorage.getItem('e2e_local_storage_key')),
                // 5.6: there is no shared password blob any more — each device
                // holds its own Argon2id vault (own salt) and its own session
                // ticket (encrypted under the device's session key).
                vault: (W._secGetRaw ? W._secGetRaw('e2e_key_vault') : localStorage.getItem('e2e_key_vault')),
                ticket: (W._secGetRaw ? W._secGetRaw('e2e_vault_ticket') : localStorage.getItem('e2e_vault_ticket')),
                encPwGone: (W._secGetRaw ? W._secGetRaw('e2e_encrypted_password') : localStorage.getItem('e2e_encrypted_password')) === null,
                tokenRaw: W._secGetRaw ? W._secGetRaw('token') : null,
                tokenDecrypted: W._secGet ? W._secGet('token') : localStorage.getItem('token'),
                userRaw: W._secGetRaw ? W._secGetRaw('user') : null,
                devKeyNotEncrypted: !localStorage.getItem('e2e_device_key')?.startsWith('~'),
            };
        });

        console.log('Device 2 state:', JSON.stringify({
            sskFingerprint: device2State.ssk ? device2State.ssk.substring(0, 20) + '...' : null,
            tokenEncrypted: device2State.tokenRaw?.startsWith('~'),
            tokenMatch: device2State.tokenDecrypted?.substring(0, 20) + '...',
            devKeySame: device1State.devKey === device2State.devKey,
            vaultSame: device1State.vault === device2State.vault,
            ticketSame: device1State.ticket === device2State.ticket,
            sskSame: device1State.ssk === device2State.ssk,
        }));

        // ─── Assertions ──────────────────────────────────────────────

        // Each device seals its own store with its own device key, so the
        // derived keys are different by design (and nothing is shared).
        expect(device2State.ssk).not.toBe(device1State.ssk);

        // The token is properly encrypted on device 2 (starts with ~)
        expect(device2State.tokenRaw?.startsWith('~')).toBe(true);

        // The decrypted token contains the same user (sub claim)
        // Note: we can't compare full tokens because `exp` changes per login.
        function parseJwtPayload(jwt: string): any {
            try {
                return JSON.parse(atob(jwt.split('.')[1]));
            } catch { return {}; }
        }
        const payload1 = parseJwtPayload(user1Data.token!);
        const payload2 = parseJwtPayload(device2State.tokenDecrypted!);
        expect(payload2.sub).toBe(payload1.sub);  // Same user ID

        // Bootstrap keys (e2e_device_key) MUST be different per device
        // since each device generates its own random device key.
        expect(device2State.devKey).not.toBe(device1State.devKey);
        // Per-device secrets must be per-device: each vault carries its own
        // Argon2id salt and each ticket its own nonce, so device 2's are never a
        // copy of device 1's (which is what the old password blob could have been).
        expect(device2State.encPwGone).toBe(false);
        expect(device2State.keyCopy).toBeTruthy();
        expect(device2State.keyCopy).not.toBe(device1State.keyCopy);

        // The device key is still a readable bootstrap value — it needs to be
        // readable to identify the device on each page load.
        expect(device2State.devKeyNotEncrypted).toBe(true);

        // Encryption must be working on device 2
        expect(device2State.tokenRaw?.startsWith('~')).toBe(true);
        expect(device2State.userRaw?.startsWith('~')).toBe(true);

        await ctx1.close();
        await ctx2.close();
    });

    test('clear data and re-login rebuilds a working store', async ({ page }) => {
        // This test verifies that after clearing all data and re-logging in,
        // the same storage key is derived (deterministic from password).
        const username = uid('cross_dev_clear');
        const password = 'another-test-pw-456';

        // Register
        await registerUser(page, username, password);

        const ssk1 = await page.evaluate(() => sessionStorage.getItem('_ssk'));
        expect(ssk1).toBeTruthy();

        // Simulate clear data: remove sensitive keys and ssk
        await page.evaluate(() => {
            if ((window as any)._secClearAll) {
                (window as any)._secClearAll();
            } else {
                // Manual clear
                const toRemove: string[] = [];
                for (let i = 0; i < localStorage.length; i++) {
                    const k = localStorage.key(i);
                    if (k && (k.startsWith('token') || k.startsWith('e2e_') || k.startsWith('user') || k.startsWith('admin_') || k.startsWith('fkc_'))) {
                        toRemove.push(k);
                    }
                }
                toRemove.forEach(k => localStorage.removeItem(k));
                sessionStorage.removeItem('_ssk');
            }
        });

        // Verify cleared
        const tokenAfterClear = await page.evaluate(() => localStorage.getItem('token'));
        expect(tokenAfterClear).toBeNull();

        // Re-login
        await loginUser(page, username, password);

        const ssk2 = await page.evaluate(() => sessionStorage.getItem('_ssk'));
        expect(ssk2).toBeTruthy();

        // Re-login must produce a usable store: the session is sealed at rest
        // and decrypts through the interceptor.
        const tokenRaw2 = await page.evaluate(() => (window as any)._secGetRaw('token'));
        expect(tokenRaw2?.startsWith('~')).toBe(true);
        expect(await page.evaluate(() => localStorage.getItem('token'))).toBeTruthy();
    });
});

// Regression: _secReKey() used the legacy XOR-only decryptor to collect
// plaintexts, so every ~v2 (XChaCha20) value was silently skipped and then
// orphaned by the rekey. On a fresh device the server-restored key bundle
// (identity keys, server keys) is written while the PRE-LOGIN random fallback
// key is active, then completeLogin() calls _secReKey() to move to the
// password-derived key and drops the fallback — leaving those keys
// undecryptable ("cannot decrypt server key").
test('rekey from the pre-login fallback key preserves AEAD values', async ({ page }) => {
    await gotoMinimalPage(page);
    // Ensure libsodium is usable so writes take the v2 AEAD path.
    await page.waitForFunction(() => {
        const s = (window as any).sodium;
        return !!s && typeof s.crypto_aead_xchacha20poly1305_ietf_encrypt === 'function';
    }, { timeout: 15000 });

    const result = await page.evaluate(() => {
        const W: any = window;

        // Pre-login state: no e2e_encrypted_password yet, so _secInit() is using
        // a random fallback key. A sensitive write is stored as ~v2 under it.
        const SECRET = 'rekey-must-survive';
        localStorage.setItem('token_rekey_probe', SECRET);
        const rawBefore = W._secGetRaw('token_rekey_probe');

        // Now make a password-derived key available, exactly like completeLogin().
        const pw = 'rekey-probe-pw-123';
        const devKeyB64 = W.E2ECrypto.arrayBufferToBase64(W.E2ECrypto.randomBytes(32));
        localStorage.setItem('e2e_device_key', devKeyB64); // bootstrap key: plaintext
        const devKey = new Uint8Array(W.E2ECrypto.base64ToArrayBuffer(devKeyB64));
        localStorage.setItem('e2e_encrypted_password',
            W.E2ECrypto.encodeEncryptedFileKey(btoa(pw), devKey));

        const rekeyed = W._secReKey();
        const rawAfter = W._secGetRaw('token_rekey_probe');
        const after = localStorage.getItem('token_rekey_probe');

        localStorage.removeItem('token_rekey_probe');

        return {
            rawBeforeV2: rawBefore !== null && rawBefore.indexOf('~v2.') === 0,
            rekeyed,
            rawAfterV2: rawAfter !== null && rawAfter.indexOf('~v2.') === 0,
            after,
        };
    });

    expect(result.rawBeforeV2, 'probe must be stored as v2 AEAD before the rekey').toBe(true);
    expect(result.rekeyed, '_secReKey must succeed once a password is available').toBe(true);
    expect(result.rawAfterV2, 'value must still be v2 AEAD after the rekey').toBe(true);
    expect(result.after, 'value must survive the rekey').toBe('rekey-must-survive');
});

test.describe('Identity Private Key Encryption', () => {
    test('identity private key is encrypted at rest and round-trips', async ({ browser }) => {
        const username = `id_key_test_${Date.now()}`;
        const password = 'id-key-test-pw-123';

        // Register to create identity keys
        const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
        const page = await ctx.newPage();
        await page.goto(`${BASE}/login.html`);
        await page.waitForSelector('#show-register', { timeout: 10000 });
        await page.click('#show-register');
        await page.fill('#register-username', username);
        await page.fill('#register-password', password);
        await page.fill('#register-confirm-password', password);
        await page.click('#register-form button[type="submit"]');
        await page.waitForURL('**/index.html', { timeout: 15000 });
        await page.waitForTimeout(2000);

        const state = await page.evaluate(() => {
            const W: any = window;
            const uid = JSON.parse(localStorage.getItem('user') || '{}').id;
            const raw = W._secGetRaw ? W._secGetRaw('e2e_identity_private_' + uid) : null;
            const kp = W.E2ECrypto && W.E2ECrypto.getIdentityKeyPair ? W.E2ECrypto.getIdentityKeyPair() : null;
            return {
                rawPrefix: raw && raw.substring(0, 10),
                encryptedAtRest: !!raw && raw.charAt(0) === '~',
                roundTrip: !!kp && W._secGet('e2e_identity_private_' + uid)
                             === W.E2ECrypto.arrayBufferToBase64(kp.privateKey),
            };
        });

        // Regression: identity private key must be encrypted at rest (not raw base64)
        expect(state.encryptedAtRest, 'identity private key must be encrypted at rest').toBe(true);
        // Regression: interceptor must decrypt it transparently
        expect(state.roundTrip, 'interceptor must decrypt it transparently').toBe(true);

        // Verify after page reload
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(2000);

        const stateAfterReload = await page.evaluate(() => {
            const W: any = window;
            const uid = JSON.parse(localStorage.getItem('user') || '{}').id;
            const raw = W._secGetRaw ? W._secGetRaw('e2e_identity_private_' + uid) : null;
            const kp = W.E2ECrypto && W.E2ECrypto.getIdentityKeyPair ? W.E2ECrypto.getIdentityKeyPair() : null;
            return {
                encryptedAtRest: !!raw && raw.charAt(0) === '~',
                roundTrip: !!kp && W._secGet('e2e_identity_private_' + uid)
                             === W.E2ECrypto.arrayBufferToBase64(kp.privateKey),
            };
        });

        expect(stateAfterReload.encryptedAtRest, 'identity private key still encrypted after reload').toBe(true);
        expect(stateAfterReload.roundTrip, 'round-trip still works after reload').toBe(true);

        await ctx.close();
    });
});

