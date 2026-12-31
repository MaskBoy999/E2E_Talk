// File chunks are 512 KB of plaintext. Every upload and download path reads the
// one constant `E2ECrypto.FILE_CHUNK_PLAINTEXT`, and the server's chunk-count
// validation uses the same size (`FILE_CHUNK_PLAINTEXT_BYTES`). If the two
// drift apart, uploads are rejected or files decrypt with the wrong chunk
// count, so these tests pin the size, the split boundaries, and a real
// upload/download round-trip at a size larger than 256 KB.
import { test, expect, type Page } from '@playwright/test';

const BASE = process.env.E2E_TEST_BASE_URL || 'https://localhost:3443';
const CHUNK = 512 * 1024;
const AEAD_OVERHEAD = 40; // 16-byte tag + 24-byte nonce

async function openCryptoPage(page: Page) {
    await page.goto(`${BASE}/login.html`);
    await page.waitForFunction(() => !!(window as any).E2ECrypto, null, { timeout: 30000 });
}

async function registerUser(page: Page, username: string) {
    await page.goto(`${BASE}/login.html`);
    await page.waitForTimeout(500);
    await page.click('#show-register');
    await page.fill('#register-username', username);
    await page.fill('#register-password', 'password123');
    await page.fill('#register-confirm-password', 'password123');
    await page.click('#register-form button[type="submit"]');
    await page.waitForURL('**/index.html', { timeout: 15000 });
    await page.waitForSelector('#settings-btn', { state: 'visible', timeout: 10000 });
}

test.describe('file chunk size is 512 KB', () => {
    test('constant is 512 KB and decryptFile splits/joins at that boundary', async ({ page }) => {
        test.setTimeout(120000);
        await openCryptoPage(page);

        const r = await page.evaluate(({ chunk }) => {
            const C = (window as any).E2ECrypto;
            const key = C.generateFileKey();
            const same = (a: Uint8Array, b: Uint8Array) =>
                a.length === b.length && a.every((v, i) => v === b[i]);

            // Encrypt a plaintext of `size` bytes the same way the upload paths do.
            const build = (size: number, fileId: string) => {
                const totalChunks = Math.ceil(size / chunk);
                const lens: number[] = [];
                const parts: Uint8Array[] = [];
                for (let i = 0; i < totalChunks; i++) {
                    const start = i * chunk;
                    const end = Math.min(start + chunk, size);
                    const pt = new Uint8Array(end - start);
                    for (let j = 0; j < pt.length; j++) pt[j] = (start + j) & 0xff;
                    const enc = new Uint8Array(C.encryptFileChunk(key, pt, i, fileId, totalChunks));
                    lens.push(enc.length);
                    parts.push(enc);
                }
                const total = parts.reduce((s, p) => s + p.length, 0);
                const out = new Uint8Array(total);
                let off = 0;
                for (const p of parts) { out.set(p, off); off += p.length; }
                return { totalChunks, lens, ciphertext: out };
            };

            const plain = (size: number) => {
                const pt = new Uint8Array(size);
                for (let i = 0; i < size; i++) pt[i] = i & 0xff;
                return pt;
            };

            const atChunk = build(chunk, 'f1');
            const atChunkPlus1 = build(chunk + 1, 'f2');
            const atTwoChunks = build(2 * chunk, 'f3');
            const atTwoChunksPlus7 = build(2 * chunk + 7, 'f4');

            const ok: Record<string, boolean> = {};
            const cases: [string, number, { totalChunks: number, ciphertext: Uint8Array }, string][] = [
                ['atChunk', chunk, atChunk, 'f1'],
                ['atChunkPlus1', chunk + 1, atChunkPlus1, 'f2'],
                ['atTwoChunks', 2 * chunk, atTwoChunks, 'f3'],
                ['atTwoChunksPlus7', 2 * chunk + 7, atTwoChunksPlus7, 'f4'],
            ];
            for (const [name, size, built, id] of cases) {
                ok[name] = same(new Uint8Array(C.decryptFile(key, built.ciphertext, id)), plain(size));
            }

            // The old 256 KB layout must not decrypt: the chunk count derived
            // from the new full-chunk size does not match its tag AAD.
            const oldChunk = 256 * 1024;
            const oldParts: Uint8Array[] = [];
            const oldSize = 2 * oldChunk + 100;
            const oldTotal = Math.ceil(oldSize / oldChunk);
            for (let i = 0; i < oldTotal; i++) {
                const start = i * oldChunk;
                const end = Math.min(start + oldChunk, oldSize);
                const pt = new Uint8Array(end - start).fill(3);
                oldParts.push(new Uint8Array(C.encryptFileChunk(key, pt, i, 'old', oldTotal)));
            }
            const oldLen = oldParts.reduce((s, p) => s + p.length, 0);
            const oldJoined = new Uint8Array(oldLen);
            let off = 0;
            for (const p of oldParts) { oldJoined.set(p, off); off += p.length; }
            let oldRejected = false;
            try { C.decryptFile(key, oldJoined, 'old'); } catch (_) { oldRejected = true; }

            return {
                constant: C.FILE_CHUNK_PLAINTEXT,
                atChunk: { totalChunks: atChunk.totalChunks, lens: atChunk.lens },
                atChunkPlus1: { totalChunks: atChunkPlus1.totalChunks, lens: atChunkPlus1.lens },
                atTwoChunks: { totalChunks: atTwoChunks.totalChunks, lens: atTwoChunks.lens },
                atTwoChunksPlus7: { totalChunks: atTwoChunksPlus7.totalChunks, lens: atTwoChunksPlus7.lens },
                ok,
                oldRejected,
            };
        }, { chunk: CHUNK });

        expect(r.constant).toBe(CHUNK);
        expect(r.atChunk).toEqual({ totalChunks: 1, lens: [CHUNK + AEAD_OVERHEAD] });
        expect(r.atChunkPlus1).toEqual({ totalChunks: 2, lens: [CHUNK + AEAD_OVERHEAD, 1 + AEAD_OVERHEAD] });
        expect(r.atTwoChunks).toEqual({ totalChunks: 2, lens: [CHUNK + AEAD_OVERHEAD, CHUNK + AEAD_OVERHEAD] });
        expect(r.atTwoChunksPlus7).toEqual({ totalChunks: 3, lens: [CHUNK + AEAD_OVERHEAD, CHUNK + AEAD_OVERHEAD, 7 + AEAD_OVERHEAD] });
        expect(r.ok).toEqual({ atChunk: true, atChunkPlus1: true, atTwoChunks: true, atTwoChunksPlus7: true });
        expect(r.oldRejected, 'a 256 KB chunk layout must not decrypt').toBe(true);
    });

    test('upload sends >256 KB chunks and the server accepts and returns them', async ({ page }) => {
        test.setTimeout(120000);
        await registerUser(page, 'chunk512_' + Date.now());

        const size = 600000; // more than one 512 KB chunk, no longer three chunks
        const upload = await page.evaluate(async (size: number) => {
            const sent: { index: number, bodyLen: number }[] = [];
            const origFetch = window.fetch;
            window.fetch = function (url: string | Request, init?: any) {
                if (typeof url === 'string' && url.includes('/chunk/')) {
                    sent.push({
                        index: parseInt(url.split('/chunk/')[1]),
                        bodyLen: (init?.body as Uint8Array).length,
                    });
                }
                return origFetch.apply(this, arguments as any);
            };
            const data = new Uint8Array(size);
            for (let i = 0; i < size; i++) data[i] = (i * 31) & 0xff;
            const file = new File([data], 'big.png', { type: 'image/png' });
            try {
                const res = await (window as any).uploadBannerImage(file);
                return { ok: true, fileId: res.fileId as string, fileKey: res.fileKey as string, sent };
            } catch (e: any) {
                return { ok: false, error: e.message, sent };
            } finally {
                window.fetch = origFetch;
            }
        }, size);

        expect(upload.ok, upload.error || '').toBe(true);
        const sortedSent = upload.sent.slice().sort((a: any, b: any) => a.index - b.index);
        expect(sortedSent).toEqual([
            { index: 0, bodyLen: CHUNK + AEAD_OVERHEAD },
            { index: 1, bodyLen: size - CHUNK + AEAD_OVERHEAD },
        ]);

        const roundtrip = await page.evaluate(async (args: { fileId: string, fileKey: string, size: number }) => {
            const res = await authFetch('/api/files/' + args.fileId + '/download');
            if (!res.ok) return { ok: false, reason: 'HTTP ' + res.status };
            const ciphertext = new Uint8Array(await res.arrayBuffer());
            const key = new Uint8Array(E2ECrypto.base64ToArrayBuffer(args.fileKey));
            try {
                const dec = new Uint8Array(E2ECrypto.decryptFile(key, ciphertext, args.fileId));
                if (dec.length !== args.size) return { ok: false, reason: 'length ' + dec.length };
                for (let i = 0; i < dec.length; i++) {
                    if (dec[i] !== ((i * 31) & 0xff)) return { ok: false, reason: 'byte ' + i };
                }
                return { ok: true, ciphertextLen: ciphertext.length };
            } catch (e: any) {
                return { ok: false, reason: e.message };
            }
        }, { fileId: upload.fileId, fileKey: upload.fileKey, size });

        expect(roundtrip.ok, roundtrip.reason || '').toBe(true);
        expect(roundtrip.ciphertextLen).toBe(size + 2 * AEAD_OVERHEAD);
    });
});
