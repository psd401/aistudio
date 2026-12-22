"""A short title for a new Google Chat session, written by the agent.

Chat lists each conversation by title, and its default is the whole first
message. The router asks for a better one with `session_title: true` on the
first turn. The agent then ends its reply with a marker line, which is taken out
before anybody sees the reply and returned as `metadata.session_title`.
"""

from __future__ import annotations

import re
from typing import Dict, Optional, Tuple

_ICONS = (
    "bar_chart, calendar_month, checklist, code, description, group, image, "
    "lightbulb, mail, notes, school, search"
)

TITLE_REQUEST = (
    "[new-chat: end your final reply with one extra line in exactly this form: "
    "<<<CHAT_TITLE>>> title | icon — the title is 3 to 6 plain words naming what "
    "this chat is about, with no student names, and the icon is one of: "
    f"{_ICONS}. The line is removed "
    "before the user sees your reply, so never mention it.]"
)

_TITLE_LINE = re.compile(r"^[ \t`*]*<<<CHAT_TITLE>>>(.*)$\n?", re.MULTILINE)


def split_chat_title(text: str) -> Tuple[str, Optional[Dict[str, str]]]:
    """Take every title line out of a reply and read the last one."""
    lines = _TITLE_LINE.findall(text)
    if not lines:
        return text, None
    title, _, icon = lines[-1].strip(" \t`*").partition("|")
    title = " ".join(title.split())
    remaining = _TITLE_LINE.sub("", text).rstrip()
    if not title:
        return remaining, None
    return remaining, {"title": title[:200], "icon": icon.strip()}
