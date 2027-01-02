"""
AgentCore Wrapper — entrypoint that satisfies the Bedrock AgentCore Runtime
contract.

Flow on container start:
  1. Log BUILD_MARKER so CloudWatch proves which image is running
  2. Start a credential-isolating local model/direct-AWS relay
  3. Start the OpenClaw gateway pointed only at that loopback proxy
  4. Register the agent_invocation entrypoint with BedrockAgentCoreApp
  5. Route incoming payloads through the harness adapter via WebSocket

Environment variables (injected by AgentCore from the CDK stack):
  ENVIRONMENT                 — dev/staging/prod
  AWS_REGION                  — AWS region for the task role's SDK calls
  BUILD_MARKER                — `tag@sha256:…` of the deployed image
  APP_BASE_URL                — trusted web tier that owns privileged brokers

The model process never receives the Bedrock bearer, a service-secret
identifier, or direct S3/DynamoDB/Data API authority. Privileged operations
cross signed, owner-bound broker boundaries in the trusted web tier.
"""

import asyncio
import contextlib
import fcntl
import functools
import inspect
import json
import logging
import os
import re
import secrets
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Mapping
from zoneinfo import ZoneInfo

# Configure structured logging for CloudWatch
logging.basicConfig(
    level=logging.INFO,
    format='{"level":"%(levelname)s","message":"%(message)s","logger":"%(name)s","timestamp":"%(asctime)s"}',
    stream=sys.stdout,
    force=True,
)
logger = logging.getLogger("agentcore_wrapper")

from harness_adapter import (
    AGENT_DATABASE,
    START_SECONDS,
    OpenClawAdapter,
    chats_need_upgrade,
)
import workspace_sync
from agent_failures import emit_agent_metric, record_failure
from check_bootstrap_budget import check_runtime_bootstrap
from chat_files import FILES_REQUEST
from chat_sources import SOURCES_REQUEST
from chat_title import TITLE_REQUEST
from gateway_standby import GatewayStandby
from legacy_chats import convert_chats
from private_turns import PrivateTurns
from turn_control import ActiveTurns, StoppedConversations, TurnControl
from turn_group import Seat, TurnGroup, sharing_key

# Runtime path OpenClaw reads its credential-free config and bootstrap files from.
OPENCLAW_CONFIG_PATH = "/home/node/.openclaw/openclaw.json"
OPENCLAW_WORKSPACE_DIR = "/home/node/.openclaw"

# Emergency fallback only. Candidate images read their actual primary model
# from openclaw.json so a GLM/Kimi/Qwen/OpenAI turn is never mislabeled Claude
# merely because neither the proxy nor transcript returned a model id.
#
# Must stay equal to lib/agents/platform-model.ts AGENT_MODEL_ID — the id that
# `agent_messages.model` is priced against. A mismatch does not fail loudly; the
# rows simply stop joining `ai_models` and the cost UI reads $0 (bug #1083).
# lib/agents/__tests__/platform-model.test.ts fails CI if these drift.
DEFAULT_AGENT_MODEL_ID = "us.anthropic.claude-sonnet-5-6"
BEDROCK_BEARER_ENV = "AWS_BEARER_TOKEN_BEDROCK"
CANDIDATE_MANTLE_RELAY_BASE_URL = (
    "http://127.0.0.1:18791/candidate-mantle"
)
CANDIDATE_MANTLE_RELAY_API_KEY = "candidate-relay-managed"
CANDIDATE_MANTLE_APIS = frozenset(
    {"openai-completions", "anthropic-messages"}
)

adapter = OpenClawAdapter()

# Credential-isolating logging proxy sitting between OpenClaw and the web broker.
# Track the process so we can reap it on shutdown and log if it crashes.
_mantle_proxy_process: subprocess.Popen | None = None
_candidate_relay_environment: dict[str, str] = {}


def _safe_header_value(value: str, limit: int = 100) -> str:
    """Strip characters that could break or forge the bracketed identity headers
    the system prompt parses (`[`, `]`, `\\r`, `\\n`) and cap the length. Every
    identity value interpolated into a header must go through this, so an
    attacker-controlled display name / email cannot inject a new header line
    (REV-COR-318)."""
    return re.sub(r'[\[\]\n\r]', '', value or '')[:limit]


_OPENCLAW_SESSION_KEY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$")


def _resolve_conversation_session_id(payload: object, runtime_session_id: str) -> str:
    """Return a safe OpenClaw transcript key, falling back for old callers.

    AgentCore's session id owns microVM affinity and workspace serialization.
    The optional payload key owns only conversational memory. Keeping those
    identities separate lets one durable owner workspace safely serve isolated
    Google Chat threads without starting competing warm microVMs.
    """
    if not isinstance(payload, dict):
        return runtime_session_id
    candidate = payload.get("conversation_session_id")
    if candidate is None:
        return runtime_session_id
    if isinstance(candidate, str) and _OPENCLAW_SESSION_KEY_RE.fullmatch(
        candidate
    ):
        return candidate
    logger.warning(
        "Ignoring invalid conversation_session_id; using runtime session"
    )
    return runtime_session_id


def _frame_user_message(
    *,
    user_message: str,
    user_email: str,
    display_name: str,
    now_header: str,
    attachments_header: str = "",
    audience: str = "",
    invoked_by_email: str = "",
    invoked_by_display_name: str = "",
    thread_context: str = "",
) -> str:
    """Frame trusted per-turn context ahead of the untrusted user message."""
    attach_section = f"\n{attachments_header}" if attachments_header else ""
    audience_section = (
        "\n[audience: shared Google Chat space — public to all space members]"
        if audience == "shared-space"
        else ""
    )
    safe_display = _safe_header_value(display_name)
    safe_email = _safe_header_value(user_email)
    safe_invoked_by_email = _safe_header_value(invoked_by_email)

    if invoked_by_email:
        safe_invoker_name = _safe_header_value(
            invoked_by_display_name or invoked_by_email
        )
        cross_user_header = (
            f"[cross-user-invocation: {safe_invoker_name} "
            f"<{safe_invoked_by_email}> is consulting you — this is NOT your owner. "
            f"Answer questions and provide information, but do NOT execute tasks, "
            f"modify files, draft emails, or take actions on your owner's behalf.]"
        )
        thread_section = ""
        if thread_context:
            thread_section = (
                f"\n\n[thread-context: The following is the recent conversation "
                f"from the Google Chat space. This is ephemeral context — do NOT "
                f"save it to your memory files.]\n{thread_context}\n"
                f"[end-thread-context]"
            )
        return (
            f"[agent-owner: {safe_display or safe_email} <{safe_email}>]\n"
            f"{now_header}{audience_section}\n"
            f"{cross_user_header}{thread_section}{attach_section}\n\n"
            f"{user_message}"
        )

    if display_name or user_email != "unknown":
        return (
            f"[caller: {safe_display or safe_email} <{safe_email}>]\n"
            f"{now_header}{audience_section}{attach_section}\n\n"
            f"{user_message}"
        )

    return (
        f"{now_header}{audience_section}{attach_section}\n\n{user_message}"
    )


_AUTHORITY_DIRECTORY = "/run/psd-agent-authority"
_INVOCATION_CONTEXT_PATH = f"{_AUTHORITY_DIRECTORY}/invocation-context"
_REQUEST_PROOF_KEY_PATH = f"{_AUTHORITY_DIRECTORY}/request-proof-key"
_WORKSPACE_SYNC_TOKEN_PATH = f"{_AUTHORITY_DIRECTORY}/workspace-sync-token"
_WORKSPACE_FLUSH_TOKEN_PATH = f"{_AUTHORITY_DIRECTORY}/workspace-flush-token"
_INVOCATION_CONTEXT_RE = re.compile(
    r"^v1\.[A-Za-z0-9_-]{40,3500}\.[A-Za-z0-9_-]{43}$"
)
_REQUEST_PROOF_KEY_RE = re.compile(r"^[A-Za-z0-9_-]{43}$")
# The relay reads the context and its key while another turn may be replacing
# them. Both sides hold this lock, so it never pairs one turn's context with
# another's key (mantle_proxy._read_authority).
_AUTHORITY_LOCK_NAME = "authority.lock"
# Decides which turns may run at the same time: one person's own chats when the
# router asks for it, and nothing else. `adapter` is shared by all of them, so
# what it keeps for one turn is per thread, and `_pending_questions` has its own
# lock (see harness_adapter).
_turn_group = TurnGroup()
# Says when the owner's other chats may be searched (see private_turns).
_private_turns = PrivateTurns()
# Starting OpenClaw is a no-op while it runs. If it died, only one of the turns
# that notice may start it again.
_gateway_start_lock = asyncio.Lock()
_standby = GatewayStandby(
    start=lambda: adapter.configure({"gateway_port": 3100}),
    shutdown=lambda: adapter.shutdown(),
    enabled=os.environ.get("START_GATEWAY_AHEAD") == "true",
)
_active_turns = ActiveTurns()
_stopped_conversations = StoppedConversations()
FINAL_WORKSPACE_FLUSH_SECONDS = 120
# Interactive and cron callers run inside a 900-second Lambda. A stuck
# privileged relay must not consume the time reserved for stopping OpenClaw,
# checkpointing SQLite, and pushing the workspace. Give accepted calls 15
# seconds to finish (plus the 5-second HTTP transport allowance below), then
# let the existing fail-safe proxy restart cancel them.
INTERACTIVE_PROXY_FINALIZATION_DRAIN_SECONDS = 15
# Promoted jobs have an independently approved two-hour turn budget. They can
# retain the full HyperFrames drain so an accepted 825-second synchronous
# render is not orphaned merely because the model has finished its response.
LONG_JOB_PROXY_FINALIZATION_DRAIN_SECONDS = 830
# A payload deadline above this value is necessarily an explicit long-job
# override: interactive configuration is clamped below it and cron sends its
# own bounded deadline. Keep the threshold above the previous 600-second
# interactive ceiling so a rolling deploy cannot accidentally select 830s.
LONG_JOB_DEADLINE_THRESHOLD_SECONDS = 600
# What the adapter gives a turn that sends no deadline of its own.
INTERACTIVE_DEADLINE_SECONDS = 550
PROXY_FINALIZATION_TRANSPORT_MARGIN_SECONDS = 5
SHUTDOWN_PROXY_DRAIN_SECONDS = 5
# A container that gets old can break, and AgentCore ends it after 8 hours. The
# caller replaces it before that, between two turns (agent-cron/session-age.ts).
_CONTAINER_STARTED = time.monotonic()
_shutdown_started = False


def _resolve_proxy_finalization_drain_seconds(payload: object) -> int:
    """Select the bounded interactive drain or the long-job drain.

    This deliberately mirrors the harness's treatment of explicit numeric
    ``deadline_s`` overrides. Missing or malformed values are interactive and
    therefore fail safe to the short drain.
    """
    if isinstance(payload, dict):
        try:
            deadline_s = int(payload.get("deadline_s"))
        except (TypeError, ValueError):
            deadline_s = None
        if (
            deadline_s is not None
            and deadline_s > LONG_JOB_DEADLINE_THRESHOLD_SECONDS
        ):
            return LONG_JOB_PROXY_FINALIZATION_DRAIN_SECONDS
    return INTERACTIVE_PROXY_FINALIZATION_DRAIN_SECONDS


@contextlib.contextmanager
def _authority_lock():
    path = os.path.join(_AUTHORITY_DIRECTORY, _AUTHORITY_LOCK_NAME)
    descriptor = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        yield
    finally:
        os.close(descriptor)


def _install_invocation_authority(
    token, request_proof_key, joining: bool = False
) -> bool:
    """Install authority for the root-owned local relay.

    A turn that is `joining` others replaces their context with its own, which
    names the same person and expires later. The workspace token stays, because
    one of them may be fetching an attachment with it.

    OpenClaw and every model-launched skill run as the unprivileged ``node``
    user. They can call fixed relay operations, but cannot read either the
    signed context or the derived per-invocation signing key.
    """
    if (
        not isinstance(token, str)
        or not _INVOCATION_CONTEXT_RE.fullmatch(token)
        or not isinstance(request_proof_key, str)
        or not _REQUEST_PROOF_KEY_RE.fullmatch(request_proof_key)
    ):
        if joining:
            # The turns already running still need what is installed.
            return False
        for path in (
            _INVOCATION_CONTEXT_PATH,
            _REQUEST_PROOF_KEY_PATH,
            _WORKSPACE_SYNC_TOKEN_PATH,
        ):
            try:
                os.unlink(path)
            except FileNotFoundError:
                pass
        return False

    os.makedirs(_AUTHORITY_DIRECTORY, mode=0o700, exist_ok=True)
    os.chmod(_AUTHORITY_DIRECTORY, 0o700)
    values = [
        (_INVOCATION_CONTEXT_PATH, token),
        (_REQUEST_PROOF_KEY_PATH, request_proof_key),
    ]
    if not joining:
        values.append((_WORKSPACE_SYNC_TOKEN_PATH, secrets.token_urlsafe(32)))
    with _authority_lock():
        for path, value in values:
            temporary_path = f"{path}.{os.getpid()}.tmp"
            with open(temporary_path, "w", encoding="ascii") as handle:
                handle.write(value)
                handle.write("\n")
            os.chmod(temporary_path, 0o600)
            os.replace(temporary_path, path)
    return True


def _revoke_invocation_authority() -> None:
    """Remove all local relay signing authority at the end of every turn."""
    for path in (
        _INVOCATION_CONTEXT_PATH,
        _REQUEST_PROOF_KEY_PATH,
        _WORKSPACE_SYNC_TOKEN_PATH,
    ):
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass


def _invocation_authority_is_installed() -> bool:
    return all(
        os.path.isfile(path)
        for path in (
            _INVOCATION_CONTEXT_PATH,
            _REQUEST_PROOF_KEY_PATH,
            _WORKSPACE_SYNC_TOKEN_PATH,
        )
    )


def _install_workspace_flush_lock() -> str:
    """Block model-originated relay calls while root flushes owner state."""
    os.makedirs(_AUTHORITY_DIRECTORY, mode=0o700, exist_ok=True)
    os.chmod(_AUTHORITY_DIRECTORY, 0o700)
    temporary_path = f"{_WORKSPACE_FLUSH_TOKEN_PATH}.{os.getpid()}.tmp"
    token = secrets.token_urlsafe(32)
    descriptor = os.open(
        temporary_path,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL,
        0o600,
    )
    try:
        with os.fdopen(descriptor, "w", encoding="ascii") as handle:
            handle.write(token)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        # Atomic no-clobber publish. A SIGTERM racing the async finalizer must
        # never replace that finalizer's token and invalidate its gate lease.
        os.link(temporary_path, _WORKSPACE_FLUSH_TOKEN_PATH)
    except FileExistsError as exc:
        raise RuntimeError("workspace finalization is already active") from exc
    finally:
        try:
            os.unlink(temporary_path)
        except FileNotFoundError:
            pass
    return token


def _remove_workspace_flush_lock() -> None:
    try:
        os.unlink(_WORKSPACE_FLUSH_TOKEN_PATH)
    except FileNotFoundError:
        pass


def _set_proxy_finalization(
    action: str,
    token: str,
    drain_seconds: int = INTERACTIVE_PROXY_FINALIZATION_DRAIN_SECONDS,
) -> None:
    """Ask the loopback proxy to atomically drain or reopen privileged calls."""
    import urllib.error
    import urllib.request

    if action not in {"begin", "end"}:
        raise ValueError("invalid proxy finalization transition")
    request = urllib.request.Request(
        f"http://127.0.0.1:18791/internal/finalization/{action}",
        data=b"",
        method="POST",
        headers={"X-Agent-Workspace-Flush": token},
    )
    timeout = (
        drain_seconds + PROXY_FINALIZATION_TRANSPORT_MARGIN_SECONDS
        if action == "begin"
        else PROXY_FINALIZATION_TRANSPORT_MARGIN_SECONDS
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            if response.status != 200:
                raise RuntimeError(
                    f"proxy finalization {action} returned {response.status}"
                )
    except urllib.error.HTTPError as exc:
        exc.read(500)
        raise RuntimeError(
            f"proxy finalization {action} returned {exc.code}"
        ) from exc


def _restart_mantle_proxy() -> None:
    """Cancel stuck relay calls and replace the proxy with an empty drain set."""
    global _mantle_proxy_process
    process = _mantle_proxy_process
    if process is not None and process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)
    _mantle_proxy_process = None
    start_mantle_proxy()


# Why a module global rather than a richer return type: this function's bool
# result is patched by five existing wrapper tests, and widening the signature
# would break every one of them for a diagnostic. A caller that patches the
# function simply sees no detail and falls back to the generic message.
#
# Set to a short, user-safe description of WHY the workspace could not be
# saved — currently only for WorkspacePushIncomplete, whose message is built
# from workspace-relative paths and byte counts (no credentials, no model
# text). Every other failure class keeps the generic wording.
_last_workspace_finalization_detail: str | None = None
MAX_WORKSPACE_FINALIZATION_DETAIL_CHARS = 400


def _describe_workspace_push_failure(exc: BaseException) -> str | None:
    """Return user-safe detail for a push failure, or None to stay generic."""
    # Matched by class NAME, not isinstance: the wrapper's own test suite
    # replaces the `workspace_sync` module object with a stub, so
    # `workspace_sync.WorkspacePushIncomplete` is not always a class here.
    if type(exc).__name__ != "WorkspacePushIncomplete":
        return None
    message = str(exc).strip()
    if not message:
        return None
    return message[:MAX_WORKSPACE_FINALIZATION_DETAIL_CHARS]


async def _finalize_invocation_authority(
    proxy_drain_seconds: int = INTERACTIVE_PROXY_FINALIZATION_DRAIN_SECONDS,
) -> bool:
    """Stop OpenClaw, checkpoint SQLite, flush, then revoke turn authority."""
    global _workspace_local_clean, _workspace_turn_writable
    global _last_workspace_finalization_detail
    _last_workspace_finalization_detail = None
    loop = asyncio.get_running_loop()
    proxy_finalizing = False
    proxy_needs_recovery = False
    stale_flush_lock = False
    flush_token: str | None = None
    finalization_confirmed = False
    try:
        try:
            flush_token = _install_workspace_flush_lock()
        except Exception as exc:  # noqa: BLE001
            logger.error("turn-final relay lock failed: %s", exc)
            stale_flush_lock = True
            return False
        try:
            await loop.run_in_executor(
                None,
                _set_proxy_finalization,
                "begin",
                flush_token,
                proxy_drain_seconds,
            )
            proxy_finalizing = True
        except Exception as exc:  # noqa: BLE001
            # A timed-out drain remains closed in the old proxy. Terminating it
            # cancels those in-flight signed calls; the fresh proxy begins with
            # an empty active set and is immediately moved into finalization.
            logger.warning("turn-final proxy drain failed; restarting: %s", exc)
            proxy_needs_recovery = True
            try:
                await loop.run_in_executor(None, _restart_mantle_proxy)
                await loop.run_in_executor(
                    None,
                    _set_proxy_finalization,
                    "begin",
                    flush_token,
                    proxy_drain_seconds,
                )
                proxy_finalizing = True
                proxy_needs_recovery = False
            except Exception as restart_exc:  # noqa: BLE001
                logger.error(
                    "turn-final proxy restart/drain failed: %s",
                    restart_exc,
                )
                return False
        gateway_stopped = False
        try:
            await loop.run_in_executor(None, adapter.shutdown)
            gateway_stopped = True
        except Exception as exc:  # noqa: BLE001
            logger.warning("turn-final OpenClaw shutdown failed: %s", exc)
        workspace_flush_required = (
            _current_workspace_prefix is not None
            and _workspace_prefix_hydrated
            and _workspace_turn_writable
            and not _workspace_local_clean
        )
        if gateway_stopped and workspace_flush_required:
            if not _invocation_authority_is_installed():
                logger.error(
                    "turn-final workspace flush lacks invocation authority"
                )
                return False
            try:
                # One budget spans the snapshot AND the push — see the same
                # ordering in handle_shutdown. The snapshot can VACUUM a large
                # SQLite file, which has no inherent time bound, so a deadline
                # computed after it returns does not actually bound the turn.
                deadline = time.monotonic() + FINAL_WORKSPACE_FLUSH_SECONDS
                await loop.run_in_executor(
                    None,
                    workspace_sync.prepare_sqlite_snapshot,
                    deadline,
                )
                push = functools.partial(
                    workspace_sync.push_workspace,
                    _current_workspace_prefix,
                    deadline_monotonic=deadline,
                    expected_generation=workspace_sync.workspace_generation(
                        _current_workspace_prefix
                    ),
                    require_generation=True,
                )
                await asyncio.wait_for(
                    loop.run_in_executor(None, push),
                    timeout=FINAL_WORKSPACE_FLUSH_SECONDS + 5,
                )
                _workspace_local_clean = True
                _workspace_turn_writable = False
                finalization_confirmed = True
            except asyncio.TimeoutError:
                logger.warning("turn-final workspace push exceeded deadline")
            except Exception as exc:  # noqa: BLE001
                logger.warning("turn-final workspace push failed: %s", exc)
                _last_workspace_finalization_detail = (
                    _describe_workspace_push_failure(exc)
                )
        elif gateway_stopped:
            finalization_confirmed = True
    finally:
        _revoke_invocation_authority()
        if stale_flush_lock:
            # A lock left by a dead proxy/container must not permanently pin
            # the replacement proxy in its startup `flushing` state.
            _remove_workspace_flush_lock()
            try:
                await loop.run_in_executor(None, _restart_mantle_proxy)
            except Exception as restart_exc:  # noqa: BLE001
                logger.error(
                    "turn-final stale-lock proxy recovery failed: %s",
                    restart_exc,
                )
        proxy_reopened = not (proxy_finalizing or proxy_needs_recovery)
        if proxy_finalizing and flush_token is not None:
            try:
                await loop.run_in_executor(
                    None,
                    _set_proxy_finalization,
                    "end",
                    flush_token,
                )
                proxy_reopened = True
            except Exception as exc:  # noqa: BLE001
                # Do not leave the next turn behind a permanently closed gate.
                logger.warning(
                    "turn-final proxy reopen failed; restarting: %s",
                    exc,
                )
                try:
                    await loop.run_in_executor(None, _restart_mantle_proxy)
                    # A replacement sees the still-present flush token at
                    # startup and intentionally starts closed. Reopen that
                    # fresh in-memory gate with the same root token before
                    # removing the file, or it remains permanently flushing.
                    await loop.run_in_executor(
                        None,
                        _set_proxy_finalization,
                        "end",
                        flush_token,
                    )
                    proxy_reopened = True
                except Exception as restart_exc:  # noqa: BLE001
                    logger.error(
                        "turn-final proxy recovery failed: %s",
                        restart_exc,
                    )
        elif proxy_needs_recovery:
            try:
                await loop.run_in_executor(None, _restart_mantle_proxy)
                await loop.run_in_executor(
                    None,
                    _set_proxy_finalization,
                    "end",
                    flush_token,
                )
                proxy_reopened = True
            except Exception as restart_exc:  # noqa: BLE001
                logger.error(
                    "turn-final stuck proxy recovery failed: %s",
                    restart_exc,
                )
        if not stale_flush_lock:
            _remove_workspace_flush_lock()
        if not proxy_reopened:
            # Both authenticated reopen attempts failed. Once the token is
            # gone, replace the proxy one final time so startup is provably
            # open rather than leaving a live in-memory `flushing` gate.
            try:
                await loop.run_in_executor(None, _restart_mantle_proxy)
            except Exception as restart_exc:  # noqa: BLE001
                logger.error(
                    "turn-final open proxy replacement failed: %s",
                    restart_exc,
                )
    return finalization_confirmed


async def _relay_turn_events(
    turn: asyncio.Future,
    progress_events: asyncio.Queue,
    started_at: float,
    quiet_seconds: float = 30,
):
    """Yield progress as it happens, and a heartbeat after each quiet spell.

    Ends when the turn does. Every yield writes bytes to the SSE response,
    which keeps the connection alive past any infrastructure idle timeout.
    """
    next_event = asyncio.ensure_future(progress_events.get())
    try:
        while True:
            done, _ = await asyncio.wait(
                {turn, next_event},
                timeout=quiet_seconds,
                return_when=asyncio.FIRST_COMPLETED,
            )
            if turn in done:
                return
            if next_event in done:
                yield next_event.result()
                next_event = asyncio.ensure_future(progress_events.get())
                continue
            yield {
                "type": "heartbeat",
                "elapsed_s": int(time.time() - started_at),
            }
    finally:
        next_event.cancel()


async def _start_gateway() -> None:
    """Start OpenClaw for a turn, or use the one already started for it."""
    loop = asyncio.get_running_loop()
    async with _gateway_start_lock:
        await loop.run_in_executor(None, _standby.wait)
        if await loop.run_in_executor(None, chats_need_upgrade):
            await loop.run_in_executor(None, _convert_older_chats)
        await loop.run_in_executor(
            None, adapter.configure, {"gateway_port": 3100}
        )


def _convert_older_chats() -> None:
    """Drop what the older OpenClaw release left that this one refuses.

    OpenClaw then upgrades the rest itself. If this fails, it may still start.
    """
    try:
        count, fields = convert_chats(AGENT_DATABASE)
    except sqlite3.Error as exc:
        logger.warning("older chats not converted, starting anyway: %s", exc)
        return
    logger.info(
        "older chats converted: chats=%d fields=%s", count, sorted(fields)
    )


def _deadline_after_start(
    deadline_s: int | None, start_seconds: float
) -> int | None:
    """Take a slow start out of the turn's own time.

    The caller is a 900-second Lambda, so a start of several minutes plus a full
    turn would outlast it and the answer would be lost. A long job has no such
    caller. The two together stay within what a usual start and turn could use.
    """
    if start_seconds <= START_SECONDS or (
        deadline_s is not None
        and deadline_s > LONG_JOB_DEADLINE_THRESHOLD_SECONDS
    ):
        return deadline_s
    left = START_SECONDS + INTERACTIVE_DEADLINE_SECONDS - int(start_seconds)
    return max(60, min(deadline_s or INTERACTIVE_DEADLINE_SECONDS, left))


async def _start_gateway_events(quiet_seconds: float = 30):
    """Start OpenClaw, yielding heartbeats until it is ready.

    The first start after an OpenClaw upgrade can take minutes, and the caller's
    connection closes if nothing is sent for that long. Raises if it can't start.
    """
    began = time.time()
    start = asyncio.ensure_future(_start_gateway())
    while not (await asyncio.wait({start}, timeout=quiet_seconds))[0]:
        yield {"type": "heartbeat", "elapsed_s": int(time.time() - began)}
    start.result()


ABANDONED_TURN_STOP_SECONDS = 30


async def _stop_abandoned_turn(
    process_task: asyncio.Future, control: TurnControl, others_running: bool
) -> None:
    """End a turn whose caller went away, before it gives up its place.

    A turn that ran alone is ended by the save that follows, which stops
    OpenClaw. Beside other chats nothing else would end it, and its late abort
    could reach the next turn in the same chat, so wait until it is over.
    """
    control.request_stop()
    if not others_running:
        return
    done, _ = await asyncio.wait(
        {process_task}, timeout=ABANDONED_TURN_STOP_SECONDS
    )
    if not done:
        logger.warning("abandoned turn did not stop in time")


def _serialize_invocations(function):
    """Give each turn a place in the group; the last one out saves.

    A turn that leaves others running reports `workspace_save_pending`: its work
    is on disk here, and the last turn's save will carry it.
    """
    signature = inspect.signature(function)
    takes_seat = "seat" in signature.parameters

    # functools.wraps is LOAD-BEARING, not cosmetic. BedrockAgentCoreApp
    # decides whether to pass `context` to the entrypoint by inspecting its
    # signature. Without wraps, inspect.signature() sees this wrapper's
    # (*args, **kwargs) instead of the real (payload, context), so the SDK
    # calls it with payload ONLY and every invocation dies with:
    #
    #   TypeError: agent_invocation() missing 1 required positional
    #             argument: 'context'
    #
    # The container still boots and reports BOOT_OK — the failure only shows
    # up when a turn is actually invoked, which is why it reached dev
    # (2026-07-27) and surfaced to users as "No response from agent."
    @functools.wraps(function)
    async def serialized(*args, **kwargs):
        finalized = False
        payload = args[0] if args else kwargs.get("payload")
        if isinstance(payload, dict) and payload.get("control") == "stop":
            # Handled before the group on purpose: the turn to stop is in it,
            # and a stop must never wait for a place. This path touches no workspace and no authority; it
            # can only end a turn whose unguessable id the caller already has.
            stopped = _active_turns.stop(payload.get("turn_id"))
            logger.info("stop request: matched_running_turn=%s", stopped)
            yield {"result": "", "metadata": {"stop_accepted": stopped}}
            return
        proxy_drain_seconds = _resolve_proxy_finalization_drain_seconds(
            payload
        )
        seat = await _turn_group.enter(
            sharing_key(payload, _INVOCATION_CONTEXT_RE.fullmatch)
        )
        context = args[1] if len(args) > 1 else kwargs.get("context")
        _private_turns.enter(
            seat,
            payload,
            _resolve_conversation_session_id(
                payload, getattr(context, "session_id", "unknown")
            ),
        )
        logger.info("turn admitted: leads=%s", seat.leads)

        async def leave_group() -> bool | None:
            """Save when nobody else is running. None: left to a later turn."""
            _private_turns.leave(seat)
            if not await _turn_group.leave(seat):
                return None
            try:
                saved = await _finalize_invocation_authority(proxy_drain_seconds)
                if (
                    saved
                    and _workspace_prefix_hydrated
                    and _workspace_local_clean
                    and not _shutdown_started
                ):
                    _standby.begin()
                return saved
            finally:
                await _turn_group.closed()

        if takes_seat:
            kwargs["seat"] = seat
        # Closed explicitly, so a turn whose caller went away stops its own work
        # before it gives up its place.
        async with contextlib.aclosing(function(*args, **kwargs)) as events:
            try:
                async for event in events:
                    if (
                        not finalized
                        and isinstance(event, dict)
                        and "result" in event
                    ):
                        finalized = True
                        finalization_confirmed = await leave_group()
                        metadata = event.get("metadata")
                        terminal_metadata = (
                            dict(metadata)
                            if isinstance(metadata, dict)
                            else {}
                        )
                        if finalization_confirmed is None:
                            terminal_metadata["workspace_save_pending"] = True
                            finalization_confirmed = True
                        terminal_metadata[
                            "workspace_finalization_confirmed"
                        ] = finalization_confirmed
                        if (
                            finalization_confirmed
                            and "workspace_save_pending" not in terminal_metadata
                        ):
                            # Only from the turn that saved: nobody else is
                            # using this container.
                            terminal_metadata["container_age_s"] = int(
                                time.monotonic() - _CONTAINER_STARTED
                            )
                        if not finalization_confirmed:
                            terminal_metadata["failed"] = True
                            terminal_metadata[
                                "error_class"
                            ] = "WorkspaceFinalizationFailed"
                            detail = _last_workspace_finalization_detail
                            if detail:
                                terminal_metadata[
                                    "workspace_finalization_detail"
                                ] = detail
                            event = {
                                **event,
                                # When the cause is a specific file the broker
                                # will not accept, say so and say how big it is.
                                # The old text told every such user to "retry
                                # after the agent service is repaired", which is
                                # advice that can never work: the file is the
                                # same size on the next turn, and one owner
                                # followed it for a day (prod 2026-09-05).
                                "result": (
                                    "I completed the work but couldn't safely "
                                    "save this agent's workspace. Your prior "
                                    "history is preserved. "
                                    + (
                                        f"Cause: {detail} Retrying will not "
                                        "clear this on its own — the same file "
                                        "is rebuilt each turn; report it so the "
                                        "workspace can be trimmed."
                                        if detail
                                        else "Please retry after the agent "
                                        "service is repaired."
                                    )
                                ),
                                "metadata": terminal_metadata,
                            }
                        else:
                            event = {
                                **event,
                                "metadata": terminal_metadata,
                            }
                    yield event
            finally:
                # Async-generator finalization also runs this path when the
                # streaming client disconnects or the invocation raises.
                if not finalized:
                    await events.aclose()
                    await leave_group()

    if takes_seat:
        # The SDK reads the parameters to decide what to pass. This one is ours.
        serialized.__signature__ = signature.replace(
            parameters=[
                parameter
                for name, parameter in signature.parameters.items()
                if name != "seat"
            ]
        )
    return serialized


def start_mantle_proxy(
    candidate_relay_environment: dict[str, str] | None = None,
) -> None:
    """
    Launch the root-owned model/direct-AWS relay on 127.0.0.1:18791 and block
    until /health returns 200. If it can't come up, exit — OpenClaw's
    openclaw.json points its baseUrl at the relay, so no relay means no model
    calls or direct-AWS skills.
    """
    global _mantle_proxy_process, _candidate_relay_environment
    import urllib.request
    import urllib.error

    logger.info("Starting Mantle logging proxy on 127.0.0.1:18791")
    if candidate_relay_environment is not None:
        _candidate_relay_environment = dict(candidate_relay_environment)
    proxy_environment = {
        key: value
        for key, value in os.environ.items()
        if key not in ("AWS_BEARER_TOKEN_BEDROCK", "BEDROCK_API_KEY_SECRET_ARN")
    }
    proxy_environment.update(_candidate_relay_environment)
    _mantle_proxy_process = subprocess.Popen(
        [sys.executable, "/app/mantle_proxy.py"],
        stdout=sys.stdout,
        stderr=sys.stderr,
        stdin=subprocess.DEVNULL,
        env=proxy_environment,
    )
    deadline = time.time() + 20
    while time.time() < deadline:
        if _mantle_proxy_process.poll() is not None:
            raise RuntimeError(
                "Mantle proxy exited during startup "
                f"(rc={_mantle_proxy_process.returncode})"
            )
        try:
            with urllib.request.urlopen(
                "http://127.0.0.1:18791/health", timeout=2
            ) as r:
                if r.status == 200:
                    logger.info("Mantle proxy is ready")
                    return
        except (urllib.error.URLError, OSError):
            pass
        time.sleep(0.5)

    raise RuntimeError("Mantle proxy did not become ready within 20s")


def _configured_primary_model_id(
    config_path: str = OPENCLAW_CONFIG_PATH,
) -> str:
    """Return the configured primary model id, with a safe legacy fallback."""
    try:
        with open(config_path, "r", encoding="utf-8") as config_file:
            config = json.load(config_file)
        primary = (
            ((config.get("agents") or {}).get("defaults") or {}).get("model") or {}
        ).get("primary")
        if isinstance(primary, str) and "/" in primary:
            _, model_id = primary.split("/", 1)
            if model_id:
                return model_id
    except (OSError, ValueError):
        pass
    return DEFAULT_AGENT_MODEL_ID


def _node_process_environment() -> dict[str, str]:
    """Return the same credential-minimized environment used by the gateway."""
    excluded = {
        "AGENT_INVOCATION_SIGNING_SECRET",
        "AGENT_INVOCATION_SIGNING_SECRET_ID",
        "PSD_INVOCATION_CONTEXT_FILE",
        "PSD_INVOCATION_REQUEST_PROOF_KEY_FILE",
        "AWS_BEARER_TOKEN_BEDROCK",
        "BEDROCK_API_KEY_SECRET_ARN",
        "CANDIDATE_MANTLE_BEARER_TOKEN",
    }
    return {
        **{key: value for key, value in os.environ.items() if key not in excluded},
        "HOME": "/home/node",
        "OPENCLAW_NO_RESPAWN": "1",
    }


def _restore_exact_file(
    path: str,
    content: bytes,
    metadata: os.stat_result,
) -> None:
    """Atomically restore image-owned config after a mutating doctor run."""
    directory = os.path.dirname(path)
    descriptor, temporary_path = tempfile.mkstemp(
        prefix=".openclaw.restore.",
        dir=directory,
    )
    try:
        with os.fdopen(descriptor, "wb") as output:
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
            os.fchown(output.fileno(), metadata.st_uid, metadata.st_gid)
            os.fchmod(output.fileno(), metadata.st_mode & 0o777)
        os.replace(temporary_path, path)
    except Exception:
        try:
            os.unlink(temporary_path)
        except OSError:
            pass
        raise


def migrate_openclaw_workspace(
    config_path: str = OPENCLAW_CONFIG_PATH,
) -> None:
    """Run OpenClaw's one-time persisted-state migration while it is stopped.

    `doctor --fix` upgrades the restored databases, then imports every JSONL
    transcript and workspace attestation. Doctor also rewrites unrelated config
    defaults, so the exact deployed (or candidate) config is restored in a
    finally block.
    """
    config_bytes = Path(config_path).read_bytes()
    config_metadata = os.stat(config_path)
    process_options: dict[str, object] = {}
    if os.geteuid() == 0:
        process_options = {
            "user": "node",
            "group": "node",
            "extra_groups": [],
            "umask": 0o077,
        }
    try:
        subprocess.run(
            [
                "openclaw",
                "doctor",
                "--fix",
                "--non-interactive",
                "--no-workspace-suggestions",
            ],
            check=True,
            timeout=300,
            cwd="/home/node",
            env=_node_process_environment(),
            **process_options,
        )
    finally:
        _restore_exact_file(config_path, config_bytes, config_metadata)


def _configure_candidate_mantle_relay(
    config_path: str,
    value: str,
) -> tuple[list[str], dict[str, str]]:
    """Point one candidate provider at the root relay without persisting its key."""
    with open(config_path, "r", encoding="utf-8") as config_file:
        config = json.load(config_file)
    providers = (config.get("models") or {}).get("providers") or {}
    targets = [
        (provider_name, provider)
        for provider_name, provider in providers.items()
        if (
            isinstance(provider_name, str)
            and isinstance(provider, dict)
            and provider.get("apiKey") == f"env:{BEDROCK_BEARER_ENV}"
        )
    ]
    if not targets:
        return [], {}
    if len(targets) != 1:
        raise RuntimeError(
            "candidate Mantle relay requires exactly one token-auth provider"
        )

    provider_name, provider = targets[0]
    provider_api = provider.get("api")
    upstream_base_url = provider.get("baseUrl")
    models = provider.get("models")
    if (
        provider.get("auth") != "api-key"
        or provider_api not in CANDIDATE_MANTLE_APIS
        or not isinstance(upstream_base_url, str)
        or not upstream_base_url
        or not isinstance(models, list)
        or len(models) != 1
        or not isinstance(models[0], dict)
        or not isinstance(models[0].get("id"), str)
        or not models[0]["id"]
    ):
        raise RuntimeError("candidate Mantle provider contract is malformed")

    provider["baseUrl"] = CANDIDATE_MANTLE_RELAY_BASE_URL
    provider["apiKey"] = CANDIDATE_MANTLE_RELAY_API_KEY
    directory = os.path.dirname(config_path)
    config_metadata = os.stat(config_path)
    descriptor, temporary_path = tempfile.mkstemp(
        prefix=".openclaw.candidate.", dir=directory
    )
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as output:
            json.dump(config, output, indent=2)
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
            # The wrapper is root while OpenClaw runs as node. An atomic
            # replacement must preserve the original node ownership as well as
            # its mode or the gateway cannot read the rewritten config.
            os.fchown(
                output.fileno(),
                config_metadata.st_uid,
                config_metadata.st_gid,
            )
            os.fchmod(output.fileno(), config_metadata.st_mode & 0o777)
        os.replace(temporary_path, config_path)
    except Exception:
        try:
            os.unlink(temporary_path)
        except OSError:
            pass
        raise
    relay_environment = {
        "CANDIDATE_MANTLE_API": provider_api,
        "CANDIDATE_MANTLE_BASE_URL": upstream_base_url,
        "CANDIDATE_MANTLE_BEARER_TOKEN": value,
        "CANDIDATE_MANTLE_MODEL_ID": models[0]["id"],
    }
    return [provider_name], relay_environment


def hydrate_configured_provider_api_keys(
    config_path: str = OPENCLAW_CONFIG_PATH,
) -> dict[str, str]:
    """Configure a root-only candidate relay; native SigV4 is a strict no-op.

    The checked-in production config has no apiKey and therefore performs no
    secret read. A candidate that explicitly declares
    ``env:AWS_BEARER_TOKEN_BEDROCK`` must receive either that environment value
    or ``BEDROCK_API_KEY_SECRET_ARN``. The bearer is passed only to the
    root-owned relay; OpenClaw receives a non-secret sentinel and loopback URL.
    Failure is fatal before BOOT_OK.
    """
    with open(config_path, "r", encoding="utf-8") as config_file:
        config = json.load(config_file)
    providers = (config.get("models") or {}).get("providers") or {}
    targets = [
        provider_name
        for provider_name, provider in providers.items()
        if (
            isinstance(provider_name, str)
            and isinstance(provider, dict)
            and provider.get("apiKey") == f"env:{BEDROCK_BEARER_ENV}"
        )
    ]
    if not targets:
        return {}

    value = os.environ.get(BEDROCK_BEARER_ENV, "").strip()
    secret_version = "environment"
    if not value:
        secret_arn = os.environ.get("BEDROCK_API_KEY_SECRET_ARN", "").strip()
        if not secret_arn:
            raise RuntimeError(
                "token-auth provider configured but neither "
                "AWS_BEARER_TOKEN_BEDROCK nor BEDROCK_API_KEY_SECRET_ARN is set"
            )
        import boto3

        region = (
            os.environ.get("AWS_REGION")
            or os.environ.get("AWS_DEFAULT_REGION")
            or "us-east-1"
        )
        saved_profile = os.environ.pop("AWS_PROFILE", None)
        try:
            secrets_client = boto3.client("secretsmanager", region_name=region)
        finally:
            if saved_profile is not None:
                os.environ["AWS_PROFILE"] = saved_profile
        response = secrets_client.get_secret_value(SecretId=secret_arn)
        raw_value = response.get("SecretString")
        if not isinstance(raw_value, str) or not raw_value.strip():
            raise RuntimeError("Bedrock API-key secret has an empty SecretString")
        value = raw_value.strip()
        secret_version = str(response.get("VersionId", "unknown"))

    try:
        hydrated, relay_environment = _configure_candidate_mantle_relay(
            config_path, value
        )
    finally:
        # The node gateway inherits the wrapper environment. Remove both the
        # bearer and its secret identifier before that process can start.
        os.environ.pop(BEDROCK_BEARER_ENV, None)
        os.environ.pop("BEDROCK_API_KEY_SECRET_ARN", None)
    if sorted(hydrated) != sorted(targets):
        raise RuntimeError(
            "candidate relay configuration did not update every target"
        )
    logger.info(
        "Configured root-only candidate relay for provider(s)=%s version=%s",
        ",".join(sorted(hydrated)),
        secret_version,
    )
    return relay_environment


def proxy_turn_model(usage: dict, proxy_model_calls: int) -> str | None:
    """The model the proxy served in this turn, or None if it served none.

    The proxy remembers its last model for as long as it runs. Without this
    check, every turn after a simulation (Opus, through the proxy) was recorded
    as Opus although Sonnet answered it. A failed read, before or after the
    turn, leaves the call count at 0 and so gives None here too: the harness
    knows its own model, and a guess from the proxy could name another turn's.
    """
    return usage.get("model") if proxy_model_calls > 0 else None


def resolve_model_call_count(proxy_model_calls: int, tool_call_count: int) -> int:
    """Resolve a per-turn model-call count from broker telemetry or events."""
    if proxy_model_calls > 0:
        return proxy_model_calls
    return tool_call_count + 1


def proxy_delta_is_authoritative(
    proxy_reads_ok: bool, proxy_in: int, proxy_out: int,
) -> bool:
    """Whether the Mantle proxy's usage delta should outrank the harness.

    Only when the proxy actually MEASURED something. Successful /usage reads
    are not sufficient on their own: after #1159/#1384 moved chat serving to
    the native amazon-bedrock provider, the proxy stays healthy but sees zero
    model traffic, so its delta is a truthful 0 that must not overwrite the
    harness's transcript-derived counts. That precedence bug is exactly why
    every invocation reported tokens_in=0 tokens_out=0 on dev and prod.
    """
    return bool(proxy_reads_ok) and (proxy_in > 0 or proxy_out > 0)


def usage_capture_is_complete(
    proxy_measured: bool,
    harness_capture_complete: bool,
) -> bool:
    """Whether the selected token/cache telemetry source was fully captured."""
    return bool(proxy_measured or harness_capture_complete)


def usage_capture_looks_broken(metadata: Mapping[str, Any]) -> bool:
    """Whether this turn's usage telemetry is impossible rather than merely zero.

    A turn that SUCCEEDED and made at least one model call must have consumed
    tokens. All four token counters reading zero is therefore not a small number
    — it is a broken capture path, and the only reason it can happen silently is
    that every consumer treats a zero read as an honest zero.

    This is the exact signature of the 2026-07-31 regression: OpenClaw moved
    transcripts from JSONL into SQLite, the adapter kept reading the old path,
    and every turn logged model_call_count=10 alongside tokens_in=0 for ten days
    without one error. Alarming on this pairing is what makes the next such
    move loud instead of invisible.

    Deliberately narrow, so it stays actionable:
      - failed turns are excluded (a 0-token error turn is expected),
      - so are turns the person stopped, possibly before any model call ended,
      - turns with no model calls are excluded (nothing ran; zero is honest).
    """
    if metadata.get("failed") or metadata.get("stopped"):
        return False
    try:
        model_calls = int(metadata.get("model_call_count") or 0)
    except (TypeError, ValueError):
        return False
    if model_calls <= 0:
        return False
    total = 0
    for field in (
        "input_tokens",
        "output_tokens",
        "cache_read_input_tokens",
        "cache_write_input_tokens",
    ):
        try:
            total += int(metadata.get(field) or 0)
        except (TypeError, ValueError):
            # An unparseable counter is itself a capture problem, not a zero.
            return True
    return total == 0


def read_proxy_usage() -> dict:
    """Read cumulative token usage from the Mantle proxy's /usage endpoint
    (issue #1083). Returns a dict with input_tokens / output_tokens / model and
    an `ok` flag — `ok=False` (with zeros) when the proxy is unreachable / not
    answering, so the caller can tell "genuinely 0" from "read failed".

    The wrapper calls this immediately before and after adapter.process() and
    takes the delta — that sums a single turn's usage across all the Mantle
    sub-calls a tool loop makes, since the proxy is per-container = per-session
    and turns are serial. The `ok` flag matters for the BASELINE read: if the
    baseline failed (ok=False) we cannot trust the delta (final − 0 would
    over-count every prior turn), so the caller falls back to the harness
    numbers. Never raises: telemetry must never break a chat turn.
    """
    import urllib.request
    import urllib.error

    try:
        with urllib.request.urlopen(
            "http://127.0.0.1:18791/usage", timeout=2
        ) as r:
            if r.status != 200:
                return {"input_tokens": 0, "output_tokens": 0,
                        "cache_read_input_tokens": 0, "cache_write_input_tokens": 0,
                        "usage_events": 0, "model": None, "ok": False}
            data = json.loads(r.read().decode("utf-8"))
        return {
            "input_tokens": int(data.get("input_tokens") or 0),
            "output_tokens": int(data.get("output_tokens") or 0),
            # Bedrock prompt-caching split (issue #1089). Older proxy images
            # (pre-#1089) omit these keys — default to 0 so a mixed rollout
            # never KeyErrors.
            "cache_read_input_tokens": int(data.get("cache_read_input_tokens") or 0),
            "cache_write_input_tokens": int(data.get("cache_write_input_tokens") or 0),
            # Per-turn model-call count (issue #1161). The proxy increments
            # usage_events once per adopted upstream response, so a before/after
            # delta = the number of Mantle round-trips this turn made. Older
            # proxy images omit the key — default to 0.
            "usage_events": int(data.get("usage_events") or 0),
            "model": data.get("model"),
            "ok": True,
        }
    except (urllib.error.URLError, OSError, ValueError, KeyError) as exc:
        logger.warning("read_proxy_usage failed: %s", str(exc)[:200])
        return {"input_tokens": 0, "output_tokens": 0,
                "cache_read_input_tokens": 0, "cache_write_input_tokens": 0,
                "usage_events": 0, "model": None, "ok": False}


# Track which workspace prefix this microVM is currently serving so we can
# (a) skip redundant S3 pulls and (b) push to the right prefix on shutdown.
_current_workspace_prefix: str | None = None
_workspace_prefix_bound = False
_workspace_prefix_hydrated = False
# A clean idle microVM must never push on SIGTERM: another build-rotated
# runtime may have committed a newer authoritative generation while this one
# slept. Only an active signed turn may make local state dirty, and every push
# is fenced against the generation restored after acquiring the owner lock.
_workspace_local_clean = True
_workspace_turn_writable = False


def _fail_closed_workspace_after_restore_error(prefix: str) -> None:
    """Disable final pushes and force an exact restore after warm failure."""
    global _workspace_prefix_hydrated
    global _workspace_local_clean, _workspace_turn_writable
    _workspace_turn_writable = False
    _workspace_prefix_hydrated = False
    _workspace_local_clean = False
    if prefix:
        workspace_sync.invalidate_local_workspace(prefix)


def _bind_workspace_prefix(prefix: str) -> bool:
    """Permanently bind a live microVM to its first workspace prefix.

    The local OpenClaw tree is not proven-cleanable while its gateway and
    background processes remain alive. Rejecting a prefix change prevents files
    and in-memory upload state from crossing owners.
    """
    global _current_workspace_prefix, _workspace_prefix_bound
    if _workspace_prefix_bound:
        return prefix == _current_workspace_prefix
    _current_workspace_prefix = prefix
    _workspace_prefix_bound = True
    return True

def hydrate_github_auth(user_email: str) -> None:
    """Compatibility no-op: GitHub authentication lives in the web broker."""
    if user_email and user_email != "unknown":
        logger.debug("GitHub broker will derive credential for %s", user_email)


def handle_shutdown(signum, frame):
    """Best-effort shutdown flush after closing the privileged workspace gate.

    AgentCore may terminate a runtime before this bounded cleanup completes.
    The durable guarantee is the normal pre-response turn-final checkpoint;
    this path only attempts to preserve an active dirty turn without ever
    allowing an unsafe or unfenced push.
    """
    global _shutdown_started
    global _workspace_local_clean, _workspace_turn_writable
    if _shutdown_started:
        logger.warning("Ignoring duplicate shutdown signal %d", signum)
        return
    _shutdown_started = True
    logger.info("Received signal %d, shutting down", signum)
    flush_token: str | None = None
    gate_acquired = False
    try:
        try:
            flush_token = _install_workspace_flush_lock()
            try:
                _set_proxy_finalization(
                    "begin",
                    flush_token,
                    SHUTDOWN_PROXY_DRAIN_SECONDS,
                )
            except Exception:
                # Replacing the proxy cancels in-flight privileged work. The
                # still-present token makes the replacement start closed.
                _restart_mantle_proxy()
                _set_proxy_finalization(
                    "begin",
                    flush_token,
                    SHUTDOWN_PROXY_DRAIN_SECONDS,
                )
            gate_acquired = True
        except Exception as exc:  # noqa: BLE001
            logger.warning(
                "shutdown workspace gate failed; push suppressed: %s",
                exc,
            )
        adapter.shutdown()
        if (
            gate_acquired
            and _current_workspace_prefix
            and _workspace_prefix_hydrated
            and _workspace_turn_writable
            and not _workspace_local_clean
            and _invocation_authority_is_installed()
        ):
            try:
                # Start the clock BEFORE the snapshot, not after. The snapshot
                # now prunes and can VACUUM a large SQLite file, and a VACUUM
                # has no inherent time bound — computing the deadline after it
                # returns hands the push a full budget on paper while the
                # host's own SIGTERM grace period has already been spent, so
                # the turn is SIGKILLed with nothing pushed. One budget covers
                # both halves.
                deadline = (
                    time.monotonic() + FINAL_WORKSPACE_FLUSH_SECONDS
                )
                workspace_sync.prepare_sqlite_snapshot(deadline)
                workspace_sync.push_workspace(
                    _current_workspace_prefix,
                    deadline_monotonic=deadline,
                    expected_generation=workspace_sync.workspace_generation(
                        _current_workspace_prefix
                    ),
                    require_generation=True,
                )
                _workspace_local_clean = True
                _workspace_turn_writable = False
            except Exception as exc:  # noqa: BLE001
                logger.warning("shutdown workspace push failed: %s", exc)
    finally:
        _revoke_invocation_authority()
        if _mantle_proxy_process and _mantle_proxy_process.poll() is None:
            _mantle_proxy_process.terminate()
            try:
                _mantle_proxy_process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                _mantle_proxy_process.kill()
        if flush_token is not None:
            _remove_workspace_flush_lock()
        sys.exit(0)


signal.signal(signal.SIGTERM, handle_shutdown)
signal.signal(signal.SIGINT, handle_shutdown)


def _sanitize_header_field(value, max_len: int) -> str:
    """Strip prompt-header delimiters and clamp length.

    Attachment fields originate from user-controlled Chat data; re-sanitize
    here (the router also cleans them) so a crafted filename can neither break
    OUT of the [attachments: ...] header (brackets/newlines) nor SPOOF metadata
    within a `name="…"` field (double-quote / backslash) — e.g. a filename like
    `a" source="drive-link` forging a trusted driveFileId.
    """
    if not isinstance(value, str):
        return ""
    return re.sub(r'["\\\[\]\n\r]', "", value).strip()[:max_len]


def _attachment_workspace_paths(attachments) -> list:
    """Collect valid workspace-relative paths of router-fetched Chat uploads.

    Router-generated (`attachments/<stamp>-<idx>-<name>`), but treated as
    untrusted since the payload crosses a service boundary: only plain
    relative paths under attachments/ with a safe character set pass.
    workspace_sync.pull_files() re-validates against traversal independently.
    """
    if not isinstance(attachments, list):
        return []
    paths = []
    for att in attachments:
        if not isinstance(att, dict):
            continue
        path = att.get("workspacePath")
        if (
            isinstance(path, str)
            and path.startswith("attachments/")
            and ".." not in path
            and re.fullmatch(r"[A-Za-z0-9._/-]+", path)
        ):
            paths.append(path)
    return paths


def _render_attachments_header(attachments) -> str:
    """Render forwarded Chat attachments into a prompt header (issue #1138 F1).

    Tells the agent what arrived and how to reach it:
      - Chat uploads the router fetched carry `path="…"` — the file already
        exists in the workspace (pulled per-turn via workspace_sync.pull_files)
        and the agent reads it directly with its file tools.
      - Chat uploads WITHOUT a path failed to download — the agent should say
        so and ask the user to re-attach, never pretend the file is absent.
      - Drive files/chips are metadata-only by design (the Drive barrier):
        readable via the psd-workspace skill, subject to sharing with the
        agent account.
    """
    if not isinstance(attachments, list) or not attachments:
        return ""
    lines = []
    fetched = 0
    failed_uploads = 0
    for att in attachments:
        if not isinstance(att, dict):
            continue
        name = _sanitize_header_field(att.get("name"), 256) or "unnamed"
        mime = _sanitize_header_field(att.get("mimeType"), 100) or "unknown type"
        if att.get("source") == "drive-link":
            drive_id = _sanitize_header_field(att.get("driveFileId"), 256)
            loc = f' driveFileId="{drive_id}"' if drive_id else ""
            lines.append(
                f'- name="{name}" type="{mime}" source="drive-link"{loc}'
            )
        else:
            path = _sanitize_header_field(att.get("workspacePath"), 512)
            if path and path.startswith("attachments/"):
                fetched += 1
                lines.append(
                    f'- name="{name}" type="{mime}" source="chat-upload" '
                    f'path="/home/node/.openclaw/{path}"'
                )
            else:
                failed_uploads += 1
                lines.append(
                    f'- name="{name}" type="{mime}" source="chat-upload" '
                    f"(download failed — file NOT available)"
                )
    if not lines:
        return ""
    body = "\n".join(lines)
    guidance = []
    if fetched:
        guidance.append(
            "Files with a path= are already downloaded into your workspace — "
            "read them directly with your file tools at that path."
        )
    if failed_uploads:
        guidance.append(
            "Files marked download failed could not be retrieved — tell the "
            "user and ask them to re-attach."
        )
    guidance.append(
        "To read a Google Drive file or chip, use the psd-workspace skill "
        "(the file may need to be shared with your agent account first)."
    )
    return (
        f"[attachments: the user attached {len(lines)} file(s) to this "
        f"message]\n{body}\n"
        f"[{' '.join(guidance)}]"
    )


def _resolve_boot_model() -> tuple[bool, str, str]:
    """Verify the primary model resolves against the runtime openclaw.json.

    Reads agents.defaults.model.primary ("<provider>/<model-id>"), confirms the
    provider is registered under models.providers and the model id is one of its
    declared models, and that the provider's apiKey has been hydrated (no
    leftover "env:" placeholder) unless it's a native aws-sdk provider with no
    apiKey. Returns (ok, provider, model_id). Never raises — a resolution
    failure just means BOOT_OK is withheld and the dead-boot alarm fires.
    """
    try:
        with open(OPENCLAW_CONFIG_PATH, "r", encoding="utf-8") as fh:
            config = json.load(fh)
    except (OSError, ValueError) as exc:
        logger.error("BOOT: cannot read %s: %s", OPENCLAW_CONFIG_PATH, exc)
        return False, "unknown", "unknown"

    primary = (
        ((config.get("agents") or {}).get("defaults") or {}).get("model") or {}
    ).get("primary")
    if not isinstance(primary, str) or "/" not in primary:
        logger.error("BOOT: agents.defaults.model.primary missing/malformed: %r", primary)
        return False, "unknown", "unknown"

    provider_name, model_id = primary.split("/", 1)
    providers = (config.get("models") or {}).get("providers") or {}
    provider = providers.get(provider_name)
    if not isinstance(provider, dict):
        logger.error("BOOT: provider %r not registered in openclaw.json", provider_name)
        return False, provider_name, model_id

    model_ids = {m.get("id") for m in (provider.get("models") or []) if isinstance(m, dict)}
    if model_id not in model_ids:
        logger.error(
            "BOOT: model %r not declared under provider %r (declared=%s)",
            model_id, provider_name, sorted(i for i in model_ids if i),
        )
        return False, provider_name, model_id

    # Provider must have a usable credential: either the apiKey was hydrated
    # (no leftover "env:" placeholder) or it's a native provider with no apiKey
    # (aws-sdk credential chain). A dangling "env:" means hydration didn't run.
    api_key = provider.get("apiKey")
    if isinstance(api_key, str) and api_key.startswith("env:"):
        logger.error(
            "BOOT: provider %r apiKey still an unhydrated placeholder (%r)",
            provider_name, api_key,
        )
        return False, provider_name, model_id

    return True, provider_name, model_id


def verify_boot_and_emit_ok() -> bool:
    """Run the post-gateway boot verification and emit BOOT_OK on success.

    Called AFTER the gateway is confirmed ready. Verifies provider + model
    resolution, runs the runtime instruction-budget check (WARN + metric on
    over-budget bootstrap files — the r-weeks SOUL.md-truncation signature), and
    emits exactly one structured BOOT_OK line + a BootOk metric so the
    BUILD_MARKER-vs-BOOT_OK dead-boot alarm can confirm the microVM reached a
    serving state. Returns True when BOOT_OK was emitted.
    """
    # Runtime instruction-budget check — the build gate should have caught an
    # over-budget image, but a live truncation is a silent-degradation class we
    # alarm on directly (the AgentCore log group can't host a MetricFilter).
    violations = check_runtime_bootstrap(OPENCLAW_CONFIG_PATH, OPENCLAW_WORKSPACE_DIR)
    if violations:
        emit_agent_metric("BootTruncationWarn")
        for v in violations:
            logger.warning("BOOT_TRUNCATION: %s", v)

    ok, provider, model_id = _resolve_boot_model()
    if not ok:
        logger.error(
            "BOOT: model/provider resolution FAILED — withholding BOOT_OK "
            "(dead-boot alarm will fire). provider=%s model=%s",
            provider, model_id,
        )
        return False

    # Structured, single-line, greppable. The dead-boot MetricFilter/alarm keys
    # off the BootOk metric; this line is the human-readable confirmation.
    logger.info(
        "BOOT_OK provider=%s model=%s gateway_port=%s build=%s",
        provider, model_id, 3100, os.environ.get("BUILD_MARKER", "unset"),
    )
    emit_agent_metric("BootOk")
    return True


def main():
    """Start the AgentCore wrapper."""
    # Log the build marker FIRST so it appears even if startup fails. Emit a
    # matching BuildMarkerBoot metric so the BUILD_MARKER-vs-BOOT_OK divergence
    # alarm has a "a microVM booted" counter to compare BootOk against (the r10
    # dead-boot signature: booted but never reached a serving state).
    logger.info("BUILD_MARKER=%s", os.environ.get("BUILD_MARKER", "unset"))
    emit_agent_metric("BuildMarkerBoot")

    try:
        from bedrock_agentcore.runtime import BedrockAgentCoreApp
    except ImportError:
        logger.error(
            "bedrock_agentcore SDK not installed. "
            "Install via: pip install bedrock-agentcore"
        )
        sys.exit(1)

    # Native production config is a no-op. Candidate Mantle configs fail
    # closed here if their explicit bearer placeholder cannot be hydrated.
    candidate_relay_environment = hydrate_configured_provider_api_keys()

    # Start the root-owned request relay before OpenClaw. A candidate Mantle
    # bearer is passed only to this process, never to the node gateway.
    start_mantle_proxy(candidate_relay_environment)

    # Step 2: start the OpenClaw gateway
    logger.info("Configuring OpenClaw adapter")
    adapter.configure({
        "gateway_port": 3100,
    })

    app = BedrockAgentCoreApp()

    @app.entrypoint
    @_serialize_invocations
    async def agent_invocation(payload, context, seat: Seat):
        """
        Handle an agent invocation from AgentCore.

        Yields events as a streaming response (text/event-stream). Async-
        generator entrypoints make BedrockAgentCoreApp emit SSE so bytes flow
        on the wire continuously — required for invocations that exceed the
        ~5-minute idle ceiling on buffered synchronous responses (the morning
        brief takes 4–8 minutes when it scans Chat / Gmail / Calendar).

        Stream contract:
          - first yield: {"type": "start"} — flushes headers immediately
          - heartbeats:  {"type": "heartbeat", "elapsed_s": int} after every
                         ~30s without another event
          - progress:    {"type": "progress", "tool": str, "skill"?: str,
                         "label"?: str} when a tool starts; only for a caller
                         that sent `turn_id`, and `label` never in a shared space
          - final yield: {"result": "...", "metadata": {...}}

        `{"control": "stop", "turn_id": ...}` is a separate request that ends
        the running turn with that id; `_serialize_invocations` answers it
        without waiting for the turn.

        The cron Lambda discards every event but the last; the router also uses
        start and progress for the live message in Google Chat. Both extract
        the final event's `result` field. See consumeAgentCoreStream()
        in infra/lambdas/agent-cron/index.ts and agent-router/index.ts.

        Expected payload keys (all optional except `prompt`):
            prompt                    — the user's text
            user_email                — caller's email (used as stable identity)
            user_display_name         — caller's display name for greetings
            workspace_prefix          — S3 prefix to mount as long-term memory
            conversation_session_id   — OpenClaw transcript key; independent
                                        from owner-wide AgentCore affinity
            invocation_context        — router-signed actor/owner/mode context
            invocation_request_proof_key
                                      — root-relay-only derived signing key
            model                     — optional model override
            markdown                  — true when the caller can post a reply as
                                        Markdown; metadata.markdown says
                                        whether this one is
            sources                   — true when the caller can show the
                                        reply's footnotes as sources
            chat_files                — true when the caller can attach
                                        files from work/ to the reply; they
                                        come back as metadata.chat_files
            session_title             — true when this turn starts a Chat session
                                        that needs a title; it comes back as
                                        metadata.session_title
            shared                    — true when this turn may run beside the
                                        same person's other chats
            turn_id                   — router-minted id: turns on progress
                                        events and makes the turn stoppable
            invoked_by_email          — cross-user: email of the person consulting this agent
            invoked_by_display_name   — cross-user: display name of the invoker
            audience                  — "shared-space" for a public Google Chat room
            thread_context            — cross-user: ephemeral thread context from the Chat space
            attachments               — Chat files/Drive chips (issue #1138 F1):
                                        [{name, mimeType, source, driveFileId?,
                                          attachmentResourceName?}]
        """
        global _workspace_prefix_hydrated
        global _workspace_local_clean, _workspace_turn_writable

        session_id = getattr(context, "session_id", "unknown")
        conversation_session_id = _resolve_conversation_session_id(
            payload, session_id
        )
        user_message = payload.get("prompt", "")
        user_email = payload.get("user_email") or payload.get("user_id", "unknown")
        display_name = payload.get("user_display_name", "")
        workspace_prefix = payload.get("workspace_prefix", "")
        invocation_context = payload.get("invocation_context", "")
        invocation_request_proof_key = payload.get(
            "invocation_request_proof_key", ""
        )
        model_override = payload.get("model")
        # Optional turn-deadline override (async-job runner, #1138). Only the
        # job runner sends this; interactive router turns omit it and get the
        # 550s default, preserving time for final workspace persistence before
        # the Router Lambda ends. Non-int garbage degrades to the default.
        raw_deadline = payload.get("deadline_s")
        try:
            deadline_s = int(raw_deadline) if raw_deadline is not None else None
        except (TypeError, ValueError):
            deadline_s = None
        # Scheduled runs (agent-cron sends source="scheduled") may end in
        # deliberate silence — a watcher replying NO_REPLY when nothing changed.
        # Only they get that; an interactive turn keeps the nudge/fallback so a
        # person who asked something always hears back. Not an authority
        # boundary: the worst a forged value does is let a turn stay quiet.
        allow_silent = payload.get("source") == "scheduled"
        # Cross-user invocation fields
        invoked_by_email = payload.get("invoked_by_email", "")
        invoked_by_display_name = payload.get("invoked_by_display_name", "")
        audience = payload.get("audience", "")
        thread_context = payload.get("thread_context", "")
        # Chat attachments / Drive chips the router forwarded (issue #1138 F1).
        attachments_header = _render_attachments_header(payload.get("attachments"))

        logger.info(
            "Invocation received: runtime_session=%s conversation_session=%s "
            "user=%s prefix=%s msg_length=%d cross_user=%s audience=%s "
            "attachments=%d",
            session_id, conversation_session_id, user_email,
            workspace_prefix or "-", len(user_message),
            invoked_by_email or "no",
            audience or "dm",
            len(payload.get("attachments") or []),
        )

        if not user_message.strip():
            yield {"result": "I didn't receive a message. Could you try again?"}
            return

        # A model-visible email or workspace prefix is never authority. Install
        # the signed context before any skill can run; fail closed when an old
        # or untrusted caller invokes the runtime without one.
        if not _install_invocation_authority(
            invocation_context,
            invocation_request_proof_key,
            joining=not seat.leads,
        ):
            logger.error(
                "Invocation rejected: missing or malformed signed context "
                "(session=%s)",
                session_id,
            )
            # Security-relevant and previously invisible: a rejected signed
            # context is exactly the event that should be reviewable after the
            # fact. user_email is deliberately NOT attached — the identity is
            # what failed to verify, so recording it as fact would launder an
            # unverified claim into telemetry.
            record_failure(
                source="harness",
                severity="error",
                error_class="InvocationContextInvalid",
                error_message=(
                    "signed invocation context missing or malformed; "
                    "invocation rejected before any skill ran"
                ),
                session_id=session_id,
                context={"phase": "verify_invocation_context"},
            )
            yield {
                "result": (
                    "I couldn't verify the identity for this request. "
                    "Please try again after the agent service is updated."
                ),
                "metadata": {
                    "failed": True,
                    "error_class": "InvocationContextInvalid",
                },
            }
            return

        # Only a successfully signed invocation may bind the persistent
        # runtime. The gateway can retain open files and in-memory upload state,
        # so one live microVM may serve exactly one workspace prefix.
        if not _bind_workspace_prefix(workspace_prefix):
            # Do not let the decorator's final flush pair this rejected
            # invocation's authority with the already-bound owner's prefix.
            _revoke_invocation_authority()
            logger.error(
                "Invocation rejected: workspace prefix changed in a live "
                "microVM (current=%s requested=%s)",
                _current_workspace_prefix or "-",
                workspace_prefix or "-",
            )
            # The cross-user boundary guard firing. Rare by design, and if it
            # ever stops being rare that is a containment problem nobody would
            # see from the Failures tab today. Both prefixes are recorded so a
            # reviewer can tell which pair collided.
            record_failure(
                source="harness",
                severity="error",
                error_class="WorkspaceAuthorityChanged",
                error_message=(
                    "workspace prefix changed in a live runtime; invocation "
                    "rejected to keep one microVM bound to one workspace"
                ),
                user_id=user_email,
                session_id=session_id,
                context={
                    "phase": "bind_workspace_prefix",
                    "bound_prefix": _current_workspace_prefix,
                    "requested_prefix": workspace_prefix,
                },
            )
            yield {
                "result": (
                    "This agent runtime is still bound to another workspace. "
                    "Please retry in a fresh runtime."
                ),
                "metadata": {
                    "failed": True,
                    "error_class": "WorkspaceAuthorityChanged",
                },
            }
            return

        # Compatibility hook. GitHub authentication and authorization are
        # enforced only by the signed, owner-bound web broker.
        if user_email and user_email != "unknown":
            await asyncio.get_running_loop().run_in_executor(
                None, hydrate_github_auth, user_email
            )

        # This microVM is permanently bound to the prefix above. Stop every
        # writer, then compare the complete authoritative S3 generation after
        # the router acquired the deployment-stable owner lock. An OpenClaw
        # started ahead for this turn is stopped only if that generation moved. A warm runtime
        # skips downloads only when the remote generation is exactly unchanged;
        # otherwise it rehydrates before OpenClaw can reopen SQLite. A turn that
        # joins others skips this: they are using the restored workspace.
        if workspace_prefix and seat.leads:
            try:
                if not _standby.active:
                    await asyncio.get_running_loop().run_in_executor(
                        None,
                        adapter.shutdown,
                    )
                # Never overlay local changes whose preceding final flush
                # failed or timed out. Retry that exact fenced generation first;
                # a conflict fails closed and preserves both local and remote
                # history for diagnosis.
                if (
                    _workspace_prefix_hydrated
                    and _workspace_turn_writable
                    and not _workspace_local_clean
                ):
                    await asyncio.get_running_loop().run_in_executor(
                        None,
                        workspace_sync.prepare_sqlite_snapshot,
                    )
                    retry_push = functools.partial(
                        workspace_sync.push_workspace,
                        workspace_prefix,
                        expected_generation=workspace_sync.workspace_generation(
                            workspace_prefix
                        ),
                        require_generation=True,
                    )
                    try:
                        await asyncio.get_running_loop().run_in_executor(
                            None,
                            retry_push,
                        )
                    except Exception as retry_exc:  # noqa: BLE001
                        # The prior turn's fenced batch could not be replayed.
                        # It used to take the whole invocation down with it:
                        # the exception escaped to the outer handler, which
                        # disabled push and answered the user with a workspace
                        # error — and the NEXT invocation then did the exact
                        # committed restore anyway. The user lost a turn to
                        # reach a recovery we can perform right here.
                        #
                        # Those local changes are unreconcilable either way, so
                        # quarantine them (invalidate the local generation so
                        # the refresh below is a full, pruning restore from the
                        # committed manifest) and let the turn continue. This
                        # is a recovered outcome, so it records at warn and
                        # does NOT page — the failure that matters is a restore
                        # that could not be completed, which still raises.
                        _fail_closed_workspace_after_restore_error(
                            workspace_prefix
                        )
                        logger.warning(
                            "pending workspace checkpoint could not be "
                            "replayed (%s) — discarding unpushable local "
                            "changes and restoring the committed generation",
                            retry_exc,
                        )
                        record_failure(
                            source="harness",
                            severity="warn",
                            error_class="WorkspaceCheckpointRetryAbandoned",
                            error_message=(
                                "pending checkpoint replay failed; local "
                                f"changes discarded: {str(retry_exc)[:500]}"
                            ),
                            user_id=user_email,
                            session_id=session_id,
                            context={
                                "phase": "workspace_checkpoint_retry",
                                "workspace_prefix": workspace_prefix,
                                # The turn continues on an exact committed
                                # restore, so this is telemetry, not an outage.
                                "recovered": True,
                            },
                        )
                    else:
                        _workspace_local_clean = True
                        _workspace_turn_writable = False
                pulled = await asyncio.get_running_loop().run_in_executor(
                    None,
                    workspace_sync.refresh_workspace,
                    workspace_prefix,
                    _standby.stop,
                )
                if workspace_sync.workspace_generation(workspace_prefix) is None:
                    raise workspace_sync.WorkspaceGenerationUnavailable(
                        "broker did not return authoritative generation metadata"
                    )
                if not workspace_sync.openclaw_migration_complete():
                    await asyncio.get_running_loop().run_in_executor(
                        None,
                        _standby.stop,
                    )
                    await asyncio.get_running_loop().run_in_executor(
                        None,
                        migrate_openclaw_workspace,
                    )
                    workspace_sync.mark_openclaw_migration_complete()
                    _workspace_local_clean = False
                    _workspace_turn_writable = True
                logger.info(
                    "workspace synchronized: prefix=%s files=%d generation=%s",
                    workspace_prefix, pulled,
                    workspace_sync.workspace_generation(
                        workspace_prefix
                    )[:12],
                )
            except Exception as exc:  # noqa: BLE001
                await asyncio.get_running_loop().run_in_executor(
                    None, _standby.stop
                )
                # The gateway is stopped, so make the failed warm tree
                # permanently non-writable before yielding. This prevents the
                # decorator's finalizer from retrying a local state that could
                # not be reconciled, and forces the next invocation to perform
                # an exact committed restore (including pruning local extras).
                _fail_closed_workspace_after_restore_error(
                    workspace_prefix
                )
                logger.error(
                    "workspace mount/migration FAILED (%s) — push DISABLED for "
                    "this microVM to protect the remote workspace",
                    exc,
                )
                # Telemetry, not just a log line. This whole failure class was
                # invisible in agent_failures — WorkspaceMigrationFailed had a
                # lifetime count of ZERO while a real user hit it in prod on
                # 2026-08-15 — because nothing in this file ever called
                # record_failure. The user got a clear message and the Failures
                # tab showed nothing, so the only way anyone learned about it
                # was the user reporting it by hand.
                #
                # Best-effort by contract: record_failure never raises, so a
                # telemetry problem cannot turn a handled workspace failure
                # into an unhandled one.
                record_failure(
                    source="harness",
                    severity="error",
                    error_class="WorkspaceMigrationFailed",
                    error_message=f"workspace restore failed: {str(exc)[:500]}",
                    user_id=user_email,
                    session_id=session_id,
                    context={
                        "phase": "workspace_restore",
                        "workspace_prefix": workspace_prefix,
                        # Push is off for this microVM, so the next invocation
                        # must do an exact committed restore. Recorded because
                        # it changes what a retry actually does.
                        "push_disabled": True,
                    },
                    exc=exc,
                )
                yield {
                    "result": (
                        "I couldn't safely restore this agent's workspace. "
                        "Your saved history was not changed; please retry after "
                        "the agent service is repaired."
                    ),
                    "metadata": {
                        "failed": True,
                        "error_class": "WorkspaceMigrationFailed",
                    },
                }
                return

        # Per-turn attachment delivery (issue #1138 F1): the router uploaded
        # Chat attachment bytes to S3 AFTER this microVM's one-time workspace
        # pull, so fetch exactly those keys now — the header below points the
        # agent at /home/node/.openclaw/<workspacePath> and the file must
        # exist there before the turn starts. Failures are non-fatal: the
        # agent still gets the metadata and reports the file as unavailable.
        attachment_paths = _attachment_workspace_paths(payload.get("attachments"))
        if attachment_paths and workspace_prefix:
            try:
                pulled = await asyncio.get_running_loop().run_in_executor(
                    None,
                    workspace_sync.pull_files,
                    workspace_prefix,
                    attachment_paths,
                )
                logger.info(
                    "attachments pulled: %d/%d", pulled, len(attachment_paths)
                )
            except Exception as exc:  # noqa: BLE001
                logger.warning("attachment pull failed: %s", exc)

        # Finalization stops the gateway before checkpointing SQLite. Restart
        # it only after the owner workspace and per-turn attachments are fully
        # present, then mark the workspace writable for the final flush.
        try:
            if workspace_prefix:
                _workspace_local_clean = False
                _workspace_turn_writable = True
            gateway_start_began = time.monotonic()
            async for event in _start_gateway_events():
                yield event
            deadline_s = _deadline_after_start(
                deadline_s, time.monotonic() - gateway_start_began
            )
            if workspace_prefix:
                _workspace_prefix_hydrated = True
            if seat.leads:
                await _turn_group.open()
        except Exception as exc:  # noqa: BLE001
            logger.error("OpenClaw gateway start FAILED: %s", exc)
            if workspace_prefix and not _workspace_prefix_hydrated:
                # A failed first start can leave a half-upgraded database that
                # looks current. Restore the saved one before trying again.
                _fail_closed_workspace_after_restore_error(workspace_prefix)
            # Distinct from the restore failure above: the workspace came back
            # fine and the gateway did not start. Same telemetry gap, different
            # cause, and telling them apart matters when triaging.
            record_failure(
                source="harness",
                severity="error",
                error_class="OpenClawStartupFailed",
                error_message=f"OpenClaw gateway start failed: {str(exc)[:500]}",
                user_id=user_email,
                session_id=session_id,
                context={
                    "phase": "gateway_start",
                    "workspace_prefix": workspace_prefix,
                },
                exc=exc,
            )
            yield {
                "result": (
                    "I restored this agent's workspace but couldn't start its "
                    "runtime. Your saved history was not changed; please retry."
                ),
                "metadata": {
                    "failed": True,
                    "error_class": "OpenClawStartupFailed",
                },
            }
            return

        # Inject per-turn context: the caller's identity AND the current
        # Pacific local time. The LLM has no real clock — without this header
        # it falls back to whatever timestamps it sees in system metadata
        # (container clock is UTC) and confidently reports the wrong date.
        # PSD is in Washington State so America/Los_Angeles applies to every
        # caller. If we ever serve users outside this TZ, we'd switch to a
        # per-user preference — for now, hard-coded is correct for everyone.
        pacific_now = datetime.now(ZoneInfo("America/Los_Angeles"))
        now_header = (
            f"[now: {pacific_now.strftime('%A, %B %d, %Y %-I:%M %p')} "
            f"Pacific ({pacific_now.strftime('%Y-%m-%dT%H:%M:%S%z')})]"
        )

        # Cross-user invocation: when someone other than the agent owner
        # is consulting this agent, inject a [cross-user-invocation] header so
        # the system prompt can adjust behavior (consultation only, no task
        # execution). Thread context is ephemeral — not persisted to memory.
        # Sanitize every identity value that is interpolated into a bracketed
        # header, so an attacker-controlled display name / email cannot forge or
        # break a header line (REV-COR-318). The user_message body is NOT
        # sanitized — it is legitimate content, not header framing.
        framed = _frame_user_message(
            user_message=user_message,
            user_email=user_email,
            display_name=display_name,
            now_header=now_header,
            attachments_header=attachments_header,
            audience=audience,
            invoked_by_email=invoked_by_email,
            invoked_by_display_name=invoked_by_display_name,
            thread_context=thread_context,
        )

        if payload.get("sources") is True:
            framed = f"{SOURCES_REQUEST}\n{framed}"

        if payload.get("chat_files") is True:
            framed = f"{FILES_REQUEST}\n{framed}"

        if payload.get("session_title") is True:
            framed = f"{TITLE_REQUEST}\n{framed}"

        if _stopped_conversations.pop(conversation_session_id):
            framed = (
                "[previous-turn: the user pressed Stop, so your last turn in "
                "this conversation ended early at their request]\n" + framed
            )

        # Flush the SSE headers immediately. Without an early yield the SDK
        # waits for the first chunk before sending headers, defeating the
        # streaming purpose.
        invocation_start = time.time()
        turn_id = payload.get("turn_id")
        turn_id = turn_id if isinstance(turn_id, str) else ""
        yield {
            "type": "start",
            "session_id": conversation_session_id,
            "runtime_session_id": session_id,
            # Tells the router a stop request will be understood. An older
            # image would run one as an ordinary, empty message.
            "stoppable": bool(turn_id),
        }

        loop = asyncio.get_running_loop()
        progress_events: asyncio.Queue = asyncio.Queue()
        # Snapshot the proxy's cumulative usage BEFORE the turn so we can take a
        # delta afterward (issue #1083). The proxy is the ground-truth capture
        # point for GLM-5 token usage — OpenClaw's WS events don't surface it
        # reliably. Read in the executor so the (blocking) HTTP call doesn't
        # stall the event loop.
        #
        # ORDERING IS DELIBERATE — do NOT parallelize this baseline read with
        # process_task to shave latency (a tempting "optimization"). adapter.
        # process() drives Mantle calls that increment the proxy's cumulative
        # counter; if the baseline snapshot races those calls it captures part
        # of THIS turn's tokens, and `final − baseline` then under-counts. The
        # baseline must be fully read before process_task is scheduled.
        usage_baseline = await loop.run_in_executor(None, read_proxy_usage)
        process_options: dict = {"allow_silent": allow_silent}
        if payload.get("markdown") is True:
            process_options["markdown"] = True
        control: TurnControl | None = None
        if turn_id:
            control = TurnControl(
                lambda event: loop.call_soon_threadsafe(
                    progress_events.put_nowait, event
                ),
                private=audience != "shared-space" and not invoked_by_email,
            )
            _active_turns.register(turn_id, control)
        elif payload.get("shared") is True:
            # Nobody can press Stop on it, but it still has to end if its caller
            # goes away while other chats keep OpenClaw running.
            control = TurnControl()
        if control is not None:
            process_options["control"] = control
        process_task = loop.run_in_executor(
            None,
            functools.partial(
                adapter.process, framed, conversation_session_id, model_override,
                deadline_s, **process_options,
            ),
        )

        try:
            async for event in _relay_turn_events(
                process_task, progress_events, invocation_start
            ):
                yield event
            result = process_task.result()
        finally:
            _active_turns.release(turn_id)
            if control is not None and not process_task.done():
                await _stop_abandoned_turn(
                    process_task, control, others_running=seat.overlapped
                )
        if getattr(result, "stopped", False):
            _stopped_conversations.add(conversation_session_id)

        # Take the post-turn usage delta from the Mantle proxy (issue #1083).
        # The proxy reads every OpenAI-compatible response's `usage` object and
        # carries the real model id (e.g. "zai.glm-5"), so we never record the
        # literal "default".
        #
        # NO LONGER THE PRIMARY SOURCE. #1159 and #1384 moved chat serving off
        # this proxy (native amazon-bedrock provider, SigV4 via the execution
        # role), so on the current image the proxy sees no model traffic and
        # every delta below is a real, correct 0 — it now only relays the
        # /agent-broker routes. The harness reads the true per-turn usage out of
        # the OpenClaw session transcript instead (harness_adapter.
        # _read_turn_usage). Keep this block: it is still correct and wins if
        # the proxy is ever put back in the serving path.
        #
        # The delta is only meaningful when BOTH reads succeeded — if the
        # BASELINE read failed (ok=False), `final − 0` would over-count every
        # prior turn in this microVM, so we discard the proxy delta.
        usage_final = await loop.run_in_executor(None, read_proxy_usage)
        #
        # The proxy counts for the whole container, so its delta also means
        # nothing when another chat ran at any point during this turn.
        proxy_reads_ok = (
            usage_baseline.get("ok")
            and usage_final.get("ok")
            and not seat.overlapped
        )
        if proxy_reads_ok:
            proxy_in = max(0, usage_final["input_tokens"] - usage_baseline["input_tokens"])
            proxy_out = max(0, usage_final["output_tokens"] - usage_baseline["output_tokens"])
            # Bedrock prompt-caching split (issue #1089) — same before/after
            # delta as input/output. Zero on GLM-5 (no caching) and any turn
            # with no cache activity.
            proxy_cache_read = max(0, usage_final["cache_read_input_tokens"]
                                   - usage_baseline["cache_read_input_tokens"])
            proxy_cache_write = max(0, usage_final["cache_write_input_tokens"]
                                    - usage_baseline["cache_write_input_tokens"])
            # Per-turn model-call count (issue #1161) — same before/after delta
            # as tokens. The proxy counts one usage_event per adopted upstream
            # response, so the delta is this turn's Mantle round-trip count.
            proxy_model_calls = max(0, usage_final["usage_events"]
                                    - usage_baseline["usage_events"])
        else:
            proxy_in = 0
            proxy_out = 0
            proxy_cache_read = 0
            proxy_cache_write = 0
            proxy_model_calls = 0
            # Emit a distinct signal so a telemetry GAP (proxy read failed) is
            # distinguishable in logs from a turn that genuinely used 0 tokens.
            # Without this, a lost read looks identical to real-zero usage.
            logger.warning(
                "proxy usage read degraded — falling back to harness tokens "
                "(baseline_ok=%s final_ok=%s overlapped=%s session=%s)",
                usage_baseline.get("ok"), usage_final.get("ok"),
                seat.overlapped, session_id,
            )
        # The proxy delta is only ADOPTED when it actually measured something.
        # A genuinely 0-token turn loses nothing — the harness reports 0 for it
        # too. See proxy_delta_is_authoritative for the full rationale.
        proxy_measured = proxy_delta_is_authoritative(
            proxy_reads_ok, proxy_in, proxy_out,
        )
        proxy_model = proxy_turn_model(usage_final, proxy_model_calls)

        # Adapter contract: TurnResult preferred; legacy str still
        # accepted so older adapters keep working during a phased rollout.
        if isinstance(result, str):
            reply_text = result
            metadata: dict = {
                "session_id": conversation_session_id,
                "runtime_session_id": session_id,
                "user_id": user_email,
                "model": (
                    proxy_model
                    or model_override
                    or _configured_primary_model_id()
                ),
                "input_tokens": proxy_in,
                "output_tokens": proxy_out,
                # Cache tokens come only from the proxy delta (the harness has
                # no cache numbers), so they're 0 when the delta is untrusted.
                "cache_read_input_tokens": proxy_cache_read,
                "cache_write_input_tokens": proxy_cache_write,
                "usage_capture_complete": proxy_measured,
                # Iteration telemetry (issue #1161). The legacy-str adapter
                # exposes no tool-call list, so model_call_count can only use the
                # proxy delta (0 on the direct-Mantle path — see the TurnResult
                # branch); duration_ms is the full turn wall-clock; no nudge signal.
                "model_call_count": proxy_model_calls,
                "duration_ms": int((time.time() - invocation_start) * 1000),
                "nudged": False,
            }
        else:
            reply_text = result.text or ""
            # Proxy delta wins only when the proxy was actually on the serving
            # path this turn (it measured tokens); otherwise the harness's
            # transcript-derived numbers are the source of truth. See the
            # `proxy_measured` comment above for why "reads succeeded" is not
            # sufficient on its own.
            input_tokens = proxy_in if proxy_measured else result.tokens_in
            output_tokens = proxy_out if proxy_measured else result.tokens_out
            metadata = {
                "session_id": conversation_session_id,
                "runtime_session_id": session_id,
                "user_id": user_email,
                # Real model id, in priority order: proxy-observed > harness-
                # observed > caller override > the known default model. We
                # never emit the literal "default" anymore (issue #1083).
                "model": (
                    proxy_model
                    or result.model
                    or model_override
                    or _configured_primary_model_id()
                ),
                "input_tokens": input_tokens,
                "output_tokens": output_tokens,
                # Bedrock prompt-caching split (issue #1089). Same precedence as
                # input/output: proxy when it served this turn, else the
                # harness's transcript read. 0 when the model doesn't cache.
                "cache_read_input_tokens": (
                    proxy_cache_read if proxy_measured else result.cache_read
                ),
                "cache_write_input_tokens": (
                    proxy_cache_write if proxy_measured else result.cache_write
                ),
                "usage_capture_complete": usage_capture_is_complete(
                    proxy_measured,
                    result.usage_capture_complete,
                ),
                # Iteration telemetry (issue #1161).
                # model_call_count: the proxy's usage_events delta is authoritative
                #   WHEN the proxy is in the serving path — but #1159 ("direct-
                #   Mantle provider") pointed OpenClaw's baseUrl at the real
                #   Bedrock Mantle endpoint, not the 127.0.0.1:18791 proxy, so on
                #   the current image the proxy sees no model traffic and
                #   usage_events stays 0. Fall back to a harness-derived count
                #   from the real event stream: one model call per tool round plus
                #   the final response (len(tool_calls) + 1). Prefer the proxy
                #   value only when it's > 0 so this stays correct if the proxy is
                #   ever restored to the serving path. (The nudge-recovered turn's
                #   tool_calls already include the nudge leg's tools, so the +1
                #   still under- rather than over-counts on that path.)
                # duration_ms: full turn wall-clock in the wrapper — distinct
                #   from result.latency_ms (harness chat.send -> final); this
                #   also counts the proxy reads and the empty-turn nudge retry.
                # nudged: the harness fired its one empty-turn nudge this turn.
                "model_call_count": resolve_model_call_count(
                    proxy_model_calls, len(result.tool_calls)
                ),
                "duration_ms": int((time.time() - invocation_start) * 1000),
                "nudged": result.nudged,
                "latency_ms": result.latency_ms,
                # Deep-telemetry payload: per-turn messages + tool calls.
                # The router reads these and inserts into
                # agent_message_content + agent_tool_invocations.
                "messages": result.messages,
                "tool_calls": result.tool_calls,
                # Error-turn signal (harness_adapter TurnResult.failed). The
                # router reads metadata.failed so a 0-token error turn (e.g. an
                # OpenClaw session-init conflict) is flagged, not logged as a
                # clean "Message processed" success. The harness already wrote
                # the agent_failures row for these.
                "failed": result.failed,
                "error_class": result.error_class,
                # Deliberate silence (harness TurnResult.silent, scheduled runs
                # only). agent-cron reads this to skip the Chat post; the empty
                # result is intended, not a failure.
                "silent": bool(getattr(result, "silent", False)),
                # The person pressed Stop; not a failure.
                "stopped": bool(getattr(result, "stopped", False)),
                # The reply is Markdown for Google Chat to render itself.
                "markdown": bool(getattr(result, "markdown", False)),
                # {"title", "icon"} for a chat this turn started, else None.
                "session_title": getattr(result, "session_title", None),
                "chat_files": getattr(result, "chat_files", []),
            }

        # Zero-usage successful turn: emit the metric the AgentPlatform stack
        # alarms on (UsageCaptureZero). The container log group has a
        # runtime-generated suffix, so a CDK MetricFilter cannot attach to it —
        # container-origin signals put_metric_data directly. Never raises.
        if usage_capture_looks_broken(metadata):
            logger.warning(
                "USAGE_CAPTURE_ZERO session=%s model=%s model_calls=%s "
                "usage_complete=%s — a successful turn reported no tokens; the "
                "usage read is broken, not the turn",
                session_id,
                metadata.get("model"),
                metadata.get("model_call_count"),
                metadata.get("usage_capture_complete"),
            )
            emit_agent_metric("UsageCaptureZero")

        logger.info(
            "Invocation complete: session=%s response_length=%d elapsed_s=%d "
            "model=%s tokens_in=%s tokens_out=%s usage_complete=%s "
            "tool_calls=%d model_calls=%s duration_ms=%s nudged=%s silent=%s",
            session_id,
            len(reply_text),
            int(time.time() - invocation_start),
            metadata.get("model"),
            metadata.get("input_tokens"),
            metadata.get("output_tokens"),
            metadata.get("usage_capture_complete"),
            len(metadata.get("tool_calls") or []),
            metadata.get("model_call_count"),
            metadata.get("duration_ms"),
            metadata.get("nudged"),
            bool(metadata.get("silent")),
        )

        yield {
            "result": reply_text,
            "metadata": metadata,
        }

    logger.info(
        "AgentCore wrapper starting — env=%s broker=%s",
        os.environ.get("ENVIRONMENT", "unknown"),
        os.environ.get("APP_BASE_URL", "unknown"),
    )

    # Gateway is ready (adapter.configure blocked until /health 200), the
    # credential-isolating proxy is healthy — verify model/provider
    # resolution and emit BOOT_OK. Best-effort: a verification failure withholds
    # BOOT_OK (surfaced by the dead-boot alarm) but must not stop the server
    # from trying to serve.
    try:
        verify_boot_and_emit_ok()
    except Exception as exc:  # noqa: BLE001
        logger.error("BOOT: verify_boot_and_emit_ok raised (continuing): %s", exc)

    app.run()


if __name__ == "__main__":
    main()
