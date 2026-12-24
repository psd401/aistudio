"""Prepares chats saved by the previous OpenClaw release for this one.

OpenClaw upgrades a saved chat database as it starts, but then refuses every
chat in it if one entry still holds a field only the older release wrote. Its
own repair, `openclaw doctor --fix`, can't be used here: it refuses a database
that has the memory search tables, which most people's have.

The fields below are every one it refuses an entry for: its
`hasLegacySessionEntryState`, `assertSupportedSessionStoreEntry` and
`projectSessionEntryNumericSnapshot`. They are bookkeeping, such as when notes
were last saved. The messages themselves are in another table.
"""

from __future__ import annotations

import contextlib
import json
import sqlite3

_RETIRED_FIELDS = frozenset({
    "pendingFinalDeliveryCreatedAt",
    "pendingFinalDeliveryLastAttemptAt",
    "pendingFinalDeliveryAttemptCount",
    "pendingFinalDeliveryLastError",
    "pendingFinalDeliveryText",
    "pendingFinalDeliveryContext",
    "pendingFinalDeliveryIntentId",
    "fallbackNoticeSelectedModel",
    "fallbackNoticeActiveModel",
    "fallbackNoticeReason",
    "memoryFlushAt",
    "memoryFlushCompactionCount",
    "memoryFlushContextHash",
    "memoryFlushFailureCount",
    "memoryFlushLastFailedAt",
    "memoryFlushLastFailureError",
})
_RENAMED_FIELDS = {
    "provider": "channel",
    "lastProvider": "lastChannel",
    "room": "groupChannel",
}
# Each must be a number when it is there at all.
_NUMBER_FIELDS = frozenset({
    "lastHeartbeatSentAt",
    "archivedAt",
    "pinnedAt",
    "snoozedAt",
    "lastReadAt",
    "markedUnreadAt",
    "lastActivityAt",
    "createdAt",
    "spawnDepth",
    "sessionStartedAt",
    "lastInteractionAt",
    "startedAt",
    "endedAt",
    "runtimeMs",
    "abortCutoffTimestamp",
    "lastTtsReadLatestAt",
    "authProfileOverrideCompactionCount",
    "queueDebounceMs",
    "queueCap",
    "inputTokens",
    "outputTokens",
    "totalTokens",
    "estimatedCostUsd",
    "cacheRead",
    "cacheWrite",
    "promptCacheExpiresAt",
    "contextTokens",
    "compactionCount",
})


def convert_entry(entry: dict) -> set[str]:
    """Convert one chat's entry in place. Returns the fields it changed."""
    changed = _RETIRED_FIELDS & entry.keys()
    if isinstance(entry.get("pendingFinalDelivery"), bool):
        changed.add("pendingFinalDelivery")
    changed |= {
        name
        for name in _NUMBER_FIELDS & entry.keys()
        if type(entry[name]) not in (int, float)
    }
    for name in changed:
        del entry[name]
    for old, new in _RENAMED_FIELDS.items():
        if isinstance(entry.get(old), str) and not isinstance(entry.get(new), str):
            entry[new] = entry.pop(old)
            changed.add(old)
    return changed


def convert_chats(path: str) -> tuple[int, set[str]]:
    """Convert every chat in a stopped OpenClaw's database, or none of them.

    Returns how many chats changed, and which fields.
    """
    count = 0
    fields: set[str] = set()
    with contextlib.closing(sqlite3.connect(path)) as database, database:
        rows = database.execute(
            "SELECT session_key, entry_json FROM session_nodes"
        ).fetchall()
        for key, text in rows:
            try:
                entry = json.loads(text)
            except ValueError:
                continue
            changed = convert_entry(entry) if isinstance(entry, dict) else set()
            if not changed:
                continue
            database.execute(
                "UPDATE session_nodes SET entry_json = ? WHERE session_key = ?",
                (json.dumps(entry, ensure_ascii=False), key),
            )
            count += 1
            fields |= changed
    return count, fields
