import { test, expect } from '@playwright/test';
import { codeToken } from './code-helpers';

const BASE = process.env.E2E_TEST_BASE_URL || 'https://localhost:3443';

test.use({
    ignoreHTTPSErrors: true,
    launchOptions: {
        args: [
            '--use-fake-device-for-media-stream',
            '--use-fake-ui-for-media-stream',
            '--autoplay-policy=no-user-gesture-required',
            '--ignore-certificate-errors',
            '--enable-features=SharedArrayBuffer',
        ],
    },
});

/** The tiniest valid JPEG, so the page's `new Image()` decode path runs. */
const TINY_JPEG =
    '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a' +
    'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAA' +
    'AAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';

async function mockMedia(page: any) {
    await page.addInitScript(() => {
        (navigator.mediaDevices as any).getUserMedia = async (constraints: any) => {
            if (constraints && constraints.audio) {
                const ac = new (window as any).AudioContext();
                const osc = ac.createOscillator();
                osc.frequency.value = 300;
                const dest = ac.createMediaStreamDestination();
                osc.connect(dest);
                osc.start();
                return dest.stream;
            }
            const canvas = document.createElement('canvas');
            canvas.width = 320; canvas.height = 240;
            const ctx = canvas.getContext('2d')!;
            ctx.fillStyle = '#234';
            ctx.fillRect(0, 0, 320, 240);
            return (canvas as any).captureStream(10);
        };
    });
}

/** Linux desktop WebView: native capture, no browser Screen Capture API. */
async function installLinuxNativeBridge(page: any) {
    await page.addInitScript(() => {
        const channels: any[] = [];
        (window as any).__testChannels = channels;
        class Channel {
            onmessage: ((m: any) => void) | null = null;
            constructor() { channels.push(this); }
        }
        const invoked: any[] = [];
        (window as any).__testInvoked = invoked;
        (window as any).__TAURI__ = {
            core: {
                Channel,
                invoke: (cmd: string, args: any) => {
                    invoked.push({ cmd, args });
                    if (cmd === 'plugin:desktop-control|sources') {
                        return Promise.resolve([
                            { id: 'screen', kind: 'screen', name: 'Entire screen', width: 640, height: 480 },
                        ]);
                    }
                    return Promise.resolve(null);
                },
            },
        };
        Object.defineProperty(navigator, 'userAgent', {
            get: () => 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
            configurable: true,
        });
        try {
            Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
                value: undefined,
                configurable: true,
            });
        } catch (_) { /* already absent */ }
    });
}

async function registerUser(page: any, username: string) {
    await page.goto(`${BASE}/login.html`);
    await page.waitForTimeout(1000);
    if (page.url().includes('index.html')) {
        return await page.evaluate(() => ({
            token: localStorage.getItem('token'),
            user: JSON.parse(localStorage.getItem('user') || '{}'),
        }));
    }
    await page.click('#show-register');
    await page.waitForTimeout(500);
    await page.fill('#register-username', username);
    await page.fill('#register-password', 'password123');
    await page.fill('#register-confirm-password', 'password123');
    await page.click('#register-form button[type="submit"]');
    await page.waitForURL('**/index.html', { timeout: 30000 });
    await page.waitForSelector('#settings-btn', { state: 'visible', timeout: 10000 });
    return await page.evaluate(() => ({
        token: localStorage.getItem('token'),
        user: JSON.parse(localStorage.getItem('user') || '{}'),
    }));
}

async function waitForWs(page: any, maxRetries = 60) {
    return await page.evaluate((maxRetries: number) => {
        return new Promise((resolve) => {
            let tries = 0;
            const check = () => {
                tries++;
                if (typeof (window as any).ws !== 'undefined' && (window as any).ws && (window as any).ws.readyState === WebSocket.OPEN) resolve(true);
                else if (tries >= maxRetries) resolve(false);
                else setTimeout(check, 200);
            };
            setTimeout(check, 500);
        });
    }, maxRetries);
}

async function createServerWithVoiceChannel(page: any, token: string) {
    const ts = Date.now();
    const inviteCode = 'AE2E' + ts;
    const prep = await page.evaluate(async ({ inviteCode }: { inviteCode: string }) => {
        const E = (window as any).E2ECrypto;
        const symKey = E.generateSymmetricKey();
        const encName = E.aeadEncrypt('Linux Screen Test Server', symKey);
        const encCh = E.aeadEncrypt('voice', symKey);
        return {
            encrypted_name: encName.ciphertext,
            name_nonce: encName.nonce,
            channel_encrypted_name: encCh.ciphertext,
            channel_name_nonce: encCh.nonce,
            invite_code_token: E2ECrypto.codeToken(inviteCode),
        };
    }, { inviteCode });

    const srv = await (await page.request.post(`${BASE}/api/servers`, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        data: {
            invite_code_token: codeToken(inviteCode),
            encrypted_name: prep.encrypted_name,
            name_nonce: prep.name_nonce,
            channel_encrypted_name: prep.channel_encrypted_name,
            channel_name_nonce: prep.channel_name_nonce,
        },
    })).json();
    const serverId = srv.id;

    await page.evaluate(async ({ serverId }: { serverId: string }) => {
        const E = (window as any).E2ECrypto;
        const symKey = E.generateSymmetricKey();
        E.saveServerKey(serverId, symKey);
        const identity = E.getIdentityKeyPair();
        const myId = JSON.parse(localStorage.getItem('user') || '{}').id;
        const pubRes = await authFetch('/api/identity/' + myId, {
            headers: { Authorization: 'Bearer ' + localStorage.getItem('token') },
        });
        const pubData = await pubRes.json();
        const pubKey = new Uint8Array(E.base64ToArrayBuffer(pubData.identity_public_key));
        const enc = E.envelopeEncrypt(symKey, pubKey, identity.privateKey);
        await fetch(`/api/servers/${serverId}/keys`, {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + localStorage.getItem('token'), 'Content-Type': 'application/json' },
            body: JSON.stringify({
                user_id: myId,
                encrypted_key: enc.ciphertext,
                sender_public_key: E.arrayBufferToBase64(identity.publicKey),
                nonce: enc.nonce,
            }),
        });
    }, { serverId });

    const ch = await (await page.request.post(`${BASE}/api/servers/${serverId}/channels`, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        data: { name: 'Voice', channel_type: 'voice' },
    })).json();
    expect(ch.channel_type).toBe('voice');
    return { serverId, voiceChannelId: ch.id, inviteCode };
}

async function joinServerViaInvite(page: any, token: string, inviteCode: string) {
    const join = await page.request.post(`${BASE}/api/invites/join`, {
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        data: { code_token: codeToken(inviteCode) },
    });
    expect(join.ok()).toBeTruthy();
}

async function selectServer(page: any) {
    await page.evaluate(() => { if (typeof (window as any).loadServers === 'function') (window as any).loadServers(); }).catch(() => {});
    await page.click('#dm-strip-btn').catch(() => {});
    await page.waitForTimeout(800);
    for (let i = 0; i < 30; i++) {
        const count = await page.locator('.server-icon:not(.add-server):not(.dm-strip-btn)').count();
        if (count > 0) {
            await page.locator('.server-icon:not(.add-server):not(.dm-strip-btn)').first().click().catch(() => {});
            await page.waitForTimeout(600);
            return true;
        }
        await page.waitForTimeout(300);
    }
    return false;
}

async function clickVoiceChannel(page: any, channelId: string) {
    for (let i = 0; i < 40; i++) {
        const el = page.locator(`.channel-item[data-id="${channelId}"]`);
        if (await el.count()) {
            await el.click();
            await page.waitForTimeout(600);
            return true;
        }
        await page.waitForTimeout(300);
    }
    return false;
}

async function waitForConnected(page: any, timeoutMs = 30000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const connected = await page.evaluate(() => {
            const v = (window as any).VoiceManager;
            return v && v._debug && v._debug.state && v._debug.state.connected;
        });
        if (connected) return true;
        await page.waitForTimeout(500);
    }
    return false;
}

/** Send `chunks` 20 ms PCM16 tone chunks (440 Hz) through the native channel. */
async function sendTone(page: any, chunks: number) {
    await page.evaluate((n) => {
        const w = window as any;
        const ch = w.__testChannels[0];
        const samples = 960;
        const phase = w.__tonePhase || 0;
        for (let c = 0; c < n; c++) {
            const i16 = new Int16Array(samples);
            for (let i = 0; i < samples; i++) {
                i16[i] = Math.round(12000 * Math.sin(2 * Math.PI * 440 * (phase + c * samples + i) / 48000));
            }
            const bytes = new Uint8Array(i16.buffer);
            let bin = '';
            for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
            ch.onmessage({ type: 'audio', pcm: btoa(bin) });
        }
        w.__tonePhase = phase + n * samples;
    }, chunks);
}

test.describe('Linux native screen share audio', () => {
    test('monitor PCM becomes a second track and the remote side receives sound', async ({ page, context }) => {
        test.setTimeout(240000);
        const ts = Date.now();
        const user1 = 'lxsa1_' + ts;
        const user2 = 'lxsa2_' + ts;
        const ctx2 = await context.browser()!.newContext();
        const page2 = await ctx2.newPage();

        await installLinuxNativeBridge(page);
        await mockMedia(page);
        await mockMedia(page2);

        const body2 = await registerUser(page2, user2);
        const body1 = await registerUser(page, user1);
        const { voiceChannelId, inviteCode } = await createServerWithVoiceChannel(page, body1.token);
        await joinServerViaInvite(page2, body2.token, inviteCode);
        await waitForWs(page);
        await waitForWs(page2);
        await selectServer(page);
        await clickVoiceChannel(page, voiceChannelId);
        await selectServer(page2);
        await clickVoiceChannel(page2, voiceChannelId);
        expect(await waitForConnected(page)).toBeTruthy();
        expect(await waitForConnected(page2)).toBeTruthy();

        // Linux shows the share sheet with the system audio switch on by default.
        await page.evaluate(() => (window as any).VoiceManager.toggleScreen());
        await page.waitForSelector('#screen-share-sheet');
        await expect(page.locator('#share-sheet-audio')).toBeChecked();
        await page.waitForSelector('#share-sheet-start:not([disabled])');
        await page.click('#share-sheet-start');

        await page.waitForFunction(() => (window as any).__testInvoked.some(
            (i: any) => i.cmd === 'plugin:desktop-control|startScreenCapture',
        ));
        const start = await page.evaluate(() => (window as any).__testInvoked.find(
            (i: any) => i.cmd === 'plugin:desktop-control|startScreenCapture',
        ));
        expect(start.args.withAudio).toBe(true);
        expect(start.args.source).toBe('screen');

        // The native side sends the first frame, then the audio starts.
        await page.evaluate((jpeg) => {
            const ch = (window as any).__testChannels[0];
            ch.onmessage({ type: 'started', surface: 'monitor', w: 16, h: 8, fps: 10 });
            ch.onmessage({ type: 'frame', mime: 'image/jpeg', jpeg, w: 16, h: 8 });
        }, TINY_JPEG);
        await page.waitForTimeout(1700);
        await page.evaluate(() => {
            (window as any).__testChannels[0].onmessage({ type: 'audioStarted', rate: 48000 });
        });

        // The screen stream carries one video track and one audio track.
        await page.waitForFunction(() => {
            const s = (window as any).VoiceManager._debug.state;
            const stream = s.localStreams.screen;
            return stream && stream.getVideoTracks().length === 1 && stream.getAudioTracks().length === 1;
        });
        const diag = await page.evaluate(() => (window as any).VoiceManager.getScreenDiag());
        expect(diag.audioState).toBe('ready');
        expect(diag.audioRate).toBe(48000);

        // Remote screen audio is created and becomes audible.
        await page2.waitForFunction((uid) => {
            const s = (window as any).VoiceManager._debug.state;
            return (s.remoteScreenAudioEls[uid] || []).length >= 1;
        }, body1.user.id, { timeout: 20000 });

        const analysis = page2.evaluate(async (uid) => {
            const s = (window as any).VoiceManager._debug.state;
            const stream = s.remoteStreams[uid] && s.remoteStreams[uid].screenAudio;
            if (!stream) return { rms: 0, tracks: 0, state: 'missing' };
            const track = stream.getAudioTracks()[0];
            const ac = new AudioContext();
            if (ac.state === 'suspended') await ac.resume();
            const src = ac.createMediaStreamSource(stream);
            const an = ac.createAnalyser();
            an.fftSize = 2048;
            src.connect(an);
            const buf = new Float32Array(an.fftSize);
            let peakRms = 0;
            for (let i = 0; i < 25; i++) {
                await new Promise((r) => setTimeout(r, 100));
                an.getFloatTimeDomainData(buf);
                let sum = 0;
                for (let j = 0; j < buf.length; j++) sum += buf[j] * buf[j];
                peakRms = Math.max(peakRms, Math.sqrt(sum / buf.length));
            }
            ac.close();
            return { rms: peakRms, tracks: stream.getAudioTracks().length, state: track ? track.readyState : 'none' };
        }, body1.user.id);

        // Feed real-time 20 ms chunks while the remote analyser listens.
        for (let i = 0; i < 20; i++) {
            await sendTone(page, 10);
            await page.waitForTimeout(100);
        }
        const heard = await analysis;
        expect(heard.tracks).toBe(1);
        expect(heard.state).toBe('live');
        expect(heard.rms, 'the remote analyser must see non-silent screen audio').toBeGreaterThan(0.001);

        const finalDiag = await page.evaluate(() => (window as any).VoiceManager.getScreenDiag());
        expect(finalDiag.audioFrames).toBeGreaterThanOrEqual(100);
        expect(finalDiag.audioError).toBeNull();

        await ctx2.close();
    });
});
