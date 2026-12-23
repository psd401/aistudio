"""A new chat reuses the whole shared prompt from the Bedrock cache."""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

MODULE = Path(__file__).with_name("openclaw_shared_prompt_cache.mjs")

# Verbatim from the pinned plugin's prompt-cache.runtime.js, without its imports.
UPSTREAM_PROMPT_CACHE = """\
function buildBedrockSystemPrompt(systemPrompt, cacheRetention, cachePoint) {
	if (!systemPrompt) return;
	const strippedPrompt = stripSystemPromptCacheBoundary(systemPrompt);
	if (cacheRetention === "none") return [{ text: sanitizeSurrogates(strippedPrompt) }];
	const split = splitSystemPromptCacheBoundary(systemPrompt);
	const stablePrefix = split?.dynamicSuffix ? stripSystemPromptCacheBoundary(split.stablePrefix) : strippedPrompt;
	const dynamicSuffix = split?.dynamicSuffix ? strippedPrompt.slice(stablePrefix.length) : "";
	const blocks = stablePrefix ? [{ text: sanitizeSurrogates(stablePrefix) }] : [];
	if (stablePrefix && cachePoint) blocks.push({ cachePoint });
	if (dynamicSuffix) blocks.push({ text: sanitizeSurrogates(dynamicSuffix) });
	return blocks.length > 0 ? blocks : void 0;
}
export { buildBedrockSystemPrompt };
"""

# Stand-ins for what the plugin imports from OpenClaw.
HOST = """\
const MARK = "<!--boundary-->";
const sanitizeSurrogates = (text) => text;
const stripSystemPromptCacheBoundary = (text) => text.replace(MARK, "");
function splitSystemPromptCacheBoundary(text) {
	const at = text.indexOf(MARK);
	if (at < 0) return;
	return { stablePrefix: text.slice(0, at), dynamicSuffix: text.slice(at + MARK.length) };
}
"""

RULES = "Rules\n## /home/node/.openclaw/SOUL.md\nBe kind."
OWNER = "\n## /home/node/.openclaw/IDENTITY.md\nName\n## /home/node/.openclaw/MEMORY.md\n{memory}\n"
SHARED = "## Tooling\nread\n## Skills\n## Runtime\nin a skill\n## Documentation\ndocs"
RUNTIME = "\n## Runtime\nsession={session}\n"


def prompt(session: str = "a", memory: str = "none") -> str:
    return (
        RULES + OWNER.format(memory=memory) + "<!--boundary-->"
        + SHARED + RUNTIME.format(session=session)
    )


class SharedPromptCacheTest(unittest.TestCase):
    def node(self, script: str) -> subprocess.CompletedProcess:
        runtime = shutil.which("node") or shutil.which("bun")
        if runtime is None:
            self.fail("needs node or bun")
        with tempfile.TemporaryDirectory() as root:
            path = Path(root, "driver.mjs")
            path.write_text(script, encoding="utf-8")
            return subprocess.run(
                [runtime, str(path)],
                capture_output=True, text=True, timeout=60, check=False,
            )

    def patch(self, source: str) -> subprocess.CompletedProcess:
        return self.node(
            f"import {{ patchSharedPromptCache }} from {json.dumps(str(MODULE))};\n"
            f"process.stdout.write(patchSharedPromptCache({json.dumps(source)}));"
        )

    def blocks(self, text: str, retention: str = "long", point: bool = True) -> list:
        """The system blocks the patched plugin sends for a prompt."""
        patched = self.patch(UPSTREAM_PROMPT_CACHE)
        self.assertEqual(patched.returncode, 0, patched.stderr)
        done = self.node(
            f"{HOST}{patched.stdout}\nprocess.stdout.write(JSON.stringify("
            f"buildBedrockSystemPrompt({json.dumps(text)}, {json.dumps(retention)}, "
            f"{'{ type: 1 }' if point else 'undefined'})));"
        )
        self.assertEqual(done.returncode, 0, done.stderr)
        return json.loads(done.stdout)

    def cached(self, text: str) -> list[str]:
        """What each cache point covers: all the text before it."""
        seen, covered = "", []
        for block in self.blocks(text):
            if "cachePoint" in block:
                covered.append(seen)
            else:
                seen += block["text"]
        return covered

    def test_a_new_chat_shares_everything_but_the_runtime_section(self):
        first, second = self.cached(prompt("a")), self.cached(prompt("b"))
        self.assertEqual(first, second)
        self.assertTrue(first[-1].endswith("## Documentation\ndocs"))

    def test_an_edit_to_memory_keeps_the_rules_cached(self):
        before, after = self.cached(prompt()), self.cached(prompt(memory="new"))
        self.assertEqual(before[0], after[0])
        self.assertEqual(before[0], RULES)
        self.assertNotEqual(before[1], after[1])

    def test_the_model_reads_the_same_text(self):
        for text in (prompt(), RULES, RULES + "<!--boundary-->" + SHARED):
            with self.subTest(text[-20:]):
                sent = "".join(b.get("text", "") for b in self.blocks(text))
                self.assertEqual(sent, text.replace("<!--boundary-->", ""))

    def test_it_leaves_room_for_the_two_points_on_the_messages(self):
        self.assertEqual(len(self.cached(prompt())), 2)

    def test_a_missing_heading_keeps_the_upstream_cache_point(self):
        no_owner = RULES + "<!--boundary-->" + SHARED + RUNTIME
        self.assertEqual(self.cached(no_owner)[0], RULES)
        self.assertEqual(len(self.cached(no_owner)), 2)
        no_runtime = prompt().replace("\n## Runtime\n", "\n## Other\n")
        self.assertEqual(
            self.cached(no_runtime), [RULES + OWNER.format(memory="none")]
        )
        self.assertEqual(self.cached(RULES), [RULES])

    def test_caching_turned_off_stays_off(self):
        for blocks in (
            self.blocks(prompt(), retention="none"),
            self.blocks(prompt(), point=False),
        ):
            self.assertFalse([b for b in blocks if "cachePoint" in b])

    def test_a_plugin_that_changed_fails_the_build(self):
        done = self.patch("function buildBedrockSystemPrompt() {}")
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("shared prompt cache", done.stderr)


if __name__ == "__main__":
    unittest.main()
