#!/usr/bin/env node
/**
 * psd-learning-simulation — writes an interactive learning simulation.
 *
 * This is the one place the agent platform uses Claude Opus 5.6. The chat stays
 * on its own model; only the brief on stdin (and, for a revision, the existing
 * page) goes to Opus, through the same loopback credential proxy psd-summarize
 * uses. It writes an HTML file and audits it. psd-html-artifact/deliver.js
 * publishes it.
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

const http = require('node:http');
const path = require('node:path');

// The one accessibility gate every PSD page passes; it sits beside this skill.
const { auditHtml } = require('../psd-html-artifact/a11y-audit.js');

const MODEL_URL =
  process.env.MANTLE_ANTHROPIC_URL ||
  'http://127.0.0.1:18791/anthropic/v1/messages';
const MODEL_ID = process.env.SIMULATION_MODEL_ID || 'us.anthropic.claude-opus-5-6';

// The model proxy's ceiling. Thinking counts against it too.
const MAX_OUTPUT_TOKENS = 32768;
// The model proxy refuses bodies over 200,000 bytes. JSON escaping adds to this.
const MAX_INPUT_BYTES = 150000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
// A little over mantle_proxy.py's own limit, so its error arrives first.
const REQUEST_TIMEOUT_MS = 920 * 1000;

function emit(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

class SkillError extends Error {
  constructor(code, message, exit = 1) {
    super(message);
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

async function requestSimulation(brief, existingHtml) {
  const system = validatedFs.readFileSync(path.join(__dirname, 'system-prompt.md'), 'utf8');
  let response;
  try {
    response = await postJson(MODEL_URL, {
      anthropic_version: 'bedrock-2023-05-31',
      model: MODEL_ID,
      max_tokens: MAX_OUTPUT_TOKENS,
      // Streamed so no hop sees minutes of silence and drops the connection.
      stream: true,
      system,
      messages: [{ role: 'user', content: buildUserMessage(brief, existingHtml) }],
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
      12
    );
  }
  const html = extractHtml(text);
  if (!html) {
    throw new SkillError('incomplete', 'The model did not return a complete HTML page.', 12);
  }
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
  const html = await requestSimulation(brief, existingHtml);
  validatedFs.writeFileSync(args.out, html);

  const audit = await auditHtml(html);
  const result = { file: args.out, bytes: Buffer.byteLength(html), model: MODEL_ID };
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
