"""The build stops when OpenClaw drops a fix we used to patch in ourselves."""

from __future__ import annotations

import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("openclaw_upstream_check.mjs")

TOOLS = (
    "return textResult(`No changes. The file already has identical content.`);"
    "if(!r.changed)return textResult(r.message,{changed:false});"
)
COMMAND = "(t?void 0:e.opts.userTurnTranscriptRecorder)??createUserTurnTranscriptRecorder({})"
ATTEMPT = (
    "function reconcilePrePersistedCurrentUserTurn(e){}"
    "x={preparedUserTurnTranscriptRecorder:o}"
)
STREAM = (
    "convertMessages(context, model, cachePoint, toolConfig !== void 0)\n"
    "contentBlocks.push(includeToolBlocks ? { toolUse: 1 } : { text: 2 })"
)
OPTIONS = "/^claude-(?:haiku-4-5|sonnet-(?:4-[56]|5(?:-5)?)|opus-5)/"


class UpstreamCheckTest(unittest.TestCase):
    def check(self, **changed: str) -> subprocess.CompletedProcess:
        files = {
            "tools": TOOLS, "command": COMMAND, "attempt": ATTEMPT,
            "stream": STREAM, "options": OPTIONS, **changed,
        }
        runtime = shutil.which("node") or shutil.which("bun")
        if runtime is None:
            self.skipTest("needs node or bun")
        with tempfile.TemporaryDirectory() as root:
            dist, plugin = Path(root, "dist"), Path(root, "plugin")
            dist.mkdir()
            plugin.mkdir()
            for name in ("tools", "command", "attempt"):
                dist.joinpath(f"{name}.mjs").write_text(files[name])
            plugin.joinpath("stream.runtime.js").write_text(files["stream"])
            plugin.joinpath("bedrock-options.js").write_text(files["options"])
            return subprocess.run(
                [runtime, str(SCRIPT), str(dist), str(plugin)],
                capture_output=True, text=True, timeout=60, check=False,
            )

    def test_a_release_with_every_fix_passes(self):
        done = self.check()
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_a_no_op_edit_that_ends_the_run_fails(self):
        done = self.check(tools=TOOLS + "return{terminate:true}")
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("can end the run again", done.stderr)

    def test_each_missing_fix_fails(self):
        for name in ("tools", "command", "attempt", "stream", "options"):
            with self.subTest(name):
                self.assertNotEqual(self.check(**{name: "gone"}).returncode, 0)

    def test_the_image_build_runs_it(self):
        dockerfile = SCRIPT.with_name("Dockerfile").read_text()
        self.assertIn("RUN node /app/openclaw_upstream_check.mjs /app/dist", dockerfile)


if __name__ == "__main__":
    unittest.main()
