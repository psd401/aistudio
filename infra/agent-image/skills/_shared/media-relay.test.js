'use strict';

/**
 * The transport under psd-transcribe and psd-media. Run from the repository root:
 * bun test ./infra/agent-image/skills/_shared/media-relay.test.js
 */

const { afterEach, beforeEach, describe, expect, test } = require('bun:test');
const { createHash } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');

const { validatedFs } = require('../../../validated-fs.cjs');
const { deleteScratch, downloadScratch, uploadScratch } = require('./media-relay');

const originalFetch = globalThis.fetch;
let dir;
let calls;

/** Answers the broker with `prepared`, and the signed URL with `bytes`. */
function stubFetch(prepared, bytes = '') {
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return String(url).includes('/agent-broker/')
      ? Response.json(prepared)
      : new Response(bytes);
  };
}

beforeEach(() => {
  calls = [];
  dir = validatedFs.mkdtempSync(path.join(os.tmpdir(), 'media-relay-'));
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  validatedFs.rmSync(dir, { recursive: true, force: true });
});

describe('media scratch transport', () => {
  test('uploads with the operation a skill may call, and nothing to complete', async () => {
    const file = path.join(dir, 'memo.m4a');
    validatedFs.writeFileSync(file, 'voice');
    const requiredHeaders = { 'x-amz-tagging': 'Scope=media-scratch' };
    stubFetch({ uploadUrl: 'https://s3.example/put', requiredHeaders });

    const scratch = await uploadScratch(file);

    expect(scratch).toMatch(/^\.media-scratch\/[0-9a-f-]{36}\.m4a$/);
    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[0].init.body)).toEqual({
      operation: 'scratch-upload',
      path: scratch,
      contentLength: 5,
      checksumSha256: createHash('sha256').update('voice').digest('base64'),
    });
    expect(calls[1].init.headers).toEqual(requiredHeaders);
    expect(Buffer.from(calls[1].init.body).toString()).toBe('voice');
  });

  test('downloads and deletes with scratch operations', async () => {
    const out = path.join(dir, 'out.mp3');
    stubFetch({ downloadUrl: 'https://s3.example/get' }, 'sound');

    expect(await downloadScratch('.media-scratch/x.mp3', out)).toBe(5);
    await deleteScratch('.media-scratch/x.mp3');

    expect(validatedFs.readFileSync(out, 'utf8')).toBe('sound');
    expect(
      calls
        .filter(({ url }) => url.includes('/agent-broker/'))
        .map(({ init }) => JSON.parse(init.body).operation),
    ).toEqual(['scratch-download', 'scratch-delete']);
  });
});
