/**
 * The last test opens a real page in a real browser. It can't show that Chromium
 * starts inside Lambda's sandbox: README.md has the check for that.
 */

'use strict';

const { validatedFs } = require('../validated-fs.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { which } = require('bun');
const { test, expect } = require('bun:test');
const cdk = require('../cdk.json');
const { handler } = require('./handler');
const { buildAtriumSandboxCsp } = require('../lib/atrium-sandbox-host-page.ts');
const { pageCheck, problemFrom, readAhead, withTimeout, stepTimer, PAGE_CSP, ARTIFACT_CDNS, WEBGL_FLAGS } = require('./page-check');

test('the page runs under the policy Atrium enforces', () => {
  expect(ARTIFACT_CDNS).toBe(cdk.context.atriumAllowedArtifactCdns.split(',').join(' '));
  const atrium = buildAtriumSandboxCsp({ parentOrigins: [], cdns: ARTIFACT_CDNS.split(' ') });
  const expected = atrium.split('; ').filter((rule) => !rule.startsWith('frame-ancestors'));
  expect(PAGE_CSP.split('; ')).toEqual(['sandbox allow-scripts', ...expected]);
});

test('keeps the Lambda sandbox flags and leaves WebGL on', () => {
  for (const flag of ['--no-sandbox', '--in-process-gpu', '--no-zygote', '--disable-dev-shm-usage']) {
    expect(WEBGL_FLAGS).toContain(flag);
  }
  expect(WEBGL_FLAGS).not.toContain('--disable-gpu');
  expect(WEBGL_FLAGS).not.toContain('--disable-software-rasterizer');
});

test('reports page errors and ignores ordinary logging', () => {
  expect(
    problemFrom('Runtime.exceptionThrown', {
      exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: x' } },
    }),
  ).toBe('TypeError: x');
  expect(
    problemFrom('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'shader' }, { value: 3 }] }),
  ).toBe('shader 3');
  expect(problemFrom('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'hi' }] })).toBeNull();
  expect(
    problemFrom('Log.entryAdded', { entry: { level: 'error', text: '404', url: 'http://x/favicon.ico' } }),
  ).toBeNull();
});

test('reads every listed file to its end, and nothing when there is no list', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'read-ahead-'));
  try {
    const big = path.join(folder, 'big');
    const small = path.join(folder, 'small');
    const list = path.join(folder, 'list.txt');
    validatedFs.writeFileSync(big, Buffer.alloc(8 * 1024 * 1024 + 5));
    validatedFs.writeFileSync(small, 'abc');
    // Chromium's own files are outside the folders that validated-fs.cjs allows.
    const system = '/bin/sh';
    validatedFs.writeFileSync(list, `${big}\n${small}\n${system}\n`);
    expect(await readAhead(list)).toBe(8 * 1024 * 1024 + 8 + fs.statSync(system).size);
    expect(await readAhead(path.join(folder, 'missing'))).toBe(0);
  } finally {
    validatedFs.rmSync(folder, { recursive: true, force: true });
  }
});

test('a read that never finishes does not hold up the check', async () => {
  await expect(withTimeout(new Promise(() => {}), 20)).rejects.toThrow('not done after 20 ms');
  expect(await withTimeout(Promise.resolve(7), 1000)).toBe(7);
});

test('the step summary marks the step that was running', () => {
  const steps = stepTimer();
  steps.next('connect');
  steps.next('try WebGL');
  expect(steps.summary()).toMatch(
    /^start Chromium [\d.]+s, connect [\d.]+s, try WebGL [\d.]+s \(last\); total [\d.]+s$/,
  );
});

test('needs a page', async () => {
  const result = await handler({ operation: 'page-check', workspacePrefix: 'owner-abc123/', html: ' ' });
  expect(result).toMatchObject({ status: 'error', error: 'bad_request' });
});

// Not /usr/bin/google-chrome: that launcher renames the process, and then WebGL
// can't find SwiftShader, which it looks for beside the running program.
const BROWSER = process.env.CHROMIUM_PATH || which('/opt/google/chrome/chrome') || which('chromium');

// Skipped only on a computer with no browser. CI must have one.
test.skipIf(!BROWSER && !process.env.CI)(
  'opens a WebGL page, presses its button and sees the scene change',
  async () => {
    // Only the WebGL canvas changes, so a capture that misses it fails here.
    const html = `<!doctype html><meta name="viewport" content="width=device-width"><canvas id="c" width="600" height="400"></canvas>
      <button data-sim-start>Go</button><script>
      const gl = document.querySelector('#c').getContext('webgl2');
      let red = 0;
      document.querySelector('button').onclick = () => { red = 1; console.error('pressed'); };
      (function draw() {
        gl.clearColor(red, 0, 1 - red, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        requestAnimationFrame(draw);
      })();
      fetch('https://example.com').catch(() => {});
      </script>`;
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'page-check-'));
    try {
      const result = await pageCheck(html, scratch, BROWSER);
      expect(result).toMatchObject({ webgl: true, started: true });
      expect(result.phoneOverflowPx).toBeGreaterThan(200);
      expect(result.shots).toHaveLength(4);
      const [opened, soonAfter, later] = result.shots.map((shot) => shot.jpegBase64);
      expect(soonAfter).not.toBe(opened);
      expect(later).toBe(soonAfter);
      expect(result.problems).toContain('pressed');
      expect(result.problems.join()).toContain('Content Security Policy');
    } finally {
      validatedFs.rmSync(scratch, { recursive: true, force: true });
    }
  },
  90_000,
);

test.skipIf(!BROWSER && !process.env.CI)(
  'still takes pictures when WebGL crashes the browser',
  async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'page-check-'));
    try {
      const crashing = path.join(scratch, 'chromium');
      validatedFs.writeFileSync(
        crashing,
        `#!/bin/sh\ncase "$*" in *--use-angle*) exit 1;; esac\nexec "${BROWSER}" "$@"\n`,
        { mode: 0o755 },
      );
      const result = await pageCheck('<!doctype html><p>Hi</p>', scratch, crashing);
      expect(result).toMatchObject({ webgl: false, started: false });
      expect(result.shots).toHaveLength(2);
    } finally {
      validatedFs.rmSync(scratch, { recursive: true, force: true });
    }
  },
  90_000,
);
