"""
Markdown → Google Chat formatter.

`markdown_to_chat` writes Chat's own syntax, described below. For a caller that
can ask Chat to render Markdown itself, `to_native_markdown` is used instead.

Google Chat supports a *subset* of Markdown that overlaps with — but doesn't
match — what LLMs produce by default. The model emits standard CommonMark and
we transform it once at the harness adapter boundary so the user sees clean
output.

What renders in Google Chat:
  *bold*           → bold (single asterisk only)
  _italic_         → italic
  ~strike~         → strikethrough
  `inline`         → monospace
  ```fenced```     → code block
  <url|label>      → hyperlink with custom label
  bare URL         → auto-linked
  • bullet         → renders as a literal bullet glyph

What does NOT render (shows as literal characters):
  **double-asterisk bold**
  # / ## headers
  - / * bullet list markers
  [label](url) link syntax
  | pipe tables |
  --- horizontal rules

This module converts a Markdown payload into the rendering subset above.
Inline `code` and ```fenced``` blocks are passed through unchanged so we
don't mangle examples the agent might be quoting.
"""

from __future__ import annotations

import json
import re
from typing import List, Optional, Tuple

# Patterns compiled once at import.
_HEADER_RE = re.compile(r"^\s*(#{1,6})\s+(.+?)\s*#*\s*$")
_BULLET_RE = re.compile(r"^(\s*)[-*+]\s+(.+)$")
_NUMBERED_RE = re.compile(r"^(\s*)(\d+)\.\s+(.+)$")
_HRULE_RE = re.compile(r"^\s*(?:-{3,}|\*{3,}|_{3,})\s*$")
_TABLE_SEP_RE = re.compile(r"^\s*\|[\s|:\-]+\|\s*$")
_TABLE_ROW_RE = re.compile(r"^\s*\|.*\|\s*$")
# Bold: **x** but not ***x*** (which is bold+italic). Non-greedy.
_BOLD_RE = re.compile(r"\*\*(?!\s)(.+?)(?<!\s)\*\*")
# Markdown link [text](url) → Chat <url|text>. Avoid matching image syntax ![..](..).
_LINK_RE = re.compile(r"(?<!!)\[([^\]]+?)\]\(([^)\s]+)\)")
# Reference-style links [text][ref] are uncommon in LLM output; ignored.

# Fenced code block delimiter (``` or ~~~), with optional language tag.
_FENCE_RE = re.compile(r"^\s*(```|~~~)")

# A "URL-only" line: optional surrounding asterisks, then either a Chat
# hyperlink <url|label> or a bare http(s) URL, then optional surrounding
# asterisks and trailing punctuation. Captured groups isolate the link content
# so we can strip the asterisks the LLM sometimes wraps around it. Used to
# defuse fragile cases like `**<url|label>**` or `**https://…token=…**`,
# which can confuse Google Chat's auto-link / bold heuristics and corrupt
# JWT signature characters in transit (incident 2026-04-27).
_URL_LINE_RE = re.compile(
    r"^\s*"
    r"\*{1,3}?"                              # leading * or **
    r"(<https?://[^>\s]+\|[^>]+>|https?://\S+?)"  # the link itself
    r"\*{1,3}?"                              # trailing * or **
    r"[.,;:!?]?"                             # optional trailing punctuation
    r"\s*$"
)


def markdown_to_chat(text: str) -> str:
    """Transform Markdown into Google Chat rendering format.

    Idempotent on already-Chat-formatted text. Returns the input unchanged if
    it contains no Markdown markers.
    """
    if not text:
        return text

    lines: List[str] = text.split("\n")
    out: List[str] = []
    in_fence = False

    for line in lines:
        # Fenced code blocks: pass through unchanged. Track open/close so we
        # don't transform Markdown inside code samples.
        if _FENCE_RE.match(line):
            in_fence = not in_fence
            out.append(line)
            continue
        if in_fence:
            out.append(line)
            continue

        # URL-only lines: emit just the link, no surrounding asterisks. This
        # is critical for the workspace consent flow — a JWT in the query
        # string can contain `_` runs that pair into Chat-italic, or sit
        # adjacent to `**` markers that confuse Chat's URL auto-detection.
        # Stripping the wrappers and emitting `<url|label>` (preferred) or
        # the bare URL on its own line gives Chat a single unambiguous token.
        url_match = _URL_LINE_RE.match(line)
        if url_match:
            out.append(url_match.group(1))
            continue

        # Horizontal rules: drop entirely (would render as literal dashes).
        if _HRULE_RE.match(line):
            continue

        # Table separator rows (| --- | --- |): drop.
        if _TABLE_SEP_RE.match(line):
            continue

        # Table data rows: strip outer pipes, leave " | " separators in place.
        # The result reads like "Col1 | Col2 | Col3" which Chat renders fine.
        if _TABLE_ROW_RE.match(line):
            stripped = line.strip().strip("|").strip()
            # Collapse runs of whitespace around inner pipes for readability.
            stripped = re.sub(r"\s*\|\s*", " | ", stripped)
            out.append(stripped)
            continue

        # Headers: # X → *X* on its own line. Drop trailing #'s if present.
        header_match = _HEADER_RE.match(line)
        if header_match:
            heading_text = header_match.group(2).strip()
            # Apply inline transforms to header text too (bold/links inside headers).
            heading_text = _apply_inline(heading_text)
            out.append(f"*{heading_text}*")
            continue

        # Unordered list bullets: -, *, + → •
        bullet_match = _BULLET_RE.match(line)
        if bullet_match:
            indent, content = bullet_match.group(1), bullet_match.group(2)
            out.append(f"{indent}• {_apply_inline(content)}")
            continue

        # Numbered lists: keep the number but apply inline transforms.
        # Chat renders "1. text" fine.
        numbered_match = _NUMBERED_RE.match(line)
        if numbered_match:
            indent, num, content = (
                numbered_match.group(1),
                numbered_match.group(2),
                numbered_match.group(3),
            )
            out.append(f"{indent}{num}. {_apply_inline(content)}")
            continue

        # Plain line — apply inline transforms.
        out.append(_apply_inline(line))

    return "\n".join(out)


# ---------------------------------------------------------------------------
# Native Markdown (`markupSyntax: MARKUP_SYNTAX_MARKDOWN`)
#
# Chat can now render Markdown itself, tables and headings included, when a
# message says so. The agent's instructions still teach Chat's older syntax, so
# a reply can mix both. This settles the mix in favour of Markdown.
# ---------------------------------------------------------------------------

# Only Chat's own syntax can express these, so the reply has to stay in it:
# `<url|label>` links (consent links above all) and `<users/123>` mentions.
_CHAT_ONLY_RE = re.compile(r"<(?:https?://[^>\s|]+\||mailto:[^>\s|]+\||users/)")
# A signed URL must reach the person byte for byte. Chat's syntax is the one
# proven to do that, so replies carrying a long bare URL stay in it too.
_LONG_URL_RE = re.compile(r"(?<!\]\()https?://\S{200,}")
# *bold* in Chat syntax would turn into italics.
_SINGLE_STAR_RE = re.compile(r"(?<![*\w\\])\*(?![\s*])([^*\n]+?)(?<![\s\\])\*(?![*\w])")
_GLYPH_BULLET_RE = re.compile(r"^(\s*)•\s+")
_DEEP_HEADER_RE = re.compile(r"^\s*#{4,6}(?=\s)")
# "~5 to ~10" would strike out everything between the two tildes.
_APPROX_RE = re.compile(r"(?<![~\\])~(?=\d)")


def to_native_markdown(text: str) -> Optional[str]:
    """Return `text` as Markdown for Chat to render, or None to use Chat syntax."""
    # Odd pieces are rich-output envelopes: JSON for cards, never prose.
    pieces = re.split(
        f"({re.escape(RICH_ENVELOPE_OPEN)}.*?{re.escape(RICH_ENVELOPE_CLOSE)})",
        text,
        flags=re.DOTALL,
    )
    prose = "\n".join(pieces[::2])
    if _CHAT_ONLY_RE.search(prose) or _LONG_URL_RE.search(prose):
        return None
    pieces[::2] = [_prose_to_native(piece) for piece in pieces[::2]]
    return "".join(pieces)


def _prose_to_native(text: str) -> str:
    out: List[str] = []
    in_fence = False
    for line in text.split("\n"):
        if _FENCE_RE.match(line):
            in_fence = not in_fence
        elif not in_fence:
            if _HRULE_RE.match(line):
                # Same as the Chat path. Left in, `---` under a line of text
                # would also turn that line into a heading.
                continue
            line = _GLYPH_BULLET_RE.sub(r"\1- ", line)
            line = _DEEP_HEADER_RE.sub("###", line)
            # Odd pieces are inline code, which is left alone.
            pieces = re.split(r"(`[^`\n]+?`)", line)
            pieces[::2] = [
                _APPROX_RE.sub(r"\\~", _SINGLE_STAR_RE.sub(r"**\1**", piece))
                for piece in pieces[::2]
            ]
            line = "".join(pieces)
        out.append(line)
    return "\n".join(out)


def _apply_inline(text: str) -> str:
    """Apply inline-only transforms: bold, links. Inline code is preserved."""
    # Protect inline `code` spans so we don't transform their contents.
    code_spans: List[str] = []

    def stash_code(match: re.Match) -> str:
        code_spans.append(match.group(0))
        return f"\x00{len(code_spans) - 1}\x00"

    # Single-backtick inline code, non-greedy.
    text = re.sub(r"`[^`\n]+?`", stash_code, text)

    # **bold** → *bold*
    text = _BOLD_RE.sub(r"*\1*", text)

    # [text](url) → <url|text>
    text = _LINK_RE.sub(lambda m: f"<{m.group(2)}|{m.group(1)}>", text)

    # Restore stashed code spans.
    def restore(match: re.Match) -> str:
        idx = int(match.group(1))
        return code_spans[idx]

    text = re.sub(r"\x00(\d+)\x00", restore, text)
    return text


# ---------------------------------------------------------------------------
# Rich-output envelope (PSD_AGENT_RICH_V1)
#
# Skills like chat-card / chat-chart emit a structured payload that the Router
# Lambda lifts into the Chat `messages.create` request alongside (or in place
# of) the plain `text` field. The envelope sits inside the agent's final
# response, wrapped by deterministic sentinels so it's robust to the model
# accidentally regenerating prose around it. Last envelope wins if the model
# emits more than one (defensive — should not happen with a single skill
# call, but cheap to handle).
# ---------------------------------------------------------------------------

RICH_ENVELOPE_OPEN = "<<<PSD_AGENT_RICH_V1>>>"
RICH_ENVELOPE_CLOSE = "<<<END_PSD_AGENT_RICH_V1>>>"


def extract_rich_envelope(text: str) -> Tuple[Optional[dict], str]:
    """Pull a rich-output envelope out of an agent reply.

    Returns (envelope_or_None, remaining_text). When no envelope is present
    or the JSON inside the sentinels is malformed, the envelope slot is None
    and the original text is returned unchanged. On malformed JSON we leave
    the sentinels in the returned text so the upstream caller can log it —
    silently dropping a broken envelope would mask agent bugs.

    If the agent emits multiple envelopes, the LAST one wins (latest model
    intent) and all sentinel blocks are stripped from the returned text.
    """
    if not text or RICH_ENVELOPE_OPEN not in text:
        return None, text

    remaining = text
    last_envelope: Optional[dict] = None
    malformed = False

    while True:
        open_idx = remaining.find(RICH_ENVELOPE_OPEN)
        if open_idx == -1:
            break
        close_idx = remaining.find(RICH_ENVELOPE_CLOSE, open_idx + len(RICH_ENVELOPE_OPEN))
        if close_idx == -1:
            # Missing close marker — bail without further mutation so the
            # caller sees the dangling open token and can log it.
            malformed = True
            break

        payload_start = open_idx + len(RICH_ENVELOPE_OPEN)
        payload = remaining[payload_start:close_idx].strip()
        try:
            parsed = json.loads(payload)
            if isinstance(parsed, dict):
                last_envelope = parsed
            else:
                malformed = True
        except (json.JSONDecodeError, ValueError):
            malformed = True

        # Strip this envelope block (including sentinels) from the working
        # text. Drop a single neighbouring newline on each side so we don't
        # leave a blank gap where the block was.
        before = remaining[:open_idx].rstrip("\n")
        after = remaining[close_idx + len(RICH_ENVELOPE_CLOSE):].lstrip("\n")
        joiner = "\n" if before and after else ""
        remaining = before + joiner + after

    if malformed and last_envelope is None:
        # Couldn't parse anything — return original text untouched so the
        # caller can log + fall back to plain-text send.
        return None, text

    return last_envelope, remaining.strip()
