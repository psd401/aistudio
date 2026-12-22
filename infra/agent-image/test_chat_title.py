"""The agent's title for a new Google Chat session (chat_title.py)."""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))

from chat_title import split_chat_title  # noqa: E402
from harness_adapter import OpenClawAdapter  # noqa: E402


class ChatTitleTests(unittest.TestCase):
    def test_takes_the_line_out_and_reads_it(self):
        self.assertEqual(
            split_chat_title("All set.\n\n<<<CHAT_TITLE>>> Bus route changes | search"),
            ("All set.", {"title": "Bus route changes", "icon": "search"}),
        )

    def test_formatting_around_the_line_is_not_part_of_the_title(self):
        text, title = split_chat_title("Hi.\n`<<<CHAT_TITLE>>> Bus routes | mail`\n")
        self.assertEqual(text, "Hi.")
        self.assertEqual(title, {"title": "Bus routes", "icon": "mail"})

    def test_an_empty_title_is_still_removed(self):
        self.assertEqual(split_chat_title("Hi.\n<<<CHAT_TITLE>>>"), ("Hi.", None))

    def test_an_ordinary_reply_is_unchanged(self):
        self.assertEqual(split_chat_title("Hi.\n"), ("Hi.\n", None))

    def test_the_adapter_never_sends_the_line(self):
        adapter = OpenClawAdapter.__new__(OpenClawAdapter)
        adapter._session_title = None
        adapter._chat_files = []
        for markdown in (True, False):
            adapter._reply_markdown = markdown
            reply = adapter._format_reply("Hi.\n<<<CHAT_TITLE>>> Greeting | notes")
            self.assertEqual(reply.strip(), "Hi.")
            self.assertEqual(adapter._session_title["title"], "Greeting")


if __name__ == "__main__":
    unittest.main()
