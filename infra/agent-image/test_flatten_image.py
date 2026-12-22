"""Tests for flatten_image: the squashed image must keep every setting.

`docker import` drops all of them, so a missed one ships an image that boots
with the wrong user, environment or command.
"""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(__file__))

import flatten_image  # noqa: E402

CONFIG = {
    "Env": ["PATH=/usr/bin:/bin", "GREETING=say \"hi\" for $5 \\ day", "EMPTY="],
    "Labels": {"org.example.title": "Agent image"},
    "ExposedPorts": {"8080/tcp": {}},
    "WorkingDir": "/app",
    "User": "root",
    "Entrypoint": ["tini", "--"],
    "Cmd": ["python3", "/app/agentcore_wrapper.py"],
    "Healthcheck": {"Test": ["CMD-SHELL", "curl -f localhost"], "Retries": 3},
    # Empty settings, and the Windows-only one, are not carried.
    "Volumes": None,
    "OnBuild": [],
    "ArgsEscaped": True,
}


class ImportChanges(unittest.TestCase):
    def test_every_setting_becomes_an_instruction(self):
        self.assertEqual(
            flatten_image.import_changes(CONFIG),
            [
                'ENV PATH="/usr/bin:/bin"',
                'ENV GREETING="say \\"hi\\" for \\$5 \\\\ day"',
                'ENV EMPTY=""',
                'LABEL "org.example.title"="Agent image"',
                "EXPOSE 8080/tcp",
                "WORKDIR /app",
                "USER root",
                "HEALTHCHECK --retries=3 CMD curl -f localhost",
                'ENTRYPOINT ["tini", "--"]',
                'CMD ["python3", "/app/agentcore_wrapper.py"]',
            ],
        )

    def test_a_setting_it_cannot_carry_is_an_error(self):
        with self.assertRaisesRegex(ValueError, "Volumes"):
            flatten_image.import_changes({"Volumes": {"/data": {}}})

    def test_a_newline_is_an_error(self):
        with self.assertRaisesRegex(ValueError, "newlines"):
            flatten_image.import_changes({"Env": ["A=one\ntwo"]})


class Flatten(unittest.TestCase):
    def _flatten(self, after_config, export_status=0):
        inspections = [
            {
                "Os": "linux",
                "Architecture": "arm64",
                "Config": config,
                "RootFS": {"Layers": ["sha256:x"] * layers},
            }
            for config, layers in ((CONFIG, 67), (after_config, 1))
        ]
        commands = []

        def run(command, **_kwargs):
            commands.append(command)
            output = ""
            if command[1:3] == ["image", "inspect"]:
                output = json.dumps([inspections.pop(0)])
            elif command[1] == "create":
                output = "container-1\n"
            return subprocess.CompletedProcess(command, 0, stdout=output)

        export = mock.MagicMock(returncode=export_status, stdout=io.BytesIO())
        export.__enter__.return_value = export
        with mock.patch.object(flatten_image.subprocess, "run", run), \
                mock.patch.object(
                    flatten_image.subprocess, "Popen", return_value=export
                ), mock.patch("builtins.print"):
            try:
                flatten_image.flatten("repo:tag")
            finally:
                self.commands = commands

    def test_it_reimports_under_the_same_tag_and_platform(self):
        self._flatten(dict(CONFIG))
        (imported,) = [c for c in self.commands if c[1] == "import"]
        self.assertEqual(imported[2:4], ["--platform", "linux/arm64"])
        self.assertEqual(imported[-2:], ["-", "repo:tag"])
        self.assertEqual(self.commands[-2], ["docker", "rm", "-f", "container-1"])

    def test_a_changed_setting_fails_the_build(self):
        with self.assertRaisesRegex(RuntimeError, "changed settings: User"):
            self._flatten({**CONFIG, "User": ""})

    def test_a_failed_export_fails_the_build_and_removes_the_container(self):
        with self.assertRaisesRegex(RuntimeError, "docker export exited 1"):
            self._flatten(dict(CONFIG), export_status=1)
        self.assertEqual(self.commands[-1], ["docker", "rm", "-f", "container-1"])


if __name__ == "__main__":
    unittest.main()
