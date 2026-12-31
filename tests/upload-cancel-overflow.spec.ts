import { test, expect, type Page } from '@playwright/test';

const BASE = 'https://localhost:3443';

async function registerAndSetup(page: Page) {
    const ts = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    await page.goto(`${BASE}/login.html`);
    await page.evaluate(() => { localStorage.clear(); });
    await page.goto(`${BASE}/login.html`);
    await page.waitForSelector('#show-register', { timeout: 10000 });
    await page.click('#show-register');
    await page.waitForSelector('#register-confirm-password', { state: 'visible', timeout: 5000 });
    await page.fill('#register-username', `up_${ts}`);
    await page.fill('#register-password', 'testpass123');
    await page.fill('#register-confirm-password', 'testpass123');
    await page.click('#register-form button[type="submit"]');
    await page.waitForURL('**/index.html', { timeout: 15000 });
    await page.waitForFunction(() => {
        const ws = (window as any).ws;
        return ws && ws.readyState === 1;
    }, { timeout: 15000 });
    // Wait for startup initialization (incl. enterDmView) to finish so the
    // message list is not wiped out from under a test that injects into it.
    await page.waitForFunction(() => {
        const o = document.getElementById('loading-overlay');
        return !o || o.classList.contains('fade-out');
    }, { timeout: 15000 });
    await page.waitForTimeout(400);
}

test.describe('attachment cards and upload cancel', () => {
    test('a long file name and mime type never widen the message list', async ({ page }) => {
        await page.setViewportSize({ width: 380, height: 720 });
        await registerAndSetup(page);

        await page.evaluate(() => {
            const longName = 'P'.repeat(300) + '.docx';
            const longMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
            const card = (window as any).buildFileCardHtml({
                file_id: 'test-file-id',
                file_key: 'test-key',
                filename: longName,
                mime_type: longMime,
                file_size: 123456,
            });
            const list = document.getElementById('message-list') as HTMLElement;
            const msg = document.createElement('div');
            msg.className = 'message';
            msg.id = 'overflow-probe';
            msg.innerHTML =
                '<div class="avatar">T</div>' +
                '<div class="content">' +
                    '<div class="header"><span class="display-name">Tester</span></div>' +
                    card +
                '</div>';
            list.appendChild(msg);
        });

        await page.waitForTimeout(100);

        const metrics = await page.evaluate(() => {
            const list = document.getElementById('message-list') as HTMLElement;
            const card = document.querySelector('#overflow-probe .file-card') as HTMLElement;
            const name = document.querySelector('#overflow-probe .file-name') as HTMLElement;
            return {
                listScroll: list.scrollWidth,
                listClient: list.clientWidth,
                cardRight: card.getBoundingClientRect().right,
                listRight: list.getBoundingClientRect().right,
                docScroll: document.documentElement.scrollWidth,
                viewport: window.innerWidth,
                wrap: getComputedStyle(name).overflowWrap,
            };
        });

        expect(metrics.listScroll, 'the message list must not scroll sideways').toBeLessThanOrEqual(metrics.listClient + 1);
        expect(metrics.cardRight, 'the card must stay inside the list').toBeLessThanOrEqual(metrics.listRight + 1);
        expect(metrics.docScroll, 'the page must not gain a horizontal scrollbar').toBeLessThanOrEqual(metrics.viewport + 1);
        expect(metrics.wrap, '.file-name must break long tokens anywhere').toBe('anywhere');
    });

    test('Cancel aborts the transfer and deletes the partial upload', async ({ page }) => {
        await registerAndSetup(page);

        const result = await page.evaluate(async () => {
            const batch = {
                id: crypto.randomUUID(),
                controller: new AbortController(),
                cancelled: false,
                batchFileIds: [] as string[],
                inFlightFileId: null as string | null,
                filesToUpload: [] as any[],
                dest: null,
                totalFiles: 1,
                currentFile: 0,
                pct: 0,
                status: 'Uploading',
                active: true,
                modal: true,
                modalVisible: true,
            };
            _uploadBatches.push(batch);
            _uploadActivities = _uploadBatches;
            _uploadActivity = batch;
            _uploadFabPanelOpen = true;
            _renderUploadFab();

            const bytes = new Uint8Array(8 * 1024 * 1024);
            crypto.getRandomValues(bytes.subarray(0, 65536));
            const file = new File([bytes], 'cancel-me.bin', { type: 'application/octet-stream' });

            let outcome = 'pending';
            const uploaded = (window as any).uploadFileToServer(file, undefined, batch).then(
                () => { outcome = 'resolved'; },
                (e: any) => { outcome = 'rejected:' + (e && (e.name || e.message)); },
            );

            const deadline = Date.now() + 10000;
            while (!batch.inFlightFileId && outcome === 'pending' && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 20));
            }
            const fileId = batch.inFlightFileId;

            const cancelBtn = document.querySelector('[data-upload-batch-cancel="' + batch.id + '"]') as HTMLButtonElement | null;
            const clicked = !!cancelBtn;
            if (cancelBtn) cancelBtn.click();
            else (window as any).cancelUpload(batch);
            await uploaded;

            let gone = false;
            for (let i = 0; i < 50 && fileId; i++) {
                const res = await (window as any).authFetch('/api/files/' + encodeURIComponent(fileId) + '/download');
                if (res.status === 404) { gone = true; break; }
                await new Promise((r) => setTimeout(r, 100));
            }

            return { outcome, fileId, gone, clicked };
        });

        expect(result.clicked, 'the popup Cancel button must exist').toBe(true);
        expect(result.fileId, 'the upload must have reached the server before the cancel').toBeTruthy();
        expect(result.outcome, 'cancel must reject the upload instead of resolving it').toContain('rejected');
        expect(result.gone, 'the partial upload must be deleted from the server').toBe(true);
    });
});
