import { test, expect } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';

const root = path.resolve(__dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

test.describe('Removed UI uses the app icon set, not emoji', () => {
    test('DM call badges use the phone SVG, not the telephone emoji', () => {
        const chat = read('static/chat.js');
        expect(chat).not.toContain('&#128222;');
        // All four DM call badges (calling, waiting, for-us, waiting-for-us)
        // render the same sprite the rest of the call UI uses.
        expect(chat).toContain('<use href="#icon-phone"/>');
    });

    test('take-the-wheel is gone from the page', () => {
        const voice = read('static/voice.js');
        expect(voice).not.toContain("createDataChannel('take-wheel'");
        expect(voice).not.toContain('twState');
        expect(voice).not.toContain('twBarHtml');
        expect(voice).not.toContain('Take the wheel');
        const index = read('static/index.html');
        expect(index).not.toContain('dm-mini-bar-tw');
        expect(fs.existsSync(path.join(root, 'tests/take-wheel.spec.ts'))).toBe(false);
    });

    test('take-the-wheel native injection is gone from the code', () => {
        const plugin = read('src-tauri/plugins/desktop-control/src/lib.rs');
        const build = read('src-tauri/plugins/desktop-control/build.rs');
        expect(plugin).not.toContain('fn arm(');
        expect(plugin).not.toContain('fn inject(');
        expect(plugin).not.toContain('fn disarm(');
        expect(plugin).not.toContain('Enigo');
        expect(build).not.toContain('"arm"');
        expect(build).not.toContain('"inject"');
        const main = read('src-tauri/src/lib.rs');
        expect(main).not.toContain('remote-desktop-control');
        expect(main).not.toContain('tauri_plugin_dialog');
    });
});
