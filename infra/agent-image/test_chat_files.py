"""Files the agent attaches to its reply (chat_files.py)."""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))

from chat_files import split_chat_files  # noqa: E402
from harness_adapter import OpenClawAdapter  # noqa: E402


class ChatFilesTests(unittest.TestCase):
    def test_takes_the_lines_out_and_reads_the_paths(self):
        text, paths = split_chat_files(
            "Here it is.\n\n<<<CHAT_FILE>>> work/a b.pdf\n"
            "`<<<CHAT_FILE>>> /home/node/.openclaw/work/c.png`\n"
            "<<<CHAT_FILE>>> work/a b.pdf"
        )
        self.assertEqual(text, "Here it is.")
        self.assertEqual(paths, ["work/a b.pdf", "work/c.png"])

    def test_only_files_in_the_work_folder_count(self):
        for path in ("MEMORY.md", "work/../MEMORY.md", "/etc/passwd", ""):
            text, paths = split_chat_files(f"Hi.\n<<<CHAT_FILE>>> {path}")
            self.assertEqual((text, paths), ("Hi.", []))

    def test_an_ordinary_reply_is_unchanged(self):
        self.assertEqual(split_chat_files("Hi.\n"), ("Hi.\n", []))

    def test_the_adapter_never_sends_the_line(self):
        adapter = OpenClawAdapter.__new__(OpenClawAdapter)
        adapter._session_title = None
        adapter._chat_files = []
        adapter._reply_markdown = True
        reply = adapter._format_reply("Hi.\n<<<CHAT_FILE>>> work/a.pdf")
        self.assertEqual(reply, "Hi.")
        self.assertEqual(adapter._chat_files, ["work/a.pdf"])


if __name__ == "__main__":
    unittest.main()
