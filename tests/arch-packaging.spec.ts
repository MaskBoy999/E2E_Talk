import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The Arch package is built in CI from packaging/aur/PKGBUILD.template
// (rendered by tools/aur-render.mjs) inside an archlinux container, and
// attached to the release for `pacman -U`. The dangerous failures are silent
// ones: a source URL that no longer names the asset Tauri actually publishes
// (every Arch user hits a 404), a .SRCINFO that drifts from its PKGBUILD, or
// a workflow gate wired wrong — and especially any push to the AUR, which
// needs an account this project does not have and would fail every release.
// All checkable without Arch, so they are checked here — on any OS, in
// milliseconds, with a fake version.

const ROOT = process.cwd();
// The container script is checked with bash itself, so make sure bash is there
// (it is on Linux CI and in Git Bash on Windows; the check is skipped rather
// than failed on a host without it).
const hasBash = spawnSync('bash', ['-c', 'true']).status === 0;
const FAKE_VER = '9.9.9';
const FAKE_SHA = 'ab'.repeat(32); // 64 hex chars, as sha256sum emits
const PKGNAME = 'e2e-chat-bin';

function render(extraArgs: string[] = []) {
  const out = mkdtempSync(join(tmpdir(), 'aur-render-'));
  const res = spawnSync(
    'node',
    ['tools/aur-render.mjs', '--pkgver', FAKE_VER, '--sha256', FAKE_SHA, '--outdir', out, ...extraArgs],
    { cwd: ROOT, encoding: 'utf8' },
  );
  return { out, res };
}

test.describe('Arch packaging', () => {
  test('renders a PKGBUILD pinned to this release and the real .deb name', () => {
    const { out, res } = render();
    try {
      expect(res.status, res.stderr).toBe(0);
      const pkg = readFileSync(join(out, 'PKGBUILD'), 'utf8');

      expect(pkg).toContain(`pkgname=${PKGNAME}`);
      expect(pkg).toContain(`pkgver=${FAKE_VER}`);
      // The asset name is what Tauri publishes — verified by hand against the
      // v0.2.21 release: E2E.Chat_0.2.21_amd64.deb.
      expect(pkg).toContain(
        `/releases/download/v${FAKE_VER}/E2E.Chat_${FAKE_VER}_amd64.deb`,
      );
      expect(pkg).toContain(FAKE_SHA);
      // Both placeholders substituted everywhere, including comments.
      expect(pkg).not.toContain('@PKGVER@');
      expect(pkg).not.toContain('@SHA256@');
      // Runtime deps that the app cannot do without.
      expect(pkg).toContain("'gtk4'"); // the Chromium (CEF) runtime on Linux
      expect(pkg).not.toContain('webkit2gtk-4.1'); // WebKitGTK is gone on Linux
      // The .install scriptlet referenced by install= must travel with it.
      expect(existsSync(join(out, `${PKGNAME}.install`))).toBe(true);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test('.SRCINFO mirrors the PKGBUILD — the AUR rejects any drift', () => {
    const { out, res } = render();
    try {
      expect(res.status, res.stderr).toBe(0);
      const src = readFileSync(join(out, '.SRCINFO'), 'utf8');

      expect(src.startsWith(`pkgbase = ${PKGNAME}\n`)).toBe(true);
      expect(src.trimEnd().endsWith(`pkgname = ${PKGNAME}`)).toBe(true);
      expect(src).toContain(`\tpkgver = ${FAKE_VER}`);
      expect(src).toContain(`\tsha256sums_x86_64 = ${FAKE_SHA}`);
      expect(src).toContain(
        `\tsource_x86_64 = https://github.com/MaskBoy999/E2E_Talk/releases/download/v${FAKE_VER}/E2E.Chat_${FAKE_VER}_amd64.deb`,
      );
      expect(src).toContain('\tdepends = alsa-lib');
      expect(src).toContain(`\tinstall = ${PKGNAME}.install`);
      // Fully expanded: no bash variables, no placeholders — the AUR parses
      // .SRCINFO as data, not as bash.
      expect(src).not.toContain('$');
      expect(src).not.toContain('@PKGVER@');
      expect(src).not.toContain('@SHA256@');
      // Between the unindented `pkgbase` header and the unindented `pkgname`
      // trailer, every line is a tab-indented `key = value` field.
      const lines = src.split('\n');
      const trailer = lines.lastIndexOf(`pkgname = ${PKGNAME}`);
      expect(trailer).toBeGreaterThan(1);
      for (const line of lines.slice(1, trailer).filter(Boolean)) {
        expect(line, line).toMatch(/^\t[a-z0-9_]+ = .+$/);
      }
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test('refuses bad input rather than publishing an unverifiable package', () => {
    const out = mkdtempSync(join(tmpdir(), 'aur-render-'));
    try {
      const badSha = spawnSync(
        'node',
        ['tools/aur-render.mjs', '--pkgver', FAKE_VER, '--sha256', 'nothex', '--outdir', out],
        { cwd: ROOT, encoding: 'utf8' },
      );
      expect(badSha.status).not.toBe(0);
      expect(badSha.stderr).toContain('64 hex');

      const badVer = spawnSync(
        'node',
        ['tools/aur-render.mjs', '--pkgver', '../evil', '--sha256', FAKE_SHA, '--outdir', out],
        { cwd: ROOT, encoding: 'utf8' },
      );
      expect(badVer.status).not.toBe(0);
      expect(badVer.stderr).toContain('pkgver');

      const noArgs = spawnSync('node', ['tools/aur-render.mjs'], {
        cwd: ROOT,
        encoding: 'utf8',
      });
      expect(noArgs.status).not.toBe(0);
      expect(noArgs.stderr).toContain('usage');
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test('the release workflow builds the pacman package on tag pushes, never the AUR', () => {
    const wf = readFileSync(join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');

    const start = wf.indexOf('- name: Build Arch package (pacman)');
    expect(start, 'Arch build step missing from release.yml').toBeGreaterThan(-1);
    const next = wf.indexOf('- name:', start + 10);
    const block = wf.slice(start, next === -1 ? undefined : next);

    // Tag pushes only, Linux leg only (that is where the .deb lives), and the
    // build must happen in an Arch container — GitHub has no Arch runner —
    // with makepkg producing the artifact and pacman itself reading it back.
    expect(block).toContain("startsWith(github.ref, 'refs/tags/')");
    expect(block).toContain('ubuntu-24.04');
    expect(block).toContain('archlinux:base-devel');
    expect(block).toContain('makepkg');
    expect(block).toContain('pacman -Qp'); // CI reads the artifact back…
    expect(block).toContain('PKGVER'); // …and asserts it matches the tag

    // No AUR account exists: nothing may push there — a reintroduced push
    // step would fail every release on the missing key.
    expect(wf).not.toContain('aur.archlinux.org');
    expect(wf).not.toContain('AUR_SSH_KEY');
    expect(wf).not.toContain('yay -S');

    // The package joins the checksum list users verify, is attached to the
    // release, and the release notes name the install command.
    expect(wf).toContain("-name '*.pkg.tar.zst'");
    expect(wf).toContain('dist/*.pkg.tar.zst');
    expect(wf).toContain('pacman -U');
  });

  test('the repo ships the LICENSE file the AUR guidelines require', () => {
    // The AUR submission guidelines ask the upstream repo to carry a license
    // file, and package.json has always declared ISC — the three must agree,
    // or the package would advertise a license nothing backs (and a
    // placeholder like <holder> would slip straight onto the AUR page).
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    const license = readFileSync(join(ROOT, 'LICENSE'), 'utf8');
    expect(pkg.license).toBe('ISC');
    expect(license).toContain('ISC License');
    expect(license).toContain('Copyright (c) 2026 Dorcu Eduard-Daniel');
    expect(license).toContain('Permission to use, copy, modify, and/or distribute');
    expect(license).not.toMatch(/<holder>|YOUR NAME|TODO/i);
  });

  test('the container build script parses as bash — the check it can never run on itself', () => {
    // v0.2.33's tag run failed at the very last Arch step, after makepkg had
    // already built a correct package. The cause was not the package: the step
    // passed the whole container script to `bash -ec '<script>'`, and the
    // `grep 'not found'` line inside it closed the wrapper's quote. The
    // container therefore received a TRUNCATED script, ran everything up to
    // the cut, and then died parsing the tail with "unexpected EOF while
    // looking for matching `)'" (exit 2). A broken script that only ever gets
    // parsed inside a container cannot be caught by the container — so it is a
    // file in the repo, and it is parsed here.
    const scriptPath = join(ROOT, 'packaging', 'aur', 'build-in-container.sh');
    expect(existsSync(scriptPath), 'container build script is missing').toBe(true);
    const script = readFileSync(scriptPath, 'utf8');
    expect(script).toContain('makepkg');
    expect(script).toContain('pacman -Qp'); // reads the artifact back
    expect(script).toContain('PKGVER'); // …and asserts it matches the tag
    expect(script).toContain('ldd'); // the grey-window check
    // It runs with `set -e`, so a partial build cannot pass silently.
    expect(script).toMatch(/^set -euo pipefail$/m);
    // A CR at the end of every line is fatal in the container (even
    // `set -euo pipefail` becomes an invalid option name) and this repo is
    // checked out with core.autocrlf=true on Windows, so the file must be LF
    // in the tree — .gitattributes pins it.
    expect(script).not.toContain('\r');

    if (!hasBash) {
      test.skip(true, 'bash is not available on this host');
      return;
    }
    const res = spawnSync('bash', ['-n', scriptPath], { encoding: 'utf8' });
    expect(res.status, `bash -n rejected the container script:\n${res.stderr}`).toBe(0);
    expect(res.stderr).not.toContain('unexpected EOF');
  });

  test('the step mounts that script instead of inlining it, and reports docker\'s status', () => {
    const wf = readFileSync(join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
    const start = wf.indexOf('- name: Build Arch package (pacman)');
    expect(start).toBeGreaterThan(-1);
    const next = wf.indexOf('- name:', start + 10);
    const block = wf.slice(start, next === -1 ? undefined : next);

    // The script travels as a file into the container…
    expect(block).toContain('packaging/aur/build-in-container.sh');
    expect(block).toContain('bash /build.sh');
    expect(block).toContain('/build.sh:ro');
    // …with CR stripped on the way in (see the LF note above: the mounted copy
    // is what the container executes, and it must not depend on how the
    // checkout on the runner happened to land).
    expect(block).toMatch(/tr -d '\\r' < packaging\/aur\/build-in-container\.sh/);
    // The step's own exit status must be DOCKER's. A bare `$?` after a pipe is
    // tee's, which is always 0 — that would turn every container failure into
    // a green run with no package attached.
    expect(block).toContain('PIPESTATUS[0]');

    // No script may be handed to bash as a multi-line single-quoted string
    // again, anywhere in any workflow: that is the exact shape that truncated
    // v0.2.33, and an inner `'` is all it takes.
    const workflows = readdirSync(join(ROOT, '.github', 'workflows'))
      .filter((f) => f.endsWith('.yml'))
      .map((f) => ({ f, text: readFileSync(join(ROOT, '.github', 'workflows', f), 'utf8') }));
    for (const { f, text } of workflows) {
      const inline = /\bbash\s+-\w*c\s+'(?:[^'\n]*\n)/.exec(text);
      expect(inline ? `${f}: ${inline[0].split('\n')[0]}` : null, f).toBeNull();
    }
  });
});
