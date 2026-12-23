"""Tells psd-past-chats whether the turn that is running is private.

The owner's other chats may only be searched while they are talking to their own
agent in a direct message. OpenClaw's session tools can't tell a direct message
from a shared space or a colleague's consultation, so they stay denied, and the
skill reads this file instead.

Turns can run side by side in one container, and a skill can't tell which of
them called it. The file therefore exists only while EVERY running turn is
private. It names their conversations, so a search can leave out the chat that
is asking.
"""

from __future__ import annotations

import json
import os
from typing import Dict, Optional

# Written by root and readable by the unprivileged `node` user.
PRIVATE_TURNS_PATH = "/run/psd-agent-turns/private.json"


def is_private(payload: object) -> bool:
    """Whether only the agent's owner will read this turn's reply."""
    return (
        isinstance(payload, dict)
        and not payload.get("audience")
        and not payload.get("invoked_by_email")
        and not payload.get("thread_context")
    )


class PrivateTurns:
    """Every running turn, by seat. Used only from the event loop."""

    def __init__(self, path: str = PRIVATE_TURNS_PATH) -> None:
        self._path = path
        # The conversation of a private turn; None for any other turn.
        self._running: Dict[int, Optional[str]] = {}

    def enter(self, seat: object, payload: object) -> None:
        conversation = None
        if is_private(payload):
            conversation = str(payload.get("conversation_session_id") or "")
        self._running[id(seat)] = conversation
        self._publish()

    def leave(self, seat: object) -> None:
        self._running.pop(id(seat), None)
        self._publish()

    def _publish(self) -> None:
        conversations = list(self._running.values())
        # Removed first: if the write fails, the search stays off.
        try:
            os.unlink(self._path)
        except (FileNotFoundError, NotADirectoryError):
            pass
        if not conversations or None in conversations:
            return
        directory = os.path.dirname(self._path)
        temporary = f"{self._path}.tmp"
        try:
            os.makedirs(directory, mode=0o755, exist_ok=True)
            os.chmod(directory, 0o755)
            with open(temporary, "w", encoding="utf-8") as handle:
                json.dump({"conversations": [c for c in conversations if c]}, handle)
            os.chmod(temporary, 0o644)
            os.replace(temporary, self._path)
        except OSError:
            # Search is optional. A turn must never fail because of it.
            return
