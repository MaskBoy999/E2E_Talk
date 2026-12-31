// F10 — file chunks authenticate the file id and the file's total chunk count,
// not just the chunk index. With `chunk:<i>` alone a host could truncate an
// attachment or avatar to any whole number of chunks and every surviving chunk
// still verified.
//
// There is exactly one form: no unbound (pre-F10) ciphertext is readable and no
// caller can produce it. Every uploader — /api/files chunks, profile pictures,
// stickers, banners and the vault — must know the file id before it encrypts.
import { test, expect, type Page } from '@playwright/test';

const BASE = process.env.E2E_TEST_BASE_URL || 'https://localhost:3443';

/** Load just crypto.js (present on login.html) without needing an account. */
async function openCryptoPage(page: Page) {
    await page.goto(`${BASE}/login.html`);
    await page.waitForFunction(() => !!(window as any).E2ECrypto, null, { timeout: 30000 });
}

test.describe('F10 — chunk AAD binds file id and total chunk count', () => {
    test('bound chunks round-trip, cross-file reuse fails, and the unbound form is gone', async ({ page }) => {
        test.setTimeout(120000);
        await openCryptoPage(page);

        const r = await page.evaluate(() => {
            const C = (window as any).E2ECrypto;
            const key = C.generateFileKey();
            const same = (a: Uint8Array, b: Uint8Array) =>
                a.length === b.length && a.every((v, i) => v === b[i]);
            const fails = (fn: () => unknown) => { try { fn(); return false; } catch (_) { return true; } };

            // --- chunk level: small payloads, real chunking is irrelevant here.
            const pt = [new Uint8Array(1000).fill(7), new Uint8Array(1000).fill(8), new Uint8Array(500).fill(9)];
            const v2 = pt.map((c, i) => new Uint8Array(C.encryptFileChunk(key, c, i, 'file-abc', 3)));

            const v2ok = v2.every((c, i) =>
                same(new Uint8Array(C.decryptFileChunk(key, c, i, 'file-abc', 3)), pt[i]));
            const wrongId = fails(() => C.decryptFileChunk(key, v2[0], 0, 'file-xyz', 3));
            const wrongTotal = fails(() => C.decryptFileChunk(key, v2[0], 0, 'file-abc', 2));
            const wrongIndex = fails(() => C.decryptFileChunk(key, v2[0], 1, 'file-abc', 3));

            // No id on either side: the old shapes must be refused outright, not
            // silently accepted with an unbound AAD.
            const encryptNoId = fails(() => C.encryptFileChunk(key, pt[0], 0));
            const encryptNoIndex = fails(() => C.encryptFileChunk(key, pt[0], undefined, 'file-abc', 3));
            const decryptNoId = fails(() => C.decryptFileChunk(key, v2[0], 0));

            // --- decryptFile: single entry point used by the file viewers. It
            // derives totalChunks from the ciphertext using the shared chunk size.
            const P = C.FILE_CHUNK_PLAINTEXT;
            const big = [new Uint8Array(P).fill(1), new Uint8Array(P).fill(2), new Uint8Array(100).fill(3)];
            const join = (cs: Uint8Array[]) => {
                const n = cs.reduce((s, c) => s + c.length, 0);
                const out = new Uint8Array(n);
                let o = 0;
                for (const c of cs) { out.set(c, o); o += c.length; }
                return out;
            };
            const expectPt = join(big);
            const chunks = big.map((c, i) => new Uint8Array(C.encryptFileChunk(key, c, i, 'file-big', 3)));
            const bigV2 = join(chunks);

            const fileOk = same(new Uint8Array(C.decryptFile(key, bigV2, 'file-big')), expectPt);
            const fileSwap = fails(() => C.decryptFile(key, bigV2, 'file-other'));
            const fileNoId = fails(() => C.decryptFile(key, bigV2));
            // A host that drops the last chunk: the shorter file derives total=2,
            // and chunk 0 was authenticated with total=3.
            const truncated = fails(() => C.decryptFile(key, join(chunks.slice(0, 2)), 'file-big'));
            // A single-chunk file (most avatars/stickers) still opens.
            const tiny = new Uint8Array(32).fill(5);
            const tinyOk = same(
                new Uint8Array(C.decryptFile(key, new Uint8Array(C.encryptFileChunk(key, tiny, 0, 'file-tiny', 1)), 'file-tiny')),
                tiny);

            return {
                v2ok, wrongId, wrongTotal, wrongIndex,
                encryptNoId, encryptNoIndex, decryptNoId,
                fileOk, fileSwap, fileNoId, truncated, tinyOk,
            };
        });

        expect(r.v2ok, 'bound chunks round-trip').toBe(true);
        expect(r.wrongId, 'another file id must not open the chunk').toBe(true);
        expect(r.wrongTotal, 'a file with fewer chunks than bound must not open').toBe(true);
        expect(r.wrongIndex, 'the chunk index is still bound').toBe(true);
        expect(r.encryptNoId, 'encrypting without a file id must throw').toBe(true);
        expect(r.encryptNoIndex, 'encrypting without a chunk index must throw').toBe(true);
        expect(r.decryptNoId, 'decrypting without a file id must throw').toBe(true);
        expect(r.fileOk, 'decryptFile opens a bound file').toBe(true);
        expect(r.fileSwap, 'decryptFile refuses another file id').toBe(true);
        expect(r.fileNoId, 'decryptFile refuses a missing file id').toBe(true);
        expect(r.truncated, 'decryptFile refuses a truncated file').toBe(true);
        expect(r.tinyOk, 'a single-chunk file still opens').toBe(true);
    });
});
