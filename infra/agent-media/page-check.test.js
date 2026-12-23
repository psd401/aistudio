/**
 * The browser itself can't start in CI. These cover what can drift without it:
 * the policy, the flags and what counts as a problem. README.md has the check
 * to run against the deployed function.
 */

'use strict';

const { test, expect } = require('bun:test');
const cdk = require('../cdk.json');
const { handler } = require('./handler');
const { buildAtriumSandboxCsp } = require('../lib/atrium-sandbox-host-page.ts');
const { problemFrom, PAGE_CSP, ARTIFACT_CDNS, CHROMIUM_WEBGL_FLAGS } = require('./page-check');

test('the page runs under the policy Atrium enforces', () => {
  expect(ARTIFACT_CDNS).toBe(cdk.context.atriumAllowedArtifactCdns.split(',').join(' '));
  const atrium = buildAtriumSandboxCsp({ parentOrigins: [], cdns: ARTIFACT_CDNS.split(' ') });
  const expected = atrium.split('; ').filter((rule) => !rule.startsWith('frame-ancestors'));
  expect(PAGE_CSP.split('; ')).toEqual(['sandbox allow-scripts', ...expected]);
});

test('keeps the Lambda sandbox flags and leaves WebGL on', () => {
  for (const flag of ['--no-sandbox', '--in-process-gpu', '--no-zygote', '--disable-dev-shm-usage']) {
    expect(CHROMIUM_WEBGL_FLAGS).toContain(flag);
  }
  expect(CHROMIUM_WEBGL_FLAGS).not.toContain('--disable-gpu');
  expect(CHROMIUM_WEBGL_FLAGS).not.toContain('--disable-software-rasterizer');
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

test('needs a page', async () => {
  const result = await handler({ operation: 'page-check', workspacePrefix: 'owner-abc123/', html: ' ' });
  expect(result).toMatchObject({ status: 'error', error: 'bad_request' });
});
