// Item 10: voice signaling never accepts plaintext SDP/ICE, even with no key.
import { test, expect } from '@playwright/test';

const BASE = process.env.E2E_TEST_BASE_URL || 'https://localhost:3443';
const PASSWORD = 'testpass1234';

test.describe('voice signaling plaintext rejection (item 10)', () => {
  test('plaintext signaling is rejected before and after a room key exists', async ({ page }) => {
    test.setTimeout(120000);
    await page.goto(`${BASE}/login.html`);
    await page.evaluate(() => localStorage.clear());
    await page.goto(`${BASE}/login.html`);
    await page.waitForSelector('#show-register', { timeout: 20000 });
    await page.click('#show-register');
    await page.fill('#register-username', 'vsig_' + Date.now());
    await page.fill('#register-password', PASSWORD);
    await page.fill('#register-confirm-password', PASSWORD);
    await page.click('#register-form button[type="submit"]');
    await page.waitForURL('**/index.html', { timeout: 60000 });
    await page.waitForSelector('#current-user', { timeout: 20000 });

    const r = await page.evaluate(() => {
      const v = (window as any).VoiceManager;
      const d = v._debug;
      const plain = { type: 'offer', sdp: 'PLAINTEXT-SDP' };
      const rejectedWithoutKey = d.decryptSignalPayload(plain) === null;
      // A real encrypted signal still round-trips once room material exists.
      d.state.roomKeyB64 = (window as any).E2ECrypto.arrayBufferToBase64((window as any).E2ECrypto.randomBytes(32));
      d.state.channelId = 'voice-test-room';
      const enc = d.encryptSignalPayload({ type: 'offer', sdp: 'SECRET-SDP' });
      const dec = d.decryptSignalPayload(enc);
      const rejectedWithKey = d.decryptSignalPayload(plain) === null;
      return { rejectedWithoutKey, rejectedWithKey, roundTrip: !!(dec && dec.sdp === 'SECRET-SDP') };
    });
    expect(r.rejectedWithoutKey).toBe(true);
    expect(r.rejectedWithKey).toBe(true);
    expect(r.roundTrip).toBe(true);
  });
});
