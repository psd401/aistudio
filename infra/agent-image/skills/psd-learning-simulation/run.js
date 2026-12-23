#!/usr/bin/env node
/**
 * psd-learning-simulation — writes an interactive learning simulation.
 *
 * This is the one place the agent platform uses Claude Opus 5.6. The chat stays
 * on its own model; only the brief on stdin (and, for a revision, the existing
 * page) goes to Opus, through the same loopback credential proxy psd-summarize
 * uses. psd-html-artifact/deliver.js publishes the result.
 *
 * Three steps: Opus writes the page; the media Lambda opens it in a browser and
 * takes pictures; Opus sees the pictures and improves its page. A failure in the
 * last two keeps the first page, because that one is already paid for. The first
 * page is also saved next to --out, so that a turn stopped partway carries on from
 * there when the command runs again.
 *
 * Usage:
 *   echo "<brief>"  | node run.js --out /home/node/.openclaw/work/<name>.html
 *   echo "<change>" | node run.js --revise <page.html> --out <page.html>
 *
 * Opus 5.6 on Bedrock needs the AWS account's data-retention mode set to
 * `aws_review`. Until it is, every call here fails with `model_error`. There is
 * deliberately no fallback to another model: a silent one would hide that.
 *
 * Exit codes: 0 ok · 1 bad_args · 3 a11y_violations (the file IS written, so it
 * can be fixed in place) · 12 model_error / incomplete / refused
 *
 * Env: MANTLE_ANTHROPIC_URL
 *      (default http://127.0.0.1:18791/anthropic/v1/messages),
 *      SIMULATION_MODEL_ID (default us.anthropic.claude-opus-5-6).
 */

'use strict';
const { validatedFs } = require("../../../validated-fs.cjs");

const { createHash } = require('node:crypto');
const http = require('node:http');
const path = require('node:path');

// The one accessibility gate every PSD page passes; it sits beside this skill.
const { auditHtml } = require('../psd-html-artifact/a11y-audit.js');
const { runMedia } = require('../_shared/media-relay.js');

const MODEL_URL =
  process.env.MANTLE_ANTHROPIC_URL ||
  'http://127.0.0.1:18791/anthropic/v1/messages';
const MODEL_ID = process.env.SIMULATION_MODEL_ID || 'us.anthropic.claude-opus-5-6';

// The model proxy's ceiling for Opus. Thinking counts against it too.
const MAX_OUTPUT_TOKENS = 64000;
const MAX_INPUT_BYTES = 150000;
// The model proxy refuses Opus bodies over 1,000,000 bytes. The rest is for the
// page, the instructions and JSON escaping.
const MAX_PICTURE_BYTES = 700000;
// A saved first page older than this belongs to an earlier request.
const DRAFT_MAX_AGE_MS = 60 * 60 * 1000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
// A little over mantle_proxy.py's own limit, so its error arrives first.
const REQUEST_TIMEOUT_MS = 920 * 1000;

function emit(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

class SkillError extends Error {
  constructor(code, message, exit = 1, partial = '') {
    super(message);
    this.partial = partial;
    this.code = code;
    this.exit = exit;
  }
}

function parseArgs(argv) {
  const args = Object.create(null);
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { args.help = true; continue; }
    if (!['--out', '--revise'].includes(arg)) {
      throw new SkillError('bad_args', `Unknown argument: ${arg}`);
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new SkillError('bad_args', `${arg} needs a file path`);
    }
    args[arg.slice(2)] = value;
    i++;
  }
  return args;
}

async function readStdin() {
  if (process.stdin.isTTY) return '';
  process.stdin.setEncoding('utf8');
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

function buildUserMessage(brief, existingHtml) {
  if (existingHtml === null) return `Build this simulation:\n\n${brief}`;
  return [
    'Here is an existing simulation page:',
    '',
    '<existing_page>',
    existingHtml,
    '</existing_page>',
    '',
    `Make this change:\n\n${brief}`,
  ].join('\n');
}

/**
 * node:http, not fetch. The loopback proxy buffers the whole answer before it
 * sends headers, and fetch gives up on headers after 300 seconds, which a long
 * page can pass.
 */
function postJson(url, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': body.length,
          Accept: 'text/event-stream',
          'x-api-key': 'local-credential-proxy',
        },
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            req.destroy(new Error('the response was too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () =>
          resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') })
        );
        res.on('error', reject);
      }
    );
    const timer = setTimeout(
      () => req.destroy(new Error('the model took too long')),
      REQUEST_TIMEOUT_MS
    );
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end(body);
  });
}

/** Text and stop reason from an Anthropic Messages event stream. */
function parseEventStream(raw) {
  let text = '';
  let stopReason = null;
  let error = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    let event;
    try {
      event = JSON.parse(line.slice(5));
    } catch {
      continue;
    }
    if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
      text += event.delta.text;
    } else if (event.type === 'message_delta' && event.delta?.stop_reason) {
      stopReason = event.delta.stop_reason;
    } else if (event.type === 'error') {
      error = event.error?.message || 'unknown stream error';
    }
  }
  return { text, stopReason, error };
}

/** The document itself, without a stray fence or sentence around it. */
function extractHtml(text) {
  const match = /<!doctype html[\s\S]*<\/html>/i.exec(text);
  return match ? `${match[0]}\n` : null;
}

/** One Opus call. Returns its text, or throws a SkillError. */
async function askModel(content, effort) {
  const system = validatedFs.readFileSync(path.join(__dirname, 'system-prompt.md'), 'utf8');
  let response;
  try {
    response = await postJson(MODEL_URL, {
      anthropic_version: 'bedrock-2023-05-31',
      model: MODEL_ID,
      max_tokens: MAX_OUTPUT_TOKENS,
      // Opus 5.6 thinks at medium unless told otherwise.
      output_config: { effort },
      // Streamed so no hop sees minutes of silence and drops the connection.
      stream: true,
      system,
      messages: [{ role: 'user', content }],
    });
  } catch (err) {
    throw new SkillError('model_error', `Model request failed: ${err.message}`, 12);
  }
  if (response.status !== 200) {
    throw new SkillError(
      'model_error',
      `Model HTTP ${response.status}: ${response.text.slice(0, 500)}`,
      12
    );
  }
  const { text, stopReason, error } = parseEventStream(response.text);
  if (error) throw new SkillError('model_error', `Model stream failed: ${error}`, 12);
  if (stopReason === 'refusal') {
    throw new SkillError('refused', 'The model declined to build this simulation.', 12);
  }
  // Anything but end_turn is a cut-off page, which can look finished.
  if (stopReason !== 'end_turn') {
    throw new SkillError(
      'incomplete',
      `The page was cut off (${stopReason || 'the stream ended early'}). ` +
        'Ask for a smaller simulation: fewer controls or one concept.',
      12,
      text
    );
  }
  return text;
}

/** The start of a page that was cut off, up to its last whole line. */
function unfinishedPage(text) {
  const match = /<!doctype html[\s\S]*\n/i.exec(text);
  return match ? match[0] : null;
}

function completePage(text) {
  const html = extractHtml(text);
  if (!html) {
    throw new SkillError('incomplete', 'The model did not return a complete HTML page.', 12);
  }
  return html;
}

/** Have the model write the rest of a page that was cut off. */
async function finishPage(message, start) {
  const rest = await askModel(
    [
      message,
      '',
      'You already wrote the start of the page, and it was cut off here:',
      '',
      `<page_so_far>\n${start}</page_so_far>`,
      '',
      'Write only the rest, starting with the line that comes next and ending with </html>.',
      "Don't repeat or change anything above, and don't add a code fence or a comment.",
    ].join('\n'),
    'low'
  );
  return completePage(start + rest.replace(/^\s*```[a-z]*\n/i, ''));
}

/** Open the page in a browser. Null when that isn't possible right now. */
async function checkPage(html) {
  try {
    return await runMedia({ operation: 'page-check', html });
  } catch (err) {
    process.stderr.write(`psd-learning-simulation: page check failed: ${err.message}\n`);
    return null;
  }
}

function describeCheck(check) {
  const lines = [
    check.webgl
      ? 'WebGL works in this browser. It renders in software, so motion is slower than on a real device.'
      : 'This browser has no WebGL, so the pictures show your fallback. Judge the 3D scene from the code.',
    check.started
      ? 'The [data-sim-start] button was found and clicked.'
      : 'No [data-sim-start] button was found. Add it to the main action button.',
  ];
  if (check.phoneOverflowPx > 0) {
    lines.push(`On the phone, the page is ${check.phoneOverflowPx}px wider than the screen.`);
  }
  lines.push(
    check.problems.length > 0
      ? `Browser errors, which you must fix:\n${check.problems.map((p) => `- ${p}`).join('\n')}`
      : 'No browser errors.'
  );
  return lines.join('\n');
}

function buildReviewMessage(brief, html, check, blocking) {
  const content = [];
  let pictureBytes = 0;
  for (const { name, jpegBase64 } of check.shots) {
    pictureBytes += jpegBase64.length;
    if (pictureBytes > MAX_PICTURE_BYTES) break;
    content.push(
      { type: 'text', text: `Picture: ${name}` },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpegBase64 } }
    );
  }
  const instructions = validatedFs.readFileSync(path.join(__dirname, 'review-prompt.md'), 'utf8');
  content.push({
    type: 'text',
    text: [
      `<request>\n${brief}\n</request>`,
      `<page>\n${html}</page>`,
      `<browser_report>\n${describeCheck(check)}\n</browser_report>`,
      ...(blocking.length > 0
        ? [`<accessibility_errors>\n${JSON.stringify(blocking, null, 1)}\n</accessibility_errors>`]
        : []),
      instructions,
    ].join('\n\n'),
  });
  return content;
}

/**
 * Apply the reviewer's search-and-replace edits. One that doesn't match exactly
 * once is skipped; the second page check catches a page that this leaves broken.
 */
function applyEdits(html, text) {
  const pattern = /<edit>\s*<find>\n?([\s\S]*?)\n?<\/find>\s*<replace>\n?([\s\S]*?)\n?<\/replace>\s*<\/edit>/g;
  let page = html;
  for (const [, find, replacement] of text.matchAll(pattern)) {
    const around = page.split(find);
    if (!find || around.length !== 2) continue;
    page = around.join(replacement);
  }
  return page;
}

/** Why the edited page can't replace the first one, or null when it can. */
function whyWorse(before, after) {
  if (!after) return "the edited page couldn't be opened";
  // First lines only: a stack trace changes when the edits move the code.
  const firstLine = (problem) => problem.split('\n', 1)[0];
  const known = new Set(before.problems.map(firstLine));
  const added = after.problems.map(firstLine).find((problem) => !known.has(problem));
  if (added) return `the edits caused a browser error: ${added}`;
  if (before.started && !after.started) return 'the edits removed the main button';
  if (after.phoneOverflowPx > before.phoneOverflowPx) {
    return `the edits made the phone page ${after.phoneOverflowPx}px too wide (it was ${before.phoneOverflowPx}px)`;
  }
  return null;
}

/**
 * Show Opus its page and take its improvements, if they hold up in the browser.
 * `interrupted` means that the call broke off, as it does when the turn is stopped.
 */
async function reviewPage(brief, html, check) {
  let note;
  let interrupted = false;
  try {
    const { blocking } = await auditHtml(html);
    const text = await askModel(buildReviewMessage(brief, html, check, blocking), 'medium');
    // Edits first: one of them can itself hold a whole document.
    const improved = text.includes('<edit>')
      ? applyEdits(html, text)
      : extractHtml(text) || html;
    if (improved === html) return { html, check, reviewed: true };
    const recheck = await checkPage(improved);
    note = whyWorse(check, recheck);
    if (note === null) return { html: improved, check: recheck, reviewed: true };
  } catch (err) {
    note = err.message;
    interrupted = err.code === 'model_error';
  }
  process.stderr.write(`psd-learning-simulation: review not used: ${note}\n`);
  return { html, check, reviewed: false, note, interrupted };
}

/** What a run saved before it was stopped: a whole first page, or the start of one. */
function readDraft(file, request) {
  try {
    const draft = JSON.parse(validatedFs.readFileSync(file, 'utf8'));
    const fresh = Date.now() - draft.savedAt < DRAFT_MAX_AGE_MS;
    // A rerun may word its brief differently, so a new page matches on its file
    // name alone. A revision must be the same change to the same page.
    const same = draft.revision ? draft.request === request : request === null;
    return fresh && same ? draft : null;
  } catch {
    return null;
  }
}

async function firstPage(brief, existingHtml, draftFile) {
  const request =
    existingHtml === null
      ? null
      : createHash('sha256').update(`${brief}\0${existingHtml}`).digest('hex');
  const save = (html, unfinished) =>
    validatedFs.writeFileSync(
      draftFile,
      JSON.stringify({ savedAt: Date.now(), revision: request !== null, request, html, unfinished })
    );
  const saved = readDraft(draftFile, request);
  if (saved && !saved.unfinished) return saved.html;
  // The browser is slow to start after a quiet spell. Writing a page takes minutes,
  // so start it now. A failure here only means that the real check starts it.
  if (request === null) checkPage('<!doctype html><title>Getting ready</title>');

  const message = buildUserMessage(brief, existingHtml);
  let html;
  let start = saved?.html ?? null;
  if (start === null) {
    try {
      // Not high: on 2026-12-23 that spent three quarters of the output limit on
      // thinking, and the page was cut off after nine minutes.
      html = completePage(await askModel(message, 'medium'));
    } catch (err) {
      start = unfinishedPage(err.partial ?? '');
      if (start === null) throw err;
      save(start, true);
    }
  }
  if (start !== null) {
    try {
      html = await finishPage(message, start);
    } catch (err) {
      // Trying the same start again would fail again.
      if (err.code === 'incomplete') validatedFs.rmSync(draftFile, { force: true });
      throw err;
    }
  }
  save(html, false);
  return html;
}

function readExistingPage(file) {
  try {
    return validatedFs.readFileSync(file, 'utf8');
  } catch (err) {
    throw new SkillError('bad_args', `--revise file is not readable: ${err.message}`);
  }
}

/** Prove the page can be saved before paying for it. */
function assertWritable(file) {
  const probe = `${file}.${process.pid}.probe`;
  try {
    // wx: never touch a file that is already there.
    validatedFs.writeFileSync(probe, '', { flag: 'wx' });
    validatedFs.rmSync(probe, { force: true });
  } catch (err) {
    throw new SkillError('bad_args', `--out is not writable: ${err.message}`);
  }
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    process.stdout.write(
      'Usage: <brief on stdin> | run.js --out <page.html> [--revise <page.html>]\n'
    );
    return;
  }
  if (!args.out || path.extname(args.out).toLowerCase() !== '.html') {
    throw new SkillError('bad_args', '--out <page.html> is required');
  }
  const brief = (await readStdin()).trim();
  if (!brief) throw new SkillError('bad_args', 'No brief on stdin');
  const existingHtml = args.revise ? readExistingPage(args.revise) : null;
  const inputBytes = Buffer.byteLength(brief) + Buffer.byteLength(existingHtml || '');
  if (inputBytes > MAX_INPUT_BYTES) {
    throw new SkillError(
      'bad_args',
      `The brief and page are ${inputBytes} bytes; the limit is ${MAX_INPUT_BYTES}`
    );
  }

  assertWritable(args.out);
  const draftFile = `${args.out}.draft.json`;
  let html = await firstPage(brief, existingHtml, draftFile);
  let check = await checkPage(html);
  let reviewed = false;
  let note;
  let interrupted = false;
  // A small change doesn't need a second look unless it broke something.
  if (check && (existingHtml === null || check.problems.length > 0)) {
    ({ html, check, reviewed, note, interrupted } = await reviewPage(brief, html, check));
  }
  validatedFs.writeFileSync(args.out, html);
  // When a turn is stopped during the review, the job that takes over runs this
  // command again. It needs the first page, or it would pay for a new one.
  if (!interrupted) validatedFs.rmSync(draftFile, { force: true });

  const audit = await auditHtml(html);
  const result = {
    file: args.out,
    bytes: Buffer.byteLength(html),
    model: MODEL_ID,
    opened_in_browser: check !== null,
    browser_errors: check?.problems ?? [],
    reviewed,
    review_note: note, // Left out of the JSON when there is none.
  };
  if (!audit.pass) {
    emit({
      error: 'a11y_violations',
      message: 'The page was written, but fix these before publishing it.',
      ...result,
      blocking: audit.blocking,
    });
    process.exitCode = 3;
    return;
  }
  emit({ status: 'ok', ...result, a11y: { pass: true, counts: audit.counts } });
}

main().catch((err) => {
  const code = err instanceof SkillError ? err.code : 'error';
  process.stderr.write(`psd-learning-simulation: ${err.message}\n`);
  emit({ error: code, message: err.message });
  process.exitCode = err instanceof SkillError ? err.exit : 1;
});
