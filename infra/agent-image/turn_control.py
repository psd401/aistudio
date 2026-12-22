"""Live view of one running turn: progress out, a Stop request in.

The router mints an unguessable `turn_id`, sends it with the turn, and repeats
it when the person presses Stop in Google Chat. That second request reaches the
same microVM while the turn is still running, so it must not wait behind the
invocation lock the turn holds (see `_serialize_invocations`).

Progress carries a tool name and, when one is recognisable, a skill name. In a
private conversation it also carries a label: the agent's own title for a
command, or what it is searching the web for. A shared space never gets a label,
because everybody there can read the steps. Commands, file names and output are
never sent.
"""

from __future__ import annotations

import collections
import json
import logging
import re
import threading
from typing import Any, Callable, Dict, Optional

logger = logging.getLogger(__name__)

# Skills live here in the image; a tool call that touches one names it.
_SKILL_PATH = re.compile(r"/psd-skills/([a-z0-9][a-z0-9-]{0,63})(?:/|\b)")
_TOOL_NAME = re.compile(r"[A-Za-z0-9_.:-]{1,64}")
_MAX_ARGS_SCANNED = 4000
_MAX_LABEL_CHARS = 120
# Request files written for a later command, such as a Drive query. Preparing one
# is not a step anybody needs to read about.
_REQUEST_FILE_META = re.compile(r"to \S*/work/\S+\.json(?: \(\d+ chars\))?")
_WEB_SEARCH_META = re.compile(r'for "(.+)"')
# Shell syntax, a flag, or a path: signs that this is a command, not a title.
_LOOKS_LIKE_A_COMMAND = re.compile(r"[`=<>|$;{}\\~*]|(?:^|\s)(?:--?\w|\.{0,2}/)")


def progress_label(name: str, meta: object) -> Optional[str]:
    """The agent's own words for a step, or None when there are none to show.

    OpenClaw describes a command by the title the agent gave it. Without a title
    it falls back to its own summary ("show notes.md", "cd /tmp") or the command
    itself, and nothing marks which one this is. Its summaries start in lower
    case, so only text that starts with a capital and has no shell syntax counts
    as a title. A title that fails this shows as a fixed phrase instead.
    """
    if not isinstance(meta, str):
        return None
    if name == "exec":
        label = meta.strip()
        if not label[:1].isupper() or _LOOKS_LIKE_A_COMMAND.search(label):
            return None
    elif name == "web_search":
        match = _WEB_SEARCH_META.fullmatch(meta.strip())
        if not match:
            return None
        label = f"Searching the web for \"{match.group(1)}\""
    else:
        return None
    label = " ".join(label.split())
    if len(label) > _MAX_LABEL_CHARS:
        label = label[: _MAX_LABEL_CHARS - 1].rstrip() + "…"
    return label or None


_PLAIN_TOOL_NAMES = {
    "apply_patch": "Editing a file",
    "edit": "Editing a file",
    "exec": "Running a command",
    "memory_get": "Checking notes",
    "memory_search": "Checking notes",
    "read": "Reading a file",
    "web_fetch": "Reading a web page",
    "web_search": "Searching the web",
    "write": "Writing a file",
}

# Tools that only look something up, so nothing is left changed after a Stop.
LOOKUP_TOOLS = frozenset(
    {"memory_get", "memory_search", "read", "web_fetch", "web_search"}
)


def step_name(name: str, meta: object, private: bool = False) -> str:
    """What to call a step in a reply: the agent's title, else plain words."""
    label = progress_label(name, meta) if private else None
    return label or _PLAIN_TOOL_NAMES.get(name, name)


def progress_event(
    name: object, args: object, private: bool = False
) -> Optional[Dict[str, Any]]:
    """Describe a tool start, or None when there is nothing to show."""
    if not isinstance(name, str) or not _TOOL_NAME.fullmatch(name):
        return None
    if (
        name == "write"
        and isinstance(args, str)
        and len(args) <= _MAX_ARGS_SCANNED
        and _REQUEST_FILE_META.fullmatch(args.strip())
    ):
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
    label = progress_label(name, args) if private else None
    if label:
        event["label"] = label
    return event


class TurnControl:
    """Shared between the event loop and the thread that runs the turn."""

    def __init__(
        self,
        on_progress: Optional[Callable[[Dict[str, Any]], None]] = None,
        private: bool = False,
    ) -> None:
        self._stop = threading.Event()
        self._private = private
        self._on_progress = on_progress

    def request_stop(self) -> None:
        self._stop.set()

    @property
    def private(self) -> bool:
        """Whether only the person who asked can read the conversation."""
        return self._private

    @property
    def stop_requested(self) -> bool:
        return self._stop.is_set()

    def tool_started(self, name: object, args: object) -> None:
        """Report a tool start. Progress must never be able to fail a turn."""
        if self._on_progress is None:
            return
        try:
            event = progress_event(name, args, self._private)
            if event is not None:
                # Only whether there was a label: its words can be personal.
                logger.info(
                    "progress step: tool=%s skill=%s labelled=%s",
                    event["tool"],
                    event.get("skill"),
                    "label" in event,
                )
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
