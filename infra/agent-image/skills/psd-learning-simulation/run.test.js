/**
 * Drives run.js as a real child process against a local stand-in for the model
 * proxy, so the request contract and every exit path run end to end.
 */

'use strict';
const { validatedFs } = require("../../../validated-fs.cjs");

const { test, expect, afterEach, afterAll } = require('bun:test');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'learning-sim-'));
const OUT = path.join(TMP_DIR, 'sim.html');
const GOOD_PAGE =
  '<!doctype html><html lang="en"><head><title>Sim</title></head><body><main>' +
  '<h1>Sim</h1><label for="n">Prey</label><input id="n" type="range"></main></body></html>';

let server;
let captured;

afterEach(() => {
  server?.close();
  server = undefined;
  captured = undefined;
  validatedFs.rmSync(OUT, { force: true });
});
afterAll(() => validatedFs.rmSync(TMP_DIR, { recursive: true, force: true }));

function sse(text, stopReason) {
  const events = [
    { type: 'message_start', message: {} },
    { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '<!doctype html>no</html>' } },
    // Split mid-tag: the parser must join deltas, not read them one by one.
    { type: 'content_block_delta', delta: { type: 'text_delta', text: text.slice(0, 7) } },
    { type: 'content_block_delta', delta: { type: 'text_delta', text: text.slice(7) } },
  ];
  if (stopReason) events.push({ type: 'message_delta', delta: { stop_reason: stopReason } });
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

async function run({ status = 200, reply, stdin = 'Predator and prey', args = ['--out', OUT] }) {
  server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      captured = JSON.parse(body);
      res.writeHead(status, { 'content-type': 'text/event-stream' });
      res.end(reply);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const env = {
    ...process.env,
    MANTLE_ANTHROPIC_URL: `http://127.0.0.1:${server.address().port}/anthropic/v1/messages`,
  };
  delete env.SIMULATION_MODEL_ID;
  const { code, stdout } = await new Promise((resolve, reject) => {
    const child = spawn('node', [path.join(__dirname, 'run.js'), ...args], { env });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
  return { code, out: JSON.parse(stdout) };
}

test('asks Opus 5.6 for a streamed page, writes it and audits it', async () => {
  const { code, out } = await run({ reply: sse(`Here:\n${GOOD_PAGE}\nDone`, 'end_turn') });
  expect(out).toMatchObject({ status: 'ok', a11y: { pass: true } });
  expect(code).toBe(0);
  expect(captured).toMatchObject({
    model: 'us.anthropic.claude-opus-5-6',
    max_tokens: 32768,
    stream: true,
    anthropic_version: 'bedrock-2023-05-31',
  });
  expect(captured.messages[0].content).toContain('Predator and prey');
  expect(validatedFs.readFileSync(OUT, 'utf8')).toBe(`${GOOD_PAGE}\n`);
});

test('a revision sends the existing page with the change', async () => {
  validatedFs.writeFileSync(OUT, GOOD_PAGE);
  const { code } = await run({
    reply: sse(GOOD_PAGE.replace('Prey', 'Rabbits'), 'end_turn'),
    stdin: 'Rename prey to rabbits',
    args: ['--revise', OUT, '--out', OUT],
  });
  expect(code).toBe(0);
  expect(captured.messages[0].content).toContain(GOOD_PAGE);
  expect(captured.messages[0].content).toContain('Rename prey to rabbits');
  expect(validatedFs.readFileSync(OUT, 'utf8')).toContain('Rabbits');
});

test.each([
  ['a page cut off at the token limit', sse(GOOD_PAGE, 'max_tokens'), 'incomplete'],
  ['a stream that ends early', sse(GOOD_PAGE, null), 'incomplete'],
  ['a refusal', sse('No.', 'refusal'), 'refused'],
  ['an answer with no page', sse('I would build this', 'end_turn'), 'incomplete'],
])('%s fails and writes nothing', async (_name, reply, error) => {
  const { code, out } = await run({ reply });
  expect(out.error).toBe(error);
  expect(code).toBe(12);
  expect(validatedFs.existsSync(OUT)).toBe(false);
});

test('a provider refusal is reported as is, not retried on another model', async () => {
  const { code, out } = await run({ status: 400, reply: '{"message":"data retention mode"}' });
  expect(code).toBe(12);
  expect(out.error).toBe('model_error');
  expect(out.message).toContain('data retention mode');
});

test('an inaccessible page is written for fixing but never reported ok', async () => {
  const { code, out } = await run({
    reply: sse(GOOD_PAGE.replace('<label for="n">Prey</label>', ''), 'end_turn'),
  });
  expect(code).toBe(3);
  expect(out.error).toBe('a11y_violations');
  expect(out.status).toBeUndefined();
  expect(validatedFs.existsSync(OUT)).toBe(true);
});

test.each([
  ['an empty brief', { stdin: '  ' }],
  ['no output file', { args: [] }],
  ['an oversized brief', { stdin: 'x'.repeat(150001) }],
  ['a page path outside the workspace', { args: ['--out', '/etc/sim.html'] }],
  ['a page path in a missing folder', { args: ['--out', path.join(TMP_DIR, 'missing', 'sim.html')] }],
])('%s never reaches the model', async (_name, options) => {
  const { code, out } = await run({ reply: '', ...options });
  expect(out.error).toBe('bad_args');
  expect(code).toBe(1);
  expect(captured).toBeUndefined();
});
