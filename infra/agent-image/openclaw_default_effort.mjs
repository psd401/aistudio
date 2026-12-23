#!/usr/bin/env node

/**
 * Bedrock calls that don't ask for a thinking level use low effort, on models
 * that always think (Sonnet 5.6 is one).
 *
 * Our turns already run on low. The built-in `deep_research` tool names no level,
 * so Sonnet 5.6 fell back to high while the tool allows each answer only 4,096
 * tokens, thinking included. High effort can spend those before the answer is
 * complete, and the tool then drops the step. OpenClaw has no setting for it.
 *
 * Usage: openclaw_default_effort.mjs <bedrock plugin's stream.runtime.js>
 *
 * Build-only, like openclaw_runtime_patch.mjs: it fails the image build unless
 * the expected text occurs exactly once.
 */

import fs from "node:fs";

import { replaceOnce } from "./openclaw_patch_text.mjs";

const target = process.argv[2];
// Build-only path: the Dockerfile supplies the immutable plugin file.
// eslint-disable-next-line security/detect-non-literal-fs-filename
const source = fs.readFileSync(target, "utf8");
const patched = replaceOnce(
  source,
  "options.reasoning ?? (mandatoryAdaptiveThinking ? resolveMandatoryAdaptiveDefault(model) : void 0)",
  'options.reasoning ?? (mandatoryAdaptiveThinking ? "low" : void 0)',
  "default effort",
);
// eslint-disable-next-line security/detect-non-literal-fs-filename
fs.writeFileSync(target, patched);
