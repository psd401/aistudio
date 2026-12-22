"""Footnotes the agent writes for its sources (chat_sources.py)."""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(__file__))

from chat_sources import list_sources  # noqa: E402
from harness_adapter import OpenClawAdapter  # noqa: E402

REPLY = (
    "Lunch moves.[^b]\n\n"
    '[^b]: [Bell schedule](https://example.org/bells) "Lunch 11:40"'
)


class ChatSourcesTests(unittest.TestCase):
    def test_lists_the_links_with_matching_marks(self):
        self.assertEqual(
            list_sources(REPLY),
            "Lunch moves.[1]\n\nSources:\n1. [Bell schedule](https://example.org/bells)",
        )

    def test_sources_are_numbered_in_reading_order(self):
        text = list_sources(
            "B.[^2] A.[^1]\n[^1]: [A](https://a.test)\n[^2]: [B](https://b.test)"
        )
        self.assertEqual(
            text,
            "B.[1] A.[2]\n\nSources:\n1. [B](https://b.test)\n2. [A](https://a.test)",
        )

    def test_code_and_ordinary_replies_are_unchanged(self):
        self.assertEqual(list_sources("Try `[^b]`."), "Try `[^b]`.")
        code = list_sources("`[^b]`\n```\n[^b]\n```\n" + REPLY)
        self.assertTrue(code.startswith("`[^b]`\n```\n[^b]\n```\nLunch moves.[1]"))

    def test_the_adapter_keeps_footnotes_only_in_markdown(self):
        adapter = OpenClawAdapter.__new__(OpenClawAdapter)
        adapter._session_title = None
        adapter._chat_files = []
        adapter._reply_markdown = True
        self.assertEqual(adapter._format_reply(REPLY), REPLY)
        adapter._reply_markdown = False
        self.assertIn(
            "<https://example.org/bells|Bell schedule>", adapter._format_reply(REPLY)
        )


if __name__ == "__main__":
    unittest.main()
