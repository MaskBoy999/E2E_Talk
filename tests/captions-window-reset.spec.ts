// A 30-second caption window is re-decoded every few seconds. When a pause ends
// an utterance, the audio that produced the line must leave the window: keeping
// it meant a later decode returned the finished sentence again, and if the model
// reworded the join the de-duplicator could not strip it — the next line came
// out as the old sentence glued to the new one ("only sometimes", because a long
// enough pause reset things by luck). This drives the real commit path with a
// stand-in worker and checks the window is emptied.
import { test, expect, type Page } from '@playwright/test';

const BASE = process.env.E2E_TEST_BASE_URL || 'https://localhost:3443';

async function register(page: Page) {
    const username = `capwin_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    await page.goto(`${BASE}/login.html`);
    await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
    await page.goto(`${BASE}/login.html`);
    await page.waitForSelector('#show-register', { timeout: 20000 });
    await page.click('#show-register');
    await page.waitForSelector('#register-form', { state: 'visible' });
    await page.fill('#register-username', username);
    await page.fill('#register-password', 'testpass1234');
    await page.fill('#register-confirm-password', 'testpass1234');
    await page.click('#register-form button[type="submit"]');
    await page.waitForURL('**/index.html', { timeout: 60000 });
    await page.waitForSelector('#current-user', { timeout: 20000 });
}

/** Deterministic stand-in for the whisper worker: fixes the model cost away. */
async function installFakeWorker(page: Page) {
    await page.addInitScript(() => {
        class FakeWorker {
            onmessage: ((ev: any) => void) | null = null;
            onerror: ((ev: any) => void) | null = null;
            postMessage(msg: any) {
                if (msg && msg.type === 'warm') {
                    setTimeout(() => this.onmessage &&
                        this.onmessage({ data: { type: 'ready', device: 'wasm', threads: 1, isolated: true, model: 'tiny' } }), 0);
                } else if (msg && msg.type === 'transcribe') {
                    setTimeout(() => this.onmessage &&
                        this.onmessage({ data: { type: 'result', id: msg.id, speaker: msg.speaker, text: 'hello world' } }), 0);
                }
            }
            terminate() {}
        }
        (window as any).Worker = FakeWorker;
    });
}

test.describe('caption window resets after a final line', () => {
    test('a committed utterance drops the audio that produced it', async ({ page }) => {
        await installFakeWorker(page);
        await register(page);

        const speech = await page.evaluate(() => {
            const n = 16000;                     // 1 s
            const a = new Float32Array(n);
            for (let i = 0; i < n; i++) a[i] = 0.2 * Math.sin(2 * Math.PI * 220 * i / 16000);
            return Array.from(a);
        });

        await page.evaluate((samples) => {
            const c = (window as any).__captions;
            c.start();
            // Pretend the model is warm: the first real utterance is queued
            // (and committed) only once the worker reports ready.
            c._setModelReadyForTest();
            c._feedForTest('u1', 'Alice', new Float32Array(samples), 16000);
        }, speech);

        await page.waitForFunction(() => (window as any).__captions.lines().length === 1, null, { timeout: 10000 });
        await page.waitForTimeout(150);

        const state = await page.evaluate(() => {
            const c = (window as any).__captions;
            return {
                lines: c.lines(),
                windowSamples: c._windowSamples('u1'),
            };
        });
        expect(state.lines[0].text).toBe('hello world');
        expect(state.lines[0].final).toBe(true);
        // The samples that produced this final line are gone, so the next
        // decode starts from fresh speech instead of the same sentence.
        expect(state.windowSamples).toBe(0);
    });
});
