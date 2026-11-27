import { test, expect } from '@playwright/test';

// Boot contract: by the time the app document fires DOMContentLoaded, the
// post-quantum layer is available.
//
// The bug this pins: the ML-KEM/ML-DSA modules used to be loaded only by a
// dynamic import that starts when the document runs it, so after a navigation
// there was a window in which `pqAvailable()` was false. A key wrap in that
// window is refused by design (`envelopeEncrypt` must never write a
// classical-only envelope for a peer that has a PQ key) — which, in the app,
// meant the first action after the login → index.html redirect (create a
// server, send a message) could fail with "Post-quantum layer not ready".
// index.html now loads pq-preload.js as a deferred module script, which the
// browser must finish before DOMContentLoaded.
//
// The delay below is what makes the race deterministic instead of incidental:
// on loopback the import usually wins, which is why the data-loss spec only
// failed sometimes.
const BASE = 'https://localhost:3443';

test('the PQ layer is ready at DOMContentLoaded even when its modules are slow', async ({ page }) => {
    test.setTimeout(60000);

    // Slow the vendored PQ modules down so a document that only starts its
    // import at script-load time cannot possibly have finished by
    // DOMContentLoaded.
    await page.route('**/libs/noble-post-quantum-*.js', async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 900));
        await route.continue();
    });

    // An unauthenticated boot redirects index.html → login.html, which destroys
    // the first document's context (and the app clears sessionStorage on the
    // way), so each document reports into Node as it becomes interactive.
    const reported = new Map<string, boolean>();
    await page.exposeFunction('__pqReport', (path: string, ready: boolean) => {
        reported.set(path, ready);
    });
    await page.addInitScript(() => {
        document.addEventListener('DOMContentLoaded', () => {
            const E = (window as any).E2ECrypto;
            (window as any).__pqReport(location.pathname, !!(E && E.pqAvailable()));
        });
    });

    await page.goto(`${BASE}/index.html`, { waitUntil: 'domcontentloaded' });
    await page.waitForURL('**/login.html', { timeout: 20000 });

    await expect.poll(() => reported.get('/index.html')).toBe(true);
});
