#!/usr/bin/env node

/**
 * Build check: OpenClaw still behaves the way our older patches made it behave.
 *
 * On 2026.7.2-beta.5 we patched these behaviors in ourselves. 2026.12 has them
 * upstream, so the patches are gone and this check holds their place. It fails
 * the image build when a host bump drops or rewrites one of them. If that
 * happens, read the new code before changing the text here.
 */

import fs from "node:fs";
import path from "node:path";

import { fail } from "./openclaw_patch_text.mjs";

const distDir = path.resolve(process.argv[2] ?? "/app/dist");
const pluginDir = path.resolve(
  process.argv[3] ?? "/opt/openclaw-plugins/amazon-bedrock/dist",
);

// Build-only path: the Dockerfile supplies both directories.
// eslint-disable-next-line security/detect-non-literal-fs-filename
const names = fs.readdirSync(distDir);
const bundles = names
  .filter((name) => name.endsWith(".mjs"))
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  .map((name) => fs.readFileSync(path.join(distDir, name), "utf8"));

function requireTogether(label, texts) {
  const found = bundles.find((source) =>
    texts.every((text) => source.includes(text)),
  );
  if (found === undefined) fail(`${label}: not found in this OpenClaw release`);
  return found;
}

// An edit or write that changes nothing must not end the run. It once stopped a
// report 484 seconds in, with the model still asking to continue.
const fileTools = requireTogether("no-op file edits", [
  "The file already has identical content.",
  "if(!r.changed)return textResult(r.message,{changed:false})",
]);
if (fileTools.includes("terminate")) {
  fail("no-op file edits: the file tools can end the run again");
}

// The person's message is saved once, not once on arrival and again by the run
// (openclaw/openclaw#115474).
requireTogether("one saved user message: recorder", [
  ".opts.userTurnTranscriptRecorder)??createUserTurnTranscriptRecorder(",
]);
requireTogether("one saved user message: run", [
  "preparedUserTurnTranscriptRecorder:",
  "function reconcilePrePersistedCurrentUserTurn(",
]);

function requireInPlugin(label, file, text) {
  // eslint-disable-next-line security/detect-non-literal-fs-filename
  const source = fs.readFileSync(path.join(pluginDir, file), "utf8");
  if (!source.includes(text)) fail(`${label}: not found in the Bedrock plugin`);
}

// Bedrock rejects tool blocks in the history when a request offers no tools,
// which is what the "finish with tools off" recovery sends. The plugin now
// writes them as plain text in that case.
requireInPlugin(
  "recovery with tools off",
  "stream.runtime.js",
  "convertMessages(context, model, cachePoint, toolConfig !== void 0)",
);
requireInPlugin(
  "recovery with tools off",
  "stream.runtime.js",
  "contentBlocks.push(includeToolBlocks ? { toolUse:",
);

// Sonnet 5 is in the list that gets the one-hour prompt cache. The plugin holds
// a pattern, so the full model id never appears in it.
requireInPlugin(
  "one-hour prompt cache for Sonnet 5",
  "bedrock-options.js",
  "|sonnet-(?:4-[56]|5(?:-5)?)|",
);

process.stdout.write("OpenClaw upstream behavior check passed\n");
