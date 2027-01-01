import { test, expect } from '@playwright/test';
import { codeToken } from './code-helpers';

const BASE = 'https://localhost:3443';

test.use({
    headless: false,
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

async function registerUser(page: any, username: string) {
    await page.goto(`${BASE}/login.html`);
    await page.waitForTimeout(1000);
    if (page.url().includes('index.html')) {
        return await page.evaluate(() => ({ token: localStorage.getItem('token'), user: JSON.parse(localStorage.getItem('user') || '{}') }));
    }
    await page.click('#show-register');
    await page.waitForTimeout(500);
    await page.fill('#register-username', username);
    await page.fill('#register-password', 'password123');
    await page.fill('#register-confirm-password', 'password123');
    await page.click('#register-form button[type="submit"]');
    await page.waitForURL('**/index.html', { timeout: 30000 });
    await page.waitForSelector('#settings-btn', { state: 'visible', timeout: 10000 });
    return await page.evaluate(() => ({ token: localStorage.getItem('token'), user: JSON.parse(localStorage.getItem('user') || '{}') }));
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
        const encName = E.aeadEncrypt('VolTest Server', symKey);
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
        const pubRes = await authFetch('/api/identity/' + myId, { headers: { Authorization: 'Bearer ' + localStorage.getItem('token') } });
        const pubData = await pubRes.json();
        const pubKey = new Uint8Array(E.base64ToArrayBuffer(pubData.identity_public_key));
        const enc = E.envelopeEncrypt(symKey, pubKey, identity.privateKey);
        await fetch(`/api/servers/${serverId}/keys`, {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + localStorage.getItem('token'), 'Content-Type': 'application/json' },
            body: JSON.stringify({ user_id: myId, encrypted_key: enc.ciphertext, sender_public_key: E.arrayBufferToBase64(identity.publicKey), nonce: enc.nonce }),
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
        if (await el.count()) { await el.click(); await page.waitForTimeout(600); return true; }
        await page.waitForTimeout(300);
    }
    return false;
}

async function waitForConnected(page: any, timeoutMs = 30000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const ok = await page.evaluate(() => { const V = (window as any).VoiceManager; return V && V._debug && V._debug.state && V._debug.state.connected; });
        if (ok) return true;
        await page.waitForTimeout(500);
    }
    return false;
}

function measureGainRms(page: any, gainObj: string, uid: string, ms = 300) {
    return page.evaluate(async ({ gainObj, uid, ms }) => {
        const entry = (window as any)[gainObj] && (window as any)[gainObj][uid];
        const g = (entry && entry.source && entry.gain && typeof entry.gain.connect === 'function') ? entry.gain : entry;
        if (!g || typeof g.connect !== 'function') return null;
        const ac = g.context;
        const an = ac.createAnalyser();
        an.fftSize = 2048;
        g.connect(an);
        const buf = new Float32Array(an.fftSize);
        let sum = 0, n = 0;
        const t0 = performance.now();
        while (performance.now() - t0 < ms) {
            an.getFloatTimeDomainData(buf);
            for (let i = 0; i < buf.length; i++) { sum += buf[i] * buf[i]; n++; }
            await new Promise((r) => setTimeout(r, 20));
        }
        try { g.disconnect(an); } catch (_) {}
        return n ? Math.sqrt(sum / n) : 0;
    }, { gainObj, uid, ms });
}

test.describe('custom volume above 100%', () => {
    test('relay mic', async ({ page, context }) => {
        test.setTimeout(240000);
        const ts = Date.now();
        const uA = await registerUser(page, 'RelMicA_' + ts);
        await page.goto(`${BASE}/index.html`); await waitForWs(page);
        const { voiceChannelId, inviteCode } = await createServerWithVoiceChannel(page, uA.token);

        const ctxB = await context.browser()!.newContext({ ignoreHTTPSErrors: true });
        const pageB = await ctxB.newPage();
        const uB = await registerUser(pageB, 'RelMicB_' + ts);
        await pageB.goto(`${BASE}/index.html`); await waitForWs(pageB);
        await joinServerViaInvite(pageB, uB.token, inviteCode);
        await pageB.goto(`${BASE}/index.html`); await waitForWs(pageB);

        await selectServer(page); await clickVoiceChannel(page, voiceChannelId); await waitForConnected(page);
        await selectServer(pageB); await clickVoiceChannel(pageB, voiceChannelId); await waitForConnected(pageB);

        await page.evaluate(() => { (window as any).VoiceManager.setSelfAudioMode('relay'); });
        await pageB.evaluate(() => { (window as any).VoiceManager.setSelfAudioMode('relay'); });
        await page.waitForTimeout(500);

        const stA = await page.evaluate(() => (window as any).VoiceManager._debug.state);
        if (stA.muted) await page.evaluate(() => { (window as any).VoiceManager.toggleMute(); });
        const stB = await pageB.evaluate(() => (window as any).VoiceManager._debug.state);
        if (stB.muted) await pageB.evaluate(() => { (window as any).VoiceManager.toggleMute(); });

        await page.evaluate(() => {
            const S = (window as any).VoiceManager._debug.state;
            const ctx = S.audioCtx;
            const osc = ctx.createOscillator(); osc.type = 'sine'; osc.frequency.value = 440;
            const dest = ctx.createMediaStreamDestination(); osc.connect(dest); osc.start();
            S.localStreams.mic = dest.stream; S.localStreams.processedMic = dest.stream;
        });
        await page.evaluate(() => { (window as any).VoiceManager.setSelfAudioMode('relay'); });
        await pageB.waitForTimeout(3000);

        const uidA = uA.user.id;
        await pageB.waitForFunction((uid) => !!(window as any).__relayGainNodes && (window as any).__relayGainNodes[uid], uidA, { timeout: 10000 });

        await pageB.evaluate((uid) => (window as any).VoiceManager.setMemberVolume(uid, 100), uidA);
        await pageB.waitForTimeout(500);
        const gain1 = await pageB.evaluate((uid) => (window as any).__relayGainNodes[uid].gain.value, uidA);
        const rms1 = await measureGainRms(pageB, '__relayGainNodes', uidA, 300);

        await pageB.evaluate((uid) => (window as any).VoiceManager.setMemberVolume(uid, 100000), uidA);
        await pageB.waitForTimeout(500);
        const gain2 = await pageB.evaluate((uid) => (window as any).__relayGainNodes[uid].gain.value, uidA);
        const rms2 = await measureGainRms(pageB, '__relayGainNodes', uidA, 300);

        expect(gain1).toBeCloseTo(1, 5);
        expect(gain2).toBeCloseTo(1000, 5);
        expect(rms2).toBeGreaterThan(1);

        await pageB.close(); await ctxB.close();
    });

    test('mesh mic', async ({ page, context }) => {
        test.setTimeout(240000);
        const ts = Date.now();
        const mockAudio = async (p: any) => {
            await p.addInitScript(() => {
                const origGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
                navigator.mediaDevices.getUserMedia = async (constraints: any) => {
                    if (constraints && constraints.audio) {
                        const ac = new (window as any).AudioContext();
                        const osc = ac.createOscillator(); osc.frequency.value = 300;
                        const dest = ac.createMediaStreamDestination(); osc.connect(dest); osc.start();
                        return dest.stream;
                    }
                    return origGUM(constraints);
                };
            });
        };
        await mockAudio(page);
        const u1 = await registerUser(page, 'MeshMic1_' + ts);
        const ctx2 = await context.browser()!.newContext({ ignoreHTTPSErrors: true });
        const page2 = await ctx2.newPage();
        await mockAudio(page2);
        const u2 = await registerUser(page2, 'MeshMic2_' + ts);

        const fc2 = await page2.evaluate(() => localStorage.getItem('e2e_friend_code'));
        await page.request.post(`${BASE}/api/friends/request`, { headers: { Authorization: `Bearer ${u1.token}`, 'Content-Type': 'application/json' }, data: { friend_code_token: codeToken(fc2) } });
        const incoming = await (await page2.request.get(`${BASE}/api/friends/requests/incoming`, { headers: { Authorization: `Bearer ${u2.token}` } })).json();
        await page2.request.post(`${BASE}/api/friends/requests/accept`, { headers: { Authorization: `Bearer ${u2.token}`, 'Content-Type': 'application/json' }, data: { request_id: incoming[0].id } });
        const userData = await (await page.request.get(`${BASE}/api/user/${u2.user.username}`, { headers: { Authorization: `Bearer ${u1.token}` } })).json();
        const dm = await (await page.request.post(`${BASE}/api/dm/${userData.id}`, { headers: { Authorization: `Bearer ${u1.token}` } })).json();
        await waitForWs(page); await waitForWs(page2);
        await page.evaluate(({ dmId, uid, uname }) => { (window as any).VoiceManager.startDmCall(dmId, uid, uname); }, { dmId: dm.id, uid: userData.id, uname: u2.user.username });
        await page2.waitForSelector('#incoming-call-accept', { state: 'visible', timeout: 20000 });
        await page2.click('#incoming-call-accept');
        await page.waitForFunction(() => (window as any).VoiceManager._debug.state.connected, undefined, { timeout: 20000 });
        await page2.waitForFunction(() => (window as any).VoiceManager._debug.state.connected, undefined, { timeout: 20000 });

        const uid2 = u2.user.id;
        await page.evaluate((uid) => (window as any).VoiceManager.setMemberVolume(uid, 100), uid2);
        await page.waitForTimeout(500);
        const meshMicNode100 = await page.evaluate((uid) => !!((window as any).__meshGainNodes && (window as any).__meshGainNodes[uid]), uid2);
        expect(meshMicNode100).toBe(false);

        await page.evaluate((uid) => (window as any).VoiceManager.setMemberVolume(uid, 100000), uid2);
        await page.waitForTimeout(500);
        const gain = await page.evaluate((uid) => {
            const n = (window as any).__meshGainNodes && (window as any).__meshGainNodes[uid];
            return n ? n.gain.gain.value : null;
        }, uid2);
        const rms = await measureGainRms(page, '__meshGainNodes', uid2, 300);
        expect(gain).toBeCloseTo(999, 5);
        expect(rms).toBeGreaterThan(0);

        await page2.close(); await ctx2.close();
    });

    test('relay screen', async ({ page, context }) => {
        test.setTimeout(240000);
        const ts = Date.now();
        const mockScreen = async (p: any) => {
            await p.addInitScript(() => {
                (navigator.mediaDevices as any).getDisplayMedia = async () => {
                    const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 240;
                    const ctx = canvas.getContext('2d')!; let i = 0;
                    setInterval(() => { ctx.fillStyle = `rgb(50,${(i * 30) % 255},200)`; ctx.fillRect(0, 0, 320, 240); i++; }, 80);
                    const vStream = (canvas as any).captureStream(10);
                    const ac = new (window as any).AudioContext();
                    const osc = ac.createOscillator(); osc.frequency.value = 440;
                    const dest = ac.createMediaStreamDestination(); osc.connect(dest); osc.start();
                    vStream.addTrack(dest.stream.getAudioTracks()[0]);
                    return vStream;
                };
            });
        };
        await mockScreen(page);
        const uA = await registerUser(page, 'RelScrA_' + ts);
        await page.goto(`${BASE}/index.html`); await waitForWs(page);
        const { voiceChannelId, inviteCode } = await createServerWithVoiceChannel(page, uA.token);

        const ctxB = await context.browser()!.newContext({ ignoreHTTPSErrors: true });
        const pageB = await ctxB.newPage();
        await mockScreen(pageB);
        const uB = await registerUser(pageB, 'RelScrB_' + ts);
        await pageB.goto(`${BASE}/index.html`); await waitForWs(pageB);
        await joinServerViaInvite(pageB, uB.token, inviteCode);
        await pageB.goto(`${BASE}/index.html`); await waitForWs(pageB);

        await selectServer(page); await clickVoiceChannel(page, voiceChannelId); await waitForConnected(page);
        await selectServer(pageB); await clickVoiceChannel(pageB, voiceChannelId); await waitForConnected(pageB);

        await page.evaluate(() => { (window as any).VoiceManager.setSelfScreenMode('relay'); });
        await page.waitForTimeout(500);

        await page.evaluate(() => (window as any).VoiceManager.toggleScreen());
        await page.waitForFunction(() => { const s = (window as any).VoiceManager._debug.state; return s.screenOn && s.localStreams.screen && s.localStreams.screen.getAudioTracks().length > 0; }, undefined, { timeout: 20000 });
        await pageB.waitForFunction((uid) => !!(window as any).__relayScreenGainNodes && (window as any).__relayScreenGainNodes[uid], uA.user.id, { timeout: 20000 });

        const uidA = uA.user.id;
        await pageB.evaluate((uid) => (window as any).VoiceManager.setScreenVolume(uid, 100), uidA);
        await pageB.waitForTimeout(500);
        const gain1 = await pageB.evaluate((uid) => (window as any).__relayScreenGainNodes[uid].gain.value, uidA);
        const rms1 = await measureGainRms(pageB, '__relayScreenGainNodes', uidA, 300);

        await pageB.evaluate((uid) => (window as any).VoiceManager.setScreenVolume(uid, 100000), uidA);
        await pageB.waitForTimeout(500);
        const gain2 = await pageB.evaluate((uid) => (window as any).__relayScreenGainNodes[uid].gain.value, uidA);
        const rms2 = await measureGainRms(pageB, '__relayScreenGainNodes', uidA, 300);

        expect(gain1).toBeCloseTo(1, 5);
        expect(gain2).toBeCloseTo(1000, 5);
        expect(rms2).toBeGreaterThan(1);

        await page.evaluate(() => (window as any).VoiceManager.toggleScreen()).catch(() => {});
        await pageB.close(); await ctxB.close();
    });

    test('mesh screen', async ({ page, context }) => {
        test.setTimeout(240000);
        const ts = Date.now();
        const mockScreen = async (p: any) => {
            await p.addInitScript(() => {
                (navigator.mediaDevices as any).getDisplayMedia = async () => {
                    const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 240;
                    const ctx = canvas.getContext('2d')!; let i = 0;
                    setInterval(() => { ctx.fillStyle = `rgb(50,${(i * 30) % 255},200)`; ctx.fillRect(0, 0, 320, 240); i++; }, 80);
                    const vStream = (canvas as any).captureStream(10);
                    const ac = new (window as any).AudioContext();
                    const osc = ac.createOscillator(); osc.frequency.value = 440;
                    const dest = ac.createMediaStreamDestination(); osc.connect(dest); osc.start();
                    vStream.addTrack(dest.stream.getAudioTracks()[0]);
                    return vStream;
                };
            });
        };
        await mockScreen(page);
        await page.addInitScript(() => {
            const origGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
            navigator.mediaDevices.getUserMedia = async (constraints: any) => {
                if (constraints && constraints.audio) {
                    const ac = new (window as any).AudioContext();
                    const osc = ac.createOscillator(); osc.frequency.value = 300;
                    const dest = ac.createMediaStreamDestination(); osc.connect(dest); osc.start();
                    return dest.stream;
                }
                if (constraints && constraints.video) {
                    const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 240;
                    return (canvas as any).captureStream(10);
                }
                return origGUM(constraints);
            };
        });
        const u1 = await registerUser(page, 'MeshScr1_' + ts);
        const ctx2 = await context.browser()!.newContext({ ignoreHTTPSErrors: true });
        const page2 = await ctx2.newPage();
        await mockScreen(page2);
        await page2.addInitScript(() => {
            const origGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
            navigator.mediaDevices.getUserMedia = async (constraints: any) => {
                if (constraints && constraints.audio) {
                    const ac = new (window as any).AudioContext();
                    const osc = ac.createOscillator(); osc.frequency.value = 300;
                    const dest = ac.createMediaStreamDestination(); osc.connect(dest); osc.start();
                    return dest.stream;
                }
                if (constraints && constraints.video) {
                    const canvas = document.createElement('canvas'); canvas.width = 320; canvas.height = 240;
                    return (canvas as any).captureStream(10);
                }
                return origGUM(constraints);
            };
        });
        const u2 = await registerUser(page2, 'MeshScr2_' + ts);

        await page.evaluate(() => { localStorage.setItem('voice_settings', JSON.stringify({ dmAutoRelay: false })); });
        await page2.evaluate(() => { localStorage.setItem('voice_settings', JSON.stringify({ dmAutoRelay: false })); });
        await page.reload(); await page2.reload();
        await waitForWs(page); await waitForWs(page2);

        const fc2 = await page2.evaluate(() => localStorage.getItem('e2e_friend_code'));
        await page.request.post(`${BASE}/api/friends/request`, { headers: { Authorization: `Bearer ${u1.token}`, 'Content-Type': 'application/json' }, data: { friend_code_token: codeToken(fc2) } });
        const incoming = await (await page2.request.get(`${BASE}/api/friends/requests/incoming`, { headers: { Authorization: `Bearer ${u2.token}` } })).json();
        await page2.request.post(`${BASE}/api/friends/requests/accept`, { headers: { Authorization: `Bearer ${u2.token}`, 'Content-Type': 'application/json' }, data: { request_id: incoming[0].id } });
        const userData = await (await page.request.get(`${BASE}/api/user/${u2.user.username}`, { headers: { Authorization: `Bearer ${u1.token}` } })).json();
        const dm = await (await page.request.post(`${BASE}/api/dm/${userData.id}`, { headers: { Authorization: `Bearer ${u1.token}` } })).json();
        await waitForWs(page); await waitForWs(page2);
        await page.evaluate(({ dmId, uid, uname }) => { (window as any).VoiceManager.startDmCall(dmId, uid, uname); }, { dmId: dm.id, uid: userData.id, uname: u2.user.username });
        await page2.waitForSelector('#incoming-call-accept', { state: 'visible', timeout: 20000 });
        await page2.click('#incoming-call-accept');
        await page.waitForFunction(() => (window as any).VoiceManager._debug.state.connected, undefined, { timeout: 20000 });
        await page2.waitForFunction(() => (window as any).VoiceManager._debug.state.connected, undefined, { timeout: 20000 });
        await page.waitForTimeout(1000);

        await page.evaluate(() => (window as any).VoiceManager.toggleScreen());
        await page.waitForFunction(() => { const s = (window as any).VoiceManager._debug.state; return s.screenOn && s.localStreams.screen && s.localStreams.screen.getAudioTracks().length > 0; }, undefined, { timeout: 20000 });
        await page2.waitForFunction((uid) => { const s = (window as any).VoiceManager._debug.state; return (s.remoteScreenAudioEls[uid] || []).length >= 1; }, u1.user.id, { timeout: 20000 });

        const uid1 = u1.user.id;
        await page2.evaluate((uid) => (window as any).VoiceManager.setScreenVolume(uid, 100), uid1);
        await page2.waitForTimeout(500);
        const meshScreenNode100 = await page.evaluate((uid) => !!((window as any).__meshScreenGainNodes && (window as any).__meshScreenGainNodes[uid]), uid1);
        expect(meshScreenNode100).toBe(false);

        await page2.evaluate((uid) => (window as any).VoiceManager.setScreenVolume(uid, 100000), uid1);
        await page2.waitForTimeout(500);
        const gain = await page2.evaluate((uid) => {
            const n = (window as any).__meshScreenGainNodes && (window as any).__meshScreenGainNodes[uid];
            return n ? n.gain.gain.value : null;
        }, uid1);
        const rms = await measureGainRms(page2, '__meshScreenGainNodes', uid1, 300);
        expect(gain).toBeCloseTo(999, 5);
        expect(rms).toBeGreaterThan(0);

        await page.evaluate(() => (window as any).VoiceManager.toggleScreen()).catch(() => {});
        await page2.close(); await ctx2.close();
    });

    test('soundboard', async ({ page, context }) => {
        test.setTimeout(240000);
        const ts = Date.now();
        const mockAudio = async (p: any) => {
            await p.addInitScript(() => {
                const origGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
                navigator.mediaDevices.getUserMedia = async (constraints: any) => {
                    if (constraints && constraints.audio) {
                        const ac = new (window as any).AudioContext();
                        const osc = ac.createOscillator(); osc.frequency.value = 300;
                        const dest = ac.createMediaStreamDestination(); osc.connect(dest); osc.start();
                        return dest.stream;
                    }
                    return origGUM(constraints);
                };
            });
        };
        await mockAudio(page);
        const u1 = await registerUser(page, 'SbVol1_' + ts);
        const ctx2 = await context.browser()!.newContext({ ignoreHTTPSErrors: true });
        const page2 = await ctx2.newPage();
        await mockAudio(page2);
        const u2 = await registerUser(page2, 'SbVol2_' + ts);

        const fc2 = await page2.evaluate(() => localStorage.getItem('e2e_friend_code'));
        await page.request.post(`${BASE}/api/friends/request`, { headers: { Authorization: `Bearer ${u1.token}`, 'Content-Type': 'application/json' }, data: { friend_code_token: codeToken(fc2) } });
        const incoming = await (await page2.request.get(`${BASE}/api/friends/requests/incoming`, { headers: { Authorization: `Bearer ${u2.token}` } })).json();
        await page2.request.post(`${BASE}/api/friends/requests/accept`, { headers: { Authorization: `Bearer ${u2.token}`, 'Content-Type': 'application/json' }, data: { request_id: incoming[0].id } });
        const userData = await (await page.request.get(`${BASE}/api/user/${u2.user.username}`, { headers: { Authorization: `Bearer ${u1.token}` } })).json();
        const dm = await (await page.request.post(`${BASE}/api/dm/${userData.id}`, { headers: { Authorization: `Bearer ${u1.token}` } })).json();
        await waitForWs(page); await waitForWs(page2);
        await page.evaluate(({ dmId, uid, uname }) => { (window as any).VoiceManager.startDmCall(dmId, uid, uname); }, { dmId: dm.id, uid: userData.id, uname: u2.user.username });
        await page2.waitForSelector('#incoming-call-accept', { state: 'visible', timeout: 20000 });
        await page2.click('#incoming-call-accept');
        await page.waitForFunction(() => (window as any).VoiceManager._debug.state.connected, undefined, { timeout: 20000 });
        await page2.waitForFunction(() => (window as any).VoiceManager._debug.state.connected, undefined, { timeout: 20000 });
        await page.waitForTimeout(2000);

        await page2.click('#dm-call-soundboard').catch(() => {});
        await page2.waitForTimeout(500);
        await page2.keyboard.press('Escape').catch(() => {});

        const clipId = await page.evaluate(async () => {
            const rate = 44100;
            const durationSec = 24;
            const n = Math.floor(rate * durationSec);
            const dataSize = n * 2;
            const buf = new ArrayBuffer(44 + dataSize);
            const dv = new DataView(buf);
            const u8 = (o: number, v: number) => dv.setUint8(o, v);
            const u32 = (o: number, v: number) => dv.setUint32(o, v, true);
            const u16 = (o: number, v: number) => dv.setUint16(o, v, true);
            const ascii = (o: number, s: string) => { for (let i = 0; i < s.length; i++) u8(o + i, s.charCodeAt(i)); };
            ascii(0, 'RIFF'); u32(4, 36 + dataSize); ascii(8, 'WAVE');
            ascii(12, 'fmt '); u32(16, 16); u16(20, 1); u16(22, 1);
            u32(24, rate); u32(28, rate * 2); u16(32, 2); u16(34, 16);
            ascii(36, 'data'); u32(40, dataSize);
            for (let i = 0; i < n; i++) dv.setInt16(44 + i * 2, Math.round(Math.sin(2 * Math.PI * 440 * i / rate) * 0.5 * 32767), true);
            const E = (window as any).E2ECrypto;
            const identity = E.getIdentityKeyPair();
            const enc = E.envelopeEncrypt(new Uint8Array(buf), identity.publicKey, identity.privateKey);
            const res = await fetch('/api/soundboard', {
                method: 'POST',
                headers: { Authorization: 'Bearer ' + localStorage.getItem('token'), 'Content-Type': 'application/json' },
                body: JSON.stringify({ server_id: '_global', name: 'vol_' + Date.now(), encrypted_audio: enc.ciphertext, audio_nonce: enc.nonce, duration_ms: Math.round(durationSec * 1000) }),
            });
            const data = await res.json();
            return data.clip_id || data.id;
        });

        const uid1 = u1.user.id;
        await page.evaluate((cid) => (window as any)._playSoundboardClip(cid), clipId);
        await page2.waitForFunction((uid) => ((window as any)._sbAllPlaying || []).some((e: any) => ((e.userId || e._sbUserId) === uid)), uid1, { timeout: 25000 });
        await page2.waitForTimeout(800);

        await (page2 as any).evaluate((uid) => (window as any)._sbSetUserVolume(uid, 100), uid1);
        await page2.waitForTimeout(500);
        const gain1 = await page2.evaluate((uid) => (window as any).__sbGainNodes[uid].gain.value, uid1);
        const rms1 = await measureGainRms(page2, '__sbGainNodes', uid1, 300);

        await (page2 as any).evaluate((uid) => (window as any)._sbSetUserVolume(uid, 100000), uid1);
        await page2.waitForTimeout(500);
        const gain2 = await page2.evaluate((uid) => (window as any).__sbGainNodes[uid].gain.value, uid1);
        const rms2 = await measureGainRms(page2, '__sbGainNodes', uid1, 300);

        expect(gain1).toBeCloseTo(1, 5);
        expect(gain2).toBeCloseTo(1000, 5);
        expect(rms2).toBeGreaterThan(1);

        await page.evaluate(() => (window as any)._sendSoundboardStop && (window as any)._sendSoundboardStop());
        await page.evaluate(() => (window as any)._stopAllSoundboardAudio && (window as any)._stopAllSoundboardAudio());
        await page2.close(); await ctx2.close();
    });
});