// Item 6: message ciphertext AAD binds conversation, sender and type.
import { test, expect } from '@playwright/test';

const BASE = process.env.E2E_TEST_BASE_URL || 'https://localhost:3443';
const PASSWORD = 'testpass1234';

test.describe('message ciphertext AAD (item 6)', () => {
  test('channel ciphertext cannot be replayed to another channel, sender or type', async ({ page }) => {
    test.setTimeout(120000);
    await page.goto(`${BASE}/login.html`);
    await page.evaluate(() => localStorage.clear());
    await page.goto(`${BASE}/login.html`);
    await page.waitForSelector('#show-register', { timeout: 20000 });
    await page.click('#show-register');
    await page.fill('#register-username', 'msgaad_' + Date.now());
    await page.fill('#register-password', PASSWORD);
    await page.fill('#register-confirm-password', PASSWORD);
    await page.click('#register-form button[type="submit"]');
    await page.waitForURL('**/index.html', { timeout: 60000 });
    await page.waitForSelector('#current-user', { timeout: 20000 });

    const r = await page.evaluate(() => {
      const E = (window as any).E2ECrypto;
      const key = E.generateSymmetricKey();
      const aad = E.messageAad('channel', 'chan-1', 'user-a');
      const enc = E.encryptMessage(JSON.stringify({ type: 'text', text: 'hello' }), key, aad);
      const ok = E.decryptMessage(enc.ciphertext, enc.nonce, key, E.messageAad('channel', 'chan-1', 'user-a'));
      let wrongChannel = false, wrongSender = false, wrongType = false;
      try { if (E.decryptMessage(enc.ciphertext, enc.nonce, key, E.messageAad('channel', 'chan-2', 'user-a'))) wrongChannel = true; } catch (_) {}
      try { if (E.decryptMessage(enc.ciphertext, enc.nonce, key, E.messageAad('channel', 'chan-1', 'user-b'))) wrongSender = true; } catch (_) {}
      try { if (E.decryptMessage(enc.ciphertext, enc.nonce, key, E.messageAad('dm', 'chan-1', 'user-a'))) wrongType = true; } catch (_) {}
      return { ok: !!ok && ok.includes('hello'), wrongChannel, wrongSender, wrongType };
    });
    expect(r.ok).toBe(true);
    expect(r.wrongChannel).toBe(false);
    expect(r.wrongSender).toBe(false);
    expect(r.wrongType).toBe(false);
  });

  test('DM ciphertext cannot be replayed to another DM or sender', async ({ page }) => {
    test.setTimeout(120000);
    await page.goto(`${BASE}/login.html`);
    await page.evaluate(() => localStorage.clear());
    await page.goto(`${BASE}/login.html`);
    await page.waitForSelector('#show-register', { timeout: 20000 });
    await page.click('#show-register');
    await page.fill('#register-username', 'dmaad_' + Date.now());
    await page.fill('#register-password', PASSWORD);
    await page.fill('#register-confirm-password', PASSWORD);
    await page.click('#register-form button[type="submit"]');
    await page.waitForURL('**/index.html', { timeout: 60000 });
    await page.waitForSelector('#current-user', { timeout: 20000 });

    const r = await page.evaluate(() => {
      const E = (window as any).E2ECrypto;
      const key = E.generateSymmetricKey();
      // DM keys are random per-conversation keys stored locally. Store the same
      // bytes under dm-2 so a wrong-DM decrypt fails on the AAD tag, not on a
      // missing key.
      E.saveDmKey('dm-1', key, 1);
      E.saveDmKey('dm-2', key, 1);
      const aad = E.messageAad('dm', 'dm-1', 'user-a');
      const enc = E.encryptDm('secret', 'dm-1', null, null, aad);
      const ok = E.decryptDm(enc.ciphertext, enc.nonce, 'dm-1', null, null, null, E.messageAad('dm', 'dm-1', 'user-a'));
      let wrongDm = false, wrongSender = false;
      try { if (E.decryptDm(enc.ciphertext, enc.nonce, 'dm-2', null, null, null, E.messageAad('dm', 'dm-2', 'user-a'))) wrongDm = true; } catch (_) {}
      try { if (E.decryptDm(enc.ciphertext, enc.nonce, 'dm-1', null, null, null, E.messageAad('dm', 'dm-1', 'user-b'))) wrongSender = true; } catch (_) {}
      return { ok, wrongDm, wrongSender };
    });
    expect(r.ok).toBe('secret');
    expect(r.wrongDm).toBe(false);
    expect(r.wrongSender).toBe(false);
  });
});
