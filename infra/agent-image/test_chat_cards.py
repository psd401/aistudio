import json
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(__file__))

import chat_cards  # noqa: E402
from chat_cards import insert_saved_cards  # noqa: E402
from chat_format import extract_rich_envelope  # noqa: E402
from harness_adapter import OpenClawAdapter  # noqa: E402

CARD_ID = "0f8fad5b-d9cb-469f-a165-70867728950e"
PAYLOAD = {"cardsV2": [{"cardId": "a", "card": {"header": {"title": "Café"}}}]}


class ChatCardsTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = os.path.join(directory.name, f"psd-card-{CARD_ID}.json")
        patch = mock.patch.object(chat_cards, "CARD_DIRECTORY", directory.name)
        patch.start()
        self.addCleanup(patch.stop)

    def save(self, content):
        with open(self.path, "w", encoding="utf-8") as handle:
            handle.write(content)

    def test_puts_the_saved_card_in_the_reply(self):
        self.save(json.dumps(PAYLOAD))
        reply = insert_saved_cards(f"One needs a look.\n\n`<<<CHAT_CARD>>> {CARD_ID}`")
        self.assertEqual(extract_rich_envelope(reply), (PAYLOAD, "One needs a look."))

    def test_leaves_other_replies_alone(self):
        self.assertEqual(insert_saved_cards("Hello\n"), "Hello\n")

    def test_drops_a_line_that_names_no_card(self):
        for name in (CARD_ID, "../../etc/passwd", ""):
            self.assertEqual(insert_saved_cards(f"Hi\n<<<CHAT_CARD>>> {name}"), "Hi")
        self.assertIn("ask me again", insert_saved_cards(f"<<<CHAT_CARD>>> {CARD_ID}"))

    def test_refuses_a_link_a_large_file_and_a_payload_without_a_card(self):
        for content in ("{}", "not json", json.dumps({**PAYLOAD, "x": "a" * 28_000})):
            self.save(content)
            self.assertEqual(insert_saved_cards(f"Hi\n<<<CHAT_CARD>>> {CARD_ID}"), "Hi")
        self.save(json.dumps(PAYLOAD))
        os.rename(self.path, f"{self.path}.real")
        os.symlink(f"{self.path}.real", self.path)
        self.assertEqual(insert_saved_cards(f"Hi\n<<<CHAT_CARD>>> {CARD_ID}"), "Hi")

    def test_a_card_is_not_formatted_as_prose(self):
        payload = {"cardsV2": [{"cardId": "**a** [b](https://c.test)"}]}
        self.save(json.dumps(payload))
        for markdown in (True, False):
            adapter = object.__new__(OpenClawAdapter)
            adapter._reply_markdown = markdown
            adapter._session_title = None
            adapter._chat_files = []
            reply = adapter._format_reply(f"**Hi**\n<<<CHAT_CARD>>> {CARD_ID}")
            self.assertEqual(extract_rich_envelope(reply)[0], payload)


if __name__ == "__main__":
    unittest.main()
