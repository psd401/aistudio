"""Live view of one running turn: progress out, a Stop request in.

The router mints an unguessable `turn_id`, sends it with the turn, and repeats
it when the person presses Stop in Google Chat. That second request reaches the
same microVM while the turn is still running, so it must not wait behind the
invocation lock the turn holds (see `_serialize_invocations`).

Progress carries a tool name and, when one is recognisable, a skill name. It
never carries arguments, output or model text: those can hold student data, and
in a shared space the progress steps are visible to everybody.
"""

from __future__ import annotations

import collections
import json
import re
import threading
from typing import Any, Callable, Dict, Optional

# Skills live here in the image; a tool call that touches one names it.
_SKILL_PATH = re.compile(r"/psd-skills/([a-z0-9][a-z0-9-]{0,63})(?:/|\b)")
_TOOL_NAME = re.compile(r"[A-Za-z0-9_.:-]{1,64}")
_MAX_ARGS_SCANNED = 4000


def progress_event(name: object, args: object) -> Optional[Dict[str, Any]]:
    """Describe a tool start, or None when it has no usable name."""
    if not isinstance(name, str) or not _TOOL_NAME.fullmatch(name):
        return None
    event: Dict[str, Any] = {"type": "progress", "tool": name}
    if args is not None:
        try:
            text = args if isinstance(args, str) else json.dumps(args)
        except (TypeError, ValueError):
            text = ""
        match = _SKILL_PATH.search(text[:_MAX_ARGS_SCANNED])
        if match:
            event["skill"] = match.group(1)
    return event


class TurnControl:
    """Shared between the event loop and the thread that runs the turn."""

    def __init__(
        self, on_progress: Optional[Callable[[Dict[str, Any]], None]] = None
    ) -> None:
        self._stop = threading.Event()
        self._on_progress = on_progress

    def request_stop(self) -> None:
        self._stop.set()

    @property
    def stop_requested(self) -> bool:
        return self._stop.is_set()

    def tool_started(self, name: object, args: object) -> None:
        """Report a tool start. Progress must never be able to fail a turn."""
        if self._on_progress is None:
            return
        try:
            event = progress_event(name, args)
            if event is not None:
                self._on_progress(event)
        except Exception:  # noqa: BLE001
            return


class ActiveTurns:
    """The turns this microVM can stop right now, by router turn id."""

    def __init__(self) -> None:
        self._turns: Dict[str, TurnControl] = {}
        self._lock = threading.Lock()

    def register(self, turn_id: str, control: TurnControl) -> None:
        with self._lock:
            self._turns[turn_id] = control

    def release(self, turn_id: str) -> None:
        with self._lock:
            self._turns.pop(turn_id, None)

    def stop(self, turn_id: object) -> bool:
        """True when a running turn was told to stop."""
        if not isinstance(turn_id, str):
            return False
        with self._lock:
            control = self._turns.get(turn_id)
        if control is None:
            return False
        control.request_stop()
        return True


class StoppedConversations:
    """Conversations whose last turn the person stopped.

    The transcript only records an interruption, so without this the next turn
    can blame a system failure for something the person did on purpose.
    """

    def __init__(self, limit: int = 256) -> None:
        self._ids: "collections.OrderedDict[str, None]" = collections.OrderedDict()
        self._limit = limit

    def add(self, conversation_id: str) -> None:
        self._ids[conversation_id] = None
        self._ids.move_to_end(conversation_id)
        while len(self._ids) > self._limit:
            self._ids.popitem(last=False)

    def pop(self, conversation_id: str) -> bool:
        return self._ids.pop(conversation_id, False) is None
