"""Past chats can be searched only while every running turn is private."""

import json
import os
import stat
import tempfile
import unittest

from private_turns import PrivateTurns, is_private

DM = {"prompt": "hi", "conversation_session_id": "agent-chat-dm"}
OTHER_DM = {"prompt": "hi", "conversation_session_id": "agent-chat-dm2"}
SPACE = {**DM, "audience": "shared-space"}
CONSULTATION = {**DM, "invoked_by_email": "colleague@psd401.net"}


class PrivateTurnsTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.path = os.path.join(root.name, "turns", "private.json")
        self.turns = PrivateTurns(self.path)

    def published(self):
        try:
            with open(self.path, encoding="utf-8") as handle:
                return json.load(handle)["conversations"]
        except FileNotFoundError:
            return None

    def test_only_the_owners_direct_messages_are_private(self):
        self.assertTrue(is_private(DM))
        for payload in (
            SPACE,
            CONSULTATION,
            {**DM, "audience": "something-new"},
            {**DM, "thread_context": "Ann: hello"},
            None,
            "text",
        ):
            self.assertFalse(is_private(payload), payload)

    def test_a_private_turn_is_published_while_it_runs(self):
        seat = object()
        self.turns.enter(seat, DM)
        self.assertEqual(self.published(), ["agent-chat-dm"])
        self.assertEqual(stat.S_IMODE(os.stat(self.path).st_mode), 0o644)
        self.turns.leave(seat)
        self.assertIsNone(self.published())

    def test_a_space_or_consultation_turn_is_never_published(self):
        for payload in (SPACE, CONSULTATION):
            seat = object()
            self.turns.enter(seat, payload)
            self.assertIsNone(self.published())
            self.turns.leave(seat)

    def test_one_shared_turn_beside_private_ones_turns_search_off(self):
        first, second, shared = object(), object(), object()
        self.turns.enter(first, DM)
        self.turns.enter(second, OTHER_DM)
        self.assertEqual(self.published(), ["agent-chat-dm", "agent-chat-dm2"])
        self.turns.enter(shared, SPACE)
        self.assertIsNone(self.published())
        self.turns.leave(first)
        self.assertIsNone(self.published())
        self.turns.leave(shared)
        self.assertEqual(self.published(), ["agent-chat-dm2"])

    def test_a_failed_write_leaves_search_off_and_the_turn_alive(self):
        with open(os.path.dirname(self.path), "w", encoding="utf-8"):
            pass  # a file where the directory should be
        turns = PrivateTurns(os.path.join(os.path.dirname(self.path), "x", "p.json"))
        try:
            turns.enter(object(), DM)
        except NotADirectoryError:
            self.fail("a turn must not fail because the file can't be written")


if __name__ == "__main__":
    unittest.main()
