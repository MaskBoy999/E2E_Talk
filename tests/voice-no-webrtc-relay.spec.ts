import { test, expect } from '@playwright/test';
import { registerUser, createVoiceServer, joinVoice, inviteAndJoin, newUserPage } from './_voice-helpers';

// WebKitGTK 2.54 — the engine of the Linux desktop app — ships with WebRTC
// removed, so a real page there has no `RTCPeerConnection` at all. These tests
// recreate exactly that page and pin what the app now relies on: its media
// modes resolve to the server relay, the relay capture loop starts, and a
// member without WebRTC makes the room relay to it instead of offering a mesh
// peer that can never be built.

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

test.describe('A page with no WebRTC relays instead of building peers', () => {
    test('the camera goes over the relay and no peer is ever built', async ({ page }) => {
        await stripWebRtc(page);
        const ts = Date.now();
        await registerUser(page, 'nortc_a_' + ts);
        const srv = await createVoiceServer(page, 'nortc' + ts);
        await joinVoice(page, srv.serverId, srv.channelId);
        await page.waitForTimeout(2000);

        const joined = await modesOf(page);
        expect(joined.hasRtc).toBe(false);
        expect(joined.audio).toBe('relay');
        expect(joined.camera).toBe('relay');
        expect(joined.screen).toBe('relay');

        await page.click('#voice-bar-camera');
        await page.waitForTimeout(4000);

        const after = await modesOf(page);
        // The relay capture loop is the proof the share is live; zero peers is
        // the proof it is not trying to build a mesh at all.
        expect(after.cameraRelayLoop).toBe(true);
        expect(after.peers).toBe(0);
    });

    test('the room relays to the member that has no WebRTC', async ({ page, context }) => {
        await stripWebRtc(page);
        const ts = Date.now();
        const u1 = await registerUser(page, 'nortc_own_' + ts);
        const srv = await createVoiceServer(page, 'nortcroom' + ts);

        const { page: page2, u: u2 } = await newUserPage(context, 'nortc_b');
        await inviteAndJoin(page, page2, srv, u2);

        // The RTC-capable member resolves its own feeds to the relay purely
        // because a member of the room announced it has no WebRTC.
        await page2.waitForTimeout(2500);
        const seen = await modesOf(page2);
        expect(seen.hasRtc).toBe(true);
        expect(seen.noRtcMembers).toContain(u1.user.id);
        expect(seen.camera).toBe('relay');
        expect(seen.audio).toBe('relay');
    });
});
