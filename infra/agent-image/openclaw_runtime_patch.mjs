#!/usr/bin/env node

/**
 * The three changes we make to the pinned OpenClaw runtime:
 *
 * 1. The note the model reads after a run was cut off names the platform as the
 *    cause (#1897). See openclaw_aborted_hint.mjs.
 * 2. The Bedrock plugin gives Sonnet 5.6 the 1-hour prompt cache. 2026.12.17
 *    predates the model, so it recognizes 5.6 as cacheable but falls back to 5
 *    minutes, ignoring `cacheRetention: "long"`. AWS lists 1 hour as supported.
 * 3. A new chat reuses the whole shared prompt from the cache. Upstream marks one
 *    cache point, before the skill list, so each new chat paid to write about
 *    38,000 characters again although only the session name on the last line
 *    differed. See openclaw_shared_prompt_cache.mjs.
 *
 * Usage: openclaw_runtime_patch.mjs <host dist dir> <bedrock-options.js>
 *
 * The backports this script carried for 2026.7.2-beta.5 (caller-owned session
 * managers, ingress-persisted user turns, and no-op file edits that ended the
 * run) are in the 2026.12 release line, so they are gone.
 * openclaw_upstream_check.mjs fails the build if a later release loses the ones
 * our turns depend on.
 *
 * OpenClaw ships compiled, content-hashed bundles. This fails the image build
 * unless the expected text occurs exactly once in exactly one bundle, so a host
 * bump must refresh or remove the patch. It is deliberately single-shot:
 * running it twice fails, which catches a duplicate Dockerfile invocation.
 */

import fs from "node:fs";
import path from "node:path";

import {
  PATCHED_ABORTED_HINT,
  UPSTREAM_ABORTED_HINT_ANCHOR,
} from "./openclaw_aborted_hint.mjs";
import { fail, replaceOnce } from "./openclaw_patch_text.mjs";
import { patchSharedPromptCache } from "./openclaw_shared_prompt_cache.mjs";

const EXPECTED_OPENCLAW_VERSION = "2026.12.17";
const distDir = path.resolve(process.argv[2] ?? "/app/dist");
const bedrockOptionsPath = path.resolve(
  process.argv[3] ??
    "/opt/openclaw-plugins/amazon-bedrock/dist/bedrock-options.js",
);
const packagePath = path.join(path.dirname(distDir), "package.json");

// Build-only path: the Dockerfile supplies the immutable /app/dist directory.
// eslint-disable-next-line security/detect-non-literal-fs-filename
const packageJson = JSON.parse(fs.readFileSync(packagePath, "utf8"));
if (
  packageJson.name !== "openclaw" ||
  packageJson.version !== EXPECTED_OPENCLAW_VERSION
) {
  fail(
    `expected openclaw ${EXPECTED_OPENCLAW_VERSION}, found ` +
      `${String(packageJson.name)} ${String(packageJson.version)}`,
  );
}

// The bundle is found by the anchor AND the enclosing function, so the patch
// can't bind to another file that merely mentions the sentence.
const matches = [];
// eslint-disable-next-line security/detect-non-literal-fs-filename
for (const name of fs.readdirSync(distDir)) {
  if (!name.endsWith(".mjs")) continue;
  const filePath = path.join(distDir, name);
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  const source = fs.readFileSync(filePath, "utf8");
  if (
    source.includes(UPSTREAM_ABORTED_HINT_ANCHOR) &&
    source.includes("function applySessionHints(")
  ) {
    matches.push({ name, filePath, source });
  }
}
if (matches.length !== 1) {
  fail(`aborted-last-run session hint: expected one bundle, found ${matches.length}`);
}

const [replyBody] = matches;
// filePath is confined to the enumerated, version-checked dist directory.
// eslint-disable-next-line security/detect-non-literal-fs-filename
fs.writeFileSync(
  replyBody.filePath,
  replaceOnce(
    replyBody.source,
    UPSTREAM_ABORTED_HINT_ANCHOR,
    PATCHED_ABORTED_HINT,
    "aborted-last-run session hint",
  ),
);

// eslint-disable-next-line security/detect-non-literal-fs-filename
const bedrockOptions = fs.readFileSync(bedrockOptionsPath, "utf8");
// eslint-disable-next-line security/detect-non-literal-fs-filename
fs.writeFileSync(
  bedrockOptionsPath,
  replaceOnce(
    bedrockOptions,
    "sonnet-(?:4-[56]|5(?:-5)?)",
    "sonnet-(?:4-[56]|5(?:-[56])?)",
    "Sonnet 5.6 one-hour prompt cache",
  ),
);

const promptCachePath = path.join(
  path.dirname(bedrockOptionsPath),
  "prompt-cache.runtime.js",
);
// eslint-disable-next-line security/detect-non-literal-fs-filename
const promptCache = fs.readFileSync(promptCachePath, "utf8");
// eslint-disable-next-line security/detect-non-literal-fs-filename
fs.writeFileSync(promptCachePath, patchSharedPromptCache(promptCache));

process.stdout.write(
  `Patched OpenClaw ${EXPECTED_OPENCLAW_VERSION}: ${replyBody.name}, bedrock-options.js, prompt-cache.runtime.js\n`,
);
