"""Files the agent attaches to its reply in Google Chat.

The router asks with `chat_files: true`, in a person's own direct message only.
The agent names a file in `work/` on a marker line. The line is taken out of the
reply and the path returned as `metadata.chat_files`. The router reads the file
from the workspace checkpoint, which is saved before the turn's result is sent,
and attaches it (infra/lambdas/agent-router/chat-files.ts).
"""

from __future__ import annotations

import re
from typing import List, Tuple

MAX_FILES = 5

FILES_REQUEST = (
    "[files: after you deliver a file with psd-publish-file as usual, you can "
    "also attach it to this chat so the user sees it right here. End your final "
    "reply with one extra line for each file, in exactly this form: "
    "<<<CHAT_FILE>>> work/name.pdf — a file you saved in your workspace's work "
    f"folder this turn, under 50 MB, at most {MAX_FILES} files. The lines are "
    "removed before the user sees your reply, so never mention them.]"
)

_FILE_LINE = re.compile(r"^[ \t`*]*<<<CHAT_FILE>>>(.*)$\n?", re.MULTILINE)
_WORKSPACE = "/home/node/.openclaw/"


def split_chat_files(text: str) -> Tuple[str, List[str]]:
    """Take every file line out of a reply and return the paths in `work/`."""
    lines = _FILE_LINE.findall(text)
    if not lines:
        return text, []
    paths: List[str] = []
    for line in lines:
        path = line.strip(" \t`*").removeprefix(_WORKSPACE)
        inside = path.startswith("work/") and ".." not in path.split("/")
        if inside and path not in paths:
            paths.append(path)
    return _FILE_LINE.sub("", text).rstrip(), paths[:MAX_FILES]
