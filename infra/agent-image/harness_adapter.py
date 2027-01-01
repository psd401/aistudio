"""
Harness Adapter Interface — Abstraction layer for agent harnesses.

The adapter pattern allows swapping OpenClaw for Hermes (or any other harness)
without changing the AgentCore wrapper. Each adapter implements the same interface.
"""

import abc
import collections
import contextlib
import dataclasses
import json
import logging
import os
import pathlib
import re
import secrets
import signal
import sqlite3
import subprocess
import sys
import threading
import time
import unicodedata
import uuid
from datetime import datetime, timezone
from typing import (
    Any, Callable, Dict, Iterable, List, Optional, Tuple, Union,
)

from agent_failures import emit_agent_metric, record_failure
from chat_format import markdown_to_chat, to_native_markdown
from chat_cards import insert_saved_cards
from chat_files import split_chat_files
from chat_sources import list_sources
from chat_title import split_chat_title
from turn_control import LOOKUP_TOOLS, TurnControl, step_name

logger = logging.getLogger("harness_adapter")

PROCESS_GROUP_QUIESCE_SECONDS = 2.0
PROCESS_GROUP_POLL_SECONDS = 0.05


def _process_group_has_live_members(group_id: int) -> bool:
    """Return whether Linux reports a non-zombie member of one process group."""
    try:
        entries = os.scandir("/proc")
    except OSError:
        # Non-Linux fallback. Production AgentCore runtimes always provide
        # /proc; killpg(0) is conservative where zombie state is unavailable.
        try:
            os.killpg(group_id, 0)
            return True
        except ProcessLookupError:
            return False
    with entries:
        for entry in entries:
            if not entry.name.isdigit():
                continue
            try:
                with open(
                    f"/proc/{entry.name}/stat",
                    encoding="utf-8",
                ) as process_stat:
                    value = process_stat.read(4096)
            except (FileNotFoundError, PermissionError, ProcessLookupError):
                continue
            closing_parenthesis = value.rfind(")")
            if closing_parenthesis < 0:
                continue
            fields = value[closing_parenthesis + 2:].split()
            if len(fields) < 3:
                continue
            state = fields[0]
            try:
                process_group = int(fields[2])
            except ValueError:
                continue
            if process_group == group_id and state != "Z":
                return True
    return False


def _wait_for_process_group_quiescence(
    group_id: int,
    timeout_seconds: float = PROCESS_GROUP_QUIESCE_SECONDS,
) -> None:
    """Prove no process can still mutate the workspace after group SIGKILL."""
    deadline = time.monotonic() + timeout_seconds
    while _process_group_has_live_members(group_id):
        if time.monotonic() >= deadline:
            raise RuntimeError(
                "OpenClaw process group did not become quiescent"
            )
        time.sleep(PROCESS_GROUP_POLL_SECONDS)


# Session/agent ids from the gateway event stream are interpolated into a
# transcript path, so they must be filename-safe before they touch the FS.
_SAFE_PATH_ID = re.compile(r"^[A-Za-z0-9._-]{1,128}$")
TERMINAL_USAGE_STOP_REASONS = frozenset({"stop", "end_turn"})

# OpenClaw's "say nothing" token. A model that ends a turn with exactly this
# text is choosing silence: OpenClaw strips it at delivery, so the gateway's
# final event carries no text. The transcript keeps the model's raw text, which
# is the only place an intentional NO_REPLY can be told apart from a turn that
# genuinely produced nothing.
SILENT_REPLY_TOKEN = "NO_REPLY"
_SILENT_REPLY_RE = re.compile(
    rf"^\s*{SILENT_REPLY_TOKEN}(?:\s+{SILENT_REPLY_TOKEN})*\s*$", re.IGNORECASE,
)


def _strip_edge_punctuation(text: str) -> str:
    """Drop leading/trailing Unicode punctuation, like OpenClaw's
    `stripEdgePunctuation` (`/^\\p{P}+|\\p{P}+$/gu`)."""
    start, end = 0, len(text)
    while start < end and unicodedata.category(text[start]).startswith("P"):
        start += 1
    while end > start and unicodedata.category(text[end - 1]).startswith("P"):
        end -= 1
    return text[start:end]


def is_silent_reply_text(text: object) -> bool:
    """True when `text` is only the silent token — a mirror of OpenClaw's
    `isSilentReplyText` (pinned host 2026.7.2-beta.5, tokens-*.js): the token,
    optionally repeated, optionally wrapped in whitespace or edge punctuation,
    case-insensitive. Anything else, including the token inside a sentence, is
    a real reply."""
    if not isinstance(text, str) or not text:
        return False
    return bool(
        _SILENT_REPLY_RE.match(text)
        or _SILENT_REPLY_RE.match(_strip_edge_punctuation(text.strip()))
    )


class TranscriptTableMissing(Exception):
    """The transcript database exists but predates the `transcript_events` table.

    Distinguished from a locked/busy database because the remedies are opposite:
    a lock clears on retry, a missing table never will. This one means the host
    is older than 2026.7.2-beta.5, so the per-session JSONL transcripts are still
    the real source and the reader must fall back to them rather than settle
    through six retries and report zeros — the exact silent-zero failure this
    module exists to prevent.
    """


def _is_safe_path_component(value: str) -> bool:
    """True when `value` is safe to interpolate as a single path segment.

    The charset check alone is not enough. `.` is a legal id character, so
    ".." passes the regex while still walking a directory upward once joined —
    the one traversal a `/`-free component can still perform. Excluding the
    dot-only names closes that without banning dots from ids generally.
    """
    return bool(_SAFE_PATH_ID.match(value or "")) and value not in {".", ".."}


# OpenClaw's own system prompt teaches the model to attach a file by ending its
# reply with a `MEDIA:<path>` line. OpenClaw strips that line from the reply
# text and hands the file to its native channel delivery, which this deployment
# never uses: the reply reaches Google Chat through the router, which only
# carries text. So the file was silently dropped while the reply still said
# "here's the CSV" (dev smoke test 2026-10-26; the same report from prod on
# 2026-10-21, "user cannot see MEDIA attachment"). The harness now delivers
# those files itself — see OpenClawAdapter._deliver_media_directives.
_MEDIA_DIRECTIVE_LINE = re.compile(r"^\s*MEDIA:\s*(\S.*?)\s*$", re.IGNORECASE)
MEDIA_DIRECTIVE_MAX_FILES = 5


def extract_media_directive_targets(texts: Iterable[str]) -> List[str]:
    """`MEDIA:` targets in assistant text, in order, de-duplicated.

    A target is a local path or an http(s) URL. Wrapping quotes, backticks and
    angle brackets and a `file://` scheme are removed; lines inside a fenced
    code block are ignored, so an example the model quotes is not delivered.
    """
    targets: List[str] = []
    seen = set()
    for text in texts:
        if not isinstance(text, str) or "media:" not in text.lower():
            continue
        in_fence = False
        for line in text.splitlines():
            if line.lstrip().startswith("```"):
                in_fence = not in_fence
                continue
            if in_fence:
                continue
            match = _MEDIA_DIRECTIVE_LINE.match(line)
            if not match:
                continue
            target = match.group(1).strip().strip("`'\"<>").strip()
            if target.lower().startswith("file://"):
                target = target[len("file://"):]
            if target and target not in seen:
                seen.add(target)
                targets.append(target)
    return targets


def _catalog_tool_names(catalog: object) -> List[str]:
    """Return explicit catalog-entry names without traversing their schemas."""

    names: List[str] = []
    seen: set[str] = set()

    entries: List[object] = []
    if isinstance(catalog, (list, tuple)):
        entries.extend(catalog)
    elif isinstance(catalog, dict):
        if isinstance(catalog.get("name"), str):
            entries.append(catalog)
        else:
            for group in catalog.values():
                if isinstance(group, (list, tuple)):
                    entries.extend(group)
                elif isinstance(group, dict):
                    group_tools = group.get("tools")
                    if isinstance(group_tools, (list, tuple)):
                        entries.extend(group_tools)
                    elif isinstance(group.get("name"), str):
                        entries.append(group)

    for entry in entries:
        if not isinstance(entry, dict):
            continue
        name = entry.get("name")
        if isinstance(name, str) and name and name not in seen:
            seen.add(name)
            names.append(name)
    return names


@dataclasses.dataclass
class TurnResult:
    """Structured result of a single agent turn.

    Replaces the old `process() -> str` contract so the wrapper can pass
    real model / token / latency / tool metadata down to the router
    Lambda, which writes:
      - agent_messages (model, input_tokens, output_tokens, latency_ms)
      - agent_message_content (per-turn role/content rows)
      - agent_tool_invocations (per-turn tool calls with args + result)

    `text` is the user-visible reply (already passed through
    chat_format markdown→Chat-subset). Empty zero/None values are
    acceptable when the harness doesn't surface the data — the writer
    coalesces gracefully.
    """

    text: str
    model: Optional[str] = None
    tokens_in: int = 0
    tokens_out: int = 0
    # Bedrock prompt-caching split (issue #1089). Sourced from the OpenClaw
    # session transcript alongside tokens_in/tokens_out — see
    # OpenClawAdapter._read_turn_usage. Zero when the model doesn't cache or
    # the transcript read failed; usage_capture_complete distinguishes those
    # cases so downstream cost logic never prices a failed capture.
    cache_read: int = 0
    cache_write: int = 0
    usage_capture_complete: bool = False
    latency_ms: int = 0
    messages: List[Dict[str, Any]] = dataclasses.field(default_factory=list)
    tool_calls: List[Dict[str, Any]] = dataclasses.field(default_factory=list)
    # Tools that STARTED and never reported a terminal result — i.e. what was
    # still in `tool_starts` when the turn ended. A started-but-unfinished call
    # never lands in `tool_calls`, so without this an interrupted side effect
    # (the request reached the broker and created the Doc, its result event
    # simply never arrived) looks identical to a turn that ran nothing. It is
    # the most dangerous case, not the safest: `_should_retry_upstream` treats
    # a nonzero value as replay-UNSAFE, and `_frame_failed_partial` already
    # tells the user the same thing in prose.
    tools_in_flight: int = 0
    # Set True when this turn is an error/degraded return (session conflict,
    # deadline, empty response, WS failure) rather than a real answer. The
    # wrapper forwards this to the router (metadata.failed) so a 0-token error
    # turn is no longer logged as a clean "Message processed" success.
    failed: bool = False
    error_class: Optional[str] = None
    # Iteration telemetry (issue #1161): True when the empty-turn nudge fired
    # at least once this turn (the turn did tool work but produced no user-
    # visible text, so the harness sent one follow-up asking for the summary).
    # The wrapper forwards this as metadata.nudged -> agent_messages.nudged so
    # the dashboard can trend nudge-fire rate. A recovered-after-nudge turn
    # writes no agent_failures row, so this flag is its only persisted signal.
    nudged: bool = False
    # True when the model deliberately ended the turn with OpenClaw's silent
    # token (NO_REPLY) and the caller allowed silence (scheduled runs only).
    # `text` is empty and this is NOT a failure: the wrapper forwards it as
    # metadata.silent and agent-cron skips the Chat post.
    silent: bool = False
    # True when the person pressed Stop and the run ended because of it. NOT a
    # failure: no agent_failures row, no nudge and no retry.
    stopped: bool = False
    # True when `text` is Markdown for Google Chat to render itself. The sender
    # must then post it with markupSyntax MARKUP_SYNTAX_MARKDOWN.
    markdown: bool = False
    # {"title", "icon"} the agent gave a chat this turn started, else None.
    session_title: Optional[Dict[str, str]] = None
    # Workspace paths in work/ the agent wants attached to its reply.
    chat_files: List[str] = dataclasses.field(default_factory=list)
    # A failure this ATTEMPT hit that has not been written to agent_failures
    # yet, because `process()` may still recover the turn by retrying it (see
    # `_should_retry_upstream`). `process()` is the only reader: it flushes the
    # row via `_flush_deferred_failure` when the turn ends failed, and drops it
    # when the retry succeeds — the same policy `nudged` already documents,
    # that a recovered turn writes no agent_failures row.
    #
    # Deferring is why this exists at all. Recording at the attempt meant every
    # recovered turn still left a severity=error row and still ticked the
    # AgentFailuresHarness metric behind the failure alarm: in the week of
    # 2026-08-21, 8 of 10 OpenClawChatError rows in prod had ALREADY been
    # recovered by the retry below (7 clean, 1 via job promotion), so the
    # Failures tab read as 10 broken turns when 2 were.
    deferred_failure: Optional[Dict[str, Any]] = None


def _shape_of(value: object) -> str:
    """Field names and types of a payload — never its values.

    Schema discovery needs to know which fields a frame carries. The values
    can be spreadsheet cells, document text or tool arguments, so they must
    not reach the logs to establish a key list.
    """
    if isinstance(value, dict):
        return json.dumps(
            {key: type(item).__name__ for key, item in sorted(value.items())}
        )[:600]
    if isinstance(value, list):
        return f"list[{len(value)}]"
    return type(value).__name__ if value is not None else "none"


def _detail_of(payload: object) -> object:
    """The detail sub-object of a frame, from whichever key holds it.

    `event:agent` frames keep their detail under `data`; `event:task` frames
    keep it under `task`. Presence decides, not truthiness: an empty `data`
    dict is still a `data`-shaped frame, and falling through to `task` there
    would mislabel the very shapes this diagnostic exists to discover.
    """
    if not isinstance(payload, dict):
        return None
    detail = payload.get("data")
    if detail is not None:
        return detail
    return payload.get("task")


# The only values echoed in event diagnostics: the ones this adapter branches
# on. Any other value could be free text such as a name, so it is logged as
# "other". A field without a known vocabulary (`action` on `event:task` frames)
# is not listed; `_shape_of` still records its name and type.
_KNOWN_MARKS = {
    "stream": frozenset(
        {
            "assistant",
            "command_output",
            "item",
            "lifecycle",
            "thinking",
            "tool_call",
            "tool_result",
        }
    ),
    "phase": frozenset({"start", "update", "end", "error", "finishing"}),
    "kind": frozenset(
        {"tool", "command", "command_output", "patch", "search", "api"}
    ),
    "status": frozenset(
        {"started", "accepted", "final", "done", "ok", "error", "failed"}
    ),
    "state": frozenset({"delta", "final", "error", "aborted"}),
}


def _known_mark(field: str, value: str) -> str:
    return value if value in _KNOWN_MARKS[field] else "other"


def _structural_marks(payload: object) -> str:
    """Echo known discriminator values; anything else becomes "other"."""
    if not isinstance(payload, dict):
        return "{}"
    marks: dict = {}
    # `task` is where an event:task frame keeps its detail, exactly as `data`
    # is for an event:agent frame; both are scanned so neither shape hides its
    # discriminators.
    for source in (payload, payload.get("data"), payload.get("task")):
        if not isinstance(source, dict):
            continue
        for field in _KNOWN_MARKS:
            candidate = source.get(field)
            if isinstance(candidate, str):
                marks.setdefault(field, _known_mark(field, candidate))
    return json.dumps(marks)[:300]


def _format_for_chat(text: str) -> str:
    """Final transform applied to every outbound message before it leaves
    the adapter. Converts model-emitted Markdown into Google Chat's
    rendering subset so the user sees clean output instead of literal
    `**bold**` / `## headers` / `[label](url)` syntax.

    Wrapped to swallow transformer errors — a malformed input must not
    block the reply. If the transform raises, return the original text
    so the user gets *something*.
    """
    if not text:
        return text
    try:
        return markdown_to_chat(text)
    except Exception as exc:  # noqa: BLE001
        logger.warning("chat_format transform failed: %s", str(exc)[:200])
        return text


CONTEXT_OVERFLOW_ERROR_CLASS = "ContextOverflow"
INCOMPLETE_TOOL_TURN_ERROR_CLASS = "OpenClawIncompleteToolTurn"

# Upstream-failure retry (2026-08-06 Bedrock 5xx incident). One retry only:
# the point is to absorb a transient fault, not to hammer a provider that is
# already unwell. The latency bound keeps the retry to turns that failed at
# the model call — the incident's turns died in ~6s — rather than something
# that collapsed late in real work.
UPSTREAM_RETRY_DELAY_S = 2.0
UPSTREAM_RETRY_MAX_LATENCY_MS = 30_000
# The retry runs inside the ORIGINAL turn's budget, not on a fresh one: the
# 550s interactive deadline exists to reserve the rest of the Router Lambda's
# 15-minute ceiling for workspace flushing and delivery, and a second full
# deadline would blow straight through it. The second attempt therefore gets
# only what is left after the first attempt and the backoff. Below this floor
# there is not enough turn left to be worth the attempt — and it is also
# `_resolve_deadline_s`'s own lower clamp, so a smaller remainder would be
# silently rounded back UP into an overshoot.
UPSTREAM_RETRY_MIN_REMAINING_S = 60

# Above this, a payload deadline can only be the async-job runner's explicit
# override — interactive turns are clamped to 550 and send no override at all.
# Mirrors agentcore_wrapper.LONG_JOB_DEADLINE_THRESHOLD_SECONDS; the two must
# agree, because that module uses the same number to pick the long drain.
LONG_JOB_DEADLINE_THRESHOLD_S = 600

# One entry per session that asked a question and has not been answered yet.
# This is a singleton adapter shared by every user in the container, so the
# map is per-session; the cap keeps a session that never answers from pinning
# an entry for the container's lifetime. Far above any real concurrent-asker
# count — it is a leak stop, not a throttle.
MAX_PENDING_QUESTIONS = 256

# Frames buffered while waiting for the question.resolve ack, in case the
# resumed run streams ahead of it. Bounded because the wait is only ~10s and
# anything beyond this is a gateway misbehaving, not a run to reassemble.
MAX_RESOLVE_BUFFERED_FRAMES = 200

# Past that cap, chat-channel frames are STILL kept — they carry the run's
# terminal state, and losing it stalls the turn to its full deadline. They are
# a handful of state transitions, not a stream, so this second allowance is
# small on purpose.
MAX_RESOLVE_TERMINAL_FRAMES = 16

# How long to wait for the question.resolve ack before giving up and falling
# back to a normal chat.send. Small on purpose: this sits in front of the
# user's turn, and every path out of it is safe.
RESOLVE_ACK_WAIT_S = 10

# How often a stoppable turn looks for a Stop while the gateway is quiet.
STOP_POLL_S = 1

# How long to wait for the gateway to confirm an abort before ending the turn.
STOP_GRACE_S = 10


# --- question answering -------------------------------------------------
#
# Ported from the pinned OpenClaw bundle (2026.7.2-beta.5,
# app/dist/openclaw-tools-Be4wAI1K.js: buildAgentHarnessUserInputAnswers,
# normalizeAgentHarnessUserInputAnswer, parseKeyedAnswers). Deliberately a
# port and not an interpretation — this decides what the model reads back as
# the user's answer, and inventing a third dialect here means the agent's own
# ask_user tool is answered in a language it does not speak.
#
# Wire shape, from the gateway protocol schemas in the same image
# (packages/gateway-protocol/src/schema/questions.ts):
#
#   question.requested payload = QuestionRecordSchema
#     { id, questions: [QuestionSchema], runId?, sessionKey?, status,
#       createdAtMs, expiresAtMs, ... }
#   QuestionSchema = { questionId, header, question, options: [{label,
#                      description?}], multiSelect?, isOther?, isSecret? }
#   question.resolve = { id, answers: { answers: { <questionId>: [str] } } }
#
# NOTE the per-question key is `questionId`, NOT `id`, and QuestionSchema is a
# closedObject so `id` is not merely absent, it is rejected.

# Upstream's regex, character class included: `-` is a valid separator, so it
# is also excluded from the key. A hyphenated header ("Multi-Select: yes")
# therefore parses as key "multi" and falls through to positional matching.
# That is upstream's behaviour and this is a port — diverging here would mean
# our keyed form accepts headers the gateway's own plain-text path does not.
_KEYED_ANSWER_RE = re.compile(r"^\s*([^:=-]+?)\s*[:=-]\s*(.+?)\s*$")
_DIGITS_RE = re.compile(r"\d+")


def _parse_keyed_answers(text: str) -> dict:
    """`header: value` lines -> {key: value}, keys lowercased."""
    answers: dict = {}
    for line in re.split(r"\r?\n", text or ""):
        match = _KEYED_ANSWER_RE.match(line)
        if not match:
            continue
        key = (match.group(1) or "").strip().lower()
        value = (match.group(2) or "").strip()
        if key and value:
            answers[key] = value
    return answers


def _normalize_question_answer(answer: str, question: dict):
    """One reply -> the option label it names, or the raw text, or None.

    None means "no answer" and the tool renders it to the model literally as
    `(no answer)`. That is only reachable for a fixed-choice question, and
    ask_user hardcodes isOther=true on every question it builds, so in
    practice free text always survives. Kept anyway: the gateway accepts
    questions from sources other than ask_user.
    """
    trimmed = (answer or "").strip()
    options = [o for o in (question.get("options") or []) if isinstance(o, dict)]

    if _DIGITS_RE.fullmatch(trimmed):
        index = int(trimmed) - 1
        if 0 <= index < len(options):
            # Matches upstream: an in-range index wins outright and does not
            # fall through to the label comparison below.
            label = options[index].get("label")
            return label if isinstance(label, str) and label else None

    for option in options:
        label = option.get("label")
        if isinstance(label, str) and label.lower() == trimmed.lower():
            return label

    if options and not question.get("isOther"):
        return None
    return trimmed or None


def _build_question_answers(questions: list, text: str) -> dict:
    """{questionId: [answer]} for the whole ask, upstream's mapping.

    One question: the reply IS the answer. Several: match by question id,
    header, question text or 1-based position (`header: value` lines), then
    fall back to the Nth line. Broadcasting the same text to every question —
    what this adapter did before — is not one of the options; it answers
    "which grades?" and "which year?" identically.
    """
    answers: dict = {}
    if len(questions) == 1:
        question = questions[0]
        if not question.get("questionId"):
            return answers
        normalized = _normalize_question_answer(text, question)
        answers[question["questionId"]] = [normalized] if normalized else []
        return answers

    keyed = _parse_keyed_answers(text)
    lines = [line.strip() for line in re.split(r"\r?\n", text or "")]
    for index, question in enumerate(questions):
        # `index` still advances for a slot we cannot answer — that is the
        # whole point of holding it.
        if not question.get("questionId"):
            continue
        answer = (
            keyed.get(str(question.get("questionId") or "").lower())
            or keyed.get(str(question.get("header") or "").lower())
            or keyed.get(str(question.get("question") or "").lower())
            or keyed.get(str(index + 1))
            or (lines[index] if index < len(lines) else "")
        )
        normalized = (
            _normalize_question_answer(answer, question) if answer else None
        )
        answers[question["questionId"]] = [normalized] if normalized else []
    return answers


def _frames_from_run(frames, run_id) -> bool:
    """True when any buffered frame belongs to `run_id`.

    Used as proof that a run has resumed. This socket carries every run in the
    container, so "some frames arrived" proves nothing on its own — the run id
    is what makes it evidence rather than a guess.

    An unknown run id is never evidence. Without this, a None run_id matches
    any payload that also lacks one — two unknowns comparing equal into "it
    resumed", which is the answer that skips the fallback and strands the
    user's message. The only caller guards against it today; the guard is 100
    lines away and this function decides whether a turn re-runs, so it defends
    itself.
    """
    if not run_id:
        return False
    for raw in frames:
        try:
            payload = (json.loads(raw) or {}).get("payload") or {}
        except (json.JSONDecodeError, ValueError, AttributeError):
            continue
        if payload.get("runId") == run_id:
            return True
    return False


def _is_reply_session_conflict(error) -> bool:
    """Does this chat.send error mean a stale reply session is in the way?

    The wedge the pre-send abort was written for (2026-07-01): a prior turn's
    server-side reply session survives its ws.close() and rejects the next
    chat.send. It announces itself, which is why guessing at it every turn was
    never necessary.
    """
    # Underscores normalised so a code like SESSION_INITIALIZATION_FAILED
    # matches the same rule as the prose message. The exact wire text is not
    # pinned by anything we control, so match liberally — the cost of a false
    # positive is one wasted abort+resend on a turn that was already failing.
    text = json.dumps(error).lower().replace("_", " ") if error else ""
    return "reply session" in text or "session initialization" in text


def _abort_and_resend(ws, session_id, message, model_override) -> str:
    """Clear the stale reply session, then re-send. Returns the new chat id."""
    ws.send(json.dumps({
        "type": "req", "id": str(uuid.uuid4()), "method": "chat.abort",
        "params": {"sessionKey": session_id or "default"},
    }))
    chat_id = str(uuid.uuid4())
    params = {
        "sessionKey": session_id or "default",
        "message": message,
        "idempotencyKey": chat_id,
    }
    if model_override:
        params["model"] = model_override
    ws.send(json.dumps({
        "type": "req", "id": chat_id, "method": "chat.send", "params": params,
    }))
    return chat_id


def _classify_chat_error(error_message: str) -> str:
    """Name the chat-error class from OpenClaw's message.

    Every chat-channel error arrives as the same generic OpenClawChatError, with
    the only distinguishing detail buried in free text. That conflates two very
    different situations:

      • Context overflow — the transcript outgrew the model's window. The work
        itself is fine; the SESSION is the problem, and continuing it is
        guaranteed to fail again. Recoverable, but only by starting fresh.
      • Incomplete post-tool turn — OpenClaw exhausted or declined its own
        tools-disabled finalization after possible effects. Retrying the
        original request is unsafe, but the distinct class and structured
        context make the exact failed pipeline boundary observable.
      • Everything else — a genuine fault. Retrying is not obviously safe.

    Downstream (agent-cron promotion, agent_failures, alarms) has to tell these
    apart, and the classification belongs HERE, where the message is produced,
    rather than as a regex duplicated into TypeScript. On 2026-07-27 the prod
    Morning Dispatch hit overflow twice, burned ~7 minutes retrying, and its
    failure was indistinguishable from a crash.

    Matches on the stable part of OpenClaw's wording ("context overflow" /
    "prompt too large"); an unrecognized message keeps the generic class, so a
    wording change degrades to today's behaviour rather than misclassifying.
    """
    lowered = (error_message or "").lower()
    if "context overflow" in lowered or "prompt too large" in lowered:
        return CONTEXT_OVERFLOW_ERROR_CLASS
    if (
        (
            "couldn't generate a response" in lowered
            or "could not generate a response" in lowered
        )
        and "some tool actions may have already been executed" in lowered
    ):
        return INCOMPLETE_TOOL_TURN_ERROR_CLASS
    return "OpenClawChatError"


def _frame_failed_partial(
    partial: str,
    completed_tools: Optional[List[Dict[str, Any]]] = None,
    in_flight_tools: Optional[Dict[str, Any]] = None,
) -> str:
    """Wrap a failed/degraded turn so it is never presented as a clean answer.

    When a turn dies mid-task the model has usually emitted some scratchpad
    narration ("Now let's read the file...") before it stopped. Posting that
    verbatim reads to the user as a finished reply, hiding the failure and any
    side effects that already ran (issue #1138 F4). Prefix an explicit error
    frame; keep the partial so the user still sees what completed. When there
    is no partial, return a standalone error.

    `partial` must already be chat-formatted (the frame text is plain).

    `completed_tools` names the tool calls that finished before the turn died.
    "Some steps may have already run" is unactionable on its own — a principal
    told that has no way to know whether a doc was created, an event booked, or
    nothing at all happened. We KNOW which tools completed, so say so.
    """
    partial = (partial or "").strip()
    ran = _describe_completed_tools(completed_tools, in_flight_tools)
    if partial:
        return (
            "⚠️ I couldn't finish that — I hit a problem partway "
            f"through.{ran} Here's how far I got:\n\n" + partial
        )
    return (
        "⚠️ I couldn't complete that — I hit a problem partway "
        f"through.{ran}"
    )


def _describe_completed_tools(
    tool_calls: Optional[List[Dict[str, Any]]],
    in_flight: Optional[Dict[str, Any]] = None,
) -> str:
    """Render the finished tool calls as a short clause, or '' when none ran.

    Deduplicated and capped: a turn that looped over 40 files should not paste
    40 identical names into a Chat message. When nothing completed we say so
    outright, because "nothing ran" is the single most useful thing a user can
    be told here — it means retrying is safe.
    """
    if not isinstance(tool_calls, list):
        return " Some steps may have already run, so please check before retrying."
    names = []
    # A record we cannot read is NOT evidence that nothing ran. Two ingestion
    # paths feed tool_calls and only the newer one normalizes `status`, so the
    # legacy tool_result stream can carry a terminal status we do not recognise
    # ("completed", "ok", …) or a missing name. Counting those as "nothing
    # happened" would tell the user a retry is safe when a Doc had already been
    # created — precisely the failure this function exists to prevent. So an
    # unreadable terminal record suppresses the safe-to-retry claim.
    unnamed_terminal = False
    # A tool that STARTED and never reported back is the most dangerous case,
    # not the safest: the request may have reached the broker and created the
    # Doc before the turn died, and its result event simply never arrived.
    # Started calls live in `tool_starts` and are removed from it when they
    # complete, so anything still there is genuinely in flight — and it never
    # appears in `tool_calls` at all, which is how an interrupted side effect
    # could leave that list empty and produce a "safe to retry".
    started_names = []
    if isinstance(in_flight, dict):
        for start in in_flight.values():
            if not isinstance(start, dict):
                unnamed_terminal = True
                continue
            name = start.get("name")
            if isinstance(name, str) and name and name != "unknown":
                if name not in started_names:
                    started_names.append(name)
            else:
                unnamed_terminal = True
    for call in tool_calls:
        if not isinstance(call, dict):
            unnamed_terminal = True
            continue
        if _tool_call_is_pending(call):
            continue
        name = call.get("name")
        if isinstance(name, str) and name and name != "unknown":
            if name not in names:
                names.append(name)
        else:
            unnamed_terminal = True
    # An in-flight call is reported as uncertain rather than as completed: we
    # know it was requested, not whether it landed.
    if started_names:
        started_shown = ", ".join(started_names[:3])
        started_more = (
            f" (+{len(started_names) - 3} more)" if len(started_names) > 3 else ""
        )
        started_note = (
            f" {started_shown}{started_more} was still running and may or may not "
            "have completed."
        )
    else:
        started_note = ""

    if not names:
        if started_names or unnamed_terminal:
            return (
                f"{started_note} Some steps may have already run, so please check "
                "before retrying."
            ).lstrip()
        return " Nothing had run yet, so it's safe to retry."
    shown = ", ".join(names[:5])
    more = f" (+{len(names) - 5} more)" if len(names) > 5 else ""
    unknown_note = " (and possibly others)" if unnamed_terminal else ""
    return (
        f" I had already run: {shown}{more}{unknown_note} — "
        f"please check those before retrying.{started_note}"
    )


def _stopped_reply(
    partial: str,
    tool_calls: List[Dict[str, Any]],
    tool_starts: Dict[str, Dict[str, Any]],
    private: bool = False,
) -> str:
    """The reply for a turn the person stopped.

    Work done before the Stop is real, so it is named rather than implied to
    have been undone. Looking things up changes nothing, so it is left out.
    """
    names = []
    unnamed = False
    for call in [*tool_calls, *tool_starts.values()]:
        name = call.get("name")
        if not isinstance(name, str) or not name or name == "unknown":
            unnamed = True
            continue
        if name in LOOKUP_TOOLS:
            continue
        shown_name = step_name(name, call.get("args"), private)
        if shown_name not in names:
            names.append(shown_name)
    note = "Stopped."
    if names:
        shown = "; ".join(names[:5])
        more = f" (+{len(names) - 5} more)" if len(names) > 5 else ""
        note += (
            f" Before that I had started or finished: {shown}{more}. "
            "Anything already changed stays changed."
        )
    elif unnamed:
        note += " Some steps had already run, and anything they changed stays changed."
    return f"{partial}\n\n{note}" if partial else note


# Statuses that mean a call had NOT finished when the turn died. Anything else
# terminal — including a status this build does not know — counts as completed,
# because assuming an unknown status means "did not run" is the unsafe
# direction.
_PENDING_TOOL_STATUSES = frozenset({"running", "pending", "started", "in_progress"})


def _normalize_tool_status(raw: Any, error: Any) -> str:
    """Collapse a wire status into "success" / "error" / a pending status.

    The item path already does this inline; the legacy tool_result path did not,
    so a completion could reach telemetry as "completed" or "ok".
    """
    if isinstance(raw, str) and raw.strip():
        lowered = raw.strip().lower()
        if lowered in _PENDING_TOOL_STATUSES:
            return lowered
        if lowered in ("error", "failed"):
            return "error"
        return "error" if error else "success"
    return "error" if error else "success"


def _tool_call_is_pending(call: dict) -> bool:
    status = call.get("status")
    if status is None:
        return False
    if not isinstance(status, str):
        return False
    return status.strip().lower() in _PENDING_TOOL_STATUSES


class HarnessAdapter(abc.ABC):
    """Abstract base class for agent harness adapters."""

    @abc.abstractmethod
    def process(
        self,
        message: str,
        session_id: str,
        model_override: Optional[str] = None,
        deadline_s: Optional[int] = None,
    ) -> Union[str, TurnResult]:
        """Send a message to the harness and return either a plain string
        (legacy contract) or a TurnResult (preferred). Wrapper accepts
        both. `deadline_s` (async-job path, #1138) overrides the turn
        deadline; None keeps the interactive default."""

    @abc.abstractmethod
    def configure(self, config: dict) -> None:
        """Apply runtime configuration to the harness."""

    @abc.abstractmethod
    def health(self) -> bool:
        """Return True if the harness is ready to accept messages."""

    @abc.abstractmethod
    def shutdown(self) -> None:
        """Gracefully stop the harness process."""


# How long a start may take before it counts as stuck.
START_SECONDS = 120
# The first start on a new OpenClaw release rewrites every saved message, in one
# transaction. Stopped partway, it starts over, so somebody with years of chats
# would never get past START_SECONDS. Measured at about 5 ms a message.
UPGRADE_START_SECONDS = 600
AGENT_DATABASE = "/home/node/.openclaw/agents/main/agent/openclaw-agent.sqlite"
# The agent schema of the OpenClaw in this image. upgrade_probe/ checks it.
AGENT_SCHEMA_VERSION = 48


def chats_need_upgrade() -> bool:
    """Whether the saved chats are from an older OpenClaw release."""
    try:
        with contextlib.closing(
            sqlite3.connect(f"file:{AGENT_DATABASE}?mode=ro", uri=True)
        ) as database:
            version = database.execute("PRAGMA user_version").fetchone()[0]
    except sqlite3.Error:
        return False
    return 0 < version < AGENT_SCHEMA_VERSION


class OpenClawAdapter(HarnessAdapter):
    """
    Adapter for OpenClaw running in the same container.

    Communicates with the OpenClaw gateway via its native WebSocket protocol.
    Based on the AWS sample: aws-samples/sample-host-openclaw-on-amazon-bedrock-agentcore

    Protocol:
    1. Connect to ws://127.0.0.1:{port}
    2. Respond to connect.challenge with auth token
    3. Send chat.send with the user message
    4. Collect chat events until state: "final"
    """

    DEFAULT_CONFIG_PATH = "/home/node/.openclaw/openclaw.json"
    # Root of the OpenClaw workspace in this container. Transcripts (the
    # token-usage ground truth — see _read_turn_usage) live in the per-agent
    # SQLite database at
    # <WORKSPACE_DIR>/agents/<agentId>/agent/openclaw-agent.sqlite, table
    # transcript_events. Hosts before 2026.7.2-beta.5 instead appended one JSONL
    # file per session at <WORKSPACE_DIR>/agents/<agentId>/sessions/<id>.jsonl;
    # that path is still read as a fallback when the SQLite DB is absent.
    WORKSPACE_DIR = "/home/node/.openclaw"
    # Filename of the per-agent transcript database, relative to
    # <WORKSPACE_DIR>/agents/<agentId>/agent/. A CONSTANT, not derived from the
    # gateway event stream — only the agentId directory component is untrusted
    # input, and the sessionId is a bound SQL parameter rather than a path
    # component (a strict improvement on the JSONL layout, where it was both).
    TRANSCRIPT_DB_SUBDIR = "agent"
    TRANSCRIPT_DB_FILENAME = "openclaw-agent.sqlite"
    # Bounded settle for the transcript read: 6 x 200ms = 1.0s worst case, paid
    # only when the turn-ending assistant record hasn't landed yet.
    USAGE_SETTLE_ATTEMPTS = 6
    USAGE_SETTLE_INTERVAL_S = 0.2
    # Per-connection busy timeout for the transcript read. The runtime writes
    # this DB in WAL mode, so a reader does not block on a concurrent writer;
    # this only bounds the rare case of a writer holding the exclusive lock for
    # a checkpoint. Kept well under one settle interval so a busy DB retries via
    # the settle loop rather than stalling the turn.
    USAGE_SQLITE_TIMEOUT_S = 0.1
    # Gateway auth token is generated per container at startup (see __init__),
    # never hardcoded. It is passed to the gateway via the --token CLI flag and
    # reused by this adapter's connect envelope, so launcher and client always
    # agree within the process. OpenClaw overwrites the config file's token on
    # startup and --token overrides that config value, so the on-disk config
    # token is never the operative secret.
    # The image contract chooses the identity supported by its pinned host.
    # Production 2026.7.2-beta.5 uses OpenClaw's supported local-backend
    # identity; harness candidates may select another explicitly approved pair
    # for their pinned host. These loopback identities preserve operator scopes
    # without classifying this non-browser adapter as Control UI.
    _gateway_client_pair = (
        os.environ.get("PSD_OPENCLAW_GATEWAY_CLIENT_ID", "gateway-client"),
        os.environ.get("PSD_OPENCLAW_GATEWAY_CLIENT_MODE", "backend"),
    )
    if _gateway_client_pair not in {
        ("gateway-client", "backend"),
        ("openclaw-tui", "backend"),
        ("cli", "cli"),
    }:
        raise RuntimeError("Unsupported OpenClaw gateway client identity")
    CLIENT_INFO = {
        "id": _gateway_client_pair[0],
        "mode": _gateway_client_pair[1],
        "version": "dev",
        "platform": "linux",
    }

    _pending_questions_lock = threading.Lock()
    # What one turn keeps while it runs. Several of a person's chats can run at
    # once, each in process() on its own thread, so this is per thread.
    _turn = threading.local()

    @property
    def _turn_control(self) -> Optional[TurnControl]:
        """Set by process(); None when the caller cannot stop the turn."""
        return getattr(self._turn, "control", None)

    @_turn_control.setter
    def _turn_control(self, value: Optional[TurnControl]) -> None:
        self._turn.control = value

    @property
    def _session_title(self) -> Optional[Dict[str, str]]:
        """The title the agent gave a chat that this turn started."""
        return getattr(self._turn, "session_title", None)

    @_session_title.setter
    def _session_title(self, value: Optional[Dict[str, str]]) -> None:
        self._turn.session_title = value

    @property
    def _chat_files(self) -> List[str]:
        return getattr(self._turn, "chat_files", [])

    @_chat_files.setter
    def _chat_files(self, value: List[str]) -> None:
        self._turn.chat_files = value

    @property
    def _reply_markdown(self) -> bool:
        return getattr(self._turn, "reply_markdown", False)

    @_reply_markdown.setter
    def _reply_markdown(self, value: bool) -> None:
        self._turn.reply_markdown = value

    def __init__(self) -> None:
        self._gateway_port: int = 3100
        self._process: Optional[subprocess.Popen] = None
        self._process_group_id: Optional[int] = None
        self._ready: bool = False
        # Per-container random gateway token (REV-INFRA-005). Generated once at
        # startup so it is never committed to source and never readable by the
        # sandboxed `node` agent from a static file. Passed to `openclaw gateway
        # --token` (launcher) and reused in the connect envelope (client), so the
        # two always agree within this process.
        self._gateway_token: str = secrets.token_urlsafe(32)
        # Questions the agent asked on a PREVIOUS turn, still pending on the
        # gateway. The asking user's next message is the answer, not a new
        # request — see _resolve_pending_question.
        #
        # KEYED BY SESSION, deliberately. This is a module-level singleton
        # adapter (agentcore_wrapper.py) serving every user in the container,
        # and turns from different sessions interleave freely — the run-id
        # fence in _process_once exists for exactly that reason. A single
        # scalar here would let ANY other user's turn clear the entry between
        # the ask and the answer, dropping the pending question back onto the
        # pre-send abort path this whole mechanism exists to avoid. The bug
        # would be intermittent and multi-user only, which is the worst kind
        # to find in production.
        self._pending_questions: dict = {}

    def configure(self, config: dict) -> None:
        """Configure the OpenClaw adapter. Idempotent — safe to call multiple times."""
        if "gateway_port" in config:
            self._gateway_port = config["gateway_port"]

            if self._process is None or self._process.poll() is not None:
                logger.info("Starting OpenClaw gateway on port %d", self._gateway_port)
                # Pass --token on CLI so it survives config overwrites.
                # OpenClaw overwrites openclaw.json on startup, generating a
                # new random token. The --token CLI flag overrides the config
                # file value, ensuring the adapter and gateway always agree.
                # Read before the start: the upgrade changes the answer.
                timeout = (
                    UPGRADE_START_SECONDS
                    if chats_need_upgrade()
                    else START_SECONDS
                )
                self._process = subprocess.Popen(
                    [
                        "openclaw", "gateway",
                        "--port", str(self._gateway_port),
                        "--token", self._gateway_token,
                    ],
                    stdout=sys.stdout,
                    stderr=sys.stderr,
                    env={
                        **{
                            key: value
                            for key, value in os.environ.items()
                            if key not in {
                                "AGENT_INVOCATION_SIGNING_SECRET",
                                "AGENT_INVOCATION_SIGNING_SECRET_ID",
                                "PSD_INVOCATION_CONTEXT_FILE",
                                "PSD_INVOCATION_REQUEST_PROOF_KEY_FILE",
                                "AWS_BEARER_TOKEN_BEDROCK",
                                "BEDROCK_API_KEY_SECRET_ARN",
                                "CANDIDATE_MANTLE_BEARER_TOKEN",
                            }
                        },
                        "HOME": "/home/node",
                        "OPENCLAW_NO_RESPAWN": "1",
                        # New for every start. OpenClaw otherwise restarts work
                        # the last stop interrupted. We stop it on purpose, and
                        # whoever did continues that work: the restarted copy
                        # took a background job's prompt and ran with no turn.
                        "OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE": uuid.uuid4().hex,
                    },
                    user="node",
                    group="node",
                    extra_groups=[],
                    umask=0o077,
                    cwd="/home/node",
                    start_new_session=True,
                )
                self._process_group_id = self._process.pid
                self._wait_for_ready(timeout=timeout)

    def _wait_for_ready(self, timeout: int = START_SECONDS) -> None:
        """Poll the gateway readiness endpoint until it accepts chat.

        OpenClaw 2026.12 answers /health as soon as the port is open, about
        ten seconds before it accepts chat.send. A turn sent in that window
        fails with "chat.send unavailable during gateway startup". /readyz
        returns 503 until chat is accepted.

        Any other status counts as ready, so a host that lacks /readyz or
        puts it behind the gateway token still starts. A connection error
        (ECONNREFUSED) means the gateway isn't listening yet.

        A gateway that has exited will never answer, so that raises at once.
        """
        import http.client
        import socket

        deadline = time.time() + timeout
        # Kept here because shutdown() clears it, from another thread when it
        # stops a gateway that was being started for the next turn.
        process = self._process
        while time.time() < deadline:
            exit_status = process.poll() if process else None
            if exit_status is not None:
                raise RuntimeError(
                    f"OpenClaw gateway exited with status {exit_status} "
                    "before it was ready"
                )
            try:
                conn = http.client.HTTPConnection(
                    "127.0.0.1", self._gateway_port, timeout=2,
                )
                conn.request("GET", "/readyz")
                resp = conn.getresponse()
                _ = resp.read()  # drain
                conn.close()
                if resp.status != 503:
                    self._ready = True
                    logger.info(
                        "OpenClaw gateway is ready (readyz status=%d)",
                        resp.status,
                    )
                    return
            except (ConnectionRefusedError, socket.timeout, OSError):
                pass
            time.sleep(0.1)

        raise RuntimeError(
            f"OpenClaw gateway did not become ready within {timeout}s"
        )

    @staticmethod
    def _open_gateway_socket(websocket_module: Any, ws_url: str) -> Any:
        """Open the adapter's non-browser loopback WebSocket.

        websocket-client adds an Origin header unless told otherwise. Newer
        OpenClaw releases deliberately treat any Origin-bearing connection as
        browser-originated and therefore refuse approved local-backend auth
        paths. This adapter is a backend client on the same container loopback,
        not a browser, so suppress the synthetic header instead of weakening
        the gateway's browser-origin checks.
        """
        return websocket_module.create_connection(
            ws_url,
            timeout=120,
            suppress_origin=True,
        )

    def _fold_usage_records(
        self, raw_records: Iterable[str], since_ms: int,
    ) -> Tuple[Dict[str, int], bool]:
        """Fold serialized transcript records into this turn's usage totals.

        `raw_records` yields the JSON text of each transcript record in APPEND
        order (JSONL line order, or `transcript_events` ordered by `seq`). The
        record shape is identical in both stores — the SQLite migration moved
        the same objects verbatim into `event_json` (verified against a
        checkpointed 2026.7.2-beta.5 database).

        Returns `(totals, complete)`. `complete` is True only when the newest
        in-window assistant record THAT CARRIES A stopReason carries an
        explicitly allowlisted terminal one. OpenClaw writes
        `stopReason: "toolUse"` on every model call that hands off to a tool and
        "stop"/"end_turn" only on the call that ends the turn, so a novel value
        cannot accidentally become a "no more model calls coming" signal.

        Completeness is deliberately decided independently of whether the record
        also carries `usage`. Deciding it from the last record WITH usage — the
        obvious reading, and what this did first — silently mis-reports any turn
        whose terminal record has no usage object: the preceding `toolUse` call
        wins and the turn reports incomplete despite having finished. That both
        pays the full settle budget on a turn that was already done and writes a
        FALSE into `agent_messages.usage_capture_complete`, which per migration
        177 means "these token columns are a floor, not a total" — manufacturing
        the exact broken-capture signature the alarm exists to catch. Records
        with NO stopReason at all leave completeness untouched rather than
        clearing it, so a trailing non-model-call record cannot un-finish a
        finished turn either.

        Raises nothing of its own; errors from the underlying store surface as
        exceptions from `raw_records` and are handled by the callers.
        """
        totals = {"input": 0, "output": 0, "cache_read": 0,
                  "cache_write": 0, "model_calls": 0, "final_silent": 0}
        complete = False
        for raw in raw_records:
            raw = raw.strip()
            if not raw:
                continue
            try:
                record = json.loads(raw)
            except (json.JSONDecodeError, ValueError):
                # A torn final JSONL line is expected when we read while the
                # runtime is mid-append; a malformed `event_json` is a
                # corrupt/unknown row. Either way clear completeness in case a
                # prior terminal record was followed by a new partial
                # model-call record; the settle loop will re-read once it
                # lands whole.
                complete = False
                continue
            if not isinstance(record, dict):
                continue
            msg = record.get("message")
            if not isinstance(msg, dict) or msg.get("role") != "assistant":
                continue
            # The in-window test comes BEFORE the usage test so an out-of-window
            # record can never reach the completeness update below and report a
            # previous turn's ending as this turn's.
            ts_ms = self._record_timestamp_ms(record, msg)
            if ts_ms is None or ts_ms < since_ms:
                continue
            usage = msg.get("usage")
            if isinstance(usage, dict):
                totals["model_calls"] += 1
                for key, field in (
                    ("input", "input"),
                    ("output", "output"),
                    ("cache_read", "cacheRead"),
                    ("cache_write", "cacheWrite"),
                ):
                    value = usage.get(field)
                    # bool is an int subclass; a JSON `true` must not add 1
                    # token.
                    if isinstance(value, int) and not isinstance(value, bool) \
                            and value > 0:
                        totals[key] += value
            stop_reason = msg.get("stopReason")
            if stop_reason is not None:
                # Recomputed per stopReason-bearing record so the LAST one wins:
                # an earlier terminal reason followed by more model calls
                # (nudge/compaction legs) must not latch `complete` True. A
                # record without a stopReason is not a turn-boundary signal at
                # all, so it leaves the verdict alone.
                complete = stop_reason in TERMINAL_USAGE_STOP_REASONS
                # Same last-stopReason-wins rule: 1 only when the record that
                # ENDED the turn said nothing but the silent token. Stored as
                # 0/1 to keep the totals dict int-valued.
                totals["final_silent"] = int(
                    complete
                    and is_silent_reply_text(
                        self._extract_text(msg.get("content"))
                    )
                )
        return totals, complete

    def _sum_sqlite_transcript_usage(
        self, db_path: str, session_uuid: str, since_ms: int,
    ) -> Tuple[Dict[str, int], bool]:
        """Sum this turn's usage from the `transcript_events` table.

        Opened through a read-only `file:` URI so a telemetry read can never
        create, migrate, or write the runtime's database — SQLite refuses any
        mutation on an `mode=ro` connection, and `mode=ro` (unlike the default)
        also refuses to CREATE the file if it is missing.

        `session_id` is a bound parameter, never interpolated. `created_at` is
        an epoch-ms INTEGER written when the row is inserted, which is always
        at or after the record's own `message.timestamp` (verified across a
        real database: 488 records, 0 inversions, skew 0..20s). That makes
        `created_at >= since_ms` a safe SUPERSET prefilter — it narrows the scan
        without ever hiding an in-window record, and the authoritative
        in-window test stays on the record timestamp in `_fold_usage_records`,
        exactly as the JSONL path did.

        The obvious way that invariant could break is the 2026.7.2-beta.5 import
        stamping migrated JSONL records with the MIGRATION time instead of the
        original. It does not: the same database holds events from 2026-07-27
        (before its 2026-07-30 import) and not one row has a skew above 60s.
        Even if a future migration did stamp import time, a too-LARGE created_at
        only widens the prefilter, so the record-timestamp filter still decides
        and the result stays correct — which is precisely why the authoritative
        test was left on the record timestamp rather than moved into SQL.

        Ordering is `seq`, the append order — NOT `created_at`, which is only
        weakly ordered with respect to it (28 of 32 sessions in the same real
        database contain at least one row whose `created_at` precedes that of a
        lower `seq`). `complete` depends on which record is LAST, so ordering by
        the wrong column would mis-read turn completeness.

        Raises `TranscriptTableMissing` when the database predates the
        `transcript_events` table, and propagates `sqlite3.OperationalError` for
        a locked/busy database. The caller must treat these differently: the
        first means fall back to JSONL, the second means retry.
        """
        # `timeout` bounds the wait for a writer's exclusive lock. WAL readers
        # do not block on ordinary writes, so this is effectively only paid
        # during a checkpoint.
        # as_uri() percent-encodes characters that are structural in a URI
        # (notably `?` and `#`), so a workspace path containing one cannot be
        # read as a query parameter. Requires an absolute path — callers pass a
        # realpath.
        connection = sqlite3.connect(
            f"{pathlib.Path(db_path).as_uri()}?mode=ro",
            uri=True,
            timeout=self.USAGE_SQLITE_TIMEOUT_S,
        )
        try:
            # Probe the schema first so "this host has no transcript_events"
            # cannot be confused with "the table is momentarily locked" — both
            # surface as OperationalError from a plain SELECT, but only one is
            # worth retrying.
            if not connection.execute(
                "SELECT 1 FROM sqlite_master "
                "WHERE type = 'table' AND name = 'transcript_events'",
            ).fetchone():
                raise TranscriptTableMissing(db_path)
            cursor = connection.execute(
                "SELECT event_json FROM transcript_events "
                "WHERE session_id = ? AND created_at >= ? "
                "ORDER BY seq",
                (session_uuid, since_ms),
            )
            return self._fold_usage_records(
                (row[0] for row in cursor if isinstance(row[0], str)),
                since_ms,
            )
        finally:
            connection.close()

    def _sum_transcript_usage(
        self, path: str, since_ms: int,
    ) -> Tuple[Dict[str, int], bool]:
        """Sum assistant-message usage in the JSONL transcript at `path`.

        Legacy path, retained for hosts older than 2026.7.2-beta.5 (which moved
        transcripts into SQLite). Never raises.
        """
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as fh:
                return self._fold_usage_records(fh, since_ms)
        except OSError as exc:
            logger.warning(
                "transcript usage read failed: %s", str(exc)[:200],
            )
        return (
            {"input": 0, "output": 0, "cache_read": 0,
             "cache_write": 0, "model_calls": 0},
            False,
        )

    @staticmethod
    def _record_timestamp_ms(record: dict, msg: dict) -> Optional[int]:
        """Epoch-ms timestamp of a transcript record, or None if unreadable."""
        ts = msg.get("timestamp")
        if isinstance(ts, (int, float)):
            return int(ts)
        # Top-level transcript timestamps are ISO-8601 with a trailing Z, which
        # fromisoformat only accepts from 3.11 — normalize for older runtimes.
        ts = record.get("timestamp")
        if isinstance(ts, str) and ts:
            try:
                parsed = datetime.fromisoformat(ts.replace("Z", "+00:00"))
            except ValueError:
                return None
            return int(parsed.timestamp() * 1000)
        return None

    def _read_turn_usage(
        self,
        session_uuid: Optional[str],
        agent_id: Optional[str],
        since_ms: int,
    ) -> Dict[str, object]:
        """Read this turn's usage, guaranteeing that no exception escapes.

        The implementation below degrades every failure mode it ANTICIPATES to
        zeros. This wrapper is what makes the promise hold for the ones it does
        not, and it belongs on the callee rather than at each call site: the
        success-path caller runs after the WebSocket try/except has already
        closed, so an escaping exception there would throw away a reply the model
        had already produced. Worse, that turn's tool calls have run, so any
        higher-level retry would re-run their side effects — the precise outcome
        `_should_retry_upstream` is written to avoid. An unforeseen error (an
        OverflowError out of an absurd ISO timestamp, a future non-defensive
        edit to the fold) must cost the telemetry, never the turn.
        """
        try:
            return self._read_turn_usage_unguarded(
                session_uuid, agent_id, since_ms,
            )
        except Exception as exc:  # noqa: BLE001 - telemetry must never break a turn
            logger.warning(
                "transcript usage read raised unexpectedly: %s", str(exc)[:200],
            )
            return {"input": 0, "output": 0, "cache_read": 0,
                    "cache_write": 0, "model_calls": 0,
                    "capture_complete": False}

    def _read_turn_usage_unguarded(
        self,
        session_uuid: Optional[str],
        agent_id: Optional[str],
        since_ms: int,
    ) -> Dict[str, object]:
        """Read this turn's real token usage from the OpenClaw session transcript.

        This is the ground-truth capture point after #1159/#1384 moved chat off
        the Mantle proxy: the gateway's WebSocket event stream carries NO usage
        (verified against the 2026.7.1-beta.2 protocol — neither `event:chat`
        state=final nor any `event:agent` lifecycle payload includes a usage
        object), so the old WS-scraping path could only ever report 0. The
        runtime does persist per-model-call usage — input / output / cacheRead /
        cacheWrite — onto each assistant record in
        `<workspace>/agents/<agentId>/sessions/<sessionId>.jsonl`, which is
        local to this container and written with plain appends (no userspace
        buffering), so it is readable the moment the runtime writes it.

        As of OpenClaw 2026.7.2-beta.5 those records live in the per-agent
        SQLite database `<workspace>/agents/<agentId>/agent/openclaw-agent.sqlite`
        (table `transcript_events`, one row per record with the SAME JSON object
        the JSONL file used to hold). The per-session JSONL files were migrated
        into it and REMOVED, which silently zeroed this telemetry until this
        read followed them. Older hosts are still supported via the JSONL
        fallback below.

        The turn window is `[since_ms, now]` — the caller passes the chat.send
        wall clock, and every model call this turn is stamped after it. The
        wrapper reads this BEFORE any nudge leg is sent, so the nudge's own
        window cannot overlap and the two are summed rather than double-counted.

        Known under-count: if the session rotates mid-turn (compaction), the
        last sessionId seen on the event stream names the NEW transcript and
        the pre-rotation model calls are not billed. Preferred over the
        alternative failure mode — reading a stale file and billing another
        turn's calls twice.

        Returns zeros with capture_complete=False on any failure; telemetry
        must never break a chat turn.
        """
        empty = {"input": 0, "output": 0, "cache_read": 0,
                 "cache_write": 0, "model_calls": 0, "final_silent": 0,
                 "capture_complete": False}
        if not session_uuid:
            logger.warning(
                "transcript usage skipped — no sessionId on the event stream",
            )
            return empty
        # The session/agent ids arrive on the gateway event stream, so treat
        # them as untrusted path input. The charset alone is NOT sufficient:
        # `.` is a legal id character, so ".." satisfies the regex and
        # `<workspace>/agents/../sessions/<id>.jsonl` normalizes one directory
        # above the intended agent — enough to read and bill another
        # transcript. Reject dot-only components explicitly.
        if not _is_safe_path_component(session_uuid) or (
            agent_id and not _is_safe_path_component(agent_id)
        ):
            logger.warning("transcript usage skipped — unsafe session/agent id")
            return empty

        agent_dir = os.path.join(self.WORKSPACE_DIR, "agents", agent_id or "main")

        # Preferred source: the per-agent transcript database. Contained the
        # same way as the JSONL path below — the resolved file must sit directly
        # beneath the resolved `agent/` directory, which rejects a SYMLINKED
        # database pointing out of the workspace.
        db_dir = os.path.join(agent_dir, self.TRANSCRIPT_DB_SUBDIR)
        db_path = self._contained_transcript_path(
            db_dir, self.TRANSCRIPT_DB_FILENAME,
        )
        if db_path is not None:
            try:
                return self._settle_usage(
                    lambda: self._sum_sqlite_transcript_usage(
                        db_path, session_uuid, since_ms,
                    ),
                    session_uuid,
                )
            except TranscriptTableMissing:
                # Pre-2026.7.2-beta.5 host: the database exists for other state
                # but transcripts are still per-session JSONL. Fall through
                # rather than report zeros.
                logger.info(
                    "transcript database has no transcript_events — falling "
                    "back to the JSONL transcript",
                )

        sessions_dir = os.path.join(agent_dir, "sessions")
        jsonl_path = self._contained_transcript_path(
            sessions_dir, f"{session_uuid}.jsonl",
        )
        if jsonl_path is None:
            logger.warning(
                "transcript usage skipped — no transcript database at %s and no "
                "JSONL transcript for session %s",
                db_dir, session_uuid,
            )
            return empty

        return self._settle_usage(
            lambda: self._sum_transcript_usage(jsonl_path, since_ms),
            session_uuid,
        )

    # The ONLY folders a MEDIA: path may resolve into: the agent's output
    # folder and the user's own uploads. Never the whole state dir — it holds
    # the transcript database (every session's conversation) and
    # openclaw.json, and a MEDIA: line is model output that injected text in an
    # uploaded document can steer. Not /tmp either: it is not the documented
    # output location (Rule 16) and other processes write there.
    MEDIA_DIRECTIVE_ROOTS = (
        "/home/node/.openclaw/work",
        "/home/node/.openclaw/attachments",
    )
    MEDIA_PUBLISH_SCRIPT = "/opt/psd-skills/psd-publish-file/publish.js"
    MEDIA_PUBLISH_TIMEOUT_S = 120
    # Total wall-clock budget for all deliveries in one turn. Runs after the
    # model has finished, before the reply is returned, so it must stay well
    # inside the turn deadline rather than stack MAX_FILES x per-file timeout.
    MEDIA_DELIVERY_BUDGET_S = 180

    def _read_turn_media_targets(
        self,
        session_uuid: Optional[str],
        agent_id: Optional[str],
        since_ms: int,
    ) -> List[str]:
        """`MEDIA:` targets the model wrote in THIS turn's assistant records.

        Read from the transcript database, not the chat event: OpenClaw removes
        the directive line from the text it broadcasts, so the event never
        carries it, while the transcript keeps the model's raw text (verified
        against a dev transcript, 2026-10-26). Same containment and read-only
        open as the usage read. Never raises; an unreadable store means no
        targets.
        """
        try:
            if not session_uuid or not _is_safe_path_component(session_uuid):
                return []
            if agent_id and not _is_safe_path_component(agent_id):
                return []
            db_dir = os.path.join(
                self.WORKSPACE_DIR, "agents", agent_id or "main",
                self.TRANSCRIPT_DB_SUBDIR,
            )
            db_path = self._contained_transcript_path(
                db_dir, self.TRANSCRIPT_DB_FILENAME,
            )
            if db_path is None:
                return []
            connection = sqlite3.connect(
                f"{pathlib.Path(db_path).as_uri()}?mode=ro",
                uri=True,
                timeout=self.USAGE_SQLITE_TIMEOUT_S,
            )
            try:
                rows = connection.execute(
                    "SELECT event_json FROM transcript_events "
                    "WHERE session_id = ? AND created_at >= ? "
                    "AND event_json LIKE '%MEDIA:%' ORDER BY seq",
                    (session_uuid, since_ms),
                ).fetchall()
            finally:
                connection.close()
            texts: List[str] = []
            for (raw,) in rows:
                try:
                    record = json.loads(raw)
                except (TypeError, ValueError):
                    continue
                msg = record.get("message") if isinstance(record, dict) else None
                if not isinstance(msg, dict) or msg.get("role") != "assistant":
                    continue
                ts = self._record_timestamp_ms(record, msg)
                if ts is not None and ts < since_ms:
                    continue
                content = msg.get("content")
                if isinstance(content, str):
                    texts.append(content)
                elif isinstance(content, list):
                    texts.extend(
                        block.get("text", "")
                        for block in content
                        if isinstance(block, dict) and block.get("type") == "text"
                    )
            return extract_media_directive_targets(texts)
        except Exception as exc:  # noqa: BLE001 - never break a turn
            logger.warning("media directive read failed: %s", str(exc)[:200])
            return []

    def _resolve_media_path(self, target: str) -> Tuple[Optional[str], str]:
        """`(real_path, "")` for a deliverable local MEDIA: target, else
        `(None, reason)`. Deliverable means a regular file whose resolved path
        (symlinks followed) sits strictly inside one of MEDIA_DIRECTIVE_ROOTS.
        """
        candidate = target
        if candidate.startswith("~/"):
            candidate = os.path.join("/home/node", candidate[2:])
        if not os.path.isabs(candidate):
            candidate = os.path.join(self.WORKSPACE_DIR, candidate)
        real = os.path.realpath(candidate)
        for root in self.MEDIA_DIRECTIVE_ROOTS:
            if real.startswith(os.path.realpath(root) + os.sep):
                if os.path.isfile(real):
                    return real, ""
                return None, "file not found"
        return None, "outside the folders files can be sent from"

    @staticmethod
    def _parse_publish_output(stdout: str) -> Dict[str, Any]:
        """publish.js prints its result pretty-printed across many lines
        (JSON.stringify(obj, null, 2)) and its errors as one line, so parse the
        whole output; an unparseable one is an empty result."""
        try:
            payload = json.loads(stdout.strip())
        except (TypeError, ValueError):
            return {}
        return payload if isinstance(payload, dict) else {}

    def _deliver_media_directives(
        self, targets: List[str], session_id: Optional[str], model: Optional[str],
    ) -> str:
        """Deliver each MEDIA: target and return the text to append to the reply.

        A local file goes through psd-publish-file with its default
        destination: the agent's Drive, shared with the caller alone — the same
        call Rule 16 asks the model to make. It runs inside the turn, so the
        local broker proxy still holds this invocation's signed context. An
        http(s) target is already a link and is passed through. A file that
        cannot be delivered is named in the reply instead of vanishing, and
        recorded as a warn-level failure.
        """
        lines: List[str] = []
        # (name, reason) for the user; the failure record gets only codes.
        failures: List[Tuple[str, str]] = []
        failure_codes: List[str] = []
        published = 0
        deadline = time.monotonic() + self.MEDIA_DELIVERY_BUDGET_S
        for target in targets[:MEDIA_DIRECTIVE_MAX_FILES]:
            if re.match(r"^https?://", target, re.IGNORECASE):
                lines.append(target)
                continue
            name = os.path.basename(target.rstrip("/")) or "file"
            path, reason = self._resolve_media_path(target)
            if path is None:
                failures.append((name, reason))
                failure_codes.append(
                    "not_found" if reason == "file not found" else "outside_roots"
                )
                continue
            remaining = deadline - time.monotonic()
            if remaining <= 1:
                failures.append((name, "out of time to send it this turn"))
                failure_codes.append("budget_exhausted")
                continue
            try:
                done = subprocess.run(
                    ["node", self.MEDIA_PUBLISH_SCRIPT, "--file", path],
                    capture_output=True,
                    text=True,
                    timeout=min(self.MEDIA_PUBLISH_TIMEOUT_S, remaining),
                )
            except subprocess.TimeoutExpired:
                failures.append((name, "delivery timed out"))
                failure_codes.append("timeout")
                continue
            except OSError:
                failures.append((name, "delivery could not start"))
                failure_codes.append("spawn_failed")
                continue
            payload = self._parse_publish_output(done.stdout)
            url = payload.get("url")
            if done.returncode == 0 and isinstance(url, str) and url.startswith("https://"):
                lines.append(f"{payload.get('fileName') or name}:")
                lines.append(url)
                published += 1
                continue
            message = payload.get("message")
            failures.append((
                name,
                message[:200] if isinstance(message, str) and message
                else "delivery failed",
            ))
            code = payload.get("error")
            failure_codes.append(
                code if isinstance(code, str) and _SAFE_PATH_ID.match(code)
                else "publish_failed"
            )
        skipped = max(0, len(targets) - MEDIA_DIRECTIVE_MAX_FILES)
        if skipped:
            failure_codes.append("over_limit")
        logger.info(
            "media directives: targets=%d published=%d failed=%d",
            len(targets), published, len(failures),
        )
        not_sent = len(failures) + skipped
        if not_sent:
            # Counts and codes only: a file name can identify a student, and
            # this record goes to CloudWatch and the failure broker.
            record_failure(
                source="harness",
                severity="warn",
                error_class="MediaDirectiveDeliveryFailed",
                error_message=(
                    f"{not_sent} of {len(targets)} MEDIA: file(s) not "
                    f"delivered: {', '.join(sorted(set(failure_codes)))}"
                ),
                session_id=session_id,
                model=model,
                context={
                    "phase": "media_directive",
                    "targets": len(targets),
                    "published": published,
                    "codes": sorted(set(failure_codes)),
                },
            )
        if failures:
            lines.append(
                "I couldn't send "
                + ("this file" if len(failures) == 1 else "these files")
                + ": "
                + "; ".join(f"{name}: {why}" for name, why in failures)
            )
        if skipped:
            lines.append(
                f"{skipped} more file(s) were not sent "
                f"(limit {MEDIA_DIRECTIVE_MAX_FILES} per reply)."
            )
        return "\n".join(lines)

    @staticmethod
    def _contained_transcript_path(
        directory: str, filename: str,
    ) -> Optional[str]:
        """Resolve `directory/filename`, or None if missing or uncontained.

        Containment: the resolved file must sit directly beneath the resolved
        directory. Mirrors the Zip-Slip containment workspace_sync.py applies to
        restore paths, and catches a SYMLINKED transcript.

        It does NOT substitute for the dot-name rejection in the caller.
        `directory` is built from the same untrusted agent_id, so an agent_id of
        ".." moves BOTH sides of this comparison to the escaped directory and
        they match — the check would pass on a path that already climbed out.
        The component check is what stops that vector; this is defence against a
        different one. (test_dot_dot_agent_id_cannot_climb_out_of_the_agent_
        directory fails if the dot-name rejection is removed, even with this
        check in place — verified, not assumed.)
        """
        path = os.path.join(directory, filename)
        resolved = os.path.realpath(path)
        if os.path.dirname(resolved) != os.path.realpath(directory):
            logger.warning(
                "transcript usage skipped — resolved path escapes %s", directory,
            )
            return None
        if not os.path.exists(resolved):
            return None
        return resolved

    def _settle_usage(
        self,
        read: "Callable[[], Tuple[Dict[str, int], bool]]",
        session_uuid: str,
    ) -> Dict[str, object]:
        """Retry `read` on a bounded schedule until the turn reads complete.

        OpenClaw appends the turn-ending assistant record before it emits the
        chat `final` event we broke out on, so the first read almost always
        lands complete. The settle loop only covers the append/emit race (and,
        on the SQLite path, a momentarily locked database); a turn that made no
        model calls at all (aborted pre-inference) never goes `complete` and
        pays the full bounded wait before returning its honest zeros.

        Telemetry must never break a chat turn, so an unreadable store degrades
        to partial totals rather than propagating. The one exception is
        `TranscriptTableMissing`, which is allowed through: it is not a read
        failure but a signal that the caller should try the other store.
        """
        totals: Dict[str, int] = {
            "input": 0, "output": 0, "cache_read": 0,
            "cache_write": 0, "model_calls": 0, "final_silent": 0,
        }
        # Seeded alongside `totals` so the corrupt-database fast-break below is
        # self-contained. Nothing after the loop reads it today, but a future
        # edit returning `complete` instead of a literal would otherwise raise
        # UnboundLocalError on exactly the path that is hardest to reach.
        complete = False
        for attempt in range(self.USAGE_SETTLE_ATTEMPTS):
            try:
                totals, complete = read()
            except sqlite3.OperationalError as exc:
                # Locked or busy database — retry, since a checkpoint clears in
                # ms. A host whose schema predates `transcript_events` does NOT
                # arrive here: the sqlite_master probe raises
                # TranscriptTableMissing for that, precisely so the retryable
                # and fall-back-to-JSONL cases stay distinguishable.
                logger.warning(
                    "transcript usage read unavailable: %s", str(exc)[:200],
                )
                complete = False
            except sqlite3.DatabaseError as exc:
                # Corrupt or non-SQLite file: retrying cannot help.
                logger.warning(
                    "transcript usage read failed: %s", str(exc)[:200],
                )
                break
            if complete:
                return {**totals, "capture_complete": True}
            if attempt < self.USAGE_SETTLE_ATTEMPTS - 1:
                time.sleep(self.USAGE_SETTLE_INTERVAL_S)
        logger.warning(
            "transcript usage did not settle within %.1fs — reporting partial "
            "(model_calls=%d session=%s)",
            (self.USAGE_SETTLE_ATTEMPTS - 1) * self.USAGE_SETTLE_INTERVAL_S,
            totals["model_calls"],
            session_uuid,
        )
        return {**totals, "capture_complete": False}

    def process(
        self,
        message: str,
        session_id: str,
        model_override: Optional[str] = None,
        deadline_s: Optional[int] = None,
        _is_nudge: bool = False,
        *,
        allow_silent: bool = False,
        control: Optional[TurnControl] = None,
        markdown: bool = False,
    ) -> TurnResult:
        """Run one turn; `markdown` asks for a reply Chat renders itself.

        See `_process_with_retry` for the turn.
        """
        # Set for every top-level turn, so a turn can never inherit the previous
        # turn's Stop or format. The nudge leg keeps those of its own turn.
        if not _is_nudge:
            self._turn_control = control
            self._reply_markdown = markdown
            self._session_title = None
            self._chat_files = []
        result = self._process_with_retry(
            message, session_id, model_override, deadline_s, _is_nudge,
            allow_silent=allow_silent,
        )
        result.markdown = self._reply_markdown
        result.session_title = self._session_title
        result.chat_files = self._chat_files
        return result

    def _format_reply(self, text: str) -> str:
        """Format a reply for Chat, as Markdown when the caller asked for it.

        A reply only Chat's own syntax can carry settles the whole turn on it.
        """
        text, title = split_chat_title(text)
        self._session_title = title or self._session_title
        text, files = split_chat_files(text)
        self._chat_files = files or self._chat_files
        if self._reply_markdown:
            native = to_native_markdown(text)
            if native is not None:
                return insert_saved_cards(native)
            self._reply_markdown = False
        # Last, so the card's JSON is never formatted as prose.
        return insert_saved_cards(_format_for_chat(list_sources(text)))

    def _process_with_retry(
        self,
        message: str,
        session_id: str,
        model_override: Optional[str] = None,
        deadline_s: Optional[int] = None,
        _is_nudge: bool = False,
        *,
        allow_silent: bool = False,
    ) -> TurnResult:
        """Run one turn, retrying once when the UPSTREAM model call fails
        before any work happened.

        On 2026-08-06 Bedrock returned 5xx for ~25 minutes (CloudWatch
        InvocationServerErrors peaked at 26/5min, InvocationThrottles stayed
        at zero — a server fault, not our quota). It cost 27 turns across 9
        users. Every one of them died in ~6 seconds having executed NOTHING:
        no tool calls, no output. A transient upstream fault at that point is
        the one failure a turn can safely repeat, because there is nothing to
        repeat.

        Deliberately narrow. `_should_retry_upstream` demands the turn be
        provably side-effect-free, so this never re-runs work: a turn that
        already created a Doc is not retried, whatever it failed with.
        """
        started_at = time.monotonic()
        attempt = self._process_once(
            message, session_id, model_override, deadline_s, _is_nudge,
            allow_silent=allow_silent,
        )
        if not self._should_retry_upstream(attempt):
            return self._flush_deferred_failure(attempt)
        # Wall clock, not attempt.latency_ms: latency is measured from
        # chat.send and so misses connection setup, which the retry must also
        # pay for a second time.
        elapsed_s = time.monotonic() - started_at
        remaining_s = int(
            self._resolve_deadline_s(deadline_s) - elapsed_s - UPSTREAM_RETRY_DELAY_S
        )
        if remaining_s < UPSTREAM_RETRY_MIN_REMAINING_S:
            logger.warning(
                "skipping upstream retry — only %ds of the turn budget left: "
                "error_class=%s",
                remaining_s,
                attempt.error_class,
            )
            return self._flush_deferred_failure(attempt)
        logger.warning(
            "retrying turn after a clean upstream failure: error_class=%s "
            "latency_ms=%d retry_deadline_s=%d",
            attempt.error_class,
            attempt.latency_ms,
            remaining_s,
        )
        time.sleep(UPSTREAM_RETRY_DELAY_S)
        retried = self._process_once(
            message, session_id, model_override, remaining_s, _is_nudge,
            allow_silent=allow_silent,
        )
        if retried.failed:
            # Keep the retry's result — it is the more recent evidence — but
            # say plainly that a retry happened, so a two-failure turn is not
            # read as a single blip. Both attempts' rows are written: the turn
            # really did fail twice, and the first attempt is the evidence that
            # says so.
            logger.error(
                "upstream retry also failed: first=%s second=%s",
                attempt.error_class,
                retried.error_class,
            )
            self._flush_deferred_failure(attempt)
            return self._flush_deferred_failure(retried)
        # The turn was recovered, so no agent_failures row is written for the
        # attempt that failed — the same policy a recovered-after-nudge turn
        # follows. The two log lines above remain the record that it happened.
        if attempt.deferred_failure:
            logger.info(
                "dropping the failed attempt's agent_failures row — the "
                "retry recovered the turn: error_class=%s",
                attempt.error_class,
            )
        logger.info("upstream retry recovered the turn")
        return retried

    @staticmethod
    def _flush_deferred_failure(result: TurnResult) -> TurnResult:
        """Write a held-back attempt failure now that the turn is settled.

        Idempotent: the record is cleared as it is written, so a result that
        passes through more than one terminal path cannot double-record.
        """
        pending = result.deferred_failure
        if pending:
            result.deferred_failure = None
            record_failure(**pending)
        return result

    @staticmethod
    def _should_retry_upstream(result: TurnResult) -> bool:
        """True only when replaying the turn cannot repeat a side effect.

        ALL must hold: the turn failed; it failed as a generic upstream chat
        error (not a deadline, overflow, or the incomplete-tool-turn class,
        each of which OpenClaw already handles its own way); no tool call was
        recorded AND none was still in flight; and it died fast enough that the
        failure was the model call itself rather than something that happened
        mid-work.

        `tools_in_flight` is not redundant with `tool_calls`. A tool that
        started and never reported a terminal result is dropped from
        `tool_calls` entirely, so a turn that had already asked the broker to
        create a Doc can present an EMPTY tool_calls list. Retrying that would
        create the Doc twice.
        """
        if not result.failed:
            return False
        if result.error_class != "OpenClawChatError":
            return False
        if result.tool_calls or result.tools_in_flight:
            return False
        return result.latency_ms <= UPSTREAM_RETRY_MAX_LATENCY_MS


    def _remember_pending_question(
        self, session_id, pending_id, questions, run_id
    ):
        """Hold one pending question per session, oldest evicted first.

        Bounded because a session that asks and never answers would otherwise
        leave its entry here for the life of the container. Eviction is safe:
        the gateway expires questions on its own, and a dropped entry only
        costs us the resolve, falling back to a normal chat.send.

        `run_id` is the run that ASKED, and therefore the run that resumes when
        the question is answered. The answering turn has no chat.send to learn
        a run id from, so without this the run fence would have nothing to
        compare against — see _process_once.

        A person's chats can run at the same time (agentcore_wrapper's
        `_turn_group`), so adding and evicting happen under a lock. The other
        accesses are single dict operations on the turn's own session.
        """
        with self._pending_questions_lock:
            self._store_pending_question(
                session_id, pending_id, questions, run_id
            )

    def _store_pending_question(
        self, session_id, pending_id, questions, run_id
    ):
        self._pending_questions.pop(session_id, None)
        self._pending_questions[session_id] = {
            "id": pending_id,
            # Whole questions, not just ids: answering correctly needs each
            # question's options and isOther flag — see
            # _normalize_question_answer.
            "questions": questions,
            "run_id": run_id,
        }
        while len(self._pending_questions) > MAX_PENDING_QUESTIONS:
            evicted, _ = next(iter(self._pending_questions.items()))
            self._pending_questions.pop(evicted, None)
            # Warning, not info: the cap sits far above any plausible number
            # of concurrent askers, so an eviction firing at all means a leak
            # or an abuse pattern, not routine churn. At info it would be lost
            # in normal log volume.
            logger.warning(
                "evicted pending question for session %s; %d sessions are "
                "holding one (cap %d)",
                str(evicted)[:12], len(self._pending_questions),
                MAX_PENDING_QUESTIONS,
            )

    def _resolve_pending_question(self, ws, websocket, message, session_id):
        """Answer the question the gateway is still holding, if there is one.

        The agent's ask leaves a question in `pending` on the gateway, waiting
        for `question.resolve`. This adapter used to walk away from it and let
        the next turn's pre-send `chat.abort` cancel it — the bundle's ask-user
        tool registers an abort listener that fires
        `cancelPendingQuestion("run-abort")` — after which the model correctly
        reported that its question had been aborted. Users read that as the
        agent inventing an abort they never performed. They were right that
        they never aborted anything; we did, on every turn.

        THAT FIX NEVER WORKED, AND `ask_user` IS NOW DENIED.
        The resolve targets a question held in the gateway's memory, and this
        runtime stops the gateway after every turn — so by the time the answer
        arrives the question is gone. Prod 2026-08-31..09-05: nineteen
        attempts, nineteen `ok=False`, every one
        `errorCode=INVALID_REQUEST errorMessage=question '<id>' was not found`.
        Zero successes in the retained history. `ask_user` is therefore in
        `tools.deny` (openclaw.json) — see test_openclaw_tool_policy.py for the
        full failure chain, including the synthetic transcript-repair result
        that made the model tell users they had interrupted it.

        This path is kept, not deleted: the gateway can raise questions from
        sources other than `ask_user` (see _build_question_answers), and it is
        the only correct handling if the denial is ever lifted. It should now
        be effectively unreachable — a `question.resolve` line in the logs is a
        signal that something re-introduced a question-asking tool.

        Params are exactly QuestionResolveParamsSchema:
            { id, answers: { answers: { <questionId>: [<text>] } }, resolvedBy }
        which is the same shape OpenClaw's own plain-text claim path sends.

        Returns `(answered, frames, run_id)`. `answered` is True when the gateway
        accepted the answer, meaning the ORIGINAL run resumes and this turn
        must listen to it rather than starting a new one; False for anything
        else — expired, cancelled, unknown id, transport error — so the caller
        falls back to a normal chat.send. A question we cannot answer must
        never block the user's message.

        `run_id` is the run that asked and is now resuming — the answering
        turn issues no chat.send, so this is the only place the run fence can
        learn which run this turn's reply may be built from.

        `frames` are raw messages that arrived while waiting for the resolve
        ack. The resumed run streams onto this same socket, so those frames
        can be its continuation; they are handed back for the event loop to
        consume rather than dropped. (The pre-send abort drain below discards
        its frames on purpose — those belong to a run being torn down. This
        one does not.)
        """
        # Only this session's question, and only ever consumed once.
        pending = self._pending_questions.pop(session_id, None)
        if not pending:
            return False, [], None

        # Kill switch, matching OPENCLAW_PRESEND_ABORT on the path this one
        # replaces. Disabling it restores the previous behaviour exactly —
        # the question is abandoned and the abort below cancels it — so an
        # operator can back this out without shipping an image.
        if os.environ.get("OPENCLAW_QUESTION_RESOLVE", "1") == "0":
            logger.info("question.resolve disabled by OPENCLAW_QUESTION_RESOLVE=0")
            return False, [], None

        questions = pending.get("questions") or []
        if not questions:
            return False, [], None
        # Upstream's own mapping, ported — see _build_question_answers.
        answers = _build_question_answers(questions, message)
        if not answers:
            # Every question was unusable. Sending an empty answers map would
            # mark the question answered with nothing in it; fall back and let
            # the user's message run as its own turn.
            logger.warning(
                "pending question had no answerable questions; falling back"
            )
            return False, [], None

        # Popped before every failure branch below, including a transport
        # error, and never restored. That is deliberate rather than an
        # oversight: on any path out of here that is not "answered", the
        # caller's pre-send chat.abort fires and cancels the question on the
        # gateway anyway, so a retained entry would only point at something
        # already destroyed — and would resolve a stale id on the NEXT turn.
        buffered: list = []
        overflowed = False
        terminal_overflowed = False
        resolve_id = str(uuid.uuid4())
        try:
            ws.send(json.dumps({
                "type": "req",
                "id": resolve_id,
                "method": "question.resolve",
                "params": {
                    "id": pending["id"],
                    "answers": {"answers": answers},
                    "resolvedBy": "plain-text",
                },
            }))
            deadline = time.time() + RESOLVE_ACK_WAIT_S
            while True:
                # The socket timeout is what actually bounds this, so it has to
                # shrink with the deadline. A single settimeout() up front only
                # bounds each recv() individually: a frame at the 9s mark would
                # re-enter recv() with a fresh 10s budget, so the real ceiling
                # was double the one the comment claimed.
                remaining = deadline - time.time()
                if remaining <= 0:
                    break
                ws.settimeout(remaining)
                try:
                    raw = ws.recv()
                except websocket.WebSocketTimeoutException:
                    break
                try:
                    reply = json.loads(raw)
                except (json.JSONDecodeError, ValueError):
                    continue
                if reply.get("type") == "res" and reply.get("id") == resolve_id:
                    ok = bool(reply.get("ok"))
                    status = (reply.get("payload") or {}).get("status")
                    answered = ok and status == "answered"
                    logger.info(
                        "question.resolve ok=%s status=%s id=%s buffered=%d",
                        ok, status, str(pending["id"])[:12], len(buffered),
                    )
                    # Frames only matter when the run actually resumes. On any
                    # other outcome the caller aborts and re-sends, so keeping
                    # them would replay a dead run's events into a new turn.
                    return (
                        answered,
                        buffered if answered else [],
                        pending.get("run_id") if answered else None,
                    )
                # Not the ack — the resumed run's own output, arriving ahead of
                # or interleaved with it. Bounded so a chatty gateway cannot
                # grow this without limit inside the ack window.
                if len(buffered) < MAX_RESOLVE_BUFFERED_FRAMES:
                    buffered.append(raw)
                    continue

                if not overflowed:
                    overflowed = True
                    logger.warning(
                        "question.resolve buffer hit %d frames before the ack; "
                        "narration past this point is dropped, terminal state "
                        "is not",
                        MAX_RESOLVE_BUFFERED_FRAMES,
                    )

                # Drop the narration, never the chat channel — it carries the
                # run's terminal state (final/error/aborted). Both alternatives
                # are worse and both were tried: giving up here re-sends the
                # answer to a run the gateway already accepted (double
                # execution), and discarding everything loses the final event
                # (stalls to the full deadline). See the commit message.
                is_chat_frame = (
                    reply.get("type") == "event" and reply.get("event") == "chat"
                )
                if not is_chat_frame:
                    continue
                if len(buffered) < (
                    MAX_RESOLVE_BUFFERED_FRAMES + MAX_RESOLVE_TERMINAL_FRAMES
                ):
                    buffered.append(raw)
                elif not terminal_overflowed:
                    # The narration cap is a truncated reply. THIS one can cost
                    # the run's final event, and a turn that loses its final
                    # sits until the outer deadline and answers "the agent
                    # stalled". The narration cap already warns; without this
                    # the worse failure was the silent one, diagnosable only by
                    # noticing a stall with no cause in the log.
                    terminal_overflowed = True
                    logger.warning(
                        "question.resolve terminal-frame allowance (%d) "
                        "exhausted before the ack; a chat state transition may "
                        "be lost and this turn may run to its deadline",
                        MAX_RESOLVE_TERMINAL_FRAMES,
                    )

            # No ack inside the window. That is NOT the same as "refused" —
            # the ack may simply be slow, and the caller's fallback aborts and
            # re-sends the identical text, running the user's answer twice.
            #
            # There is direct evidence available, so use it instead of
            # guessing: a run blocked on a question emits nothing. If frames
            # from the ASKING run arrived during this wait, that run resumed,
            # which it only does once the gateway accepts the answer. Treat it
            # as accepted and listen, rather than aborting work already in
            # flight.
            asking_run = pending.get("run_id")
            if asking_run and _frames_from_run(buffered, asking_run):
                logger.warning(
                    "question.resolve ack not seen in %ss, but run %s is "
                    "already streaming — treating the answer as accepted "
                    "rather than sending it a second time",
                    RESOLVE_ACK_WAIT_S, str(asking_run)[:12],
                )
                return True, buffered, asking_run
        except Exception as exc:  # noqa: BLE001
            logger.warning(
                "question.resolve failed (falling back to chat.send): %s",
                str(exc)[:200],
            )
        return False, [], None

    def _process_once(
        self,
        message: str,
        session_id: str,
        model_override: Optional[str] = None,
        deadline_s: Optional[int] = None,
        _is_nudge: bool = False,
        *,
        allow_silent: bool = False,
    ) -> TurnResult:
        """Send a message to OpenClaw via WebSocket and return a TurnResult.

        `allow_silent` (scheduled runs only): a turn the model ended with
        OpenClaw's silent token (NO_REPLY) returns `silent=True` with no text,
        no nudge and no agent_failures row, instead of being treated as an
        empty response. Interactive turns keep the nudge/fallback behaviour —
        a person who asked something should never get nothing back.

        Uses the native OpenClaw gateway WebSocket protocol:
        connect.challenge → connect (auth) → chat.send → collect chat events

        Captures (best-effort) the real model id, token usage, tool calls,
        and latency from the event stream so the router Lambda can write
        proper telemetry into agent_messages + agent_message_content +
        agent_tool_invocations.
        """
        if not self._ready:
            raise RuntimeError(
                "OpenClaw gateway is not ready — configure() with gateway_port "
                "must be called before process()"
            )

        control = self._turn_control
        if control is not None and control.stop_requested:
            # Stopped between legs (before the first send, during the upstream
            # retry pause, or before a nudge). Nothing has been sent, so there
            # is no run to abort.
            return TurnResult(
                text=_stopped_reply("", [], {}),
                model=model_override,
                stopped=True,
            )

        # Track metadata across the whole turn. The user message is the
        # first content entry; we'll append assistant + tool entries as
        # the event stream completes.
        observed_model: Optional[str] = model_override
        # OpenClaw's internal session UUID + agent id, learned from the
        # gateway's lifecycle events. They name the transcript file this turn's
        # token usage is read back from (see _read_turn_usage) — our sessionKey
        # is NOT the filename.
        observed_session_uuid: Optional[str] = None
        observed_agent_id: Optional[str] = None
        tokens_in = 0
        tokens_out = 0
        cache_read = 0
        cache_write = 0
        tool_calls: List[Dict[str, Any]] = []
        tool_starts: Dict[str, Dict[str, Any]] = {}
        messages_log: List[Dict[str, Any]] = [
            {"role": "user", "content": message}
        ]

        try:
            import websocket  # websocket-client library
        except ImportError:
            logger.error("websocket-client not installed, falling back to error")
            return TurnResult(
                text="Agent communication library not available. Please contact an administrator.",
                model=observed_model,
            )

        gateway_token = self._gateway_token
        ws_url = f"ws://127.0.0.1:{self._gateway_port}"
        response_text = ""

        # Retry WebSocket connection up to 3 times — the gateway may still
        # be initializing WebSocket handling even after /health returns 200.
        ws = None
        last_error = None
        for attempt in range(3):
            try:
                ws = self._open_gateway_socket(websocket, ws_url)
                break
            except Exception as exc:
                last_error = exc
                logger.warning("WS connect attempt %d failed: %s", attempt + 1, exc)
                time.sleep(2)

        if ws is None:
            logger.error("Failed to connect to gateway after 3 attempts: %s", last_error)
            return TurnResult(
                text=f"I'm temporarily unable to respond. Error: {str(last_error)[:100]}",
                model=observed_model,
            )

        try:

            try:
                # Step 1: Wait for connect.challenge
                challenge_raw = ws.recv()
                challenge = json.loads(challenge_raw)
                if challenge.get("type") != "event" or challenge.get("event") != "connect.challenge":
                    raise RuntimeError(
                        f"Unexpected initial WebSocket message: {challenge_raw[:300]}"
                    )

                # Step 2: Authenticate
                connect_id = str(uuid.uuid4())
                connect_req = {
                    "type": "req",
                    "id": connect_id,
                    "method": "connect",
                    "params": {
                        # OpenClaw 2026.6.11's gateway moved to WS protocol v4
                        # (PROTOCOL_VERSION=4); it rejects any [minProtocol,
                        # maxProtocol] range that does not include its current
                        # protocol (the pin at 3/3 produced PROTOCOL_MISMATCH /
                        # WS_AUTH_FAIL after the bump). Advertise [3,4] per the
                        # gateway protocol docs so we negotiate v4 against this
                        # gateway yet stay compatible with a v3 gateway on
                        # rollback. The v4 connect envelope + fields below are
                        # unchanged. The harness-selected supported loopback
                        # identity authenticates with the per-process shared
                        # token, so no interactive operator-UI device identity
                        # is involved.
                        "minProtocol": 3,
                        "maxProtocol": 4,
                        "client": self.CLIENT_INFO,
                        "caps": [],
                        "auth": {"token": gateway_token},
                        "role": "operator",
                        "scopes": ["operator.admin", "operator.read", "operator.write"],
                    },
                }
                ws.send(json.dumps(connect_req))

                # Wait for connect response — skip non-res messages
                while True:
                    connect_resp_raw = ws.recv()
                    connect_resp = json.loads(connect_resp_raw)
                    if connect_resp.get("type") == "res" and connect_resp.get("id") == connect_id:
                        break

                if not connect_resp.get("ok"):
                    return TurnResult(
                        text=f"[WS_AUTH_FAIL] {json.dumps(connect_resp)[:800]}",
                        model=observed_model,
                    )

                # Diagnostic: ask the gateway what tools are actually
                # wired for the default agent. If the model says "let me
                # check" but never calls a tool, it's usually because the
                # tools.catalog is empty for this session.
                try:
                    catalog_id = str(uuid.uuid4())
                    ws.send(json.dumps({
                        "type": "req",
                        "id": catalog_id,
                        "method": "tools.catalog",
                        "params": {},
                    }))
                    # Drain until we see this req's response
                    catalog_deadline = time.time() + 10
                    while time.time() < catalog_deadline:
                        raw_c = ws.recv()
                        msg_c = json.loads(raw_c)
                        if msg_c.get("type") == "res" and msg_c.get("id") == catalog_id:
                            if msg_c.get("ok"):
                                payload = msg_c.get("payload", {})
                                tools = payload.get("tools") or payload.get("grouped") or payload
                                names = _catalog_tool_names(tools)
                                logger.info(
                                    "tools.catalog ok: %s",
                                    json.dumps(
                                        {"names": names},
                                        separators=(",", ":"),
                                    ),
                                )
                            else:
                                logger.warning(
                                    "tools.catalog error: %s",
                                    json.dumps(msg_c.get("error", {}))[:500],
                                )
                            break
                except Exception as exc:  # noqa: BLE001
                    logger.warning("tools.catalog probe failed: %s", str(exc)[:200])

                # Step 2.5: Defensively abort any lingering reply session for
                # this sessionKey before sending (#session-conflict fix).
                #
                # OpenClaw keys its server-side reply session on sessionKey,
                # which we reuse across turns (the stable AgentCore session_id).
                # A prior turn's reply session can survive that turn's
                # ws.close() and then reject the next chat.send with "reply
                # session initialization conflicted" — observed 2026-07-01,
                # where every follow-up turn returned "I encountered an error."
                # The router already serializes turns per session (a DynamoDB
                # session lock; see agent-router waitForSessionLock), so no
                # legitimate work for this sessionKey is active here — a
                # pre-send chat.abort is therefore safe and clears the wedged
                # state. chat.abort takes `sessionKey` per the OpenClaw gateway
                # protocol (sessions.reset would additionally wipe stored
                # conversation state, so we deliberately do NOT use it here).
                # Kill switch: OPENCLAW_PRESEND_ABORT=0.
                # Answer the gateway's pending question BEFORE anything can
                # cancel it. The pre-send abort below is exactly what used to
                # kill it, so the two are mutually exclusive by construction.
                # Before the resolve, so a turn that answers a pending
                # question counts the ack wait the user actually waited
                # through. Recorded for the FAILURE path too: a resolve that
                # times out and falls back has already burned the ack wait and
                # the abort drain, and restarting the clock afterwards would
                # report the slowest turns as the fastest.
                # "Had a pending entry", not "sent a resolve": with
                # OPENCLAW_QUESTION_RESOLVE=0 the helper pops the entry and
                # returns before any ws.send, and this is still True.
                had_pending_question = session_id in self._pending_questions
                resolve_started_at = time.time()
                (
                    answered_pending,
                    resumed_frames,
                    resumed_run_id,
                ) = self._resolve_pending_question(
                    ws, websocket, message, session_id
                )
                # deque, not list: the event loop drains this from the front,
                # and popping index 0 off a list is O(n) each time.
                resumed_frames = collections.deque(resumed_frames)
                if answered_pending:
                    logger.info(
                        "pending question answered; resuming the original run "
                        "instead of starting a new one"
                    )

                # A PROMOTED JOB MUST NOT ABORT THE RUN IT EXISTS TO FINISH.
                #
                # The comment above is right about interactive turns and wrong
                # about this one. Promotion happens precisely BECAUSE the
                # OpenClaw run is still going when our deadline hits — we stop
                # listening, the run keeps working, and a background job picks
                # it up. That job runs on ECS, outside the router's per-session
                # lock, so "no legitimate work is active here" is false for it.
                #
                # Measured on dev 2026-08-16, an Artondale quartile report:
                #     15:06:44  deadline expired -> promoted
                #     15:07:22  ECS job starts
                #     15:07:53  pre-send chat.abort  ok=True
                #     15:08:12  job posts "nothing written to the sheet yet"
                #     15:08:47  job stops, 85s, no data extracted
                # The job's first act killed the run it was promoted to
                # continue, so it began from nothing and had 85 seconds. The
                # model then told the user they had interrupted it — true, and
                # not the user.
                #
                # A long-job deadline is the marker: only the job runner sends
                # deadline_s, and it is clamped above the interactive ceiling
                # (agentcore_wrapper.LONG_JOB_DEADLINE_THRESHOLD_SECONDS).
                # Interactive turns send nothing and keep the abort, which is
                # what clears a wedged reply session.
                is_promoted_job = (
                    deadline_s is not None
                    and int(deadline_s) > LONG_JOB_DEADLINE_THRESHOLD_S
                )
                if is_promoted_job:
                    logger.info(
                        "promoted job turn: skipping the pre-send abort so the "
                        "run this job continues is not killed (deadline_s=%s)",
                        deadline_s,
                    )

                # DEFAULT OFF, deliberately — this is now REACTIVE.
                #
                # The abort was preemptive: every turn destroyed whatever was
                # running for this session before sending. Its comment argued
                # that was safe because the router serializes turns, so nothing
                # legitimate could be active. #1665 found the first hole (a
                # promoted job's own turn). This is the second and it is the
                # one users feel: when a background job is working and the user
                # sends ANY message, the interactive turn aborts the job's run.
                #
                # On 2026-08-17 that happened repeatedly on one request. The
                # agent kept telling the user it had been interrupted and kept
                # stopping to ask whether to continue; the user answered "I
                # never aborted anything" three times. He was right, every
                # time.
                #
                # The wedge it was written for (2026-07-01) announces itself:
                # chat.send comes back with a reply-session conflict. So do not
                # pre-destroy state on the chance of a wedge — send, and if
                # that specific error arrives, abort and re-send once. The cost
                # is one extra round trip on the rare broken turn instead of
                # killing live work on every healthy one.
                #
                # OPENCLAW_PRESEND_ABORT=1 restores the old preemptive
                # behaviour without an image build.
                if (
                    not answered_pending
                    and not is_promoted_job
                    and os.environ.get("OPENCLAW_PRESEND_ABORT", "0") == "1"
                ):
                    try:
                        abort_id = str(uuid.uuid4())
                        ws.send(json.dumps({
                            "type": "req",
                            "id": abort_id,
                            "method": "chat.abort",
                            "params": {"sessionKey": session_id or "default"},
                        }))
                        # Drain until the abort ack (bounded ~5s). Any
                        # intervening `aborted` chat event for the stale session
                        # is consumed here so it can't leak into the chat.send
                        # event loop below. The main loop resets settimeout(60).
                        ws.settimeout(5)
                        abort_deadline = time.time() + 5
                        while time.time() < abort_deadline:
                            try:
                                raw_a = ws.recv()
                            except websocket.WebSocketTimeoutException:
                                break
                            try:
                                msg_a = json.loads(raw_a)
                                if (isinstance(msg_a, dict)
                                        and msg_a.get("type") == "res"
                                        and msg_a.get("id") == abort_id):
                                    logger.info(
                                        "pre-send chat.abort ack: ok=%s",
                                        msg_a.get("ok"),
                                    )
                                    break
                            except (json.JSONDecodeError, ValueError):
                                continue
                    except Exception as exc:  # noqa: BLE001
                        logger.warning(
                            "pre-send chat.abort failed (continuing): %s",
                            str(exc)[:200],
                        )

                # Step 3: Send chat message
                #
                # sessionKey MUST be per-invocation caller, not "global".
                # OpenClaw uses sessionKey to key its conversation state, so
                # sharing "global" across every Google Chat user and every
                # turn causes cross-contamination: turn N inherits turn N-1's
                # half-finished tool calls, error markers, and (in the
                # multi-user case) other users' history entirely. The
                # AgentCore runtime gives us a stable per-user session_id;
                # use it directly.
                # When the answer was accepted the ORIGINAL run resumes and
                # streams its continuation on this same socket. Sending a new
                # chat.send here would run the user's answer a second time as a
                # fresh prompt — OpenClaw's own claim path returns without
                # queueing for the same reason.
                chat_id = str(uuid.uuid4())
                # Latency clock starts the instant we hand the message to
                # the gateway. final_state event stops it. Captured before
                # ws.send so we don't count our own serialization.
                #
                # One reactive retry per turn, never a loop.
                conflict_retried = False
                chat_send_at = (
                    resolve_started_at if had_pending_question else time.time()
                )
                if answered_pending:
                    # No chat.send: listen for the resumed run. The loop below
                    # ends on the chat `final` event, which that run still
                    # emits, rather than on a chat.send response id.
                    pass
                else:
                    ws.send(json.dumps({
                        "type": "req",
                        "id": chat_id,
                        "method": "chat.send",
                        "params": {
                            "sessionKey": session_id or "default",
                            "message": message,
                            "idempotencyKey": chat_id,
                        },
                    }))

                # Step 4: Collect response events until final.
                # Instrumented to log every event type we see so we can
                # understand what OpenClaw is actually emitting when a turn
                # hangs (CloudWatch only — no secrets leak).
                #
                # Deadline sizing: the enclosing interactive budget is a
                # 15-minute Router Lambda, but the terminal SSE result is now
                # withheld until OpenClaw stops and the final workspace
                # checkpoint is durably pushed. Reserve 350 seconds outside
                # this turn for AgentCore cold start, the bounded proxy restart
                # and 125-second workspace flush, and Chat delivery. Long work
                # that reaches this roughly nine-minute ceiling returns early
                # for the router to promote it to the two-hour job path.
                #
                # OPENCLAW_CHAT_DEADLINE_S env override for escape hatch,
                # clamped to [60, 550] so a misconfig cannot consume the
                # finalization reserve. Explicit async-job overrides retain
                # their independently bounded two-hour ceiling.
                deadline_s = self._resolve_deadline_s(deadline_s)
                deadline = time.time() + deadline_s
                got_final = False
                event_counts: dict = {}
                first_event_types: list = []
                last_state: Optional[str] = None
                # OpenClaw reports the real reason for an aborted chat on the
                # agent lifecycle stream before the chat channel emits only
                # `{state: "aborted", stopReason: "stop"}`. Preserve the
                # lifecycle error so an overflow is not mislabeled as a turn
                # deadline (issue #1461).
                last_lifecycle_error: Optional[str] = None
                # OpenClaw ends its run with an error and starts another one,
                # for example to compact a long chat in the middle of a turn.
                resumed_after_error = False
                chat_aborted = False
                abort_stop_reason: Optional[str] = None
                # Accumulator for streaming assistant deltas that arrive via
                # the agent event channel (OpenClaw >= 2026.4 routes streaming
                # content through `event:agent` with stream="assistant"; the
                # final `event:chat` state=final arrives with an empty message
                # and is now just a completion signal).
                agent_assistant_accum: str = ""
                # True when tool activity arrived after accumulated assistant
                # text. The next assistant delta is a NEW assistant message,
                # not a continuation of the pre-tool narration. Only that
                # terminal segment is returned to Chat (the transcript keeps
                # both messages). This prevents a toolUse assistant block and
                # the final stop block being concatenated into one reply.
                #
                # EVERY path that promotes the accumulator into the reply must
                # check this, not just the success path. While it is set, the
                # accumulator holds text the model wrote BEFORE a tool call —
                # scratchpad by definition, never an answer. The abort and
                # deadline fallbacks below promoted it unconditionally, so a
                # turn that died on a tool shipped exactly the narration the
                # final-event handler suppresses ("Here's how far I got: Now
                # run the batchUpdate."). Covered by test_reply_replay.py.
                assistant_boundary_pending: bool = False
                # SEPARATE from the flag above, and the distinction matters.
                #
                # `assistant_boundary_pending` answers "does the next delta
                # start a NEW message?" — set by any model activity, so
                # segments never fuse.
                #
                # This one answers "is the accumulated text scratchpad?" — set
                # ONLY by genuine tool work. Text followed by a tool call is
                # something the model said on its way to doing something else;
                # text followed by a reasoning or commentary item is still its
                # answer.
                #
                # Review caught these being one flag: any `item` frame then
                # suppressed a COMPLETE answer that happened to be followed by
                # a non-tool progress item — the exact case
                # _is_tool_activity_stream's carve-out exists for, reintroduced
                # while fixing fusion. itemKind() in the pinned bundle emits
                # `analysis` for reasoning and context compaction, so those
                # frames are real, not hypothetical.
                tool_activity_since_text: bool = False
                # The run THIS turn started, learned from the chat.send res
                # (`{"runId": ..., "status": "started"}`). Everything the reply
                # is built from must belong to it.
                #
                # This socket is not private to this turn. The adapter connects
                # as `role: operator` with operator.admin/read/write, so the
                # gateway delivers agent events for runs this turn did not
                # start — including runs in OTHER sessions, and subagent
                # `announce:` runs. Assistant text was accumulated from all of
                # them, so a run that outlived the turn which launched it had
                # its answer returned to whatever turn happened to be listening
                # when it finished.
                #
                # That is not hypothetical. On 2026-08-14 a Docs turn failed at
                # the harness (subagent Bedrock error), kept running, and
                # completed two minutes later; the next turn — a different
                # request, in a DIFFERENT session (6ef59dd1 -> 0093fbb5) — was
                # answered with that stale run's text, and the user's actual
                # request was never processed. A confidently wrong answer is a
                # worse failure than an error, so this fences by run id.
                #
                # A resumed-question turn sends no chat.send, so it never sees
                # a `started` res and would leave this None — and both fences
                # below are gated on it being truthy, so the whole mechanism
                # would be OFF for exactly the turns that listen longest to a
                # socket carrying other runs. Seed it from the run that asked;
                # that is the run resuming, and it is the only run whose output
                # belongs in this reply.
                # Why the run stopped, as the chat channel reported it.
                final_stop_reason: Optional[str] = None
                turn_run_id: Optional[str] = (
                    resumed_run_id if answered_pending else None
                )
                if answered_pending and not turn_run_id:
                    # Fails open, deliberately — an unfenced reply beats no
                    # reply — but it is the pre-fix exposure, so say so.
                    logger.warning(
                        "resumed question carried no run id; this turn's reply "
                        "is not run-fenced"
                    )
                # Counted, not silent: if this is ever large the gateway is
                # delivering someone else's traffic and we want that visible in
                # the turn log rather than inferred from a wrong answer.
                foreign_run_events: int = 0
                # Allow recv() to sit idle for up to 60s between events
                # without raising — long tool calls (web_fetch, model
                # inference on a big prompt) produce gaps with no stream
                # traffic. Was inheriting the 120s connect timeout from
                # create_connection which, combined with the old 120s
                # outer deadline, meant any idle >120s killed the turn
                # with the scratchpad as the final reply.
                #
                # With a control the wait is short instead, so a Stop is seen
                # within a second. An idle timeout keeps any partly received
                # frame, so polling loses nothing.
                ws.settimeout(60 if control is None else STOP_POLL_S)
                user_stopped = False
                while time.time() < deadline:
                    if (
                        control is not None
                        and control.stop_requested
                        and not user_stopped
                    ):
                        user_stopped = True
                        logger.info("stop requested: aborting the run")
                        ws.send(json.dumps({
                            "type": "req",
                            "id": str(uuid.uuid4()),
                            "method": "chat.abort",
                            "params": {"sessionKey": session_id or "default"},
                        }))
                        # The gateway confirms with an `aborted` chat event. If
                        # it never comes, end the turn anyway: the wrapper stops
                        # the gateway, and every tool with it, right after.
                        deadline = min(deadline, time.time() + STOP_GRACE_S)
                    if resumed_frames:
                        # The resumed run's output that arrived while we were
                        # waiting for the question.resolve ack. Drained first
                        # and in order, so the continuation this turn returns
                        # is not missing its opening events.
                        raw = resumed_frames.popleft()
                    else:
                        try:
                            raw = ws.recv()
                        except websocket.WebSocketTimeoutException:
                            # Idle gap, not a failure — outer deadline still
                            # governs. Fall through and let the while loop
                            # re-check time.time().
                            continue
                    msg = json.loads(raw)
                    mtype = msg.get("type")
                    mevent = msg.get("event") if mtype == "event" else None
                    key = f"{mtype}:{mevent}" if mevent else str(mtype)
                    event_counts[key] = event_counts.get(key, 0) + 1
                    if len(first_event_types) < 12:
                        first_event_types.append(key)

                    # DIAGNOSTIC: sample the first frame of every message KIND,
                    # not just `event:agent`.
                    #
                    # The agent-only sampler below is why the adapter's picture
                    # of the protocol has a hole in it. A turn on 2026-08-14
                    # carried 69 `event:task` frames and 1 `event:tick`, none of
                    # which had ever been sampled, so nothing is known about
                    # what they mean. That matters because assistant segments
                    # fused in that same turn ("Now read values." + "It's a
                    # single-column staff directory" -> "values.It's"), and the
                    # task lane is the obvious suspect for the tool activity
                    # that should have separated them.
                    #
                    # Treating those frames as segment boundaries on a guess
                    # could truncate real answers if they are progress ticks
                    # inside one segment, so capture the shape first and change
                    # behaviour second.
                    # Logs the SHAPE, never the values. What is needed here is
                    # which fields a task/tick frame carries, not what the user
                    # was working on — and these payloads can hold spreadsheet
                    # cells, document text and tool arguments. Field names plus
                    # types answer the question; a raw dump would put user
                    # content in CloudWatch to establish a key list.
                    # Only the structural discriminators are echoed by value.
                    _kind_key = f"_seen_kind::{key}"
                    if _kind_key not in event_counts:
                        event_counts[_kind_key] = 1
                        logger.info(
                            "openclaw_kind_shape kind=%s payload=%s data=%s marks=%s",
                            key,
                            _shape_of(msg.get("payload")),
                            # event:agent keeps detail under `data`;
                            # event:task keeps it under `task`.
                            _shape_of(_detail_of(msg.get("payload"))),
                            _structural_marks(msg.get("payload")),
                        )

                    if mtype == "event" and mevent == "agent":
                        # Log the shape of the first event of each stream. Never
                        # the values: they hold replies, reasoning and tool
                        # output.
                        _stream_val = (msg.get("payload", {}) or {}).get("stream")
                        if isinstance(_stream_val, str):
                            _stream_mark = _known_mark("stream", _stream_val)
                            # event_counts is logged too, so its keys must
                            # not hold an unknown value either.
                            _diag_key = f"_seen_stream::{_stream_mark}"
                            if _diag_key not in event_counts:
                                event_counts[_diag_key] = 1
                                logger.info(
                                    "openclaw_event_shape stream=%s data=%s marks=%s",
                                    _stream_mark,
                                    _shape_of(_detail_of(msg.get("payload"))),
                                    _structural_marks(msg.get("payload")),
                                )
                        # Agent events carry streaming content per OpenClaw's
                        # AgentEventSchema: {runId, seq, stream, ts, data}.
                        # We extract:
                        #   stream="assistant" → accumulate the user-visible
                        #     reply (drops markdown formatting later via
                        #     chat_format).
                        #   stream="thinking" → drop (reasoning isn't shown
                        #     to the user and isn't useful for telemetry).
                        #   stream="tool_call" / stream="tool_result" →
                        #     record into tool_calls for the Conversations
                        #     dashboard tab.
                        # Also opportunistically capture `model` whenever
                        # the harness reports it on any event so we can
                        # surface the real model id in agent_messages.
                        agent_payload = msg.get("payload", {})
                        stream = agent_payload.get("stream")
                        data = agent_payload.get("data", {})
                        # Drop events belonging to a run this turn did not
                        # start. Deliberately conservative: it discards only
                        # when BOTH ids are known and they disagree, so an
                        # event without a runId, or a gateway that never names
                        # the run, behaves exactly as before rather than
                        # silently muting the reply.
                        event_run_id = agent_payload.get("runId")
                        if (
                            isinstance(event_run_id, str)
                            and event_run_id
                            and turn_run_id
                            and event_run_id != turn_run_id
                        ):
                            foreign_run_events += 1
                            continue
                        # Lifecycle events carry sessionId/agentId at the
                        # payload top level (streaming events don't) — capture
                        # them wherever they appear so the post-turn transcript
                        # read can find the right file.
                        _sid = agent_payload.get("sessionId")
                        if isinstance(_sid, str) and _sid:
                            observed_session_uuid = _sid
                        _aid = agent_payload.get("agentId")
                        if isinstance(_aid, str) and _aid:
                            observed_agent_id = _aid
                        if isinstance(data, dict):
                            model_hint = data.get("model") or data.get("modelId")
                            if isinstance(model_hint, str) and model_hint:
                                observed_model = model_hint
                            # Token usage may appear on a 'usage' field on
                            # the final assistant event in newer builds.
                            usage = data.get("usage")
                            if isinstance(usage, dict):
                                ti = usage.get("input_tokens") or usage.get("prompt_tokens")
                                to = usage.get("output_tokens") or usage.get("completion_tokens")
                                if isinstance(ti, int):
                                    tokens_in = max(tokens_in, ti)
                                if isinstance(to, int):
                                    tokens_out = max(tokens_out, to)
                        # SEGMENT BOUNDARY — inverted rule, deliberately.
                        #
                        # One assistant message's deltas arrive back-to-back.
                        # So anything that is NOT more assistant content ended
                        # that message, and the next delta starts a new one.
                        #
                        # This used to name the events that count as a
                        # boundary (item/command_output/tool_call with a
                        # tool-ish `kind`). That list was incomplete twice, and
                        # the second time shipped: on 2026-08-16 a quartile
                        # report answered with four fused narration fragments —
                        # 244+131+76+64 = 515 chars, exactly the resp_len in
                        # the turn log. Between those fragments were 22
                        # `thinking` events and `event:task` frames carrying
                        # kind=exec, neither of which was on the list, so the
                        # accumulator never reset and every fragment the model
                        # wrote across six minutes was concatenated into one
                        # reply.
                        #
                        # An allowlist fails toward FUSING (a wrong answer
                        # built from scratchpad). This fails toward SPLITTING
                        # (at worst the last part of an answer), and an unknown
                        # future stream defaults to the safe side.
                        # `lifecycle` and `run_status` are excluded because they
                        # describe the RUN, not the model: a lifecycle error
                        # means the run is dying, and a run_status phase is
                        # workspace plumbing. Neither means the model started a
                        # new message, and treating them as boundaries throws
                        # away the partial text a failed turn is supposed to
                        # show (issue #1461, pinned by
                        # test_context_overflow_abort_is_not_recorded_as_deadline).
                        # Everything else — known or not — is model activity
                        # and ends the segment.
                        if (
                            stream not in ("assistant", "lifecycle", "run_status")
                            and not agent_payload.get("isHeartbeat")
                            and (agent_assistant_accum or response_text)
                        ):
                            assistant_boundary_pending = True
                        if stream not in (
                            "lifecycle", "run_status"
                        ) and not agent_payload.get("isHeartbeat"):
                            resumed_after_error = True
                        if stream == "lifecycle" and isinstance(data, dict):
                            phase = data.get("phase")
                            lifecycle_error = data.get("error")
                            if (
                                phase in {"error", "finishing"}
                                and isinstance(lifecycle_error, str)
                                and lifecycle_error.strip()
                            ):
                                last_lifecycle_error = lifecycle_error.strip()
                                resumed_after_error = False
                        if stream == "assistant" and isinstance(data, dict):
                            # OpenClaw protocol v4 streams assistant text as
                            # `deltaText` (the incremental piece) alongside
                            # `message` (the CUMULATIVE snapshot); `replace=true`
                            # means deltaText replaces the buffer rather than
                            # appends. Protocol v3 used `delta`/`text` for the
                            # increment. Accumulate ONLY an incremental field;
                            # treat `message` as a whole-value snapshot (assign,
                            # never +=) — summing a cumulative field double-counts
                            # and garbles the reply ("H"+"He"+"Hel"…). The agent
                            # event payload is logged by the diagnostic above on
                            # first occurrence, so the live v4 shape is verifiable.
                            replace = data.get("replace") is True
                            increment = (
                                data.get("deltaText")
                                or data.get("delta")
                                or data.get("text")
                                or self._extract_text(data.get("content"))
                            )
                            cumulative = self._extract_text(data.get("message"))
                            if isinstance(increment, str) and increment:
                                agent_assistant_accum = self._accumulate_assistant(
                                    agent_assistant_accum,
                                    increment,
                                    replace,
                                    assistant_boundary_pending,
                                )
                                assistant_boundary_pending = False
                                tool_activity_since_text = False
                            elif isinstance(cumulative, str) and cumulative:
                                agent_assistant_accum = cumulative
                                assistant_boundary_pending = False
                                tool_activity_since_text = False
                        elif stream in ("item", "command_output"):
                            # Newer OpenClaw builds report tool activity as
                            # `item`/`command_output` streams. Tool activity
                            # after accumulated text means the next assistant
                            # delta starts a NEW assistant segment.
                            is_tool_activity = self._is_tool_activity_stream(
                                stream,
                                data,
                            )
                            # Segment splitting is NOT set here: the general
                            # rule above already did it for every non-assistant
                            # stream, heartbeat-guarded. Setting it again here
                            # skipped that guard, so a heartbeat tagged as
                            # item/command_output would have split a live
                            # message and blanked response_text — the
                            # mirror-image bug this rule exists to avoid.
                            # This branch now decides ONE thing: whether the
                            # accumulated text is scratchpad.
                            if (
                                is_tool_activity
                                and not agent_payload.get("isHeartbeat")
                                and (agent_assistant_accum or response_text)
                            ):
                                tool_activity_since_text = True
                                response_text = ""
                            # Native-tool mode (#1138 r12+) reports tool
                            # execution ONLY here — record it so telemetry's
                            # tool_calls and the empty-turn nudge below see
                            # native-mode activity (the legacy tool_call/
                            # tool_result streams stay handled underneath).
                            if stream == "item" and isinstance(data, dict)                                     and data.get("kind") == "tool":
                                self._record_item_tool_event(
                                    data, tool_starts, tool_calls
                                )
                                if control is not None and data.get("phase") == "start":
                                    control.tool_started(
                                        data.get("name"), data.get("meta")
                                    )
                        elif stream == "tool_call" and isinstance(data, dict):
                            # Same boundary rule for protocol-v3 tool events.
                            if agent_assistant_accum or response_text:
                                if not agent_payload.get("isHeartbeat"):
                                    tool_activity_since_text = True
                                    response_text = ""
                            tool_id = (
                                data.get("id")
                                or data.get("toolCallId")
                                or data.get("callId")
                                or str(uuid.uuid4())
                            )
                            tool_starts[tool_id] = {
                                "name": data.get("name") or data.get("tool") or "unknown",
                                "args": data.get("arguments") or data.get("args") or data.get("input"),
                                "started_at": time.time(),
                            }
                            if control is not None:
                                control.tool_started(
                                    tool_starts[tool_id]["name"],
                                    tool_starts[tool_id]["args"],
                                )
                        elif stream == "tool_result" and isinstance(data, dict):
                            if agent_assistant_accum or response_text:
                                if not agent_payload.get("isHeartbeat"):
                                    tool_activity_since_text = True
                                    response_text = ""
                            tool_id = (
                                data.get("id")
                                or data.get("toolCallId")
                                or data.get("callId")
                                or ""
                            )
                            start = tool_starts.pop(tool_id, None)
                            now = time.time()
                            started_at = start["started_at"] if start else now
                            entry = {
                                "name": (start or {}).get("name")
                                or data.get("name")
                                or "unknown",
                                "args": (start or {}).get("args"),
                                "result": data.get("result")
                                or data.get("output")
                                or data.get("content"),
                                # Normalized to the same success/error vocabulary
                                # the item path uses: a raw wire status like
                                # "completed" would otherwise flow straight into
                                # telemetry and the failed-turn summary, which
                                # gate on these exact values.
                                "status": _normalize_tool_status(
                                    data.get("status"), data.get("error")
                                ),
                                "error_text": (
                                    str(data.get("error"))[:2000]
                                    if data.get("error") else None
                                ),
                                "duration_ms": int(max(0, (now - started_at) * 1000)),
                                "started_at": datetime.fromtimestamp(
                                    started_at, tz=timezone.utc
                                ).isoformat(),
                                "finished_at": datetime.fromtimestamp(
                                    now, tz=timezone.utc
                                ).isoformat(),
                            }
                            tool_calls.append(entry)

                    elif mtype == "event" and mevent == "task":
                        # Long-running tool execution reports here, not on the
                        # agent stream: the sampled frame carries
                        # marks={"action": "upserted", "kind": "exec",
                        # "status": "running"}. It is model activity between
                        # assistant messages, so it ends a segment for the same
                        # reason the agent-stream rule above does. `event:tick`
                        # and `event:health` are NOT included — they are
                        # timers, not the model doing something, and a
                        # heartbeat landing mid-stream must never split a
                        # message that is still being written.
                        # Fenced like every other stream that mutates turn
                        # state. This socket is operator-scoped, so a
                        # concurrent subagent's long-running exec emits task
                        # frames here too — and an unfenced one would mark THIS
                        # turn's finished answer as scratchpad and blank
                        # response_text, on the strength of somebody else's
                        # tool call. That is the 2026-08-14 incident's shape,
                        # which is why the agent and chat streams are fenced;
                        # this branch was added without it.
                        #
                        # The id sits one level deeper than on the other
                        # streams (payload.task.runId, not payload.runId).
                        task_payload = msg.get("payload") or {}
                        task_detail = task_payload.get("task")
                        task_run_id = (
                            task_detail.get("runId")
                            if isinstance(task_detail, dict) else None
                        )
                        if (
                            isinstance(task_run_id, str)
                            and task_run_id
                            and turn_run_id
                            and task_run_id != turn_run_id
                        ):
                            foreign_run_events += 1
                            continue
                        # Every task frame counts as work, with no `kind`
                        # check — unlike the item lane, deliberately.
                        #
                        # `item` is a SHARED progress lane: it carries tool
                        # work and also reasoning/commentary, which is why it
                        # has to discriminate. A task frame is not shared —
                        # it exists because the runtime is executing something
                        # on the model's behalf. Only kind="exec" has been
                        # observed, so a future non-exec kind is unproven
                        # either way; the reason not to guess at an allowlist
                        # is that this file has now been wrong twice about
                        # which kinds matter.
                        #
                        # If that turns out wrong, the cost is a finished
                        # answer suppressed as scratchpad. Pinned by
                        # test_a_non_exec_task_frame_is_still_treated_as_work
                        # so the decision is visible rather than implied, and
                        # changing it trips a test.
                        if agent_assistant_accum or response_text:
                            assistant_boundary_pending = True
                            tool_activity_since_text = True
                            response_text = ""

                    elif mtype == "event" and mevent == "chat":
                        payload = msg.get("payload", {})
                        # Same fence as the agent stream, and for a sharper
                        # reason: a chat event carrying `state: "error"` ABORTS
                        # the turn. A subagent's failure arrives on this
                        # channel under its own `announce:v1:...subagent:...`
                        # run id, so one failing subagent killed the parent
                        # turn even though the parent went on to finish the
                        # work. That is what returned "I couldn't complete
                        # that" for a Docs task whose doc was created, and
                        # ownership transferred, two minutes later
                        # (2026-08-14, run 63282254).
                        #
                        # A foreign run's outcome is not this turn's outcome.
                        # If the turn's own run then never reaches final, the
                        # deadline still governs — nothing hangs forever.
                        chat_run_id = payload.get("runId")
                        if (
                            isinstance(chat_run_id, str)
                            and chat_run_id
                            and turn_run_id
                            and chat_run_id != turn_run_id
                        ):
                            foreign_run_events += 1
                            continue
                        state = payload.get("state")
                        last_state = state
                        # Kept for every state, not just aborts. The Artondale
                        # turn ended at `final` while the model's last message
                        # was still stopReason=toolUse — i.e. the run stopped
                        # mid-loop and the report was never built — and there
                        # was no way to tell that from the logs without pulling
                        # the workspace transcript out of S3. One field here
                        # answers it next time.
                        final_stop_reason = (
                            payload.get("stopReason") or final_stop_reason
                        )
                        event_message = payload.get("message")
                        content = event_message.get("content") if isinstance(event_message, dict) else None
                        text = self._extract_text(content) or self._extract_text(event_message)

                        if state == "delta":
                            if text:
                                response_text = text

                        elif state == "final":
                            if text:
                                response_text = text
                            # If chat-channel final arrived empty but we
                            # accumulated content via event:agent, fall back
                            # to the accumulator. Preserves content with
                            # newer OpenClaw builds without regressing older
                            # ones.
                            if (
                                not response_text
                                and agent_assistant_accum
                                and not tool_activity_since_text
                            ):
                                response_text = agent_assistant_accum
                            response_text = self._prefer_terminal_segment(
                                response_text, agent_assistant_accum
                            )
                            got_final = True
                            break

                        elif state == "error" and user_stopped:
                            # The abort surfacing as an error, not a failure.
                            break

                        elif state == "error":
                            err_msg = payload.get("errorMessage", "unknown")
                            err_class = _classify_chat_error(str(err_msg))
                            elapsed_s = max(
                                0, int(time.time() - chat_send_at)
                            )
                            run_id = payload.get("runId")
                            event_sequence = payload.get("seq")
                            visible_response = (
                                response_text or agent_assistant_accum
                            )
                            failure_context = {
                                "phase": "chat_event_error",
                                "last_state": last_state,
                                "elapsed_s": elapsed_s,
                                "deadline_s": deadline_s,
                                "response_chars": len(visible_response),
                                "tool_call_count": len(tool_calls),
                                "active_tool_count": len(tool_starts),
                                "event_counts": event_counts,
                                "first_events": first_event_types,
                            }
                            if isinstance(run_id, str) and run_id:
                                failure_context["run_id"] = run_id
                            if isinstance(event_sequence, int):
                                failure_context["event_sequence"] = (
                                    event_sequence
                                )
                            logger.error(
                                "chat event error: class=%s run_id=%s seq=%s "
                                "response_chars=%d tool_calls=%d "
                                "active_tools=%d elapsed_s=%d deadline_s=%d "
                                "event_counts=%s error=%s",
                                err_class,
                                run_id or "unknown",
                                event_sequence
                                if isinstance(event_sequence, int)
                                else "unknown",
                                len(visible_response),
                                len(tool_calls),
                                len(tool_starts),
                                elapsed_s,
                                deadline_s,
                                json.dumps(
                                    event_counts, separators=(",", ":")
                                ),
                                err_msg,
                            )
                            # Previously returned silently — no failure signal.
                            # This is where OpenClaw's "reply session
                            # initialization conflicted" surfaces, so recording
                            # it is what makes the session-conflict class of
                            # failure visible in agent_failures / the alarm.
                            # Context overflow gets its own class so the caller
                            # can recover it (fresh session) instead of
                            # treating it as a crash. A replay-unsafe incomplete
                            # tool turn is also distinct, but deliberately stays
                            # fail-closed downstream: the upgraded OpenClaw host
                            # already attempted the only safe, tools-disabled
                            # finalization. See _classify_chat_error.
                            err_latency_ms = int(
                                (time.time() - chat_send_at) * 1000
                            )
                            failure_record = {
                                "source": "harness",
                                "severity": "error",
                                "error_class": err_class,
                                "error_message": str(err_msg),
                                "session_id": session_id,
                                "model": observed_model or model_override,
                                "context": failure_context,
                            }
                            # Hold the row back when `process()` may still
                            # recover this turn by replaying it. The predicate
                            # mirrors `_should_retry_upstream` on the result
                            # this branch is about to return, so a deferred row
                            # is exactly a row whose turn gets a second attempt.
                            # `process()` flushes it if that attempt does not
                            # land; nothing else reads it.
                            deferred_failure = (
                                failure_record
                                if (
                                    err_class == "OpenClawChatError"
                                    and not tool_calls
                                    and not tool_starts
                                    and err_latency_ms
                                    <= UPSTREAM_RETRY_MAX_LATENCY_MS
                                )
                                else None
                            )
                            if deferred_failure is None:
                                record_failure(**failure_record)
                            # Never post the accumulated scratchpad narration
                            # as if it were the answer — frame it as a failed
                            # partial (issue #1138 F4).
                            err_text = _frame_failed_partial(
                                self._format_reply(visible_response)
                                if visible_response
                                else "",
                                tool_calls,
                                tool_starts,
                            )
                            # An errored turn can still have burned tokens
                            # before it failed — bill them rather than
                            # reporting a free turn.
                            err_usage = self._read_turn_usage(
                                observed_session_uuid, observed_agent_id,
                                int(chat_send_at * 1000),
                            )
                            if err_usage["model_calls"] > 0:
                                tokens_in = err_usage["input"]
                                tokens_out = err_usage["output"]
                                cache_read = err_usage["cache_read"]
                                cache_write = err_usage["cache_write"]
                            return TurnResult(
                                text=err_text,
                                model=observed_model,
                                tokens_in=tokens_in,
                                tokens_out=tokens_out,
                                cache_read=cache_read,
                                cache_write=cache_write,
                                usage_capture_complete=bool(
                                    err_usage.get("capture_complete")
                                ),
                                latency_ms=err_latency_ms,
                                messages=messages_log,
                                tool_calls=tool_calls,
                                tools_in_flight=len(tool_starts),
                                failed=True,
                                error_class=err_class,
                                deferred_failure=deferred_failure,
                            )

                        elif state == "aborted":
                            chat_aborted = True
                            stop_reason = payload.get("stopReason")
                            if isinstance(stop_reason, str) and stop_reason:
                                abort_stop_reason = stop_reason
                            logger.warning(
                                "chat aborted: stop_reason=%s payload=%s",
                                abort_stop_reason,
                                _shape_of(payload),
                            )
                            break

                    elif mtype == "event" and isinstance(mevent, str) and mevent.startswith("question."):
                        # The agent asked the user a clarifying question.
                        #
                        # Our transport is Google Chat, which is strictly
                        # turn-based: there is no channel to answer a question
                        # WITHIN the turn that asked it. Before 2026-08-05 this
                        # event was counted and then dropped on the floor, so
                        # the gateway blocked waiting for an answer that could
                        # never arrive and the loop spun to the full deadline.
                        # That was the single largest failure source in prod —
                        # 25 turns across 15 users in three days, every one
                        # burning ~9.5 minutes of compute to deliver nothing
                        # (100% of ChatDeadlineExpired* rows carried this event;
                        # no other failure class did).
                        #
                        # Treat it as terminal: surface the question as the
                        # turn's reply so the user can simply answer in their
                        # next message. Matched on the `question.` prefix rather
                        # than the exact `question.requested` so a renamed or
                        # additional question event cannot silently reintroduce
                        # the hang.
                        q_payload = msg.get("payload", {}) or {}
                        q_data = q_payload.get("data")
                        if not isinstance(q_data, dict):
                            q_data = {}
                        # `questions` (PLURAL) is the shape the gateway actually
                        # sends, confirmed from a live payload on 2026-08-15:
                        #
                        #   {"questions": [{"id": ..., "header": ...,
                        #     "question": "...?",
                        #     "options": [{"label": "Yes, finish it now"}, ...]}]}
                        #
                        # The probe below looked for singular `question`/`text`/
                        # `prompt`/`message`/`content` and missed it entirely, so
                        # every structured question the agent asked was replaced
                        # by the generic fallback further down. The user saw "I
                        # need a bit more information to continue" in place of a
                        # real question that already had answer options, could
                        # not answer it, and the agent asked again — a loop that
                        # cost an entire report.
                        question_text = self._render_questions(q_payload) or self._render_questions(q_data)
                        # Legacy/alternate carriers stay as a fallback so a
                        # differently-shaped event is still readable.
                        if not question_text:
                            for source in (q_payload, q_data):
                                for key in ("question", "text", "prompt", "message", "content"):
                                    candidate = self._extract_text(source.get(key))
                                    if candidate:
                                        question_text = candidate
                                        break
                                if question_text:
                                    break
                        if not question_text:
                            question_text = (
                                "I need a bit more information to continue — "
                                "could you clarify what you'd like me to do?"
                            )
                            logger.warning(
                                "question event carried no recognizable text: "
                                "event=%s payload_keys=%s",
                                mevent,
                                sorted(q_payload.keys()),
                            )
                        # Keep any partial answer the agent already streamed, so
                        # work done before the question is not thrown away.
                        prefix = response_text or agent_assistant_accum or ""
                        response_text = (
                            f"{prefix}\n\n{question_text}".strip()
                            if prefix
                            else question_text
                        )
                        logger.info(
                            "question event resolved to a turn reply: event=%s "
                            "elapsed_s=%d had_partial=%s",
                            mevent,
                            max(0, int(time.time() - chat_send_at)),
                            bool(prefix),
                        )
                        # Remember it so the NEXT turn answers it instead of
                        # cancelling it. The gateway holds this question open
                        # (status pending, with expiresAtMs) waiting for
                        # question.resolve; walking away is what left it to be
                        # killed by the next turn's pre-send abort.
                        pending_id = q_payload.get("id")
                        if isinstance(pending_id, str) and pending_id:
                            # `questionId`, per QuestionSchema. This read
                            # `id`, which that closedObject does not even
                            # permit — so every question yielded None, the
                            # id list came back empty, and the resolve was
                            # skipped for a fallback to the abort that started
                            # all of this. The fix shipped as a no-op.
                            #
                            # `id` is still accepted as a fallback so a future
                            # rename degrades instead of silently reverting to
                            # that same no-op.
                            #
                            # POSITION IS PRESERVED, including for entries we
                            # cannot use. The multi-question fallback answers
                            # question N with line N, so dropping a malformed
                            # entry here would silently shift every later
                            # question's answer by one. An unusable entry
                            # keeps its slot with questionId None and is
                            # skipped when the answers are built.
                            pending_questions = []
                            for entry in (q_payload.get("questions") or []):
                                if not isinstance(entry, dict):
                                    pending_questions.append({"questionId": None})
                                    continue
                                qid = entry.get("questionId") or entry.get("id")
                                pending_questions.append({
                                    "questionId": (
                                        qid if isinstance(qid, str) and qid
                                        else None
                                    ),
                                    "header": entry.get("header"),
                                    "question": entry.get("question"),
                                    "options": entry.get("options") or [],
                                    "isOther": entry.get("isOther"),
                                })
                            unusable = sum(
                                1 for q in pending_questions
                                if not q.get("questionId")
                            )
                            if unusable:
                                logger.warning(
                                    "question event carried %d question(s) with "
                                    "no usable id; their slots are held so the "
                                    "others still line up",
                                    unusable,
                                )
                            # The run that asked is the run that resumes. Prefer
                            # what the event says; fall back to this turn's own
                            # run, which is the same run by construction — the
                            # question came from it.
                            asked_by = q_payload.get("runId")
                            if not (isinstance(asked_by, str) and asked_by):
                                asked_by = turn_run_id
                            self._remember_pending_question(
                                session_id, pending_id, pending_questions,
                                asked_by
                            )
                        got_final = True
                        break

                    elif mtype == "res" and msg.get("id") == chat_id:
                        # DIAGNOSTIC (remove after schema discovery): log
                        # which fields the final res payload has, so we can
                        # see if usage / model lives here vs on agent events.
                        if "_seen_chat_res" not in event_counts:
                            event_counts["_seen_chat_res"] = 1
                            logger.info(
                                "openclaw_chat_res_shape payload=%s",
                                _shape_of(msg.get("payload")),
                            )
                        if not msg.get("ok"):
                            error = msg.get("error", {})
                            if (
                                not conflict_retried
                                and _is_reply_session_conflict(error)
                            ):
                                # The wedge the pre-send abort used to guess
                                # at, now handled where it actually shows up.
                                conflict_retried = True
                                logger.warning(
                                    "reply session conflict: aborting the "
                                    "stale session and re-sending once"
                                )
                                chat_id = _abort_and_resend(
                                    ws, session_id, message, model_override
                                )
                                continue
                            logger.error("chat.send error: %s", json.dumps(error)[:500])
                            # Previously returned silently — no failure signal.
                            record_failure(
                                source="harness",
                                severity="error",
                                error_class="OpenClawChatSendError",
                                error_message=json.dumps(error)[:2000],
                                session_id=session_id,
                                model=observed_model or model_override,
                                context={"phase": "chat_send_res"},
                            )
                            return TurnResult(
                                text="I encountered an error processing your message.",
                                model=observed_model,
                                latency_ms=int((time.time() - chat_send_at) * 1000),
                                messages=messages_log,
                                tool_calls=tool_calls,
                                tools_in_flight=len(tool_starts),
                                failed=True,
                                error_class="OpenClawChatSendError",
                            )
                        res_payload = msg.get("payload", {})
                        # Final res may carry the authoritative usage object.
                        usage = res_payload.get("usage")
                        if isinstance(usage, dict):
                            ti = usage.get("input_tokens") or usage.get("prompt_tokens")
                            to = usage.get("output_tokens") or usage.get("completion_tokens")
                            if isinstance(ti, int):
                                tokens_in = max(tokens_in, ti)
                            if isinstance(to, int):
                                tokens_out = max(tokens_out, to)
                        model_field = res_payload.get("model") or res_payload.get("modelId")
                        if isinstance(model_field, str) and model_field:
                            observed_model = model_field
                        status = res_payload.get("status")
                        if status in {"started", "accepted"}:
                            # The gateway names THIS turn's run here. Capture it
                            # so foreign runs on this socket cannot contribute
                            # to the reply — see turn_run_id below.
                            started_run = res_payload.get("runId")
                            if isinstance(started_run, str) and started_run:
                                turn_run_id = started_run
                            continue
                        if status in {"final", "done"}:
                            if (
                                not response_text
                                and agent_assistant_accum
                                and not tool_activity_since_text
                            ):
                                response_text = agent_assistant_accum
                            got_final = True
                            break

            finally:
                ws.close()

        except Exception as exc:
            logger.error("WebSocket error: %s", str(exc)[:500])
            record_failure(
                source="harness",
                severity="error",
                exc=exc,
                session_id=session_id,
                model=model_override,
                context={"phase": "websocket"},
            )
            return TurnResult(
                text="I'm temporarily unable to respond. The agent process may be restarting.",
                model=observed_model,
                messages=messages_log,
                tool_calls=tool_calls,
                tools_in_flight=len(tool_starts),
                failed=True,
                error_class="WebSocketError",
            )

        latency_ms = int((time.time() - chat_send_at) * 1000)

        # Real token usage for this turn (issue #1384 follow-up). Deliberately
        # read HERE — after the event loop, before the empty-turn nudge below
        # recurses — so the nudge leg's transcript window starts after this read
        # and the two legs sum instead of double-counting. The WS-scraped
        # tokens_in/tokens_out above stay as the fallback for a harness that
        # does surface usage on its events; OpenClaw does not.
        turn_usage = self._read_turn_usage(
            observed_session_uuid, observed_agent_id, int(chat_send_at * 1000),
        )
        if turn_usage["model_calls"] > 0:
            tokens_in = turn_usage["input"]
            tokens_out = turn_usage["output"]
            cache_read = turn_usage["cache_read"]
            cache_write = turn_usage["cache_write"]

        def _result(
            text: str,
            *,
            failed: bool = False,
            error_class: Optional[str] = None,
            nudged: bool = False,
            silent: bool = False,
            stopped: bool = False,
        ) -> TurnResult:
            assistant = text or ""
            log = list(messages_log)
            if assistant:
                log.append({"role": "assistant", "content": assistant})
            return TurnResult(
                text=assistant,
                model=observed_model,
                tokens_in=tokens_in,
                tokens_out=tokens_out,
                cache_read=cache_read,
                cache_write=cache_write,
                usage_capture_complete=bool(
                    turn_usage.get("capture_complete")
                ),
                latency_ms=latency_ms,
                messages=log,
                tool_calls=tool_calls,
                tools_in_flight=len(tool_starts),
                failed=failed,
                error_class=error_class,
                nudged=nudged,
                silent=silent,
                stopped=stopped,
            )

        # The person pressed Stop. A run that finished its answer before the
        # abort landed keeps that answer; anything else ends here, ahead of the
        # abort, deadline and empty-reply handling, all of which would report a
        # failure or start more work.
        if user_stopped and not (got_final and response_text.strip()):
            partial = response_text
            if not partial and not tool_activity_since_text:
                partial = agent_assistant_accum
            logger.info(
                "turn stopped by the person: tool_calls=%d in_flight=%d "
                "aborted=%s latency_ms=%d",
                len(tool_calls), len(tool_starts), chat_aborted, latency_ms,
            )
            return _result(
                _stopped_reply(
                    self._format_reply(partial.strip()),
                    tool_calls,
                    tool_starts,
                    private=control is not None and control.private,
                ),
                stopped=True,
            )

        # A lifecycle error is terminal unless OpenClaw subsequently emits a
        # successful final event. Usually chat follows it with `aborted`, but
        # preserve the real cause even if that channel event never arrives and
        # the receive loop instead runs to its deadline. Work after the error
        # means OpenClaw carried on, so such a turn only ran out of time, and the
        # caller can finish it as a background job.
        if chat_aborted or (
            not got_final and last_lifecycle_error and not resumed_after_error
        ):
            if (
                not response_text
                and agent_assistant_accum
                and not tool_activity_since_text
            ):
                response_text = agent_assistant_accum
            error_message = (
                last_lifecycle_error
                or f"chat aborted (stopReason={abort_stop_reason or 'unknown'})"
            )
            error_class = (
                _classify_chat_error(last_lifecycle_error)
                if last_lifecycle_error
                else "OpenClawChatAborted"
            )
            terminal_phase = (
                "chat_aborted" if chat_aborted else "lifecycle_error"
            )
            logger.error(
                "chat failed before final: phase=%s error_class=%s "
                "stop_reason=%s elapsed_s=%d deadline_s=%d event_counts=%s",
                terminal_phase,
                error_class,
                abort_stop_reason or "unknown",
                latency_ms // 1000,
                deadline_s,
                json.dumps(event_counts),
            )
            record_failure(
                source="harness",
                severity="error",
                error_class=error_class,
                error_message=error_message,
                session_id=session_id,
                model=observed_model or model_override,
                context={
                    "phase": terminal_phase,
                    "last_state": last_state,
                    "stop_reason": abort_stop_reason,
                    "elapsed_s": latency_ms // 1000,
                    "deadline_s": deadline_s,
                    "event_counts": event_counts,
                    "first_events": first_event_types,
                },
            )
            return _result(
                _frame_failed_partial(
                    self._format_reply(response_text.strip()), tool_calls, tool_starts
                ),
                failed=True,
                error_class=error_class,
            )

        if not got_final:
            if (
                not response_text
                and agent_assistant_accum
                and not tool_activity_since_text
            ):
                response_text = agent_assistant_accum
            logger.error(
                "chat deadline expired: partial_len=%d accum_len=%d "
                "last_state=%s event_counts=%s first_events=%s",
                len(response_text),
                len(agent_assistant_accum),
                last_state,
                json.dumps(event_counts),
                first_event_types,
            )
            if response_text:
                record_failure(
                    source="harness",
                    severity="warn",
                    error_class="ChatDeadlineExpiredPartial",
                    error_message=(
                        f"chat deadline expired with partial response "
                        f"(last_state={last_state})"
                    ),
                    session_id=session_id,
                    model=observed_model or model_override,
                    context={
                        "phase": "deadline",
                        "last_state": last_state,
                        "elapsed_s": latency_ms // 1000,
                        "deadline_s": deadline_s,
                        "event_counts": event_counts,
                        "first_events": first_event_types,
                    },
                )
                # A partial that never reached a final event is still a
                # failed turn — frame it so it doesn't read as a finished
                # answer (issue #1138 F4).
                return _result(
                    _frame_failed_partial(
                        self._format_reply(response_text.strip()),
                        tool_calls,
                        tool_starts,
                    ),
                    failed=True,
                    error_class="ChatDeadlineExpiredPartial",
                )
            record_failure(
                source="harness",
                severity="error",
                error_class="ChatDeadlineExpired",
                error_message=(
                    f"chat deadline expired without final event "
                    f"(last_state={last_state})"
                ),
                session_id=session_id,
                model=observed_model or model_override,
                context={
                    "phase": "deadline",
                    "last_state": last_state,
                    "elapsed_s": latency_ms // 1000,
                    "deadline_s": deadline_s,
                    "event_counts": event_counts,
                    "first_events": first_event_types,
                },
            )
            return _result(
                "I wasn't able to finish responding in time — the agent "
                "stalled. Please try again in a moment.",
                failed=True,
                error_class="ChatDeadlineExpired",
            )

        logger.info(
            "chat turn ok: resp_len=%d last_state=%s stop_reason=%s "
            "run_id=%s foreign_run_events=%d event_counts=%s "
            "model=%s tokens_in=%d tokens_out=%d cache_read=%d cache_write=%d "
            "latency_ms=%d tool_calls=%d transcript_model_calls=%d",
            len(response_text),
            last_state,
            final_stop_reason or "none",
            turn_run_id or "unknown",
            foreign_run_events,
            json.dumps(event_counts),
            observed_model or "unknown",
            tokens_in,
            tokens_out,
            cache_read,
            cache_write,
            latency_ms,
            len(tool_calls),
            # Exact model round-trip count observed in the transcript. Logged
            # for cross-checking the (heuristic) len(tool_calls)+1 that still
            # feeds agent_messages.model_call_count — not wired in, so the
            # existing metric's history stays comparable.
            turn_usage["model_calls"],
        )

        media_targets = self._read_turn_media_targets(
            observed_session_uuid, observed_agent_id, int(chat_send_at * 1000),
        )
        if media_targets:
            appendix = self._deliver_media_directives(
                media_targets, session_id, observed_model or model_override,
            )
            if appendix:
                response_text = (
                    f"{response_text.rstrip()}\n\n{appendix}"
                    if response_text.strip()
                    else appendix
                )

        if response_text.strip():
            return _result(self._format_reply(response_text.strip()))
        if allow_silent and turn_usage.get("final_silent"):
            # The model chose silence on purpose (e.g. a watcher with nothing
            # new). Not an empty response: no nudge — it would only coax out
            # filler or a second NO_REPLY — and no agent_failures row.
            logger.info(
                "turn ended with the silent reply token — no reply sent "
                "(tool_calls=%d)",
                len(tool_calls),
            )
            return _result("", silent=True)
        # A start with no terminal event is replay-unsafe: the call may have
        # already created the Doc, and tool_starts is emptied by pop() the
        # moment a terminal event lands, so a non-empty tool_starts means
        # genuinely in flight. The no-tools wording does not forbid re-running
        # tools, so nudging here could execute the side effect twice — the same
        # hazard _should_retry_upstream refuses on tools_in_flight. Before
        # 2026-08-09 this case got no nudge either (tool_calls was empty), so
        # skipping preserves the old behavior exactly rather than adding a new
        # risk. Tool work that DID complete keeps its original nudge, whose
        # wording already forbids re-running tools.
        #
        # The `has_tools or` short-circuit is deliberate, and asymmetric with
        # _should_retry_upstream on purpose. A turn can hold BOTH a completed
        # tool call and a second one still in flight; that shape takes the
        # tools branch and nudges, guarded by EMPTY_TURN_NUDGE's "Do not
        # re-run any tools" wording rather than by this gate.
        # _should_retry_upstream is stricter because it replays the USER's
        # original message verbatim — it has no wording of its own to lean
        # on. The nudge sends a prompt this file controls, so the wording IS
        # the guard, and only the no-tools variant (which cannot carry that
        # sentence without asserting work that never happened) needs the hard
        # gate. Tightening this to `not tools_in_flight_now` would also
        # withdraw the nudge from mixed-shape turns that have had it since
        # long before 2026-08-09 — out of scope for this fix. Pinned by
        # test_completed_tool_plus_in_flight_still_gets_tools_nudge.
        has_tools = bool(tool_calls)
        tools_in_flight_now = bool(tool_starts)
        should_nudge = has_tools or not tools_in_flight_now
        if not _is_nudge and should_nudge:
            # The turn produced no user-visible reply — nudge once instead of
            # sending the canned fallback (#1138, observed live on r12).
            # Recursion is bounded by _is_nudge; a short deadline is plenty at
            # direct-Mantle serving speeds.
            #
            # This fired only when tool_calls ran until 2026-08-09, on the
            # theory that a turn with no tool work had nothing to summarize.
            # Prod disagrees: of the EmptyAgentResponse rows since 2026-08-01,
            # every one reached last_state=final, and half of those recorded
            # first_events=["event:chat"] with no res/usage/lifecycle events at
            # all. Those turns never had a tool call, so they never got a
            # nudge — the user just got the canned fallback. They deserve the
            # same one-shot recovery, with wording that does not assert tool
            # work that did not happen (that would invite a SOUL rule 4
            # violation: never fabricate outcomes).
            logger.warning(
                "empty final after %d tool calls — sending one nudge "
                "(variant=%s)",
                len(tool_calls),
                "tools" if has_tools else "no-tools",
            )
            # Iteration telemetry (issue #1161): a nudge fired this turn.
            # Emit a CloudWatch metric (best-effort) so nudge-fire rate is
            # trendable in the AgentCore container log group, which has a
            # runtime-generated suffix a MetricFilter can't attach to.
            # Deliberately the same metric name for both variants so the
            # existing nudge-fire trend stays comparable across this change.
            emit_agent_metric("AgentNudgeFired")
            nudge_prompt = (
                self.EMPTY_TURN_NUDGE
                if has_tools
                else self.EMPTY_TURN_NUDGE_NO_TOOLS
            )
            nudged = self.process(
                nudge_prompt,
                session_id,
                model_override,
                deadline_s=180,
                _is_nudge=True,
                allow_silent=allow_silent,
            )
            # A nudge leg that ALSO ends empty does not come back with empty
            # text — it falls through to the canned fallback below and returns
            # that, which is non-empty. Testing text alone therefore treats
            # every failed nudge as a success, returns early, and skips the
            # outer failure row entirely. Check the error class too, so a nudge
            # that did not actually recover falls through to be recorded once,
            # by this leg, with accurate nudge_* telemetry.
            #
            # Named for what it literally tests, not "recovered": a nudge leg
            # that failed some OTHER way (a ChatDeadlineExpired partial, say)
            # still returns text and still takes this branch. That is correct
            # — the nested leg already recorded its own failure, and
            # failed/error_class propagate through the TurnResult below — but
            # only because this is a "did it come back with something to show
            # the user" test, not a success test.
            nudge_returned_text = bool(nudged.text.strip()) and (
                nudged.error_class != "EmptyAgentResponse"
            )
            # A nudge leg that chose silence (only possible with allow_silent:
            # the first leg ended empty WITHOUT the token) is the model's
            # answer, not a failure. It merges exactly like a recovered reply
            # so the nudge leg's usage, model and messages are not dropped.
            if nudge_returned_text or nudged.silent:
                merged_tools = tool_calls + nudged.tool_calls
                return TurnResult(
                    text=nudged.text,
                    silent=nudged.silent,
                    stopped=nudged.stopped,
                    model=nudged.model or observed_model,
                    # Safe to sum: this leg's transcript window was read before
                    # the nudge was sent, so the nudge's own window starts after
                    # it and the two never cover the same model call.
                    tokens_in=tokens_in + nudged.tokens_in,
                    tokens_out=tokens_out + nudged.tokens_out,
                    cache_read=cache_read + nudged.cache_read,
                    cache_write=cache_write + nudged.cache_write,
                    usage_capture_complete=(
                        bool(turn_usage.get("capture_complete"))
                        and nudged.usage_capture_complete
                    ),
                    latency_ms=int((time.time() - chat_send_at) * 1000),
                    messages=messages_log + nudged.messages,
                    tool_calls=merged_tools,
                    tools_in_flight=len(tool_starts) + nudged.tools_in_flight,
                    failed=nudged.failed,
                    error_class=nudged.error_class,
                    # The nudge fired and recovered a reply — record it so the
                    # dashboard counts this turn in the nudge-fire rate even
                    # though it wrote no agent_failures row.
                    nudged=True,
                )
        if _is_nudge:
            # The nudge leg is an internal recovery attempt, not a user turn.
            # Recording here would write a SECOND row for the same turn, and it
            # would be the misleading one: _is_nudge makes nudge_attempted read
            # false on the very row that proves a nudge happened. Stay silent
            # and let the outer leg record the single accurate row.
            return _result(
                "I processed your message but had no response.",
                failed=True,
                error_class="EmptyAgentResponse",
                nudged=False,
            )
        record_failure(
            source="harness",
            severity="empty_response",
            error_class="EmptyAgentResponse",
            error_message=(
                "Agent reached final state but produced no user-visible text"
            ),
            session_id=session_id,
            model=observed_model or model_override,
            context={
                "last_state": last_state,
                "event_counts": event_counts,
                "first_events": first_event_types,
                # Reaching here means no nudge rescued the turn. Record whether
                # one was even attempted, and which wording — without this, a
                # row that never got a nudge is indistinguishable from one
                # where the nudge fired and the model stayed silent — exactly
                # the ambiguity that made these rows hard to read.
                "nudge_attempted": should_nudge,
                "nudge_variant": (
                    ("tools" if has_tools else "no-tools")
                    if should_nudge
                    else None
                ),
                # Set when the nudge was skipped because a tool call was still
                # in flight and replaying it could double a side effect.
                "nudge_skipped_tools_in_flight": (
                    tools_in_flight_now and not should_nudge
                ),
            },
        )
        # Only reachable on the outer leg (the _is_nudge branch returned
        # above), so nudged mirrors should_nudge: a nudge fired unless it was
        # skipped for a tool still in flight.
        return _result(
            "I processed your message but had no response.",
            failed=True,
            error_class="EmptyAgentResponse",
            nudged=should_nudge,
        )

    @staticmethod
    def _record_item_tool_event(data, tool_starts, tool_calls) -> None:
        """Track a native-mode tool item (stream="item", kind="tool").

        phase="start" registers the call; a later phase ("end"/"error"/
        anything terminal with a status) completes it into tool_calls. The
        item stream is the ONLY place beta.2 reports tool execution when
        toolSearch/code-mode is off, so without this the Conversations tab
        showed zero tool calls and the empty-turn nudge couldn't tell a
        silent WORKING turn from a truly idle one.
        """
        item_id = data.get("itemId") or data.get("toolCallId") or ""
        phase = data.get("phase")
        if phase == "start":
            tool_starts[item_id] = {
                "name": data.get("name") or data.get("title") or "unknown",
                "args": data.get("meta"),
                "started_at": time.time(),
            }
            return
        if phase == "update":
            # Progress on a call that is still running (OpenClaw 2026.12+).
            # Completing it here would count the call twice and hide it from
            # tools_in_flight.
            return
        start = tool_starts.pop(item_id, None)
        now = time.time()
        started_at = start["started_at"] if start else now
        tool_calls.append({
            "name": (start or {}).get("name") or data.get("name") or "unknown",
            "args": (start or {}).get("args"),
            "result": data.get("output") or data.get("result"),
            "status": "error" if (data.get("status") in ("error", "failed")) else "success",
            "error_text": (
                str(data.get("error"))[:2000] if data.get("error") else None
            ),
            "duration_ms": int(max(0, (now - started_at) * 1000)),
            "started_at": datetime.fromtimestamp(started_at, tz=timezone.utc).isoformat(),
            "finished_at": datetime.fromtimestamp(now, tz=timezone.utc).isoformat(),
        })

    # Sent as a one-shot follow-up when a turn completes tool work but ends
    # with no user-visible text (observed live on r12: the model executed
    # every grant, then a provider timeout ate the closing message and the
    # user got the canned empty-response fallback). One nudge only — if the
    # model stays silent twice, the canned fallback stands.
    EMPTY_TURN_NUDGE = (
        "[system-nudge] Your previous turn finished tool work but sent the "
        "user NO reply — they saw nothing. Send the user-facing summary of "
        "what you just did (and its outcome) now, as plain text. Do not "
        "re-run any tools unless something genuinely failed."
    )

    # Same one-shot recovery for a turn that ended empty having run NO tools.
    # Worded so it cannot be read as "summarize your work": there was none, and
    # inviting a summary here would be inviting fabrication (SOUL rule 4).
    EMPTY_TURN_NUDGE_NO_TOOLS = (
        "[system-nudge] Your previous turn ended without sending the user any "
        "reply — they saw nothing at all. Answer their most recent message "
        "now, as plain text. If you cannot answer it, say so plainly and say "
        "what you need in order to. Do not describe any work or tool call you "
        "did not actually perform."
    )

    @staticmethod
    def _resolve_deadline_s(override) -> int:
        """Resolve the turn deadline in seconds.

        `override` is the payload-supplied deadline from the async-job runner
        (#1138): the promoted job leg holds the SSE stream for up to 2 hours,
        so the override clamps to [60, 7200] (ceiling approved 2026-07-07).
        Interactive turns send no override and keep the env-var/default path
        clamped to [60, 550]. This leaves at least 350 seconds of the Router
        Lambda's 15-minute ceiling for cold start, a bounded proxy restart,
        final workspace persistence, and response delivery. Garbage values
        degrade to the 550s default, never raise.
        """
        default_deadline_s = 550
        if override is not None:
            try:
                return max(60, min(7200, int(override)))
            except (TypeError, ValueError):
                return default_deadline_s
        try:
            value = int(os.environ.get(
                "OPENCLAW_CHAT_DEADLINE_S",
                str(default_deadline_s),
            ))
        except ValueError:
            value = default_deadline_s
        return max(60, min(550, value))

    @staticmethod
    def _accumulate_assistant(
        accum: str,
        increment: str,
        replace: bool,
        boundary_pending: bool,
    ) -> str:
        """Append a streamed assistant increment to the turn accumulator.

        `replace` resets the buffer (protocol v4 replace-mode delta).
        `boundary_pending` means tool activity separated this increment from
        the previously accumulated text — i.e. OpenClaw started a NEW
        assistant message. The earlier text was pre-tool narration, so replace
        it and return only the terminal assistant block to Chat.
        Increments within one segment must never get separators; the caller
        only sets `boundary_pending` on tool events.
        """
        if replace:
            return increment
        if boundary_pending:
            return increment
        return accum + increment

    @staticmethod
    def _prefer_terminal_segment(chat_text: str, accum: str) -> str:
        """Undo the gateway's fusion of a turn's assistant text blocks.

        The accumulator above already isolates the terminal segment. The chat
        channel's `final` payload does not: it carries EVERY assistant text
        block the turn produced, concatenated into one string with no
        separator, and `state == "final"` assigns it over the accumulator.

        Measured 2026-09-06, dev run a33a3f92 — a 54-tool-call turn whose six
        assistant messages (five ending stopReason=toolUse) arrived as one
        1630-char reply that read
        "...fix that written file.Let me just avoid the script...". resp_len
        matched the sum of all six blocks exactly.

        This was invisible to ReplyIsTheAnswerOnly for two years' worth of
        replays because FakeGateway's final carries no message text, so those
        tests never reached this assignment at all — see
        FusedChatFinalDoesNotOverrideTheTerminalSegment, which scripts the
        production shape.

        Deliberately narrow: it fires ONLY when the chat text is a strict
        superset that ENDS WITH the accumulated terminal segment, which is
        what fusion looks like and what nothing else does. An empty
        accumulator, an equal string, or any text that merely contains the
        segment elsewhere is returned untouched, so a gateway that sends a
        clean final — or one whose final is genuinely richer than what we
        accumulated — keeps winning.
        """
        if not chat_text or not accum:
            return chat_text
        if chat_text == accum:
            return chat_text
        if not chat_text.endswith(accum):
            return chat_text
        logger.info(
            "chat final was the turn's fused assistant text (%d chars); "
            "delivering the terminal segment only (%d chars)",
            len(chat_text),
            len(accum),
        )
        return accum

    @staticmethod
    def _render_questions(payload: object) -> str:
        """Render a `question.requested` payload's `questions` list for Chat.

        The gateway sends the agent's structured ask as
        `{"questions": [{"question": "...?", "header": ..., "options":
        [{"label": "..."}]}]}`. Options are included because they are the
        answer set the agent is waiting on — dropping them leaves the user
        guessing at what a valid reply looks like, which is most of why the
        question loop was unanswerable.
        """
        if not isinstance(payload, dict):
            return ""
        questions = payload.get("questions")
        if not isinstance(questions, list):
            return ""

        blocks = []
        for entry in questions:
            if isinstance(entry, str):
                blocks.append(entry.strip())
                continue
            if not isinstance(entry, dict):
                continue
            text = ""
            for key in ("question", "text", "prompt"):
                value = entry.get(key)
                if isinstance(value, str) and value.strip():
                    text = value.strip()
                    break
            if not text:
                continue
            labels = []
            options = entry.get("options")
            if isinstance(options, list):
                for option in options:
                    if isinstance(option, str) and option.strip():
                        labels.append(option.strip())
                    elif isinstance(option, dict):
                        label = option.get("label") or option.get("value")
                        if isinstance(label, str) and label.strip():
                            labels.append(label.strip())
            if labels:
                text += "\n" + "\n".join(f"- {label}" for label in labels)
            blocks.append(text)

        return "\n\n".join(block for block in blocks if block)

    @staticmethod
    def _is_tool_activity_stream(stream: object, data: object) -> bool:
        """Return whether an event separates assistant messages around a tool.

        ``item`` is a shared progress lane in OpenClaw: it carries executable
        tool-like work, but also commentary and lifecycle plumbing. Treating
        every item as a tool boundary can discard an already-complete terminal
        answer when a non-tool progress item arrives immediately before the
        final chat event.
        """
        if stream == "command_output":
            return True
        if stream != "item" or not isinstance(data, dict):
            return False
        return data.get("kind") in {
            "tool",
            "command",
            "command_output",
            "patch",
            "search",
            "api",
        }

    @staticmethod
    def _extract_text(content) -> str:
        """Recursively extract text from OpenClaw content blocks."""
        if isinstance(content, str):
            try:
                parsed = json.loads(content)
                return OpenClawAdapter._extract_text(parsed)
            except (json.JSONDecodeError, TypeError):
                return content
        if isinstance(content, list):
            parts = []
            for block in content:
                if isinstance(block, dict) and block.get("type") == "text":
                    parts.append(block.get("text", ""))
                elif isinstance(block, str):
                    parts.append(block)
            # Join DISTINCT text blocks with a blank line. The model emits a
            # short narration text block before each tool call, so a single
            # assistant message often carries several text blocks interleaved
            # with tool_use blocks. Concatenating them with no separator
            # produced runs like "...in Plaud.Good, done. Let's read the
            # file.Now getting..." (issue #1138 F4). Blank-line join keeps each
            # block readable; empties are dropped so we never emit a leading or
            # trailing separator.
            return "\n\n".join(p for p in parts if p and p.strip())
        return str(content) if content else ""

    def health(self) -> bool:
        """Check if the OpenClaw gateway is responsive."""
        return self._ready

    def shutdown(self) -> None:
        """Stop the gateway and every tool/background child in its process group."""
        self._ready = False
        if self._process:
            logger.info("Stopping OpenClaw gateway")
            group_id = self._process_group_id
            if isinstance(group_id, int) and group_id > 1:
                try:
                    os.killpg(group_id, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                try:
                    if self._process.poll() is None:
                        self._process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    pass
                # The group leader can exit while a tool/background child
                # ignores SIGTERM. Always kill the whole group after the
                # bounded grace; ESRCH proves it was already gone.
                try:
                    os.killpg(group_id, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                if self._process.poll() is None:
                    self._process.wait(timeout=10)
                _wait_for_process_group_quiescence(group_id)
            elif self._process.poll() is None:
                self._process.terminate()
                try:
                    self._process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    self._process.kill()
                    self._process.wait(timeout=10)
        self._process = None
        self._process_group_id = None
