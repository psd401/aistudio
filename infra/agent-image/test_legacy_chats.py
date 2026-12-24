"""Converting what the previous OpenClaw release left in saved chats."""

import json
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from legacy_chats import convert_chats, convert_entry  # noqa: E402

FIXTURE = Path(__file__).parent / "upgrade_probe" / "agent.sql"
KEPT = {"sessionId": "s", "updatedAt": 1, "status": "done"}


class ConvertEntryTest(unittest.TestCase):
    def convert(self, **fields):
        entry = {**KEPT, **fields}
        changed = convert_entry(entry)
        return entry, changed

    def test_a_current_entry_is_unchanged(self):
        delivery = {"kind": "transport-only", "createdAt": 1}
        entry, changed = self.convert(
            pendingFinalDelivery=delivery, memoryFlush={"kind": "failed"}
        )
        self.assertEqual(changed, set())
        self.assertEqual(entry["pendingFinalDelivery"], delivery)

    def test_retired_fields_go_even_when_empty(self):
        entry, changed = self.convert(
            memoryFlushAt=1, fallbackNoticeReason=None, pendingFinalDelivery=False
        )
        self.assertEqual(entry, KEPT)
        self.assertEqual(
            changed,
            {"memoryFlushAt", "fallbackNoticeReason", "pendingFinalDelivery"},
        )

    def test_a_provider_becomes_the_channel(self):
        entry, changed = self.convert(lastProvider="webchat")
        self.assertEqual(entry, {**KEPT, "lastChannel": "webchat"})
        self.assertEqual(changed, {"lastProvider"})

    def test_a_number_that_is_not_one_goes(self):
        entry, changed = self.convert(endedAt=None, createdAt="1", queueCap=2)
        self.assertEqual(entry, {**KEPT, "queueCap": 2})
        self.assertEqual(changed, {"endedAt", "createdAt"})

    def test_a_provider_beside_a_channel_is_left_alone(self):
        fields = {"provider": "a", "channel": "b"}
        entry, changed = self.convert(**fields)
        self.assertEqual(entry, {**KEPT, **fields})
        self.assertEqual(changed, set())


class ConvertChatsTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = str(Path(folder.name) / "agent.sqlite")
        with closing(sqlite3.connect(self.path)) as database:
            database.executescript(FIXTURE.read_text())

    def dump(self):
        with closing(sqlite3.connect(self.path)) as database:
            return list(database.iterdump())

    def test_only_the_retired_fields_change(self):
        before = self.dump()
        count, fields = convert_chats(self.path)
        self.assertEqual(count, 1)
        self.assertIn("memoryFlushAt", fields)
        changed = [
            line for line in self.dump() if line not in before
        ]
        self.assertEqual(len(changed), 1)
        self.assertIn('INSERT INTO "session_nodes"', changed[0])
        self.assertEqual(convert_chats(self.path), (0, set()))

    def test_unreadable_entries_are_left_for_openclaw(self):
        with closing(sqlite3.connect(self.path)) as database, database:
            database.execute(
                "UPDATE session_nodes SET entry_json = ?", ("not json",)
            )
        self.assertEqual(convert_chats(self.path), (0, set()))

    def test_the_kept_part_of_the_entry_is_the_same(self):
        convert_chats(self.path)
        with closing(sqlite3.connect(self.path)) as database:
            text = database.execute(
                "SELECT entry_json FROM session_nodes"
            ).fetchone()[0]
        entry = json.loads(text)
        self.assertEqual(entry["createdVia"], "operator")
        self.assertEqual(entry["lastChannel"], "webchat")


if __name__ == "__main__":
    unittest.main()
