// Item 5: server-key envelopes are bound to (server id, key version) and the
// client refuses to roll a stored server key back to an older version.
import { test, expect, type Page } from '@playwright/test';

const BASE = process.env.E2E_TEST_BASE_URL || 'https://localhost:3443';
const PASSWORD = 'testpass1234';

async function register(page: Page, username: string) {
  await page.goto(`${BASE}/login.html`);
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${BASE}/login.html`);
  await page.waitForSelector('#show-register', { timeout: 20000 });
  await page.click('#show-register');
  await page.waitForSelector('#register-form', { state: 'visible' });
  await page.fill('#register-username', username);
  await page.fill('#register-password', PASSWORD);
  await page.fill('#register-confirm-password', PASSWORD);
  await page.click('#register-form button[type="submit"]');
  await page.waitForURL('**/index.html', { timeout: 60000 });
  await page.waitForSelector('#current-user', { timeout: 20000 });
}

test.describe('server key binding and rollback protection (item 5)', () => {
  test('server-key envelope opens only with the same server id and version', async ({ page }) => {
    test.setTimeout(120000);
    await register(page, 'skbind_' + Date.now());
    const r = await page.evaluate(async () => {
      const E = (window as any).E2ECrypto;
      const identity = E.getIdentityKeyPair();
      const key = E.generateSymmetricKey();
      const enc = (sid: string, version: number) =>
        E.envelopeEncrypt(key, identity.publicKey, identity.privateKey, null, 'server-key', E.serverKeyBinding(sid, version));
      const dec = (ciphertext: string, nonce: string, sid: string, version: number) =>
        E.envelopeDecrypt(ciphertext, identity.privateKey, identity.publicKey, nonce, null, E.serverKeyBinding(sid, version));
      const good = enc('srv-a', 3);
      let goodOpened = false, wrongServer = false, wrongVersion = false, noBinding = false;
      try { goodOpened = dec(good.ciphertext, good.nonce, 'srv-a', 3).length === key.length; } catch (_) {}
      try { dec(good.ciphertext, good.nonce, 'srv-b', 3); wrongServer = true; } catch (_) {}
      try { dec(good.ciphertext, good.nonce, 'srv-a', 4); wrongVersion = true; } catch (_) {}
      try { E.envelopeDecrypt(good.ciphertext, identity.privateKey, identity.publicKey, good.nonce); noBinding = true; } catch (_) {}
      return { goodOpened, wrongServer, wrongVersion, noBinding };
    });
    expect(r.goodOpened).toBe(true);
    expect(r.wrongServer).toBe(false);
    expect(r.wrongVersion).toBe(false);
    expect(r.noBinding).toBe(false);
  });

  test('stored server key cannot be replaced by an older or conflicting version', async ({ page }) => {
    test.setTimeout(120000);
    await register(page, 'skroll_' + Date.now());
    const r = await page.evaluate(async () => {
      const E = (window as any).E2ECrypto;
      const k1 = E.generateSymmetricKey();
      const k2 = E.generateSymmetricKey();
      const k3 = E.generateSymmetricKey();
      const sid = 'srv-roll-' + Date.now();
      E.saveServerKey(sid, k1, 1);
      E.saveServerKey(sid, k2, 3);
      const rollbackAccepted = E.saveServerKey(sid, k3, 2);
      const stillVersion = E.getServerKeyVersion(sid);
      const stillK2 = E.arrayBufferToBase64(E.getServerKey(sid)) === E.arrayBufferToBase64(k2);
      const sameVersionSameKey = E.saveServerKey(sid, k2, 3);
      let conflictRejected = false;
      try { E.saveServerKey(sid, k3, 3); } catch (_) { conflictRejected = true; }
      return { rollbackAccepted, stillVersion, stillK2, sameVersionSameKey, conflictRejected };
    });
    expect(r.rollbackAccepted).toBe(false);
    expect(r.stillVersion).toBe(3);
    expect(r.stillK2).toBe(true);
    expect(r.sameVersionSameKey).toBe(true);
    expect(r.conflictRejected).toBe(true);
  });
});
