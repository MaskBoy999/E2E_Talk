import { test, expect } from '@playwright/test';
import { registerUser, createVoiceServer, joinVoice, inviteAndJoin, newUserPage } from './_voice-helpers';

// The transport mode is always the user's choice: mesh (default) or relay
// (explicitly selected). A page without WebRTC or a member without WebRTC must
// never silently move the room to relay.

test.use({
    launchOptions: {
        args: [
            '--use-fake-device-for-media-stream',
            '--use-fake-ui-for-media-stream',
            '--autoplay-policy=no-user-gesture-required',
        ],
    },
});

test.describe.configure({ timeout: 150000 });

/** Remove the WebRTC API before any page script runs. */
async function stripWebRtc(page: any) {
    await page.addInitScript(() => {
        (window as any).RTCPeerConnection = undefined;
        (window as any).RTCSessionDescription = undefined;
        (window as any).RTCIceCandidate = undefined;
    });
}

const modesOf = (page: any) =>
    page.evaluate(() => (window as any).VoiceManager.getMediaModes());

test.describe('Mode choice is honored with or without WebRTC', () => {
    test('a page with no WebRTC keeps mesh and relays only when relay is chosen', async ({ page }) => {
        await stripWebRtc(page);
        const ts = Date.now();
        await registerUser(page, 'nortc_a_' + ts);
        const srv = await createVoiceServer(page, 'nortc' + ts);
        await joinVoice(page, srv.serverId, srv.channelId);
        await page.waitForTimeout(2000);

        const joined = await modesOf(page);
        expect(joined.hasRtc).toBe(false);
        expect(joined.audio).toBe('mesh');
        expect(joined.camera).toBe('mesh');
        expect(joined.screen).toBe('mesh');
        expect(joined.peers).toBe(0);
        expect(joined.cameraRelayLoop).toBe(false);

        await page.click('#voice-bar-camera');
        await page.waitForTimeout(1500);
        const meshCam = await modesOf(page);
        expect(meshCam.camera).toBe('mesh');
        expect(meshCam.cameraRelayLoop).toBe(false);
        expect(meshCam.peers).toBe(0);

        await page.evaluate(() => (window as any).VoiceManager.setSelfCameraMode('relay'));
        await page.waitForTimeout(2000);
        const relayCam = await modesOf(page);
        expect(relayCam.camera).toBe('relay');
        expect(relayCam.cameraRelayLoop).toBe(true);
        expect(relayCam.audio).toBe('mesh');
        expect(relayCam.screen).toBe('mesh');
        expect(relayCam.peers).toBe(0);
    });

    test('a room does not switch to relay because one member has no WebRTC', async ({ page, context }) => {
        await stripWebRtc(page);
        const ts = Date.now();
        await registerUser(page, 'nortc_own_' + ts);
        const srv = await createVoiceServer(page, 'nortcroom' + ts);

        const { page: page2, u: u2 } = await newUserPage(context, 'nortc_b');
        await inviteAndJoin(page, page2, srv, u2);

        await page2.waitForTimeout(2500);
        const seen = await modesOf(page2);
        expect(seen.hasRtc).toBe(true);
        expect(seen.audio).toBe('mesh');
        expect(seen.camera).toBe('mesh');
        expect(seen.screen).toBe('mesh');
        expect(seen.cameraRelayLoop).toBe(false);

        const own = await modesOf(page);
        expect(own.audio).toBe('mesh');
        expect(own.camera).toBe('mesh');
        expect(own.screen).toBe('mesh');
    });
});
