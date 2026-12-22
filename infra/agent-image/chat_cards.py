"""Cards a skill saved to a file, put into the reply by a short marker line.

Copying a long card out word by word costs the agent most of a minute and can
garble it. A skill saves the finished `PSD_AGENT_RICH_V1` payload instead and
prints `<<<CHAT_CARD>>> <id>`. The agent ends its reply with that line, and the
saved card takes its place here. See skills/psd-schedules/card.js.
"""

from __future__ import annotations

import json
import os
import re
import stat
from typing import Optional

from chat_format import RICH_ENVELOPE_CLOSE, RICH_ENVELOPE_OPEN

CARD_DIRECTORY = "/tmp"
# Chat takes 32,000 bytes a message, text included.
MAX_CARD_BYTES = 28_000

_CARD_LINE = re.compile(r"^[ \t`*]*<<<CHAT_CARD>>>(.*)$\n?", re.MULTILINE)
_CARD_ID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")


def _read_card(card_id: str) -> Optional[str]:
    """The saved payload on one line, or None when there is no such card."""
    path = os.path.join(CARD_DIRECTORY, f"psd-card-{card_id}.json")
    try:
        # The gateway's user writes the file and this process can read more than
        # that user can, so never follow a link or wait on a pipe.
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(descriptor, "rb") as handle:
            if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
                return None
            content = handle.read(MAX_CARD_BYTES + 1)
        if len(content) > MAX_CARD_BYTES:
            return None
        payload = json.loads(content)
    except (OSError, ValueError):
        return None
    if not isinstance(payload, dict) or not payload.get("cardsV2"):
        return None
    return json.dumps(payload, ensure_ascii=False)


def insert_saved_cards(text: str) -> str:
    """Swap the last card line for its card, and drop every other one."""
    lines = _CARD_LINE.findall(text)
    if not lines:
        return text
    remaining = _CARD_LINE.sub("", text).rstrip()
    match = _CARD_ID.fullmatch(lines[-1].strip(" \t`*"))
    card = _read_card(match.group(0)) if match else None
    if card is None:
        return remaining or "I couldn't show that card. Please ask me again."
    return f"{remaining}\n\n{RICH_ENVELOPE_OPEN}\n{card}\n{RICH_ENVELOPE_CLOSE}".strip()
