/**
 * Where the Bedrock plugin marks the system prompt for caching.
 *
 * Bedrock reuses a prompt only up to a cache point, and only if every byte
 * before it is the same. OpenClaw orders the system prompt like this:
 *
 *   rules and SOUL.md          same for every chat
 *   IDENTITY, USER, MEMORY.md  the agent edits these as it learns
 *   tools, skill list, help    same for every chat
 *   ## Runtime                 names the session, so differs in every chat
 *
 * Upstream's one cache point sits after MEMORY.md. A new chat therefore wrote
 * the skill list again, and an edit to MEMORY.md made it write everything again.
 * We mark two places instead: before the files the agent edits, and before
 * Runtime. With the two on the messages that makes four, the most Bedrock
 * allows.
 *
 * If a heading is missing, the prompt keeps upstream's cache point for that
 * half. The text the model reads never changes, only where it is split.
 *
 * Build-only: openclaw_runtime_patch.mjs writes this into the plugin and the
 * Dockerfile then deletes it.
 */

import { replaceOnce } from "./openclaw_patch_text.mjs";

const LABEL = "shared prompt cache";

// `[text, whether a cache point follows it]`, in order. Written into the plugin
// as source, so it can't use anything outside its own body.
export function splitForSharedCache(stablePrefix, dynamicSuffix) {
  const owner = stablePrefix.search(/\n## \/[^\n]*\/IDENTITY\.md\n/);
  const runtime = dynamicSuffix.lastIndexOf("\n## Runtime\n");
  if (runtime < 0) return [[stablePrefix, true], [dynamicSuffix, false]];
  const sessionText = [dynamicSuffix.slice(runtime), false];
  const shared = dynamicSuffix.slice(0, runtime);
  if (owner < 0) return [[stablePrefix, true], [shared, true], sessionText];
  return [
    [stablePrefix.slice(0, owner), true],
    [stablePrefix.slice(owner) + shared, true],
    sessionText,
  ];
}

const UPSTREAM_BLOCKS = `	const blocks = stablePrefix ? [{ text: sanitizeSurrogates(stablePrefix) }] : [];
	if (stablePrefix && cachePoint) blocks.push({ cachePoint });
	if (dynamicSuffix) blocks.push({ text: sanitizeSurrogates(dynamicSuffix) });
`;

const SHARED_BLOCKS = `	const blocks = [];
	for (const [text, cached] of splitForSharedCache(stablePrefix, dynamicSuffix)) {
		if (!text) continue;
		blocks.push({ text: sanitizeSurrogates(text) });
		if (cached && cachePoint) blocks.push({ cachePoint });
	}
`;

export function patchSharedPromptCache(source) {
  const patched = replaceOnce(source, UPSTREAM_BLOCKS, SHARED_BLOCKS, LABEL);
  return `${patched}${splitForSharedCache.toString()}\n`;
}
