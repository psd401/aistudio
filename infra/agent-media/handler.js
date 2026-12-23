'use strict';
const { validatedFs, validatedFsPromises } = require('../validated-fs.cjs');

/**
 * agent-media — AWS Lambda handler (container image).
 *
 * Three capabilities the agent kept having to refuse (#1738), each traced to a
 * real refusal in prod, plus one check for pages the agent writes:
 *
 *   html-to-pdf  Headless Chromium print-to-PDF honouring @page CSS.
 *                nashs, 2026-09-01: "save this 8.5x11 sign as a PDF". The
 *                PyMuPDF fallback ignored flexbox, base64 images and web fonts
 *                and produced a garbled 400x600pt page.
 *   media        ffprobe inspection and ffmpeg transcode.
 *                kinneyk, 2026-09-01: a .mov to verify for Facebook/Instagram.
 *   transcribe   Amazon Transcribe over audio already in the owner's workspace.
 *                demontek, 2026-09-03: an .m4a to turn into a printable script.
 *
 *   page-check   Opens an interactive page under Atrium's CSP with WebGL, presses
 *                its main button and returns screenshots. See page-check.js.
 *
 * SECURITY MODEL. Every S3 path is built from `workspacePrefix`, which the root
 * relay injects after the trusted web boundary verified the signed invocation
 * context (/api/agent/invocation-identity). The model-facing skill supplies
 * only workspace-RELATIVE paths, which are validated here against traversal and
 * absolute forms. A caller therefore cannot read or write another owner's
 * workspace even by lying about its own identity — it never states its identity
 * at all.
 *
 * Bytes stay in the owner's PRIVATE workspace prefix. Nothing here writes to
 * public-images/: a scanned IEP or a staff recording must not become a
 * public-by-link object. Publishing is a separate, deliberate act the agent
 * performs through psd-publish-file, which carries its own sensitivity gate.
 *
 * Event contract (RequestResponse invoke):
 *   { "operation": "html-to-pdf" | "media" | "transcribe" | "page-check",
 *     "workspacePrefix": "person-abc123/",   // injected by the relay
 *     "userEmail": "person@psd401.net",      // injected by the relay
 *     ...operation-specific fields }
 *
 * Every result is a plain object; nothing throws a bare string or returns null:
 *   { "status":"ok", ... } | { "status":"error", "error":"<code>", "message":"…" }
 */

const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
} = require('@aws-sdk/client-s3');
const {
  TranscribeClient,
  StartTranscriptionJobCommand,
  GetTranscriptionJobCommand,
} = require('@aws-sdk/client-transcribe');

const { pageCheck } = require('./page-check');

const execFileAsync = promisify(execFile);

const CHROMIUM = process.env.CHROMIUM_PATH || '/usr/bin/chromium';
const FFMPEG = process.env.FFMPEG_PATH || '/opt/ffmpeg/ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || '/opt/ffmpeg/ffprobe';
const REGION = process.env.AWS_REGION || 'us-east-1';

// ── Caps. Documented in each skill's SKILL.md — keep in sync. ────────────────
// A synchronous invoke must fit inside the Lambda timeout AND the agent turn.
// Lambda's response payload ceiling is 6 MB and base64 inflates by 4/3, so an
// inline PDF is capped well below it rather than failing at the transport with
// an opaque error.
const MAX_INLINE_PDF_BYTES = 4 * 1024 * 1024;
const MAX_HTML_BYTES = 4 * 1024 * 1024;
// Input media the function will pull from S3. Above this the transcode would
// not finish inside the turn anyway, so refuse early and say so.
const MAX_INPUT_MEDIA_BYTES = 512 * 1024 * 1024;
const MAX_TRANSCRIPT_CHARS = 600_000;
const CHROMIUM_TIMEOUT_MS = 120_000;

// What it takes to start Chromium inside a Lambda sandbox. Every entry after
// --headless is load-bearing; see the block comment in htmlToPdf for the
// captured stderr each one answers. Kept as a named constant so a test can
// assert they survive, because losing any one of them fails at runtime only,
// in production only, with no local reproduction.
//
// --single-process is deliberately NOT here. It belongs to the fallback
// attempt in htmlToPdf: it answers no line of the captured stderr, it breaks
// `@font-face { src: local(...) }`, and on 2026-09-06 a build carrying it
// exited 0 and wrote no PDF at all.
const CHROMIUM_BASE_FLAGS = Object.freeze([
  '--headless',
  '--no-sandbox',
  '--disable-gpu',
  '--disable-software-rasterizer',
  '--in-process-gpu',
  '--no-zygote',
  '--disable-crash-reporter',
  '--disable-dev-shm-usage',
]);
const FFPROBE_TIMEOUT_MS = 60_000;
const FFMPEG_TIMEOUT_MS = Number(process.env.MEDIA_FFMPEG_TIMEOUT_MS || 600_000);
const TRANSCRIBE_POLL_INTERVAL_MS = 5_000;
const TRANSCRIBE_TIMEOUT_MS = Number(
  process.env.MEDIA_TRANSCRIBE_TIMEOUT_MS || 600_000,
);

const PAGE_SIZES = new Map([
  // Inches, width x height. Chromium takes inches for --print-to-pdf sizing.
  ['letter', [8.5, 11]],
  ['legal', [8.5, 14]],
  ['tabloid', [11, 17]],
  ['a4', [8.27, 11.69]],
  ['a3', [11.69, 16.54]],
]);

// ffmpeg presets. A fixed, named set rather than caller-supplied ffmpeg
// arguments: arbitrary argv into ffmpeg is a command-injection and
// resource-exhaustion surface, and every real request so far has been one of
// these three shapes.
const PRESETS = new Map([
  [
    'social-mp4',
    {
      extension: '.mp4',
      contentType: 'video/mp4',
      // H.264 High/yuv420p + AAC is the combination Facebook, Instagram and
      // YouTube all accept without re-encoding. +faststart moves the moov atom
      // to the front so the file starts playing before it finishes downloading;
      // without it some uploaders reject the file as corrupt.
      args: [
        '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
        '-preset', 'medium', '-crf', '23',
        '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
        '-movflags', '+faststart',
      ],
    },
  ],
  [
    'web-mp4',
    {
      extension: '.mp4',
      contentType: 'video/mp4',
      // Same container, smaller: 720p cap for embedding in a page or email.
      args: [
        '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
        '-preset', 'medium', '-crf', '28',
        '-vf', "scale='min(1280,iw)':-2",
        '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
        '-movflags', '+faststart',
      ],
    },
  ],
  [
    'audio-mp3',
    {
      extension: '.mp3',
      contentType: 'audio/mpeg',
      // Strip video entirely — this is the "get me just the audio" preset.
      args: ['-vn', '-c:a', 'libmp3lame', '-b:a', '128k', '-ac', '2'],
    },
  ],
]);

// Transcribe infers the media format from the extension it is given, and only
// supports this set. Checked here so an unsupported file fails with a readable
// message instead of an opaque Transcribe BadRequestException.
const TRANSCRIBABLE = new Set([
  '.mp3', '.mp4', '.m4a', '.wav', '.flac', '.ogg', '.amr', '.webm',
]);

let s3Client = null;
function s3() {
  if (!s3Client) s3Client = new S3Client({ region: REGION });
  return s3Client;
}
let transcribeClient = null;
function transcribe() {
  if (!transcribeClient) transcribeClient = new TranscribeClient({ region: REGION });
  return transcribeClient;
}

function ok(fields) {
  return { status: 'ok', ...fields };
}
function fail(error, message) {
  return { status: 'error', error, message };
}

/**
 * Validate one workspace-RELATIVE path supplied by the model.
 *
 * The prefix comes from the verified invocation context, never from the caller,
 * so the only thing that can go wrong here is the caller escaping its own
 * prefix. Rejected: absolute paths, `..` segments, backslashes, control
 * characters, empty segments, and anything over the broker's own path budget.
 */
function relativeWorkspacePath(value, field) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 768) {
    throw new BadRequest(`${field} must be a workspace-relative path`);
  }
  // Escapes rather than literal control characters inside the class: a
  // literal \x00-\x1f range renders as unreadable glyphs in a terminal diff,
  // which makes it impossible to review and easy to 'correct' into something
  // wrong. DEL (\u007f) is included too — it is a control character that the
  // common \x00-\x1f range misses.
  // eslint-disable-next-line no-control-regex
  const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/
  if (
    value.startsWith('/') ||
    value.includes('\\') ||
    CONTROL_CHARACTERS.test(value)
  ) {
    throw new BadRequest(`${field} must be a relative path with no control characters`);
  }
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new BadRequest(`${field} must not contain empty or traversal segments`);
    }
  }
  return value;
}

/** The prefix the relay injected. Shape-checked so a malformed one cannot widen scope. */
function workspacePrefixOf(event) {
  const prefix = event?.workspacePrefix;
  if (typeof prefix !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\/?$/.test(prefix)) {
    // Not a caller error: the relay is responsible for this field.
    throw new BadRequest('workspacePrefix is missing or malformed');
  }
  return prefix.endsWith('/') ? prefix : `${prefix}/`;
}

class BadRequest extends Error {}

function bucketName() {
  const bucket = process.env.WORKSPACE_BUCKET;
  if (!bucket) throw new Error('WORKSPACE_BUCKET is not configured');
  return bucket;
}

async function downloadToFile(key, destination) {
  const response = await s3().send(
    new GetObjectCommand({ Bucket: bucketName(), Key: key }),
  );
  const declared = Number(response.ContentLength || 0);
  if (declared > MAX_INPUT_MEDIA_BYTES) {
    throw new BadRequest(
      `input is ${declared} bytes, over the ${MAX_INPUT_MEDIA_BYTES}-byte limit`,
    );
  }
  await validatedFsPromises.writeFile(destination, response.Body);
  const { size } = await validatedFsPromises.stat(destination);
  if (size === 0) throw new BadRequest('input file is empty');
  // Re-check after the fact: ContentLength is advisory and a lying header must
  // not let an oversized object through.
  if (size > MAX_INPUT_MEDIA_BYTES) {
    throw new BadRequest(`input is ${size} bytes, over the limit`);
  }
  return size;
}

// Chromium writes these on every headless run in a container: there is no
// system dbus and no UPower. They are not diagnostic and they are ~2 KB per
// invocation, which is enough noise to bury the one line that matters. Narrow
// on purpose — anything not matching is kept, so a new failure mode still
// shows up rather than being filtered into silence.
const BENIGN_STDERR = /(dbus\/(bus|object_proxy)\.cc|UPower|font_unique_name_lookup)/;

/** Drop known-benign chatter; return what is left, or '' if nothing is. */
function notableStderr(stderr) {
  return String(stderr || '')
    .split('\n')
    .filter((line) => line.trim() && !BENIGN_STDERR.test(line))
    .join('\n')
    .trim();
}

/** Does the artifact exist? Chromium exiting 0 is not evidence that it does. */
async function fileExists(target) {
  try {
    await validatedFsPromises.stat(target);
    return true;
  } catch {
    return false;
  }
}

async function runBinary(binary, args, timeoutMs, label, extraEnv) {
  try {
    const result = await execFileAsync(binary, args, {
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      // Only when a caller asks. Chromium needs HOME and the XDG paths pointed
      // at /tmp because Lambda's filesystem is read-only everywhere else;
      // ffmpeg needs nothing and inherits the ambient environment.
      ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
    });
    // Logged on SUCCESS too, not only on throw. The 2026-09-06 deploy exited 0
    // and wrote no PDF: runBinary's catch never fired, so nothing Chromium said
    // about why reached CloudWatch and the next step had to be a guess. A clean
    // exit is not evidence that the work happened.
    const notable = notableStderr(result?.stderr);
    if (notable) console.error(`[agent-media] ${label} stderr:`, notable.slice(-2000));
    return result;
  } catch (error) {
    throw describeBinaryFailure(error, label, timeoutMs);
  }
}

/**
 * Log a child-process failure to CloudWatch and shape the error the caller sees.
 *
 * Split out of runBinary only to keep it under the complexity cap; the logging
 * is the point. The 2026-09-06 Chromium failure returned its diagnosis to the
 * agent, which relayed it to the user in chat, while the function's own log
 * group held nothing but START/END/REPORT — so the only record of why
 * production was broken was a screenshot of a chat message. Logged at full
 * length here; the thrown message is what gets truncated for the reply.
 */
function describeBinaryFailure(error, label, timeoutMs) {
  const seconds = Math.round(timeoutMs / 1000);
  if (error && error.killed) {
    console.error(`[agent-media] ${label} exceeded ${seconds}s`);
    return new Error(`${label} exceeded its ${seconds}s budget`, { cause: error });
  }
  // ffmpeg/chromium put the useful diagnosis on stderr, not in the message.
  const raw = String(error?.stderr || error?.message || '');
  console.error(`[agent-media] ${label} failed:`, raw);
  const detail = raw.trim().slice(-600);
  return new Error(`${label} failed: ${detail || 'no diagnostic output'}`, {
    cause: error,
  });
}

// ── html-to-pdf ──────────────────────────────────────────────────────────────

function requiredHtml(html) {
  if (typeof html !== 'string' || html.trim() === '') {
    throw new BadRequest('html is required');
  }
  const htmlBytes = Buffer.byteLength(html, 'utf8');
  if (htmlBytes > MAX_HTML_BYTES) {
    throw new BadRequest(`html is ${htmlBytes} bytes, over the ${MAX_HTML_BYTES}-byte limit`);
  }
  return html;
}

/** Validate and default every print option. Split out to keep htmlToPdf flat. */
function printOptions(event) {
  const html = requiredHtml(event.html);
  const pageSize = event.pageSize === undefined ? 'letter' : event.pageSize;
  if (!PAGE_SIZES.has(pageSize)) {
    throw new BadRequest(`pageSize must be one of ${[...PAGE_SIZES.keys()].join(', ')}`);
  }
  return {
    html,
    pageSize,
    landscape: event.landscape === true,
    printBackground: event.printBackground !== false,
    marginInches: boundedNumber(event.marginInches, 0, 3, 0, 'marginInches'),
    scale: boundedNumber(event.scale, 0.1, 2, 1, 'scale'),
  };
}

/** One numeric option, defaulted and range-checked. */
function boundedNumber(raw, minimum, maximum, fallback, field) {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new BadRequest(`${field} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

async function htmlToPdf(event, scratch) {
  const { html, pageSize, landscape, printBackground } = printOptions(event);
  const [pageWidth, pageHeight] = PAGE_SIZES.get(pageSize);
  const [width, height] = landscape ? [pageHeight, pageWidth] : [pageWidth, pageHeight];

  const source = path.join(scratch, 'page.html');
  const target = path.join(scratch, 'page.pdf');
  const userDataDir = path.join(scratch, 'chrome-user-data');
  await validatedFsPromises.mkdir(userDataDir, { recursive: true });
  await validatedFsPromises.writeFile(source, html, 'utf8');

  // --no-pdf-header-footer suppresses Chromium's default URL/date furniture,
  // which otherwise prints over a design that was laid out to the page edge.
  // The page's own @page CSS still wins over these dimensions when it sets one,
  // which is exactly what the 8.5x11 sign relies on.
  //
  // EVERY OTHER FLAG HERE EXISTS BECAUSE OF ONE STDERR, captured 2026-09-06 by
  // invoking the DEPLOYED psd-agent-media-dev rather than a local container:
  //
  //   GPU process launch failed: error_code=1002
  //   FATAL: GPU process isn't usable. Goodbye.
  //   ptrace: Operation not permitted (1)
  //   Zygote could not fork: process_type utility numfds 6 child_pid -1
  //
  // Three separate subprocess spawns that Lambda's sandbox refuses, so:
  //   --in-process-gpu           `--disable-gpu` disables GPU RENDERING; the
  //                              GPU process is still spawned, and its failure
  //                              is FATAL. This keeps it in-process.
  //   --disable-software-rasterizer  no SwiftShader fallback process either.
  //   --no-zygote                the zygote cannot fork here; let the browser
  //                              fork children directly.
  //   --single-process           belt to the --no-zygote braces. print-to-PDF
  //                              is a one-shot non-interactive load, which is
  //                              the workload single-process is safe for.
  //   --disable-crash-reporter   crashpad's ptrace attach is denied; the only
  //                              thing it produces here is noise in the error
  //                              the user reads.
  //   --user-data-dir/--crash-dumps-dir + HOME/XDG_* below: the filesystem is
  //                              read-only except /tmp, and Chromium's default
  //                              profile path is $HOME/.config/chromium.
  //
  // None of this reproduces locally. Docker Desktop still renders a correct PDF
  // with `--cap-drop=ALL --security-opt no-new-privileges`, which is why both
  // the build probe and the RIE smoke test passed a build that could not print
  // a single page in production. Verify a change here by invoking the deployed
  // function; local runs prove output quality only.
  // TWO ATTEMPTS, ORDERED BY WHAT THE EVIDENCE ACTUALLY SAID.
  //
  // The captured stderr named exactly two refused spawns — the GPU process and
  // the zygote — which --in-process-gpu and --no-zygote answer directly.
  // --single-process was added as a belt, and it is the flag with a known
  // interaction with --print-to-pdf: on the 2026-09-06 deploy Chromium exited
  // 0 and wrote no file at all, which is the shape that failure takes. It also
  // costs `@font-face { src: local(...) }`, which needs the browser process's
  // font service.
  //
  // So: try without it first (full fidelity, no known print interaction), and
  // fall back to it only if that produces nothing. The fallback exists because
  // --no-zygote alone is unproven against the sandbox, and a second bounded
  // attempt is cheaper than another deploy cycle to find out. The log line says
  // which one won, so the next reader does not have to guess.
  const printArgs = (extra) => [
    ...CHROMIUM_BASE_FLAGS,
    ...extra,
    `--user-data-dir=${userDataDir}`,
    `--crash-dumps-dir=${scratch}`,
    '--no-pdf-header-footer',
    `--print-to-pdf-page-size=${width}x${height}`,
    ...(printBackground ? ['--print-to-pdf-background'] : []),
    `--print-to-pdf=${target}`,
    source,
  ];
  const chromiumEnv = { HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_CACHE_HOME: scratch };

  const attempts = [
    { label: 'Chromium print-to-PDF', extra: [] },
    { label: 'Chromium print-to-PDF (single-process fallback)', extra: ['--single-process'] },
  ];
  let printed = false;
  let lastFailure = null;
  for (const attempt of attempts) {
    try {
      await runBinary(CHROMIUM, printArgs(attempt.extra), CHROMIUM_TIMEOUT_MS, attempt.label, chromiumEnv);
    } catch (error) {
      lastFailure = error;
      console.error(`[agent-media] ${attempt.label}: ${error.message}`);
      continue;
    }
    // Chromium can exit 0 and write nothing — that is not an error it reports,
    // so the artifact is the only thing worth believing.
    if (await fileExists(target)) {
      console.error(`[agent-media] ${attempt.label}: produced ${target}`);
      printed = true;
      break;
    }
    lastFailure = new Error(`${attempt.label} exited cleanly without writing a PDF`);
    console.error(`[agent-media] ${lastFailure.message}`);
  }
  if (!printed) {
    throw lastFailure ?? new Error('Chromium print-to-PDF produced no output');
  }

  const pdf = await validatedFsPromises.readFile(target);
  if (pdf.length === 0 || !pdf.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
    throw new Error('Chromium produced a file that is not a PDF');
  }
  if (pdf.length > MAX_INLINE_PDF_BYTES) {
    throw new BadRequest(
      `the rendered PDF is ${pdf.length} bytes, over the ${MAX_INLINE_PDF_BYTES}-byte ` +
        'inline limit. Split the document, or reduce embedded image resolution.',
    );
  }
  // Page count without another dependency: every page object carries a /Type
  // /Page that is not /Pages. Advisory only — reported, never gated on.
  const pageCount = (pdf.toString('latin1').match(/\/Type\s*\/Page[^s]/g) || []).length;

  return ok({
    pdfBase64: pdf.toString('base64'),
    bytes: pdf.length,
    pages: pageCount || null,
    pageSize,
    landscape,
  });
}

// ── media (ffprobe / ffmpeg) ─────────────────────────────────────────────────

function summariseProbe(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('ffprobe returned output that is not JSON');
  }
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const video = streams.find((s) => s.codec_type === 'video') || null;
  const audio = streams.find((s) => s.codec_type === 'audio') || null;
  const format = parsed.format || {};
  return {
    // Presence checks, not truthiness: ffprobe reports these as STRINGS, and a
    // legitimate "0" would be discarded by a truthy test on a numeric field.
    durationSeconds:
      format.duration === undefined
        ? null
        : Math.round(Number(format.duration) * 100) / 100,
    bytes: format.size === undefined ? null : Number(format.size),
    formatName: format.format_name || null,
    video: summariseVideoStream(video),
    audio: summariseAudioStream(audio),
  };
}

/** ffprobe reports frame rate as a rational string; stills come back as `0/0`. */
function frameRateOf(stream) {
  if (!stream || typeof stream.avg_frame_rate !== 'string') return null;
  const [numerator, denominator] = stream.avg_frame_rate.split('/');
  if (denominator === undefined || Number(denominator) === 0) return null;
  return Math.round((Number(numerator) / Number(denominator)) * 100) / 100;
}

function summariseVideoStream(video) {
  if (!video) return null;
  return {
    codec: video.codec_name || null,
    width: video.width || null,
    height: video.height || null,
    fps: frameRateOf(video),
    pixelFormat: video.pix_fmt || null,
  };
}

function summariseAudioStream(audio) {
  if (!audio) return null;
  return {
    codec: audio.codec_name || null,
    channels: audio.channels || null,
    sampleRate: audio.sample_rate ? Number(audio.sample_rate) : null,
  };
}

async function probeFile(file) {
  const { stdout } = await runBinary(
    FFPROBE,
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
    FFPROBE_TIMEOUT_MS,
    'ffprobe',
  );
  return summariseProbe(stdout);
}

async function mediaOperation(event, scratch, prefix) {
  const action = event.action === undefined ? 'probe' : event.action;
  if (action !== 'probe' && action !== 'convert') {
    throw new BadRequest('action must be probe or convert');
  }
  const inputPath = relativeWorkspacePath(event.inputPath, 'inputPath');

  // Validate EVERYTHING that costs nothing before pulling the input out of S3.
  // A convert with a bad preset used to download the whole file first and only
  // then refuse — a pointless multi-hundred-megabyte transfer, and a confusing
  // failure ("WORKSPACE_BUCKET is not configured") that named the wrong problem.
  let preset = null;
  let outputPath = null;
  if (action === 'convert') {
    if (!PRESETS.has(event.preset)) {
      throw new BadRequest(`preset must be one of ${[...PRESETS.keys()].join(', ')}`);
    }
    preset = PRESETS.get(event.preset);
    outputPath = relativeWorkspacePath(event.outputPath, 'outputPath');
    if (!outputPath.toLowerCase().endsWith(preset.extension)) {
      throw new BadRequest(
        `outputPath must end in ${preset.extension} for ${event.preset}`,
      );
    }
    if (outputPath === inputPath) {
      throw new BadRequest('outputPath must differ from inputPath');
    }
  }

  const inputFile = path.join(scratch, `input${path.extname(inputPath).slice(0, 12)}`);
  const inputBytes = await downloadToFile(`${prefix}${inputPath}`, inputFile);
  const probe = await probeFile(inputFile);

  if (action === 'probe') {
    return ok({ action, inputPath, inputBytes, probe });
  }

  const presetName = event.preset;
  // Only knowable after probing, so it stays here rather than above.
  if (presetName !== 'audio-mp3' && !probe.video) {
    throw new BadRequest(
      `${presetName} produces video, but the input has no video stream. Use audio-mp3.`,
    );
  }

  const outputFile = path.join(scratch, `output${preset.extension}`);
  await runBinary(
    FFMPEG,
    ['-nostdin', '-y', '-i', inputFile, ...preset.args, outputFile],
    FFMPEG_TIMEOUT_MS,
    'ffmpeg',
  );
  const body = await validatedFsPromises.readFile(outputFile);
  if (body.length === 0) throw new Error('ffmpeg produced an empty file');

  await s3().send(
    new PutObjectCommand({
      Bucket: bucketName(),
      Key: `${prefix}${outputPath}`,
      Body: body,
      ContentType: preset.contentType,
      // Transport, not workspace content: the skill downloads it and deletes it.
      // The tag puts whatever is left behind under the one-day lifecycle rule.
      Tagging: 'Scope=media-scratch',
    }),
  );

  return ok({
    action,
    preset: presetName,
    inputPath,
    outputPath,
    inputBytes,
    outputBytes: body.length,
    probe,
    outputProbe: await probeFile(outputFile),
  });
}

// ── transcribe ───────────────────────────────────────────────────────────────

const LANGUAGE_RE = /^[a-z]{2}-[A-Z]{2}$/;
const DETECT_LANGUAGE = 'auto';
// Transcribe labels up to 30 voices. More room makes it split one person into
// two more often, and few staff recordings have more than ten speakers.
const MAX_SPEAKERS = 10;

/** Poll one job to a terminal state inside the configured budget. Returns the finished job. */
async function awaitTranscriptionJob(jobName) {
  const deadline = Date.now() + TRANSCRIBE_TIMEOUT_MS;
  while (Date.now() <= deadline) {
    await new Promise((resolve) => setTimeout(resolve, TRANSCRIBE_POLL_INTERVAL_MS));
    const described = await transcribe().send(
      new GetTranscriptionJobCommand({ TranscriptionJobName: jobName }),
    );
    const job = described.TranscriptionJob;
    const state = job?.TranscriptionJobStatus;
    if (state === 'COMPLETED') return job;
    if (state === 'FAILED') {
      throw new Error(`transcription failed: ${job?.FailureReason || 'no reason given'}`);
    }
  }
  throw new Error(
    `transcription did not finish within ${Math.round(TRANSCRIBE_TIMEOUT_MS / 1000)}s`,
  );
}

function clock(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const minutes = Math.floor((total % 3600) / 60);
  const parts = [minutes, total % 60].map((part) => String(part).padStart(2, '0'));
  return [...(total >= 3600 ? [Math.floor(total / 3600)] : []), ...parts].join(':');
}

/**
 * Transcribe's result as text. With two or more voices, each turn is its own
 * line, such as `[02:15] Speaker 2: …`, numbered in the order people first
 * speak. A recording of one person stays plain text.
 */
function formatTranscript(results) {
  const plain = String(results?.transcripts?.[0]?.transcript || '');
  const segments = Array.isArray(results?.audio_segments) ? results.audio_segments : [];
  const speakers = new Map();
  const turns = [];
  for (const segment of segments) {
    const text = String(segment?.transcript || '').trim();
    // Some of the words would be lost if a segment had no speaker to put it under.
    if (text && !segment.speaker_label) return { transcript: plain, speakers: 0 };
    if (!text) continue;
    if (!speakers.has(segment.speaker_label)) speakers.set(segment.speaker_label, speakers.size + 1);
    const speaker = speakers.get(segment.speaker_label);
    const last = turns.at(-1);
    if (last?.speaker === speaker) last.text += ` ${text}`;
    else turns.push({ speaker, start: segment.start_time, text });
  }
  if (speakers.size < 2) return { transcript: plain, speakers: speakers.size };
  return {
    transcript: turns
      .map((turn) => `[${clock(turn.start)}] Speaker ${turn.speaker}: ${turn.text}`)
      .join('\n'),
    speakers: speakers.size,
  };
}

/** Read Transcribe's own JSON result: the transcript and the object's version. */
async function readTranscript(bucket, outputKey) {
  const result = await s3().send(
    new GetObjectCommand({ Bucket: bucket, Key: outputKey }),
  );
  const rawBody = await result.Body.transformToString();
  try {
    const parsed = JSON.parse(rawBody);
    return {
      ...formatTranscript(parsed?.results),
      versionId: result.VersionId,
    };
  } catch (error) {
    throw new Error('Transcribe returned a result that is not JSON', { cause: error });
  }
}

async function transcribeOperation(event, prefix) {
  const inputPath = relativeWorkspacePath(event.inputPath, 'inputPath');
  const extension = path.extname(inputPath).toLowerCase();
  if (!TRANSCRIBABLE.has(extension)) {
    throw new BadRequest(
      `${extension || '(no extension)'} cannot be transcribed — supported: ` +
        `${[...TRANSCRIBABLE].join(', ')}. Convert it first with the media skill.`,
    );
  }
  const languageCode = event.languageCode === undefined ? 'en-US' : event.languageCode;
  if (typeof languageCode !== 'string' || (languageCode !== DETECT_LANGUAGE && !LANGUAGE_RE.test(languageCode))) {
    throw new BadRequest('languageCode must look like en-US, or be auto');
  }

  const bucket = bucketName();
  const jobName = `agent-media-${randomUUID()}`;
  // Transcribe writes its JSON result to a bucket we nominate. Keep it inside
  // the owner's own prefix so the intermediate is subject to the same access
  // boundary as the audio, then delete it once the text has been read. The
  // folder is checkpoint-excluded, so a save during the job ignores it.
  const outputKey = `${prefix}.media-scratch/${jobName}.json`;

  await transcribe().send(
    new StartTranscriptionJobCommand({
      TranscriptionJobName: jobName,
      ...(languageCode === DETECT_LANGUAGE
        ? { IdentifyLanguage: true }
        : { LanguageCode: languageCode }),
      Settings: { ShowSpeakerLabels: true, MaxSpeakerLabels: MAX_SPEAKERS },
      Media: { MediaFileUri: `s3://${bucket}/${prefix}${inputPath}` },
      OutputBucketName: bucket,
      OutputKey: outputKey,
    }),
  );

  const job = await awaitTranscriptionJob(jobName);
  const { transcript, speakers, versionId } = await readTranscript(bucket, outputKey);
  // Best-effort cleanup. A retained scratch object is untidy, not a failure, and
  // must never turn a successful transcription into an error. By exact version:
  // in a versioned bucket a plain delete would keep the transcript. Transcribe
  // writes it untagged, so no lifecycle rule would remove it either.
  try {
    await s3().send(
      new DeleteObjectCommand({
        Bucket: bucket,
        Key: outputKey,
        ...(versionId ? { VersionId: versionId } : {}),
      }),
    );
  } catch (error) {
    console.error('[agent-media] transcript cleanup failed:', error?.name || 'Error');
  }

  if (transcript.trim() === '') {
    return fail(
      'empty_transcript',
      'The audio produced no speech. Check that the file contains audible speech ' +
        'and that languageCode matches what is spoken.',
    );
  }
  const truncated = transcript.length > MAX_TRANSCRIPT_CHARS;
  return ok({
    transcript: truncated ? transcript.slice(0, MAX_TRANSCRIPT_CHARS) : transcript,
    truncated,
    characters: Math.min(transcript.length, MAX_TRANSCRIPT_CHARS),
    speakers,
    languageCode: job.LanguageCode || languageCode,
    inputPath,
  });
}

// ── entry point ──────────────────────────────────────────────────────────────

const OPERATIONS = new Set(['html-to-pdf', 'media', 'transcribe', 'page-check']);

exports.handler = async function handler(event) {
  let scratch = null;
  try {
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      return fail('bad_request', 'event must be an object');
    }
    const operation = event.operation;
    if (!OPERATIONS.has(operation)) {
      return fail(
        'bad_request',
        `operation must be one of ${[...OPERATIONS].join(', ')}`,
      );
    }
    const prefix = workspacePrefixOf(event);

    scratch = await validatedFsPromises.mkdtemp(path.join(os.tmpdir(), 'agent-media-'));
    if (operation === 'html-to-pdf') return await htmlToPdf(event, scratch);
    if (operation === 'media') return await mediaOperation(event, scratch, prefix);
    if (operation === 'page-check') {
      return ok(await pageCheck(requiredHtml(event.html), scratch, CHROMIUM));
    }
    return await transcribeOperation(event, prefix);
  } catch (error) {
    if (error instanceof BadRequest) {
      return fail('bad_request', error.message);
    }
    // Deliberately surfaced rather than swallowed: the agent has to be able to
    // tell the user WHY, and an opaque failure here is what sent three separate
    // callers away empty-handed in the first place. Also logged, because the
    // caller's copy lives in a chat message and CloudWatch is where anyone
    // debugging this will actually look.
    console.error('[agent-media] operation failed:', error?.stack || String(error));
    return fail('media_failed', String(error?.message || error).slice(0, 900));
  } finally {
    if (scratch) {
      await validatedFsPromises.rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  }
};

// Exported for the unit tests, which drive the pure helpers without Docker.
exports.testables = {
  formatTranscript,
  relativeWorkspacePath,
  workspacePrefixOf,
  summariseProbe,
  BadRequest,
  PRESETS,
  PAGE_SIZES,
  TRANSCRIBABLE,
  MAX_INLINE_PDF_BYTES,
  CHROMIUM_BASE_FLAGS,
  validatedFs,
};
