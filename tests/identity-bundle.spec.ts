// Item 4: every identity bundle (X25519 + ML-KEM-768) is signed by the
// account's hybrid login key and verified before use. A tampered key, username
// or signature must fail verification, and the fingerprint/SAS must cover both
// identity halves.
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
  return await page.evaluate(() => JSON.parse(localStorage.getItem('user') || '{}'));
}

test.describe('signed identity bundles (item 4)', () => {
  test('client verifies the signed bundle and rejects any tampering', async ({ page }) => {
    test.setTimeout(120000);
    const username = 'idbundle_' + Date.now();
    const me = await register(page, username);
    const r = await page.evaluate(async (id: string) => {
      const E = (window as any).E2ECrypto;
      const res = await authFetch('/api/identity/' + encodeURIComponent(id));
      const data = await res.json();
      const good = await E.verifyIdentityBundle(data);
      const badPq = await E.verifyIdentityBundle({
        ...data,
        identity_pq_public_key: E.arrayBufferToBase64(new Uint8Array(1184).fill(3)),
      });
      const badX = await E.verifyIdentityBundle({
        ...data,
        identity_public_key: E.arrayBufferToBase64(new Uint8Array(32).fill(4)),
      });
      const badUser = await E.verifyIdentityBundle({ ...data, username: data.username + '_x' });
      const badSig = await E.verifyIdentityBundle({ ...data, identity_signature: '{}' });
      const fp = E.computeIdentityFingerprint(data.identity_public_key, data.identity_pq_public_key);
      const fpChanged = E.computeIdentityFingerprint(
        data.identity_public_key,
        E.arrayBufferToBase64(new Uint8Array(1184).fill(3))
      );
      const before = await E.IdentityFingerprintProbe?.();
      return { good, badPq, badX, badUser, badSig, fp, fpChanged, username: data.username };
    }, me.id);
    expect(r.username).toBe(username);
    expect(r.good, 'valid signed bundle verifies').toBe(true);
    expect(r.badPq, 'tampered PQ key is rejected').toBe(false);
    expect(r.badX, 'tampered X25519 key is rejected').toBe(false);
    expect(r.badUser, 'bundle bound to another username is rejected').toBe(false);
    expect(r.badSig, 'missing/empty signature is rejected').toBe(false);
    expect(r.fp).not.toBe(r.fpChanged);
  });

  test('device SAS changes when either identity half changes', async ({ page }) => {
    test.setTimeout(120000);
    await register(page, 'idsas_' + Date.now());
    const r = await page.evaluate(async () => {
      const E = (window as any).E2ECrypto;
      const me = JSON.parse(localStorage.getItem('user') || '{}');
      const res = await authFetch('/api/identity/' + encodeURIComponent(me.id));
      const data = await res.json();
      const mine = E.arrayBufferToBase64(E.getIdentityKeyPair().publicKey);
      const myPq = E.getIdentityPqPublicKeyB64();
      const f = (x: string, pq: string) =>
        (window as any).__deviceVerify.sasFromFingerprints(
          E.computeIdentityFingerprint(mine, myPq),
          E.computeIdentityFingerprint(x, pq)
        );
      const a = f(data.identity_public_key, data.identity_pq_public_key);
      const changedPq = E.arrayBufferToBase64(new Uint8Array(1184).fill(9));
      const b = f(data.identity_public_key, changedPq);
      return { a, b };
    });
    expect(r.a.digits).not.toBe(r.b.digits);
  });
});
