"""Footnotes for what the agent looked up, shown by Chat as sources.

The router asks for them with `sources: true`. The agent writes ordinary Markdown
footnotes, and the router turns them into Chat's citations (see
infra/lambdas/agent-router/sources.ts). Chat takes those only in a Markdown
message, so a reply in Chat's own syntax gets a plain list instead.
"""

from __future__ import annotations

import re
from typing import Dict, List

SOURCES_REQUEST = (
    "[sources: when your final reply states facts from web pages, documents or "
    "records you opened this turn, put a footnote mark such as [^1] right after "
    "each such fact, and define it on its own line at the very end, in exactly "
    'this form: [^1]: [Title](https://address) "short exact quote". Use only '
    "sources you really opened that have an https address, at most 10, and do "
    "not add any other list of sources. Leave footnotes out when there are "
    "none.]"
)

_FENCE = re.compile(r"^\s*(?:```|~~~)")
_DEFINITION = re.compile(
    r"^\s*\[\^([\w-]{1,30})\]:\s*(\[[^\]\n]+\]\(https://\S+\))"
)
_REFERENCE = re.compile(r"\[\^([\w-]{1,30})\]")


def list_sources(text: str) -> str:
    """Replace footnotes with `[1]` marks and a plain list of links."""
    body: List[str] = []
    links: Dict[str, str] = {}
    in_fence = False
    for line in text.split("\n"):
        fence = bool(_FENCE.match(line))
        in_fence ^= fence
        match = None if in_fence or fence else _DEFINITION.match(line)
        if match:
            links[match.group(1)] = match.group(2)
        else:
            body.append(line)
    if not links:
        return text
    # Numbered in reading order, like the router's Markdown version.
    numbers: Dict[str, int] = {}

    def mark(match: re.Match) -> str:
        name = match.group(1)
        if name not in links:
            return match.group(0)
        return f"[{numbers.setdefault(name, len(numbers) + 1)}]"

    in_fence = False
    for index, line in enumerate(body):
        if _FENCE.match(line):
            in_fence = not in_fence
        elif not in_fence:
            pieces = re.split(r"(`[^`\n]+`)", line)
            pieces[::2] = [_REFERENCE.sub(mark, piece) for piece in pieces[::2]]
            body[index] = "".join(pieces)
    for name in links:
        numbers.setdefault(name, len(numbers) + 1)
    listed = "\n".join(f"{numbers[name]}. {links[name]}" for name in numbers)
    return "\n".join(body).rstrip() + f"\n\nSources:\n{listed}"
