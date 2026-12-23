'use strict';
const { validatedFsPromises } = require('../validated-fs.cjs');

/**
 * page-check: open an interactive page the way Atrium will, press its main
 * button, and return pictures plus anything the page complained about.
 *
 * psd-learning-simulation shows these to the model that wrote the page.
 *
 * Driven over the DevTools protocol, not `--screenshot`: the one-shot flag
 * captured the page without its WebGL canvas, and it can't press a button or
 * take a second picture.
 */

const { spawn } = require('node:child_process');
const systemFiles = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const { createInterface } = require('node:readline');

// The policy that infra/lib/atrium-sandbox-host-page.ts puts on artifacts, with
// the CDN list from infra/cdk.json (page-check.test.js compares them). Sent as a
// header with `sandbox`, so the page also gets the frame's opaque origin.
const ARTIFACT_CDNS = 'https://cdnjs.cloudflare.com';
const PAGE_CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  `script-src 'unsafe-inline' ${ARTIFACT_CDNS}`,
  `style-src 'unsafe-inline' ${ARTIFACT_CDNS}`,
  `img-src data: ${ARTIFACT_CDNS}`,
  'media-src data:',
  'font-src data:',
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "worker-src 'none'",
  "webrtc 'block'",
].join('; ');

// handler.js explains the sandbox flags.
const COMMON_FLAGS = [
  '--headless',
  '--no-sandbox',
  '--in-process-gpu',
  '--no-zygote',
  '--disable-crash-reporter',
  '--disable-dev-shm-usage',
  '--hide-scrollbars',
  // A fresh profile otherwise starts Chromium's own updates and downloads, which
  // compete with the page for a small, cold computer.
  '--no-first-run',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-default-apps',
  '--disable-sync',
  '--remote-debugging-port=0',
];
// SwiftShader draws WebGL inside the browser process. If it can't start, Chromium
// crashes, so the page is opened again without WebGL.
const WEBGL_FLAGS = Object.freeze([
  ...COMMON_FLAGS,
  '--use-gl=angle',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
]);
const NO_WEBGL_FLAGS = Object.freeze([
  ...COMMON_FLAGS,
  '--disable-gpu',
  '--disable-software-rasterizer',
]);

const DESKTOP = { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false };
const PHONE = { width: 390, height: 844, deviceScaleFactor: 1, mobile: true };
// A cold container needs most of this. Reading ahead and two attempts still fit in
// the 780 seconds that the agent's relay waits.
const TOTAL_TIMEOUT_MS = 240_000;
const MAX_PROBLEMS = 12;

// The Dockerfile lists every file Chromium loads.
const CHROMIUM_FILES = path.join(__dirname, 'chromium-files.txt');
const READ_BYTES = 8 * 1024 * 1024;
const PARALLEL_READS = 16;
const READ_AHEAD_TIMEOUT_MS = 60_000;

/**
 * Read every listed file once, so that Lambda has fetched it.
 *
 * Lambda loads an image a small piece at a time, when something first reads it.
 * Chromium reads in thousands of small jumps, each waiting for the last, which
 * took over two minutes in a new container (2026-12-23). Reading the same files
 * from start to end, many parts at once, has far less waiting in it.
 */
async function readAhead(listFile, stopAt = Infinity) {
  let files;
  try {
    files = (await validatedFsPromises.readFile(listFile, 'utf8')).split('\n').filter(Boolean);
  } catch {
    return 0; // Not in the Lambda image.
  }
  const parts = [];
  for (const file of files) {
    // Not validated-fs: it refuses /usr. The paths come from the image's own list.
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    const { size } = await systemFiles.stat(file);
    for (let at = 0; at < size; at += READ_BYTES) parts.push({ file, at });
  }
  let total = 0;
  const reader = async () => {
    const buffer = Buffer.allocUnsafe(READ_BYTES);
    for (let part = parts.pop(); part && Date.now() < stopAt; part = parts.pop()) {
      // eslint-disable-next-line security/detect-non-literal-fs-filename
      const handle = await systemFiles.open(part.file, 'r');
      try {
        const { bytesRead } = await handle.read(buffer, 0, READ_BYTES, part.at);
        total += bytesRead;
      } finally {
        await handle.close();
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_READS }, reader));
  return total;
}

async function withTimeout(work, ms) {
  let timer;
  const late = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`not done after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

let chromiumRead;
/** Once per container. Only a speed-up, so a failure or a slow read never blocks a check. */
function readChromiumAhead() {
  chromiumRead ??= (async () => {
    const startedAt = Date.now();
    try {
      const reading = readAhead(CHROMIUM_FILES, startedAt + READ_AHEAD_TIMEOUT_MS);
      reading.catch(() => {}); // It can still fail after the time is up.
      const bytes = await withTimeout(reading, READ_AHEAD_TIMEOUT_MS);
      console.error(
        `[agent-media] read ${Math.round(bytes / 1e6)} MB of Chromium ahead in ${Date.now() - startedAt} ms`,
      );
    } catch (error) {
      console.error('[agent-media] could not read Chromium ahead:', error.message);
    }
  })();
  return chromiumRead;
}

/**
 * How long each step took, for the logs. A page check that is slow only in Lambda
 * can't be explained from anywhere else.
 */
function stepTimer() {
  const startedAt = Date.now();
  const finished = [];
  let current = 'start Chromium';
  let since = startedAt;
  const seconds = (from) => ((Date.now() - from) / 1000).toFixed(1);
  return {
    next(name) {
      finished.push(`${current} ${seconds(since)}s`);
      current = name;
      since = Date.now();
    },
    summary: () =>
      `${[...finished, `${current} ${seconds(since)}s (last)`].join(', ')}; total ${seconds(startedAt)}s`,
  };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function servePage(html) {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': PAGE_CSP,
    });
    response.end(html);
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// The bus messages come with every run in a container and bury the cause.
const BUS_NOISE = /dbus\/(bus|object_proxy)\.cc/;

/**
 * `ready` is the DevTools address, which Chromium prints on stderr. `stopped`
 * rejects if Chromium quits at any point, with what it said: in Lambda, that text
 * is the only clue to a refused process or a missing library.
 */
function watch(child) {
  const said = [];
  let onReady;
  const ready = new Promise((resolve) => { onReady = resolve; });
  createInterface({ input: child.stderr }).on('line', (line) => {
    const match = /DevTools listening on (ws:\/\/\S+)/.exec(line);
    if (match) onReady(match[1]);
    // A crash prints FATAL and then a long stack, so that line is kept first.
    if (line.includes(':FATAL:')) said.unshift(line);
    else if (line && !BUS_NOISE.test(line) && said.length < 200) said.push(line);
  });
  const stopped = new Promise((_resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) =>
      reject(new Error(`Chromium stopped (${code ?? signal}): ${said.join('\n').slice(0, 1500)}`)),
    );
  });
  return { ready, stopped, said: () => said.join('\n').slice(0, 1500) };
}

async function connect(url, onEvent) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let nextId = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    const call = pending.get(message.id);
    if (!call) {
      if (message.method) onEvent(message.method, message.params);
      return;
    }
    pending.delete(message.id);
    if (message.error) call.reject(new Error(message.error.message));
    else call.resolve(message.result);
  });
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', () => reject(new Error('cannot reach Chromium')), {
      once: true,
    });
  });
  return (method, params = {}, sessionId = undefined) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
}

/** One line for an uncaught error or a console error; null for anything else. */
function problemFrom(method, params) {
  if (method === 'Runtime.exceptionThrown') {
    const details = params.exceptionDetails;
    return details.exception?.description || details.text;
  }
  if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
    return params.args.map((arg) => arg.value ?? arg.description ?? '').join(' ');
  }
  // CSP blocks and failed downloads. The other two are Chromium's own noise: its
  // favicon request, and `webrtc`, which it doesn't know as a CSP directive.
  if (method === 'Log.entryAdded' && params.entry.level === 'error') {
    const noise =
      params.entry.url?.endsWith('/favicon.ico') || params.entry.text.includes("directive 'webrtc'");
    return noise ? null : params.entry.text;
  }
  return null;
}

async function inspect(devTools, pageUrl, steps) {
  steps.next('connect');
  const problems = [];
  const send = await connect(devTools, (method, params) => {
    const problem = problemFrom(method, params);
    if (problem && problems.length < MAX_PROBLEMS && !problems.includes(problem)) {
      problems.push(problem.slice(0, 400));
    }
  });
  steps.next('open a tab');
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  const evaluate = async (expression) =>
    (await page('Runtime.evaluate', { expression, returnByValue: true })).result?.value;
  const shots = [];
  const shoot = async (name) => {
    steps.next(`picture: ${name}`);
    const { data } = await page('Page.captureScreenshot', { format: 'jpeg', quality: 62 });
    shots.push({ name, jpegBase64: data });
  };

  await Promise.all([page('Page.enable'), page('Runtime.enable'), page('Log.enable')]);
  await page('Emulation.setDeviceMetricsOverride', DESKTOP);
  steps.next('load the page');
  await page('Page.navigate', { url: pageUrl });
  steps.next('let it run');
  await wait(6000);
  await shoot('desktop, just opened');
  steps.next('try WebGL');
  const webgl = await evaluate(
    "Boolean(document.createElement('canvas').getContext('webgl2'))",
  );
  steps.next('press the button');
  const started = await evaluate(
    "(() => { const b = document.querySelector('[data-sim-start]'); b?.click(); return Boolean(b); })()",
  );
  if (started) {
    steps.next('let it run');
    await wait(4000);
    await shoot('desktop, 4 seconds after the main button');
    steps.next('let it run');
    await wait(9000);
    await shoot('desktop, 13 seconds after the main button');
  }
  steps.next('switch to a phone');
  await page('Emulation.setDeviceMetricsOverride', PHONE);
  steps.next('let it run');
  await wait(3000);
  await shoot('phone');
  steps.next('measure the width');
  // Not innerWidth: a phone browser zooms out to fit a page that is too wide.
  const phoneOverflowPx = await evaluate(
    `Math.max(0, document.documentElement.scrollWidth - ${PHONE.width})`,
  );
  return { shots, problems, webgl, started, phoneOverflowPx };
}

async function runCheck(html, scratch, chromium, flags) {
  const profile = path.join(scratch, 'chrome-user-data');
  await validatedFsPromises.mkdir(profile, { recursive: true });
  const server = await servePage(html);
  const child = spawn(
    chromium,
    [...flags, `--user-data-dir=${profile}`, `--crash-dumps-dir=${scratch}`],
    {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_CACHE_HOME: scratch },
    },
  );
  const exited = new Promise((resolve) => child.once('close', resolve));
  const { ready, stopped, said } = watch(child);
  const steps = stepTimer();
  let timer;
  try {
    return await Promise.race([
      ready.then((url) => inspect(url, `http://127.0.0.1:${server.address().port}/`, steps)),
      stopped,
      new Promise((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`the page check took too long. Chromium said: ${said() || 'nothing'}`)),
          TOTAL_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    console.error('[agent-media] page-check steps:', steps.summary());
    clearTimeout(timer);
    child.kill('SIGKILL');
    // The profile folder is deleted next, so Chromium has to be gone first.
    if (child.pid) await exited;
    server.closeAllConnections();
    server.close();
  }
}

/** Everything the caller sees; throws only when no picture could be taken. */
async function pageCheck(html, scratch, chromium) {
  await readChromiumAhead();
  try {
    return await runCheck(html, scratch, chromium, WEBGL_FLAGS);
  } catch (error) {
    // Also in the logs, because the caller only sees `webgl: false`.
    console.error('[agent-media] page-check with WebGL failed:', error.message);
    return runCheck(html, scratch, chromium, NO_WEBGL_FLAGS);
  }
}

module.exports = { pageCheck, problemFrom, readAhead, withTimeout, stepTimer, PAGE_CSP, ARTIFACT_CDNS, WEBGL_FLAGS };
