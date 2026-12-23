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

// Stands in for the media Lambda. FAKE_CHECKS is a list of answers, one per call;
// null means the browser wasn't available.
const FAKE_RELAY = path.join(TMP_DIR, 'fake-relay.cjs');
validatedFs.writeFileSync(
  FAKE_RELAY,
  `const relay = require(${JSON.stringify(path.join(__dirname, '../_shared/media-relay.js'))});
   const checks = JSON.parse(process.env.FAKE_CHECKS);
   relay.runMedia = async ({ html }) => {
     if (html.includes('Getting ready')) {
       require('node:fs').writeFileSync(${JSON.stringify(path.join(TMP_DIR, 'woken'))}, '');
       return;
     }
     const check = checks.shift();
     if (!check) throw new Error('no browser');
     return check;
   };`
);
const DRAFT = `${OUT}.draft.json`;
const check = (overrides = {}) => ({
  status: 'ok',
  shots: [{ name: 'desktop', jpegBase64: 'AAAA' }],
  problems: [],
  webgl: true,
  started: true,
  phoneOverflowPx: 0,
  ...overrides,
});
const edit = (find, replace) =>
  `<edit>\n<find>\n${find}\n</find>\n<replace>\n${replace}\n</replace>\n</edit>`;

let server;
let captured;
let requests = [];

afterEach(() => {
  server?.close();
  server = undefined;
  captured = undefined;
  requests = [];
  validatedFs.rmSync(OUT, { force: true });
  validatedFs.rmSync(DRAFT, { force: true });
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

async function run({
  status = 200,
  reply,
  replies = [reply],
  checks = [],
  stdin = 'Predator and prey',
  args = ['--out', OUT],
}) {
  server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      requests.push(JSON.parse(body));
      captured = requests[0];
      res.writeHead(status, { 'content-type': 'text/event-stream' });
      res.end(replies[requests.length - 1]);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const env = {
    ...process.env,
    MANTLE_ANTHROPIC_URL: `http://127.0.0.1:${server.address().port}/anthropic/v1/messages`,
    FAKE_CHECKS: JSON.stringify(checks),
  };
  delete env.SIMULATION_MODEL_ID;
  const { code, stdout } = await new Promise((resolve, reject) => {
    const child = spawn('node', ['--require', FAKE_RELAY, path.join(__dirname, 'run.js'), ...args], { env });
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
    max_tokens: 64000,
    output_config: { effort: 'medium' },
    stream: true,
    anthropic_version: 'bedrock-2023-05-31',
  });
  expect(captured.messages[0].content).toContain('Predator and prey');
  expect(validatedFs.readFileSync(OUT, 'utf8')).toBe(`${GOOD_PAGE}\n`);
  // No browser here: the page still ships, and says it wasn't looked at.
  expect(out).toMatchObject({ opened_in_browser: false, reviewed: false });
  expect(requests).toHaveLength(1);
  // The browser was started while the page was being written.
  expect(validatedFs.existsSync(path.join(TMP_DIR, 'woken'))).toBe(true);
});

test('shows Opus its page and keeps the improvements', async () => {
  const { code, out } = await run({
    replies: [
      sse(GOOD_PAGE, 'end_turn'),
      // The second edit matches nothing, and the third matches twice.
      sse(edit('Prey', 'Rabbits') + edit('missing', 'x') + edit('Sim', 'x'), 'end_turn'),
    ],
    checks: [check({ problems: ['TypeError: boom'], phoneOverflowPx: 40 }), check()],
  });
  expect(code).toBe(0);
  expect(out).toMatchObject({ opened_in_browser: true, browser_errors: [], reviewed: true });
  expect(validatedFs.readFileSync(OUT, 'utf8')).toBe(`${GOOD_PAGE.replace('Prey', 'Rabbits')}\n`);
  const content = requests[1].messages[0].content;
  expect(content[1].source).toEqual({ type: 'base64', media_type: 'image/jpeg', data: 'AAAA' });
  const text = content.at(-1).text;
  for (const part of ['Predator and prey', GOOD_PAGE, 'TypeError: boom', '40px wider']) {
    expect(text).toContain(part);
  }
});

test('an edit that holds a whole document is still an edit', async () => {
  const better = GOOD_PAGE.replace('Prey', 'Rabbits');
  await run({
    replies: [sse(GOOD_PAGE, 'end_turn'), sse(edit(GOOD_PAGE, better), 'end_turn')],
    checks: [check(), check()],
  });
  expect(validatedFs.readFileSync(OUT, 'utf8')).toBe(`${better}\n`);
});

test('a review that swaps one error for another leaves the first page', async () => {
  const { out } = await run({
    replies: [sse(GOOD_PAGE, 'end_turn'), sse(edit('Prey', 'Rabbits'), 'end_turn')],
    checks: [check({ problems: ['404'] }), check({ problems: ['SyntaxError'] })],
  });
  expect(out).toMatchObject({ reviewed: false, browser_errors: ['404'] });
});

test('an old error that moved to another line is not a new one', async () => {
  const { out } = await run({
    replies: [sse(GOOD_PAGE, 'end_turn'), sse(edit('Prey', 'Rabbits'), 'end_turn')],
    checks: [
      check({ problems: ['TypeError: x\n    at page:10:4'] }),
      check({ problems: ['TypeError: x\n    at page:12:4'] }),
    ],
  });
  expect(out.reviewed).toBe(true);
});

test.each([
  ['breaks the page', sse(edit('Prey', 'Rabbits'), 'end_turn'), check({ problems: ['SyntaxError'] }), 'browser error: SyntaxError'],
  ['loses the main button', sse(edit('Prey', 'Rabbits'), 'end_turn'), check({ started: false }), 'main button'],
  ['widens the phone page', sse(edit('Prey', 'Rabbits'), 'end_turn'), check({ phoneOverflowPx: 9 }), '9px too wide'],
  ["can't be checked", sse(edit('Prey', 'Rabbits'), 'end_turn'), null, "couldn't be opened"],
  ['is cut off', sse(edit('Prey', 'Rabbits'), 'max_tokens'), check(), 'cut off'],
])('a review that %s leaves the first page and says why', async (_name, review, recheck, why) => {
  const { code, out } = await run({
    replies: [sse(GOOD_PAGE, 'end_turn'), review],
    checks: [check(), recheck],
  });
  expect(code).toBe(0);
  expect(out).toMatchObject({ opened_in_browser: true, reviewed: false });
  expect(out.review_note).toContain(why);
  expect(validatedFs.readFileSync(OUT, 'utf8')).toBe(`${GOOD_PAGE}\n`);
  expect(validatedFs.existsSync(DRAFT)).toBe(false);
});

test('a rerun after a stopped turn carries on from the first page', async () => {
  const draft = { savedAt: Date.now(), revision: false, request: null, html: GOOD_PAGE };
  validatedFs.writeFileSync(DRAFT, JSON.stringify(draft));
  const { code } = await run({
    replies: [sse('No changes.', 'end_turn')],
    checks: [check()],
    stdin: 'Predators and prey, worded another way',
  });
  expect(code).toBe(0);
  expect(requests).toHaveLength(1);
  expect(requests[0].messages[0].content.at(-1).text).toContain(GOOD_PAGE);
  expect(validatedFs.existsSync(DRAFT)).toBe(false);
});

test('an old saved page is not reused', async () => {
  const draft = { savedAt: Date.now() - 61 * 60 * 1000, revision: false, request: null, html: 'old' };
  validatedFs.writeFileSync(DRAFT, JSON.stringify(draft));
  await run({ reply: sse(GOOD_PAGE, 'end_turn') });
  expect(validatedFs.readFileSync(OUT, 'utf8')).toBe(`${GOOD_PAGE}\n`);
});

test('a revision sends the existing page with the change', async () => {
  validatedFs.writeFileSync(OUT, GOOD_PAGE);
  const { code } = await run({
    reply: sse(GOOD_PAGE.replace('Prey', 'Rabbits'), 'end_turn'),
    stdin: 'Rename prey to rabbits',
    args: ['--revise', OUT, '--out', OUT],
    checks: [check()],
  });
  expect(code).toBe(0);
  // A clean small change isn't reviewed again.
  expect(requests).toHaveLength(1);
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

const PAGE_START = '<!doctype html>\n<html lang="en"><head><title>Sim</title></head>\n';
const PAGE_REST =
  '<body><main><h1>Sim</h1><label for="n">Prey</label><input id="n" type="range"></main></body></html>';

test('finishes a page that was cut off, from its last whole line', async () => {
  const { code, out } = await run({
    replies: [
      sse(`${PAGE_START}<body><ma`, 'max_tokens'),
      sse(`\`\`\`html\n${PAGE_REST}\n\`\`\``, 'end_turn'),
    ],
  });
  expect(out).toMatchObject({ status: 'ok' });
  expect(code).toBe(0);
  expect(validatedFs.readFileSync(OUT, 'utf8')).toBe(`${PAGE_START}${PAGE_REST}\n`);
  expect(requests[1].output_config.effort).toBe('low');
  expect(requests[1].messages[0].content).toContain('Predator and prey');
  expect(requests[1].messages[0].content).toContain(`<page_so_far>\n${PAGE_START}</page_so_far>`);
  expect(validatedFs.existsSync(DRAFT)).toBe(false);
});

test('a rerun finishes a page whose start was saved', async () => {
  validatedFs.writeFileSync(
    DRAFT,
    JSON.stringify({ savedAt: Date.now(), revision: false, html: PAGE_START, unfinished: true })
  );
  const { out } = await run({ reply: sse(PAGE_REST, 'end_turn') });
  expect(out).toMatchObject({ status: 'ok' });
  expect(requests).toHaveLength(1);
  expect(validatedFs.readFileSync(OUT, 'utf8')).toBe(`${PAGE_START}${PAGE_REST}\n`);
});

test('gives up on a page that is cut off twice', async () => {
  const cut = sse(`${PAGE_START}<body>`, 'max_tokens');
  const { code, out } = await run({ replies: [cut, cut] });
  expect(out.error).toBe('incomplete');
  expect(code).toBe(12);
  expect(requests).toHaveLength(2);
  expect(validatedFs.existsSync(DRAFT)).toBe(false);
});

test('a rerun after a review that broke off does not pay for a new page', async () => {
  const broken = 'data: {"type":"error","error":{"message":"connection lost"}}\n\n';
  const first = await run({ replies: [sse(GOOD_PAGE, 'end_turn'), broken], checks: [check()] });
  expect(first.out).toMatchObject({ status: 'ok', reviewed: false });
  expect(requests).toHaveLength(2);

  server.close();
  requests = [];
  const second = await run({
    replies: [sse(edit('Prey', 'Rabbits'), 'end_turn')],
    checks: [check(), check()],
  });
  expect(second.out).toMatchObject({ status: 'ok', reviewed: true });
  expect(requests).toHaveLength(1);
  expect(validatedFs.existsSync(DRAFT)).toBe(false);
});

test('the review also gets the accessibility errors', async () => {
  const unlabeled = GOOD_PAGE.replace('<label for="n">Prey</label>', '');
  const { code } = await run({
    replies: [
      sse(unlabeled, 'end_turn'),
      sse(edit('<input id="n"', '<input id="n" aria-label="Prey"'), 'end_turn'),
    ],
    checks: [check(), check()],
  });
  expect(requests[1].messages[0].content.at(-1).text).toContain('<accessibility_errors>');
  expect(code).toBe(0);
});
