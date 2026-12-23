"""Bedrock calls without a thinking level run on low effort."""

import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("openclaw_default_effort.mjs")

# Verbatim from the pinned plugin's stream.runtime.js.
UPSTREAM = (
    '\tconst reasoning = options.reasoning === "off" ? mandatoryAdaptiveThinking '
    '? "low" : "off" : options.reasoning ?? (mandatoryAdaptiveThinking ? '
    "resolveMandatoryAdaptiveDefault(model) : void 0);\n"
)


class DefaultEffortTest(unittest.TestCase):
    def patch(self, source: str) -> tuple[int, str]:
        runtime = shutil.which("node") or shutil.which("bun")
        if runtime is None:
            self.fail("needs node or bun")
        with tempfile.TemporaryDirectory() as root:
            target = Path(root, "stream.runtime.js")
            target.write_text(source, encoding="utf-8")
            result = subprocess.run(
                [runtime, str(SCRIPT), str(target)],
                capture_output=True, text=True, timeout=60, check=False,
            )
            return result.returncode, target.read_text(encoding="utf-8")

    def test_only_the_fallback_changes(self):
        code, patched = self.patch(UPSTREAM)
        self.assertEqual(code, 0)
        self.assertEqual(
            patched,
            UPSTREAM.replace("resolveMandatoryAdaptiveDefault(model)", '"low"'),
        )

    def test_a_changed_plugin_fails_the_build(self):
        for source in ("const reasoning = options.reasoning;", UPSTREAM * 2):
            code, unchanged = self.patch(source)
            self.assertNotEqual(code, 0)
            self.assertEqual(unchanged, source)

    def test_the_image_build_runs_it(self):
        dockerfile = SCRIPT.with_name("Dockerfile").read_text(encoding="utf-8")
        self.assertIn(
            "node /app/openclaw_default_effort.mjs \\\n"
            "      /opt/openclaw-plugins/amazon-bedrock/dist/stream.runtime.js",
            dockerfile,
        )


if __name__ == "__main__":
    unittest.main()
