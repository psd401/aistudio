#!/usr/bin/env python3
"""
Root-owned loopback relay for the AI Studio agent runtime.

The primary path logs what OpenClaw sends to the owner-bound model broker and
forwards it to the trusted web tier. Fixed agent-broker routes attach root-only
invocation authority. Fixed direct-AWS endpoints also perform bounded web search, Polly and
HyperFrames operations with the root process's AgentCore execution-role
credential chain. OpenClaw strips that chain from model-launched subprocesses,
and these endpoints never return reusable credentials or accept arbitrary AWS
targets.

If this process dies, OpenClaw's requests also fail — so the entrypoint
should (a) verify the proxy's /health before starting the gateway and
(b) pass traffic through even on non-2xx upstream responses so we capture
error bodies.
"""
import asyncio
import base64
import contextlib
import datetime
import fcntl
import hashlib
import hmac
import json
import logging
import math
import os
import re
import sys
import time
import uuid
from typing import Optional
from urllib.parse import urlparse

from aiohttp import web, ClientSession, ClientTimeout


logging.basicConfig(
    level=logging.INFO,
    format='{"level":"%(levelname)s","logger":"mantle_proxy","message":%(message)s,"timestamp":"%(asctime)s"}',
    stream=sys.stdout,
    force=True,
)
log = logging.getLogger("mantle_proxy")


def j(msg: str, **kw) -> str:
    """JSON-safe log payload embedded as the `message` field."""
    payload = {"evt": msg, **kw}
    return json.dumps(payload, default=str)


APP_BASE_URL = os.environ.get("APP_BASE_URL", "").rstrip("/")
UPSTREAM = APP_BASE_URL + "/api/agent/model-proxy"
CANDIDATE_MANTLE_API = os.environ.pop("CANDIDATE_MANTLE_API", "").strip()
CANDIDATE_MANTLE_BASE_URL = os.environ.pop(
    "CANDIDATE_MANTLE_BASE_URL", ""
).strip()
CANDIDATE_MANTLE_BEARER_TOKEN = os.environ.pop(
    "CANDIDATE_MANTLE_BEARER_TOKEN", ""
).strip()
CANDIDATE_MANTLE_MODEL_ID = os.environ.pop(
    "CANDIDATE_MANTLE_MODEL_ID", ""
).strip()
CANDIDATE_MANTLE_PREFIX = "candidate-mantle"
CANDIDATE_MANTLE_OPERATIONS = {
    "openai-completions": (
        frozenset({("GET", "models"), ("POST", "chat/completions")}),
        "/v1",
    ),
    "anthropic-messages": (
        frozenset({("POST", "v1/messages")}),
        "/anthropic",
    ),
}
CANDIDATE_MANTLE_HOST_RE = re.compile(
    r"bedrock-mantle\.[a-z0-9-]+\.api\.aws"
)
AUTHORITY_DIRECTORY = "/run/psd-agent-authority"
INVOCATION_CONTEXT_PATH = f"{AUTHORITY_DIRECTORY}/invocation-context"
REQUEST_PROOF_KEY_PATH = f"{AUTHORITY_DIRECTORY}/request-proof-key"
AUTHORITY_LOCK_PATH = f"{AUTHORITY_DIRECTORY}/authority.lock"
WORKSPACE_SYNC_TOKEN_PATH = f"{AUTHORITY_DIRECTORY}/workspace-sync-token"
WORKSPACE_FLUSH_TOKEN_PATH = f"{AUTHORITY_DIRECTORY}/workspace-flush-token"
INVOCATION_IDENTITY_ROUTE = "/api/agent/invocation-identity"
# Rolling-deploy compatibility: the existing model-broker route authenticates
# all four invocation modes before rejecting an unsupported subpath. An exact
# authenticated 404 therefore proves the installed token/key pair before this
# relay decodes its root-only owner claim on an older web tier.
INVOCATION_AUTHORITY_PROBE_ROUTE = (
    "/api/agent/model-proxy/invocation-identity-probe"
)
ALLOWED_AGENT_BROKER_ROUTES = frozenset({
    "/api/agent/account-request",
    "/api/agent/aistudio",
    "/api/agent/atrium",
    "/api/agent/canva",
    "/api/agent/classified-evaluation",
    "/api/agent/workflow-gateway",
    "/api/agent/consent-link",
    "/api/agent/credentials",
    "/api/agent/directory-lookup",
    "/api/agent/email-triage",
    "/api/agent/failures",
    "/api/agent/github-execute",
    "/api/agent/schedules",
    "/api/agent/skills",
    "/api/agent/wishes",
    "/api/agent/workspace-execute",
    "/api/agent/workspace-storage",
})
AWS_REGION = os.environ.get("AWS_REGION", "us-east-1")
POLLY_TEXT_MAX_CHARS = 3_000
POLLY_HTTP_REQUEST_MAX_BYTES = 16 * 1024
POLLY_AUDIO_MAX_BYTES = 16 * 1024 * 1024
HYPERFRAMES_REQUEST_MAX_BYTES = 4 * 1024 * 1024
# Lambda's synchronous Invoke payload is capped at 6 MiB. Keep the loopback
# body at that same exact ceiling, then check the compact serialized payload
# independently: JSON escaping can make a <=4 MiB composition exceed 6 MiB.
HYPERFRAMES_INVOKE_PAYLOAD_MAX_BYTES = 6 * 1024 * 1024
HYPERFRAMES_OWNER_BINDING_RESERVE_BYTES = 512
HYPERFRAMES_HTTP_REQUEST_MAX_BYTES = HYPERFRAMES_INVOKE_PAYLOAD_MAX_BYTES
HYPERFRAMES_RESPONSE_MAX_BYTES = 8 * 1024 * 1024
# The renderer is capped at 720s. The Lambda read budget leaves another minute
# for cleanup/upload/response. Owner resolution, Lambda connection, and the
# response wait are separate sequential phases, so the model-facing relay
# timeout must cover all three plus a small transport margin.
HYPERFRAMES_IDENTITY_TIMEOUT_SECONDS = 30
HYPERFRAMES_LAMBDA_CONNECT_TIMEOUT_SECONDS = 10
HYPERFRAMES_LAMBDA_READ_TIMEOUT_SECONDS = 780
HYPERFRAMES_RELAY_TRANSPORT_MARGIN_SECONDS = 5
HYPERFRAMES_RELAY_TIMEOUT_SECONDS = (
    HYPERFRAMES_IDENTITY_TIMEOUT_SECONDS
    + HYPERFRAMES_LAMBDA_CONNECT_TIMEOUT_SECONDS
    + HYPERFRAMES_LAMBDA_READ_TIMEOUT_SECONDS
    + HYPERFRAMES_RELAY_TRANSPORT_MARGIN_SECONDS
)
# Finalization must never restart this proxy while an accepted synchronous
# render can still be running in Lambda. Keep a small transport margin above
# the relay ceiling; workspace flushing retains its separate 120-second budget
# in agentcore_wrapper.py.
FINALIZATION_DRAIN_TIMEOUT_SECONDS = HYPERFRAMES_RELAY_TIMEOUT_SECONDS + 5
# A container-image function that nobody has used for weeks goes inactive. The
# first call wakes it, and every call is refused until it is ready. A refused
# call never started, so it is safe to repeat. The wait comes out of the read
# budget, so the relay timeout above still holds.
LAMBDA_WAKE_TIMEOUT_SECONDS = 120
LAMBDA_WAKE_RETRY_SECONDS = 5
LAMBDA_WAKING_ERRORS = frozenset({
    "CodeArtifactUserPendingException",
    "ENINotReadyException",
    "ResourceNotReadyException",
})
# agent-media (#1738). Same relay shape as HyperFrames — one fixed function, no
# caller-selected target — with its own caps because the payloads differ: an
# HTML page in, or a workspace-relative media path in and a bounded result out.
AGENT_MEDIA_OPERATIONS = ("html-to-pdf", "media", "transcribe", "page-check")
AGENT_MEDIA_HTTP_REQUEST_MAX_BYTES = 6 * 1024 * 1024
AGENT_MEDIA_INVOKE_PAYLOAD_MAX_BYTES = 6 * 1024 * 1024
AGENT_MEDIA_RESPONSE_MAX_BYTES = 8 * 1024 * 1024
AGENT_MEDIA_HTML_MAX_BYTES = 4 * 1024 * 1024
AGENT_MEDIA_LAMBDA_READ_TIMEOUT_SECONDS = 780
AGENT_MEDIA_RELAY_TIMEOUT_SECONDS = (
    HYPERFRAMES_IDENTITY_TIMEOUT_SECONDS
    + HYPERFRAMES_LAMBDA_CONNECT_TIMEOUT_SECONDS
    + AGENT_MEDIA_LAMBDA_READ_TIMEOUT_SECONDS
    + HYPERFRAMES_RELAY_TRANSPORT_MARGIN_SECONDS
)
# Mirrors the handler's own path rule. Validated HERE too so a malformed path
# never reaches the function: the relay is the trust boundary the model cannot
# edit, and re-proving it costs nothing.
AGENT_MEDIA_PATH_RE = re.compile(r"^(?!/)(?!.*//)(?!.*(?:^|/)\.\.?(?:/|$))[^\\\x00-\x1f\x7f]{1,768}$")

HYPERFRAMES_MAX_DURATION_SECONDS = 180
HYPERFRAMES_MAX_FRAMES = 3_600
HYPERFRAMES_MIN_DIMENSION = 16
HYPERFRAMES_MAX_DIMENSION = 3_840
POLLY_ENGINES = frozenset({"generative", "long-form", "neural", "standard"})
# The search tool AWS manages. The execution role may call this one only.
WEB_SEARCH_ID = "web-search.v1"
WEB_SEARCH_HTTP_REQUEST_MAX_BYTES = 16 * 1024
WEB_SEARCH_QUERY_MAX_CHARS = 200
WEB_SEARCH_MAX_RESULTS = 10
WEB_SEARCH_MAX_DOMAINS = 20
WEB_SEARCH_DOMAIN_RE = re.compile(
    r"^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?"
    r"(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$"
)
POLLY_VOICE_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_-]{0,63}$")
EMAIL_RE = re.compile(r"^[^\s@/]+@[^\s@/]+\.[^\s@/]+$")


def _candidate_mantle_configuration() -> tuple[str, str, str, str] | None:
    """Validate the root-only direct-Mantle relay environment."""
    values = (
        CANDIDATE_MANTLE_API,
        CANDIDATE_MANTLE_BASE_URL,
        CANDIDATE_MANTLE_BEARER_TOKEN,
        CANDIDATE_MANTLE_MODEL_ID,
    )
    if not any(values):
        return None
    if (
        not all(values)
        or CANDIDATE_MANTLE_API not in CANDIDATE_MANTLE_OPERATIONS
    ):
        raise RuntimeError("candidate Mantle relay configuration is incomplete")
    _, expected_base_path = CANDIDATE_MANTLE_OPERATIONS[
        CANDIDATE_MANTLE_API
    ]
    parsed = urlparse(CANDIDATE_MANTLE_BASE_URL)
    try:
        port = parsed.port
    except ValueError as error:
        raise RuntimeError("candidate Mantle base URL has an invalid port") from error
    if (
        parsed.scheme != "https"
        or parsed.hostname is None
        or not CANDIDATE_MANTLE_HOST_RE.fullmatch(parsed.hostname)
        or parsed.username is not None
        or parsed.password is not None
        or port is not None
        or parsed.path != expected_base_path
        or parsed.params
        or parsed.query
        or parsed.fragment
    ):
        raise RuntimeError(
            "candidate Mantle base URL is not an exact AWS endpoint"
        )
    return values


def _resolve_candidate_mantle_request(
    method: str,
    path: str,
    body: bytes | None,
) -> str | None:
    """Map one fixed model operation to the configured AWS endpoint."""
    prefix = f"{CANDIDATE_MANTLE_PREFIX}/"
    if not path.startswith(prefix):
        return None
    configuration = _candidate_mantle_configuration()
    if configuration is None:
        raise ValueError("candidate Mantle relay is disabled")
    provider_api, base_url, _, model_id = configuration
    allowed_operations, _ = CANDIDATE_MANTLE_OPERATIONS[provider_api]
    relative_path = path[len(prefix) :]
    if (method, relative_path) not in allowed_operations:
        raise ValueError("unsupported candidate Mantle operation")
    if method == "GET":
        return f"{base_url}/{relative_path}"
    try:
        payload = json.loads(body) if body else None
    except (TypeError, ValueError) as error:
        raise ValueError("candidate Mantle request must be JSON") from error
    if not isinstance(payload, dict) or payload.get("model") != model_id:
        raise ValueError("candidate Mantle request model does not match")
    return f"{base_url}/{relative_path}"


def _candidate_mantle_authority_required(method: str, path: str) -> bool:
    """Require turn authority for paid candidate inference, not startup discovery."""
    return (
        path.startswith(f"{CANDIDATE_MANTLE_PREFIX}/")
        and method != "GET"
    )


def _read_authority() -> tuple[str, bytes]:
    """Read authority that is inaccessible to the model's node UID."""
    # A chat that joins others replaces both files; the lock keeps them a pair.
    with contextlib.ExitStack() as stack:
        try:
            lock = stack.enter_context(open(AUTHORITY_LOCK_PATH, "rb"))
        except FileNotFoundError:
            pass
        else:
            fcntl.flock(lock, fcntl.LOCK_SH)
        with open(INVOCATION_CONTEXT_PATH, "r", encoding="ascii") as handle:
            context = handle.read().strip()
        with open(REQUEST_PROOF_KEY_PATH, "r", encoding="ascii") as handle:
            encoded_key = handle.read().strip()
    padded = encoded_key + ("=" * (-len(encoded_key) % 4))
    return context, base64.urlsafe_b64decode(padded)


def _invocation_authority_is_available() -> bool:
    """Require an active, root-readable turn before privileged AWS work."""
    try:
        context, proof_key = _read_authority()
    except (OSError, ValueError):
        return False
    return bool(context) and len(proof_key) == 32


def _read_bounded_aws_stream(stream, max_bytes: int) -> bytes:
    """Read and close an AWS StreamingBody without allowing memory exhaustion."""
    body = bytearray()
    try:
        while True:
            remaining = max_bytes - len(body)
            chunk = stream.read(min(64 * 1024, remaining + 1))
            if not chunk:
                break
            body.extend(chunk)
            if len(body) > max_bytes:
                raise ValueError("AWS response exceeds the configured limit")
    finally:
        close = getattr(stream, "close", None)
        if callable(close):
            close()
    return bytes(body)


def _validate_agent_media_payload(payload: object) -> dict:
    """Constrain the media relay independently of both the skill and the Lambda.

    Identity fields are deliberately absent from the allowlist: the caller never
    states who it is, and `workspacePrefix`/`userEmail` are injected below from
    the freshly verified invocation context. A payload that tries to supply
    either is rejected outright rather than quietly overwritten, so an attempt to
    reach another owner's workspace is visible instead of silently corrected.
    """
    if not isinstance(payload, dict):
        raise ValueError("invalid media request")
    operation = payload.get("operation")
    if operation not in AGENT_MEDIA_OPERATIONS:
        raise ValueError("invalid media operation")

    if operation in ("html-to-pdf", "page-check"):
        allowed = {"operation", "html"}
        if operation == "html-to-pdf":
            allowed |= {"pageSize", "landscape", "marginInches", "scale", "printBackground"}
        if set(payload) - allowed:
            raise ValueError("invalid media fields")
        html = payload.get("html")
        if not isinstance(html, str) or not html.strip():
            raise ValueError("invalid media html")
        if len(html.encode("utf-8")) > AGENT_MEDIA_HTML_MAX_BYTES:
            raise ValueError("media html exceeds the configured limit")
        for key in ("landscape", "printBackground"):
            if key in payload and not isinstance(payload[key], bool):
                raise ValueError(f"invalid media {key}")
        for key in ("marginInches", "scale"):
            if key in payload:
                value = payload[key]
                if isinstance(value, bool) or not isinstance(value, (int, float)):
                    raise ValueError(f"invalid media {key}")
                if not math.isfinite(value):
                    raise ValueError(f"invalid media {key}")
        if "pageSize" in payload and not isinstance(payload["pageSize"], str):
            raise ValueError("invalid media pageSize")
        return dict(payload)

    if operation == "media":
        allowed = {"operation", "action", "inputPath", "outputPath", "preset"}
        if set(payload) - allowed:
            raise ValueError("invalid media fields")
        for key in ("inputPath", "outputPath"):
            if key in payload:
                value = payload[key]
                if not isinstance(value, str) or not AGENT_MEDIA_PATH_RE.fullmatch(value):
                    raise ValueError(f"invalid media {key}")
        for key in ("action", "preset"):
            if key in payload and not isinstance(payload[key], str):
                raise ValueError(f"invalid media {key}")
        return dict(payload)

    allowed = {"operation", "inputPath", "languageCode"}
    if set(payload) - allowed:
        raise ValueError("invalid media fields")
    input_path = payload.get("inputPath")
    if not isinstance(input_path, str) or not AGENT_MEDIA_PATH_RE.fullmatch(input_path):
        raise ValueError("invalid media inputPath")
    if "languageCode" in payload and not isinstance(payload["languageCode"], str):
        raise ValueError("invalid media languageCode")
    return dict(payload)


def _validate_workspace_prefix(value: object) -> str:
    """Accept only the prefix shape the workspace actually uses."""
    if (
        not isinstance(value, str)
        or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}/?", value)
    ):
        raise RuntimeError("Invocation workspace prefix is invalid")
    return value if value.endswith("/") else f"{value}/"


async def _resolve_invocation_identity() -> tuple[str, str]:
    """Resolve the signed owner AND workspace prefix for a media invocation.

    Unlike _resolve_invocation_owner there is deliberately NO old-tier fallback.
    The prefix decides which owner's objects the function may touch, so if the
    web tier is too old to return it this fails closed and media stays
    unavailable until the deploy catches up — the same web-tier-first ordering
    every other cross-unit change in this repo follows.
    """
    try:
        status, response_body = await asyncio.wait_for(
            _post_signed_identity_request(INVOCATION_IDENTITY_ROUTE),
            timeout=HYPERFRAMES_IDENTITY_TIMEOUT_SECONDS,
        )
    except asyncio.TimeoutError as exc:
        raise RuntimeError("Invocation identity verification timed out") from exc
    if status != 200:
        raise RuntimeError("Invocation identity verification failed")
    try:
        result = json.loads(response_body)
    except (TypeError, ValueError) as exc:
        raise RuntimeError("Invocation identity response is invalid") from exc
    if not isinstance(result, dict):
        raise RuntimeError("Invocation identity response is invalid")
    owner = _validate_invocation_owner(result.get("ownerEmail"))
    prefix = _validate_workspace_prefix(result.get("workspacePrefix"))
    return owner, prefix


def _serialize_agent_media_payload(payload: dict) -> bytes:
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(body) > AGENT_MEDIA_INVOKE_PAYLOAD_MAX_BYTES:
        raise ValueError("media serialized payload exceeds the configured limit")
    return body


def _invoke_agent_media(payload: dict) -> dict:
    """Invoke only the configured media Lambda with root-owned AWS authority."""
    function_name = os.environ.get("AGENT_MEDIA_FUNCTION", "")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", function_name):
        raise RuntimeError("Agent media function is not configured")
    response = _invoke_when_awake(
        function_name, _serialize_agent_media_payload(payload)
    )
    stream = response.get("Payload")
    if stream is None:
        raise RuntimeError("Agent media returned no payload")
    body = _read_bounded_aws_stream(stream, AGENT_MEDIA_RESPONSE_MAX_BYTES)
    if response.get("FunctionError"):
        raise RuntimeError("Agent media Lambda reported a function error")
    try:
        result = json.loads(body)
    except (TypeError, ValueError) as exc:
        raise RuntimeError("Agent media returned invalid JSON") from exc
    if not isinstance(result, dict):
        raise RuntimeError("Agent media returned an invalid response")
    return result


def _validate_polly_payload(payload: object) -> dict:
    """Validate the only Polly operation exposed to the model-facing UID."""
    if not isinstance(payload, dict) or set(payload) != {"text", "voice", "engine"}:
        raise ValueError("invalid Polly request")
    text = payload.get("text")
    voice = payload.get("voice")
    engine = payload.get("engine")
    if not isinstance(text, str) or not text.strip() or len(text) > POLLY_TEXT_MAX_CHARS:
        raise ValueError("invalid Polly text")
    if not isinstance(voice, str) or not POLLY_VOICE_RE.fullmatch(voice):
        raise ValueError("invalid Polly voice")
    if engine not in POLLY_ENGINES:
        raise ValueError("invalid Polly engine")
    return {"text": text, "voice": voice, "engine": engine}


def _validate_web_search_payload(payload: object) -> dict:
    """Validate the only AgentCore Web Search call the model-facing UID can ask for."""
    allowed = {"query", "maxResults", "domains", "publishedAfter"}
    if not isinstance(payload, dict) or not set(payload) <= allowed:
        raise ValueError("invalid web search request")
    query = payload.get("query")
    max_results = payload.get("maxResults", 5)
    domains = payload.get("domains", [])
    published_after = payload.get("publishedAfter")
    if (
        not isinstance(query, str)
        or not query.strip()
        or len(query) > WEB_SEARCH_QUERY_MAX_CHARS
    ):
        raise ValueError("invalid web search query")
    if type(max_results) is not int or not 1 <= max_results <= WEB_SEARCH_MAX_RESULTS:
        raise ValueError("invalid web search result count")
    if (
        not isinstance(domains, list)
        or len(domains) > WEB_SEARCH_MAX_DOMAINS
        or not all(
            isinstance(domain, str) and WEB_SEARCH_DOMAIN_RE.fullmatch(domain)
            for domain in domains
        )
    ):
        raise ValueError("invalid web search domains")
    if published_after is not None:
        if not isinstance(published_after, str) or not re.fullmatch(
            r"\d{4}-\d{2}-\d{2}", published_after
        ):
            raise ValueError("invalid web search date")
        datetime.date.fromisoformat(published_after)
    filters: dict = {}
    if domains:
        filters["domainFilter"] = {"include": domains}
    if published_after:
        filters["publishedDateFilter"] = {
            "publishedAfter": f"{published_after}T00:00:00Z"
        }
    return {
        "searchQuery": query,
        "maxResults": max_results,
        **({"filters": filters} if filters else {}),
    }


def _new_web_search_client():
    import boto3
    from botocore.config import Config

    return boto3.client(
        "bedrock-agentcore",
        region_name=AWS_REGION,
        config=Config(
            connect_timeout=5,
            read_timeout=20,
            retries={"mode": "standard", "total_max_attempts": 2},
        ),
    )


def _web_search(request: dict) -> list[dict]:
    """Search with the root relay's ambient AgentCore role credentials."""
    response = _new_web_search_client().invoke_web_search(
        webSearchId=WEB_SEARCH_ID, **request
    )
    results = []
    for item in response.get("results") or []:
        published = item.get("publishedAt")
        results.append({
            "title": item.get("title"),
            "url": item.get("url"),
            "text": item.get("text"),
            "publishedAt": published.isoformat()
            if hasattr(published, "isoformat")
            else published,
        })
    return results


def _new_polly_client():
    import boto3

    return boto3.client("polly", region_name=AWS_REGION)


def _synthesize_polly(payload: dict) -> bytes:
    """Call Polly with the root relay's ambient AgentCore role credentials."""
    response = _new_polly_client().synthesize_speech(
        Text=payload["text"],
        OutputFormat="mp3",
        VoiceId=payload["voice"],
        Engine=payload["engine"],
    )
    stream = response.get("AudioStream")
    if stream is None:
        raise RuntimeError("Polly returned no audio")
    return _read_bounded_aws_stream(stream, POLLY_AUDIO_MAX_BYTES)


def _validate_hyperframes_payload(payload: object) -> dict:
    """Constrain the fixed Lambda relay independently of the skill and Lambda."""
    if not isinstance(payload, dict):
        raise ValueError("invalid HyperFrames request")
    allowed = {
        "html",
        "css",
        "js",
        "durationSeconds",
        "fps",
        "width",
        "height",
        "dryRun",
    }
    if set(payload) - allowed:
        raise ValueError("invalid HyperFrames fields")

    html = payload.get("html")
    css = payload.get("css")
    javascript = payload.get("js")
    if not isinstance(html, str) or not html.strip():
        raise ValueError("invalid HyperFrames HTML")
    if css is not None and not isinstance(css, str):
        raise ValueError("invalid HyperFrames CSS")
    if javascript is not None and not isinstance(javascript, str):
        raise ValueError("invalid HyperFrames JavaScript")
    composition_bytes = sum(
        len(value.encode("utf-8"))
        for value in (html, css, javascript)
        if isinstance(value, str)
    )
    if composition_bytes > HYPERFRAMES_REQUEST_MAX_BYTES:
        raise ValueError("HyperFrames composition exceeds the configured limit")

    duration = payload.get("durationSeconds")
    fps = payload.get("fps")
    width = payload.get("width")
    height = payload.get("height")
    if (
        isinstance(duration, bool)
        or not isinstance(duration, (int, float))
        or not math.isfinite(duration)
        or duration <= 0
        or duration > HYPERFRAMES_MAX_DURATION_SECONDS
    ):
        raise ValueError("invalid HyperFrames duration")
    if isinstance(fps, bool) or not isinstance(fps, int) or not 1 <= fps <= 60:
        raise ValueError("invalid HyperFrames fps")
    if math.ceil(duration * fps) > HYPERFRAMES_MAX_FRAMES:
        raise ValueError("HyperFrames frame budget exceeded")
    for value in (width, height):
        if (
            isinstance(value, bool)
            or not isinstance(value, int)
            or not HYPERFRAMES_MIN_DIMENSION <= value <= HYPERFRAMES_MAX_DIMENSION
        ):
            raise ValueError("invalid HyperFrames dimensions")

    if "dryRun" in payload and not isinstance(payload["dryRun"], bool):
        raise ValueError("invalid HyperFrames dry-run flag")
    _serialize_hyperframes_payload(
        payload,
        max_bytes=(
            HYPERFRAMES_INVOKE_PAYLOAD_MAX_BYTES
            - HYPERFRAMES_OWNER_BINDING_RESERVE_BYTES
        ),
    )
    return payload


def _new_lambda_client(waited_seconds: float = 0):
    import boto3
    from botocore.config import Config

    return boto3.client(
        "lambda",
        region_name=AWS_REGION,
        config=Config(
            connect_timeout=HYPERFRAMES_LAMBDA_CONNECT_TIMEOUT_SECONDS,
            read_timeout=HYPERFRAMES_LAMBDA_READ_TIMEOUT_SECONDS - waited_seconds,
            # Retrying a timed-out synchronous invoke can start the same costly
            # render twice. The caller can make an explicit retry after a
            # definitive failure; the transport itself stays single-attempt.
            retries={"total_max_attempts": 1, "mode": "standard"},
        ),
    )


def _invoke_when_awake(function_name: str, body: bytes) -> dict:
    """Invoke a fixed function once, waiting first if it is waking up."""
    started = time.monotonic()
    while True:
        waited = time.monotonic() - started
        try:
            return _new_lambda_client(waited).invoke(
                FunctionName=function_name,
                InvocationType="RequestResponse",
                Payload=body,
            )
        except Exception as error:
            # botocore's ClientError carries `response`; a timeout does not.
            details = getattr(error, "response", None) or {}
            code = details.get("Error", {}).get("Code")
            if (
                code not in LAMBDA_WAKING_ERRORS
                or waited >= LAMBDA_WAKE_TIMEOUT_SECONDS
            ):
                raise
            log.info(j("lambda_waking", function=function_name, error=code,
                       waited_seconds=round(waited)))
        time.sleep(LAMBDA_WAKE_RETRY_SECONDS)


def _serialize_hyperframes_payload(
    payload: dict,
    *,
    max_bytes: int = HYPERFRAMES_INVOKE_PAYLOAD_MAX_BYTES,
) -> bytes:
    """Serialize exactly once within Lambda's synchronous invoke body limit."""
    body = json.dumps(
        payload,
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    if len(body) > max_bytes:
        raise ValueError("HyperFrames serialized payload exceeds the configured limit")
    return body


def _bind_hyperframes_owner(payload: dict, owner_email: str) -> dict:
    """Inject only the web-verified owner into the downstream Lambda payload."""
    if (
        not isinstance(owner_email, str)
        or len(owner_email) > 320
        or owner_email != owner_email.lower()
        or not EMAIL_RE.fullmatch(owner_email)
    ):
        raise RuntimeError("HyperFrames invocation owner is invalid")
    owner_bound_payload = {**payload, "userEmail": owner_email}
    _serialize_hyperframes_payload(owner_bound_payload)
    return owner_bound_payload


def _invoke_hyperframes(payload: dict) -> dict:
    """Invoke only the configured render Lambda with root-owned AWS authority."""
    function_name = os.environ.get("HYPERFRAMES_RENDER_FUNCTION", "")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", function_name):
        raise RuntimeError("HyperFrames render function is not configured")
    response = _invoke_when_awake(
        function_name, _serialize_hyperframes_payload(payload)
    )
    stream = response.get("Payload")
    if stream is None:
        raise RuntimeError("HyperFrames returned no payload")
    body = _read_bounded_aws_stream(stream, HYPERFRAMES_RESPONSE_MAX_BYTES)
    if response.get("FunctionError"):
        raise RuntimeError("HyperFrames Lambda reported a function error")
    try:
        result = json.loads(body)
    except (TypeError, ValueError) as exc:
        raise RuntimeError("HyperFrames returned invalid JSON") from exc
    if not isinstance(result, dict):
        raise RuntimeError("HyperFrames returned an invalid response")
    return result


def _authority_headers(method: str, route: str, body: bytes) -> dict:
    context, proof_key = _read_authority()
    timestamp = str(int(time.time()))
    nonce = str(uuid.uuid4())
    body_sha256 = hashlib.sha256(body).hexdigest()
    canonical = "\n".join([
        "v1",
        timestamp,
        nonce,
        method.upper(),
        route,
        body_sha256,
    ]).encode("utf-8")
    signature = base64.urlsafe_b64encode(
        hmac.new(proof_key, canonical, hashlib.sha256).digest()
    ).rstrip(b"=").decode("ascii")
    return {
        "X-Agent-Invocation-Context": context,
        "X-Agent-Request-Proof-Version": "v1",
        "X-Agent-Request-Proof-Timestamp": timestamp,
        "X-Agent-Request-Proof-Nonce": nonce,
        "X-Agent-Request-Proof-Body-Sha256": body_sha256,
        "X-Agent-Request-Proof-Signature": signature,
    }


async def _resolve_invocation_owner() -> str:
    """Resolve one signed owner within a total budget across both web routes."""
    try:
        return await asyncio.wait_for(
            _resolve_invocation_owner_within_budget(),
            timeout=HYPERFRAMES_IDENTITY_TIMEOUT_SECONDS,
        )
    except asyncio.TimeoutError as exc:
        raise RuntimeError("Invocation identity verification timed out") from exc


async def _resolve_invocation_owner_within_budget() -> str:
    """Use the dedicated route or one authenticated old-tier compatibility probe."""
    status, response_body = await _post_signed_identity_request(
        INVOCATION_IDENTITY_ROUTE,
        skip_not_found_body=True,
    )
    if status == 200:
        try:
            result = json.loads(response_body)
        except (TypeError, ValueError) as exc:
            raise RuntimeError("Invocation identity response is invalid") from exc
        return _validate_invocation_owner(
            result.get("ownerEmail") if isinstance(result, dict) else None
        )
    if status != 404:
        raise RuntimeError("Invocation identity verification failed")

    # During a staggered rollout, the new web route may not exist yet. The
    # already-deployed model broker validates the same signed context/proof
    # before returning this exact unsupported-path response. Only after that
    # cryptographic verification do we decode the owner from the root-only
    # installed token.
    probe_status, probe_body = await _post_signed_identity_request(
        INVOCATION_AUTHORITY_PROBE_ROUTE
    )
    try:
        probe_result = json.loads(probe_body)
    except (TypeError, ValueError) as exc:
        raise RuntimeError("Invocation authority probe is invalid") from exc
    if (
        probe_status != 404
        or probe_result != {"error": "Unsupported model endpoint"}
    ):
        raise RuntimeError("Invocation authority verification failed")
    context, _proof_key = _read_authority()
    return _decode_invocation_owner(context)


async def _post_signed_identity_request(
    route: str,
    *,
    skip_not_found_body: bool = False,
) -> tuple[int, bytes]:
    """POST one bounded root-signed identity request to the trusted web tier."""
    body = b"{}"
    headers = {
        "Content-Type": "application/json",
        **_authority_headers("POST", route, body),
    }
    timeout = ClientTimeout(
        total=HYPERFRAMES_IDENTITY_TIMEOUT_SECONDS,
        sock_read=HYPERFRAMES_IDENTITY_TIMEOUT_SECONDS,
        sock_connect=10,
    )
    async with ClientSession(timeout=timeout) as session:
        async with session.post(
            f"{APP_BASE_URL}{route}",
            data=body,
            headers=headers,
            allow_redirects=False,
        ) as upstream:
            return await _read_signed_identity_response(
                upstream,
                skip_not_found_body=skip_not_found_body,
            )


async def _read_signed_identity_response(
    response,
    *,
    skip_not_found_body: bool,
) -> tuple[int, bytes]:
    """Bound responses, except an unused framework 404 body during rollout."""
    if skip_not_found_body and response.status == 404:
        response.close()
        return response.status, b""
    response_body = await _read_bounded_agent_broker_response(
        response,
        max_bytes=4 * 1024,
    )
    return response.status, response_body


def _validate_invocation_owner(owner_email: object) -> str:
    """Return one normalized owner suitable for the fixed Lambda namespace."""
    if (
        not isinstance(owner_email, str)
        or len(owner_email) > 320
        or owner_email != owner_email.lower()
        or not EMAIL_RE.fullmatch(owner_email)
    ):
        raise RuntimeError("Invocation identity response is invalid")
    return owner_email


def _decode_invocation_owner(context: str) -> str:
    """Decode claims only after the trusted web tier authenticated the token."""
    try:
        version, encoded_claims, _signature = context.split(".")
        if version != "v1":
            raise ValueError("unsupported invocation context")
        padded = encoded_claims + ("=" * (-len(encoded_claims) % 4))
        claims = json.loads(base64.urlsafe_b64decode(padded))
    except (TypeError, ValueError, UnicodeDecodeError) as exc:
        raise RuntimeError("Invocation identity response is invalid") from exc
    if (
        not isinstance(claims, dict)
        or claims.get("version") != 1
        or claims.get("audience") != "psd-agent-internal"
    ):
        raise RuntimeError("Invocation identity response is invalid")
    return _validate_invocation_owner(claims.get("ownerEmail"))


async def _owner_bound_hyperframes_payload(payload: dict) -> dict:
    """Replace all model identity input with the freshly verified turn owner."""
    return _bind_hyperframes_owner(
        payload,
        await _resolve_invocation_owner(),
    )


def _read_workspace_flush_token() -> str | None:
    try:
        with open(WORKSPACE_FLUSH_TOKEN_PATH, "r", encoding="ascii") as handle:
            token = handle.read().strip()
    except FileNotFoundError:
        return None
    except OSError:
        return ""
    return token if re.fullmatch(r"[A-Za-z0-9_-]{43}", token) else ""


def _read_workspace_sync_token() -> str | None:
    try:
        with open(WORKSPACE_SYNC_TOKEN_PATH, "r", encoding="ascii") as handle:
            token = handle.read().strip()
    except FileNotFoundError:
        return None
    except OSError:
        return ""
    return token if re.fullmatch(r"[A-Za-z0-9_-]{43}", token) else ""


def _workspace_flush_request_allowed(
    route: str,
    payload: dict,
    supplied_token: str | None,
    flush_token: str | None,
    supplied_sync_token: str | None = None,
    sync_token: str | None = None,
) -> bool:
    if route != "/api/agent/workspace-storage":
        return flush_token is None
    operation = payload.get("operation")
    private_operation = (
        operation in {
            "list",
            "download",
            "upload",
            "delete",
            "ensure-checkpoint",
            "commit-checkpoint",
            "finalize-checkpoint",
        }
        or (
            operation == "complete-upload"
            and isinstance(payload.get("workspaceGeneration"), str)
        )
    )
    if private_operation:
        sync_valid = (
            isinstance(supplied_sync_token, str)
            and bool(sync_token)
            and hmac.compare_digest(supplied_sync_token, sync_token)
        )
        if not sync_valid:
            return False
        if flush_token is None:
            return True
        return (
            isinstance(supplied_token, str)
            and bool(flush_token)
            and hmac.compare_digest(supplied_token, flush_token)
        )
    if operation not in {
        "publish",
        "download-public",
        "complete-upload",
        # Private Drive delivery (#1885): psd-publish-file's default path.
        "drive-upload",
        "deliver-to-drive",
        # psd-transcribe and psd-media transport. The web broker accepts only
        # `.media-scratch/<uuid>` paths for these, so they can't reach the
        # private workspace that "upload", "download" and "delete" can.
        "scratch-upload",
        "scratch-download",
        "scratch-delete",
    }:
        return False
    # Model-callable public operations remain available during an active turn,
    # but the finalization drain closes them before root sync begins.
    return flush_token is None


class _FinalizationGate:
    """Drain privileged traffic before granting the root-only final flush."""

    def __init__(self, *, initially_finalizing: bool = False) -> None:
        self._condition = asyncio.Condition()
        # A proxy replacement started by the wrapper while the root flush token
        # exists must never reopen a race window for model-originated calls.
        # Start directly in flushing state; the wrapper's subsequent `begin`
        # transition remains idempotent and sees an empty active set.
        self._state = "flushing" if initially_finalizing else "open"
        self._active_requests = 0

    async def enter(self, *, final_flush: bool = False) -> bool:
        async with self._condition:
            if self._state == "draining":
                return False
            if self._state == "flushing" and not final_flush:
                return False
            self._active_requests += 1
            return True

    async def leave(self) -> None:
        async with self._condition:
            if self._active_requests <= 0:
                raise RuntimeError("finalization gate request count underflow")
            self._active_requests -= 1
            if self._active_requests == 0:
                self._condition.notify_all()

    async def begin(self) -> None:
        async with self._condition:
            self._state = "draining"
            while self._active_requests:
                await self._condition.wait()
            self._state = "flushing"

    async def end(self) -> None:
        async with self._condition:
            self._state = "open"
            self._condition.notify_all()


_finalization_gate = _FinalizationGate(
    initially_finalizing=_read_workspace_flush_token() is not None
)


def _valid_finalization_token(supplied_token: str | None) -> bool:
    expected_token = _read_workspace_flush_token()
    return (
        isinstance(supplied_token, str)
        and bool(expected_token)
        and hmac.compare_digest(supplied_token, expected_token)
    )


async def handle_finalization_transition(
    request: web.Request,
) -> web.Response:
    """Root-authenticated begin/end transition for the proxy-owned drain gate."""
    if not _valid_finalization_token(
        request.headers.get("X-Agent-Workspace-Flush")
    ):
        return web.json_response({"error": "Not found"}, status=404)
    action = request.match_info.get("action", "")
    if action == "begin":
        try:
            await asyncio.wait_for(
                _finalization_gate.begin(),
                timeout=FINALIZATION_DRAIN_TIMEOUT_SECONDS,
            )
        except asyncio.TimeoutError:
            # Stay closed. The wrapper will terminate this proxy, which cancels
            # the stuck requests, start a fresh proxy, and retry the transition.
            return web.json_response(
                {"error": "Privileged request drain timed out"},
                status=503,
            )
        return web.json_response({"finalizing": True})
    if action == "end":
        await _finalization_gate.end()
        return web.json_response({"finalizing": False})
    return web.json_response({"error": "Not found"}, status=404)


@web.middleware
async def finalization_gate_middleware(request, handler):
    """Count every authority-bearing request for an atomic drain boundary."""
    if request.path in {
        "/internal/finalization/begin",
        "/internal/finalization/end",
    }:
        return await handler(request)
    if request.path in {"/health", "/usage"}:
        return await handler(request)

    final_flush = False
    if request.path == "/agent-broker/api/agent/workspace-storage":
        flush_token = _read_workspace_flush_token()
        sync_token = _read_workspace_sync_token()
        supplied_token = request.headers.get("X-Agent-Workspace-Flush")
        supplied_sync_token = request.headers.get(
            "X-Agent-Workspace-Sync"
        )
        # Classify before reading the potentially slow, attacker-controlled
        # body. The unguessable root token is sufficient for gate admission;
        # handle_agent_broker still validates the exact operation after read.
        final_flush = (
            isinstance(supplied_token, str)
            and bool(flush_token)
            and hmac.compare_digest(supplied_token, flush_token)
            and isinstance(supplied_sync_token, str)
            and bool(sync_token)
            and hmac.compare_digest(supplied_sync_token, sync_token)
        )

    if not await _finalization_gate.enter(final_flush=final_flush):
        return web.json_response({"error": "Turn is finalizing"}, status=503)
    try:
        return await handler(request)
    finally:
        await _finalization_gate.leave()

# ---------------------------------------------------------------------------
# Cumulative token-usage accounting (issue #1083)
#
# The admin Agents dashboard needs real token counts + the real model id per
# agent turn. OpenClaw does not surface usage on its WebSocket event stream
# reliably, but Mantle's OpenAI-compatible responses DO carry a `usage` object
# — streaming responses emit it in a final chunk when the request asks for
# `stream_options.include_usage=true`, and non-streaming responses always
# include it. This proxy already parses every upstream response, so it is the
# clean capture point.
#
# We keep MODULE-LEVEL CUMULATIVE counters (never reset) plus the last model
# id. agentcore_wrapper.py reads `/usage` once before adapter.process() and
# once after, then takes the delta — that correctly sums a single turn's usage
# across the many sub-calls a tool loop makes. This works because the proxy is
# per-container = per-microVM = per-session and turns are serial, so no
# concurrent turn can interleave its usage into another turn's delta window.
#
# Every upstream response with usage is counted, including discarded retries,
# because each model call is billable even when its response is not adopted.
# ---------------------------------------------------------------------------
_usage_lock = asyncio.Lock()
_cumulative_input_tokens = 0
_cumulative_output_tokens = 0
# Bedrock prompt-caching token split (issue #1089). Cumulative like the
# input/output counters; agentcore_wrapper.py reads the before/after delta so a
# single turn's cache activity is summed across the tool-loop sub-calls.
_cumulative_cache_read_tokens = 0
_cumulative_cache_write_tokens = 0
_last_model: Optional[str] = None
_usage_events = 0  # count of upstream responses that carried a usage object


class _UsageAccumulator:
    """Sum billable usage across every upstream attempt for one proxy request."""

    def __init__(self) -> None:
        self.input_tokens = 0
        self.output_tokens = 0
        self.cache_read_tokens = 0
        self.cache_write_tokens = 0
        self.events = 0
        self.model: Optional[str] = None

    def add(
        self,
        usage_in: Optional[int],
        usage_out: Optional[int],
        cache_read: int,
        cache_write: int,
        model: Optional[str],
    ) -> None:
        has_usage = usage_in is not None or usage_out is not None
        if isinstance(usage_in, int):
            self.input_tokens += usage_in
        if isinstance(usage_out, int):
            self.output_tokens += usage_out
        if has_usage:
            if isinstance(cache_read, int):
                self.cache_read_tokens += cache_read
            if isinstance(cache_write, int):
                self.cache_write_tokens += cache_write
            self.events += 1
        if model:
            self.model = model


def _extract_usage(
    parsed: dict,
) -> tuple[Optional[int], Optional[int], int, int]:
    """Pull (billable_input, completion, cache_read, cache_write) from a `usage`
    object. Returns (None, None, 0, 0) when no usage is present.

    Accepts both the OpenAI field names (prompt_tokens/completion_tokens +
    prompt_tokens_details.cached_tokens) and the Anthropic-via-Mantle spelling
    (input_tokens/output_tokens + cache_read_input_tokens/
    cache_creation_input_tokens).

    IMPORTANT — de-caching (issue #1089): the two usage shapes count input
    tokens DIFFERENTLY, so cache subtraction must be shape-aware:

      * OpenAI shape (`prompt_tokens`): the TOTAL prompt, which INCLUDES the
        cached reads/writes. Recording that total as billable input AND pricing
        cache_read/cache_write separately would double-count, so we de-cache:
        `billable_input = prompt_tokens - cache_read - cache_write`.
      * Anthropic shape (`input_tokens`): ALREADY the de-cached, full-rate input
        — `cache_read_input_tokens` and `cache_creation_input_tokens` are
        counted SEPARATELY, not inside `input_tokens`. Subtracting again would
        undercount and clamp to 0 on cache-hit turns (chatgpt-codex #1092
        review), so we use `input_tokens` verbatim.

    With no caching (GLM-5) cache_read/write are 0 and both branches reduce to
    the old behaviour.
    """
    if not isinstance(parsed, dict):
        return None, None, 0, 0
    usage = parsed.get("usage")
    if not isinstance(usage, dict):
        return None, None, 0, 0

    # Track WHICH field the input count came from — only the OpenAI total gets
    # de-cached below (the Anthropic field is already billable).
    prompt_tokens = usage.get("prompt_tokens")
    input_tokens = usage.get("input_tokens")

    ct = usage.get("completion_tokens")
    if not isinstance(ct, int):
        ct = usage.get("output_tokens")

    # Cache reads: Anthropic-native field, else the OpenAI cached_tokens subset.
    cache_read = usage.get("cache_read_input_tokens")
    if not isinstance(cache_read, int):
        details = usage.get("prompt_tokens_details")
        if isinstance(details, dict):
            cache_read = details.get("cached_tokens")
    cache_read = cache_read if isinstance(cache_read, int) and cache_read > 0 else 0

    # Cache writes: Anthropic spells it cache_creation_input_tokens.
    cache_write = usage.get("cache_creation_input_tokens")
    if not isinstance(cache_write, int):
        cache_write = usage.get("cache_write_input_tokens")
    cache_write = cache_write if isinstance(cache_write, int) and cache_write > 0 else 0

    if isinstance(prompt_tokens, int):
        # OpenAI total includes cache read/write — de-cache to billable input.
        billable_input = max(0, prompt_tokens - cache_read - cache_write)
    elif isinstance(input_tokens, int):
        # Anthropic input_tokens is already the de-cached billable input.
        billable_input = input_tokens
    else:
        billable_input = None

    return (billable_input,
            ct if isinstance(ct, int) else None,
            cache_read,
            cache_write)


def inject_include_usage(payload: dict) -> bool:
    """When a request is streaming, ensure `stream_options.include_usage` is
    true so Mantle emits a final usage chunk. Mutates `payload` in place.
    Returns True if a change was made (caller must reserialize the body).

    Non-streaming requests are untouched — their responses always carry usage.
    """
    if not isinstance(payload, dict):
        return False
    if not payload.get("stream"):
        return False
    opts = payload.get("stream_options")
    if not isinstance(opts, dict):
        opts = {}
        payload["stream_options"] = opts
    if opts.get("include_usage") is True:
        return False
    opts["include_usage"] = True
    return True


# ---------------------------------------------------------------------------
# Claude Sonnet 5 request-shaping + Bedrock prompt caching (issue #1089)
#
# When the harness model is switched from GLM-5 to Claude Sonnet 5 the proxy
# becomes the request-shaping layer, because OpenClaw's OpenAI-completions path
# cannot express Anthropic-Messages concepts and Bedrock rejects some params
# that GLM-5 tolerated:
#
#   * Sonnet 5 400s on non-default temperature/top_p/top_k -> strip them.
#   * On Bedrock, a forced tool_choice ({type:tool|any}) REQUIRES thinking
#     disabled; OpenClaw's loop forces tool_choice, so set thinking:disabled.
#   * Bedrock has no automatic prompt caching -> inject explicit cache_control
#     breakpoints at the stable prefix boundary so the ~32k fixed prefix is
#     re-read at ~0.1x instead of re-charged at full input price every turn.
#
# All of this is GATED on the model being an Anthropic/Claude model, so a
# rollback to GLM-5 (revert openclaw.json, keep this image) leaves GLM-5
# requests byte-for-byte unchanged.
# ---------------------------------------------------------------------------

# 1-hour TTL: agent turns are often minutes apart, so a 5-minute cache would
# expire between turns and re-pay the write every turn. 1h (2x write, break-even
# at >=3 reads) keeps the stable prefix warm across the gaps.
CACHE_TTL = "1h"

# Sampling params Sonnet 5 rejects with a 400 when set to a non-default value.
_SONNET_STRIP_KEYS = ("temperature", "top_p", "top_k")


def _is_anthropic_model(model: Optional[str]) -> bool:
    """True for Claude/Anthropic model ids (e.g. anthropic.claude-sonnet-5,
    us.anthropic.claude-sonnet-5). The Sonnet request-shaping below only applies
    to these, so GLM-5 (zai.glm-5) traffic is never touched."""
    if not isinstance(model, str):
        return False
    m = model.lower()
    return "claude" in m or "anthropic" in m or "sonnet" in m


def shape_request_for_sonnet(payload: dict) -> list:
    """Strip params Sonnet 5 rejects and force thinking disabled. Mutates
    `payload` in place. Returns a list of change tags for logging (empty = no
    change). No-op for non-Anthropic models."""
    if not isinstance(payload, dict):
        return []
    if not _is_anthropic_model(payload.get("model")):
        return []
    changes: list = []
    for key in _SONNET_STRIP_KEYS:
        if key in payload:
            del payload[key]
            changes.append(f"strip:{key}")
    # OpenClaw's OpenAI path may carry reasoning_effort; with thinking disabled
    # it is redundant and can conflict with the explicit thinking field, so drop
    # it and set thinking:disabled (required alongside forced tool_choice on
    # Bedrock).
    if "reasoning_effort" in payload:
        del payload["reasoning_effort"]
        changes.append("strip:reasoning_effort")
    if payload.get("thinking") != {"type": "disabled"}:
        payload["thinking"] = {"type": "disabled"}
        changes.append("thinking:disabled")
    return changes


def _add_cache_control(msg: dict, ttl: str) -> bool:
    """Attach a cache_control breakpoint to an OpenAI-format message by moving
    its content into the content-parts form (the shape the Anthropic
    OpenAI-compat layer reads cache_control from). Returns True if a breakpoint
    was placed. Deterministic -> does not itself invalidate the cache."""
    if not isinstance(msg, dict):
        return False
    breakpoint_obj = {"type": "ephemeral", "ttl": ttl}
    content = msg.get("content")
    if isinstance(content, str):
        if not content.strip():
            return False
        msg["content"] = [
            {"type": "text", "text": content, "cache_control": breakpoint_obj}
        ]
        return True
    if isinstance(content, list) and content:
        # Attach to the last block that can carry cache_control.
        for block in reversed(content):
            if isinstance(block, dict):
                block["cache_control"] = breakpoint_obj
                return True
    return False


def inject_cache_breakpoints(payload: dict) -> int:
    """Inject up to two cache_control breakpoints so the byte-stable prefix is
    cached across turns (issue #1089). No-op for non-Anthropic models. Mutates
    `payload` in place; returns the number of breakpoints placed.

    Placement (render order is tools -> system -> messages):
      1. End of the LEADING system block (messages[0..k] where role==system).
         The compat layer maps the system message onto Anthropic `system`, so a
         breakpoint there caches tools + the full ~32k system prefix. We anchor
         on the *leading* system block, not the last system message, so the
         retry-reminder system messages this proxy appends at the tail (see
         build_retry_body) never shift the breakpoint and bust the cache.
      2. End of the LAST message overall — reuses the whole conversation prefix
         on multi-turn follow-ups.
    Volatile per-turn content (the user's new question, any per-request caller
    line) lives in the trailing user turn, i.e. AFTER breakpoint 1 — so the
    cached prefix stays byte-stable turn to turn.
    """
    if not isinstance(payload, dict):
        return 0
    if not _is_anthropic_model(payload.get("model")):
        return 0
    messages = payload.get("messages")
    if not isinstance(messages, list) or not messages:
        return 0

    placed = 0
    # 1. Last message of the contiguous leading system block.
    last_leading_system_idx = -1
    for idx, msg in enumerate(messages):
        if isinstance(msg, dict) and msg.get("role") == "system":
            last_leading_system_idx = idx
        else:
            break
    if last_leading_system_idx >= 0:
        if _add_cache_control(messages[last_leading_system_idx], CACHE_TTL):
            placed += 1

    # 2. Last message overall (skip if it is the same leading-system message).
    last_idx = len(messages) - 1
    if last_idx != last_leading_system_idx:
        if _add_cache_control(messages[last_idx], CACHE_TTL):
            placed += 1

    return placed


# ---------------------------------------------------------------------------
# Anthropic Messages path (issue #1089 — CORRECTED handoff)
#
# Bedrock Mantle does NOT serve Claude on the OpenAI-completions endpoint
# (`/v1/chat/completions` returns 400 "does not support the '/v1/chat/completions'
# API"). Claude is served on the Anthropic Messages endpoint
# `https://bedrock-mantle.<region>.api.aws/anthropic/v1/messages`. OpenClaw is
# therefore configured with `api: "anthropic-messages"` (openclaw.json), so it
# sends NATIVE Anthropic Messages requests here. This proxy branch:
#   * injects `cache_control` in the ANTHROPIC shape (top-level `system` +
#     last message content block) — verified to cache on this endpoint
#     (cache_creation on turn 1 → cache_read on turn 2), and
#   * parses the Anthropic SSE stream (message_start / content_block_delta /
#     message_delta) for usage.
# The OpenAI-only request-shaping (thinking:disabled, stream_options,
# OpenAI-format cache injection) is NOT applied here — it would 400 a native
# Anthropic request.
# ---------------------------------------------------------------------------


def _is_anthropic_messages_path(path: str) -> bool:
    """True when the forwarded path targets Mantle's Anthropic Messages API
    (e.g. `anthropic/v1/messages`). OpenClaw's `anthropic-messages` provider
    hits `<baseUrl>/v1/messages`, and our baseUrl ends in `/anthropic`, so the
    proxy path is `anthropic/v1/messages`."""
    if not isinstance(path, str):
        return False
    p = path.lstrip("/")
    return p.startswith("anthropic/") or p.endswith("/v1/messages") or p == "v1/messages"


def _cache_ctrl() -> dict:
    return {"type": "ephemeral", "ttl": CACHE_TTL}


def _normalize_cache_ttl(payload: dict, ttl: str) -> int:
    """Rewrite the `ttl` of EVERY existing `cache_control` block in an Anthropic
    request (tools -> system -> messages order) to `ttl`. Returns the count of
    cache_control blocks found. Mutates in place.

    WHY (issue #1089, 2nd validation miss): OpenClaw's `anthropic-messages`
    provider ALREADY injects its own `cache_control` blocks — with a 5-minute
    TTL. Anthropic REJECTS a request where a 1h block comes after a 5m block
    ("a ttl='1h' cache_control block must not come after a ttl='5m'..."). So we
    do NOT add our own blocks on top of OpenClaw's; we upgrade OpenClaw's blocks
    in place to our 1h TTL. Uniform TTL => no ordering conflict, and we still get
    the long cache window #1089 wants.
    """
    count = 0

    def bump(blocks) -> None:
        nonlocal count
        if not isinstance(blocks, list):
            return
        for b in blocks:
            if isinstance(b, dict) and isinstance(b.get("cache_control"), dict):
                b["cache_control"]["ttl"] = ttl
                count += 1

    # tools: each tool def may carry a cache_control.
    for t in payload.get("tools") or []:
        if isinstance(t, dict) and isinstance(t.get("cache_control"), dict):
            t["cache_control"]["ttl"] = ttl
            count += 1
    # system: list-of-blocks form.
    bump(payload.get("system"))
    # messages: each message's content-block array.
    for m in payload.get("messages") or []:
        if isinstance(m, dict):
            bump(m.get("content"))
    return count


def inject_anthropic_cache_breakpoints(payload: dict) -> int:
    """Ensure the byte-stable prefix of a native Anthropic Messages request is
    cached at our 1h TTL (issue #1089). Mutates `payload` in place; returns the
    number of cache_control breakpoints in effect.

    Two cases:
      * OpenClaw already placed cache_control blocks (it does, at 5m) -> we only
        NORMALIZE their TTL to 1h (see _normalize_cache_ttl). We must NOT add our
        own blocks on top, or Anthropic 400s on the mixed-TTL ordering rule.
      * OpenClaw placed none -> we add our own on the last `system` block (the
        big fixed prefix) and the last message content block.
    """
    if not isinstance(payload, dict):
        return 0

    # Prefer normalizing OpenClaw's own breakpoints to 1h.
    existing = _normalize_cache_ttl(payload, CACHE_TTL)
    if existing:
        return existing

    # Fallback: OpenClaw placed no cache_control -> add our own.
    placed = 0
    system = payload.get("system")
    if isinstance(system, str) and system.strip():
        payload["system"] = [
            {"type": "text", "text": system, "cache_control": _cache_ctrl()}
        ]
        placed += 1
    elif isinstance(system, list) and system:
        for block in reversed(system):
            if isinstance(block, dict):
                block["cache_control"] = _cache_ctrl()
                placed += 1
                break

    messages = payload.get("messages")
    if isinstance(messages, list) and messages:
        last = messages[-1]
        if isinstance(last, dict):
            content = last.get("content")
            if isinstance(content, str) and content.strip():
                last["content"] = [
                    {"type": "text", "text": content, "cache_control": _cache_ctrl()}
                ]
                placed += 1
            elif isinstance(content, list) and content:
                for block in reversed(content):
                    if isinstance(block, dict) and block.get("type") in (
                        "text", "tool_result", "tool_use", "image", "document"
                    ):
                        block["cache_control"] = _cache_ctrl()
                        placed += 1
                        break

    return placed


def _parse_anthropic_stream(joined: str):
    """Parse an Anthropic Messages SSE stream. Returns
    (content, stop_reason, usage_in, usage_out, cache_read, cache_write, model).

    Event shapes (verified against Mantle):
      message_start  -> {"message":{"model","usage":{input_tokens,
                          cache_creation_input_tokens, cache_read_input_tokens}}}
      content_block_delta -> {"delta":{"type":"text_delta","text":"..."}}
      message_delta  -> {"usage":{output_tokens, ...}, "delta":{"stop_reason"}}
    Usage is merged across message_start (input + cache) and message_delta
    (output, and a repeat of input/cache on Mantle) taking the latest non-None.
    """
    content = ""
    stop_reason = None
    usage_in = usage_out = None
    cache_read = cache_write = 0
    model = None
    for line in joined.splitlines():
        line = line.strip()
        if not line.startswith("data:"):
            continue
        payload = line[5:].strip()
        if not payload or payload == "[DONE]":
            continue
        try:
            d = json.loads(payload)
        except Exception:
            continue
        if not isinstance(d, dict):
            continue
        t = d.get("type")
        if t == "message_start":
            msg = d.get("message") or {}
            if isinstance(msg, dict):
                if isinstance(msg.get("model"), str):
                    model = msg["model"]
                ui, uo, cr, cw = _extract_usage(msg)
                if ui is not None:
                    usage_in = ui
                if uo is not None:
                    usage_out = uo
                if cr:
                    cache_read = cr
                if cw:
                    cache_write = cw
        elif t == "content_block_delta":
            delta = d.get("delta") or {}
            if isinstance(delta, dict) and delta.get("type") == "text_delta":
                content += delta.get("text", "") or ""
        elif t == "message_delta":
            ui, uo, cr, cw = _extract_usage(d)
            if ui is not None:
                usage_in = ui
            if uo is not None:
                usage_out = uo
            if cr:
                cache_read = cr
            if cw:
                cache_write = cw
            dd = d.get("delta") or {}
            if isinstance(dd, dict) and dd.get("stop_reason"):
                stop_reason = dd["stop_reason"]
    return content, stop_reason, usage_in, usage_out, cache_read, cache_write, model


def _parse_anthropic_response(joined: str):
    """Parse an Anthropic Messages response (streaming SSE or non-streaming
    JSON). Same 7-tuple as _parse_anthropic_stream."""
    if "data:" in joined:
        return _parse_anthropic_stream(joined)
    try:
        d = json.loads(joined)
    except Exception:
        return "", None, None, None, 0, 0, None
    if not isinstance(d, dict):
        return "", None, None, None, 0, 0, None
    content = ""
    for block in d.get("content") or []:
        if isinstance(block, dict) and block.get("type") == "text":
            content += block.get("text", "") or ""
    ui, uo, cr, cw = _extract_usage(d)
    model = d.get("model") if isinstance(d.get("model"), str) else None
    return content, d.get("stop_reason"), ui, uo, cr, cw, model


def detect_trailing_prefill(payload: dict) -> bool:
    """Sonnet 5 400s on a last-assistant-turn prefill. OpenClaw's tool loop
    should never send one (the last turn is user/tool), but detect it so a
    surprise surfaces in CloudWatch rather than as an opaque 400. Non-
    destructive: we log, we do not mutate (dropping the message could corrupt
    the turn)."""
    if not isinstance(payload, dict):
        return False
    if not _is_anthropic_model(payload.get("model")):
        return False
    messages = payload.get("messages")
    if not isinstance(messages, list) or not messages:
        return False
    last = messages[-1]
    if not isinstance(last, dict) or last.get("role") != "assistant":
        return False
    content = last.get("content")
    if isinstance(content, str):
        return bool(content.strip())
    if isinstance(content, list):
        return len(content) > 0
    return False


# ---------------------------------------------------------------------------
# Tool-call-id repair for Kimi K2.5 on Bedrock Mantle
#
# Kimi K2's native tool_call_id format is `functions.<name>:<idx>` (documented
# by vLLM / Moonshot). OpenClaw's pi-agent-core harness strips the `.` and `:`
# when echoing its own tool_calls back in history, so Kimi sees IDs like
# `functionsexec0` in prior assistant messages. With short history Kimi
# tolerates this; once history exceeds ~6 messages Kimi silently returns empty
# responses (zero content deltas, finish_reason=stop) or degenerates into
# repeating a single punctuation token — exact symptom proven by replaying
# the failing body with the IDs restored: 0 content → 186 chars of real text.
#
# This proxy repairs the IDs before forwarding to Mantle so the on-the-wire
# shape matches what Kimi expects regardless of what the harness wrote.
# ---------------------------------------------------------------------------

# Matches OpenClaw's stripped form: `functions` + name (lowercase+underscore) +
# trailing digits. Captures name and index for reinsertion of the separators.
_STRIPPED_TC_ID = re.compile(r"^functions([a-z][a-z0-9_]*?)(\d+)$")


def _restore_tool_call_id(raw: str) -> str:
    """Rewrite `functionsexec0` → `functions.exec:0`. Untouched if already
    contains `.` or `:` (already in native format), or if it doesn't match
    the OpenClaw-stripped shape."""
    if not isinstance(raw, str):
        return raw
    if "." in raw or ":" in raw:
        return raw
    m = _STRIPPED_TC_ID.match(raw)
    if not m:
        return raw
    return f"functions.{m.group(1)}:{m.group(2)}"


def repair_tool_call_ids(payload: dict) -> int:
    """Walk the messages array, restore tool_call ids and tool_call_id
    references to Kimi's native format. Returns count of fields rewritten."""
    rewrites = 0
    messages = payload.get("messages")
    if not isinstance(messages, list):
        return 0
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        tcs = msg.get("tool_calls")
        if isinstance(tcs, list):
            for tc in tcs:
                if not isinstance(tc, dict):
                    continue
                old_id = tc.get("id")
                new_id = _restore_tool_call_id(old_id)
                if new_id != old_id:
                    tc["id"] = new_id
                    rewrites += 1
        ref = msg.get("tool_call_id")
        new_ref = _restore_tool_call_id(ref)
        if new_ref != ref:
            msg["tool_call_id"] = new_ref
            rewrites += 1
    return rewrites


# Max bytes of request body we log. CloudWatch accepts up to 256KB per event,
# but lines of that size make CLI consumption painful — so we cap at 80KB per
# log event and, when the body exceeds, we emit it across multiple chunks
# that can be reassembled offline.
# Verbose request-body / per-message logging is a debugging aid only and is
# DISABLED by default. Enabling it dumps raw request bodies and message content
# (which includes tool-result content — e.g. credential values returned by the
# psd-credentials skill, and student PII) to CloudWatch, so it must never be on
# in a normal prod deployment. Set MANTLE_PROXY_LOG_BODIES=1 in the task
# definition only for a bounded debugging window. (REV-INFRA-001)
LOG_BODIES = os.environ.get("MANTLE_PROXY_LOG_BODIES", "").strip().lower() in (
    "1", "true", "yes", "on",
)
# Even when body logging is enabled, content of these message roles is never
# emitted — tool results carry secrets/PII; system prompts are not useful signal.
_REDACTED_ROLES = {"tool", "system"}


def _redact_messages_for_log(parsed):
    """Return a shallow-redacted copy of a parsed chat body safe(r) for logging.
    Covers both message shapes this proxy sees: OpenAI-style role="tool"/"system"
    messages (whole `content` replaced with a length placeholder) and Anthropic
    Messages API `tool_result` content blocks embedded in a user/assistant
    message's `content` list (only that block's payload is redacted — sibling
    `tool_use`/`text` blocks stay visible for debugging). Used only when
    LOG_BODIES is explicitly enabled."""
    if not isinstance(parsed, dict) or not isinstance(parsed.get("messages"), list):
        return None
    redacted = dict(parsed)
    out_msgs = []
    for m in parsed["messages"]:
        if not isinstance(m, dict):
            out_msgs.append(m)
            continue
        content = m.get("content")
        if m.get("role") in _REDACTED_ROLES:
            clen = len(content) if isinstance(content, str) else None
            rm = dict(m)
            rm["content"] = f"<redacted {m.get('role')} content, len={clen}>"
            out_msgs.append(rm)
        elif isinstance(content, list):
            rm = dict(m)
            new_blocks = []
            for b in content:
                if isinstance(b, dict) and b.get("type") == "tool_result":
                    nb = dict(b)
                    payload = nb.get("content")
                    n = len(json.dumps(payload, ensure_ascii=False)) if payload is not None else 0
                    nb["content"] = f"[tool_result content redacted — {n} chars]"
                    new_blocks.append(nb)
                else:
                    new_blocks.append(b)
            rm["content"] = new_blocks
            out_msgs.append(rm)
        else:
            out_msgs.append(m)
    redacted["messages"] = out_msgs
    return redacted


def _log_request_body(req_id, req_body, parsed):
    """Verbose per-request body/message logging — a debugging aid gated OFF by
    default (REV-INFRA-001). Emits nothing unless MANTLE_PROXY_LOG_BODIES is set.
    When enabled, tool/system message content is redacted so credential values /
    student PII never reach CloudWatch."""
    if not (req_body and LOG_BODIES):
        return

    # Prefer a redacted, re-serialized copy of the parsed body so the raw dump
    # does not contain tool-result content. If the body isn't parseable we
    # cannot redact per-role content, so we log only its size.
    redacted = _redact_messages_for_log(parsed)
    body_str = json.dumps(redacted, ensure_ascii=False) if redacted is not None else None
    if body_str is None:
        log.info(j("req_body_unparseable", req_id=req_id, total_len=len(req_body)))
    else:
        total_len = len(body_str)
        # Log the body as numbered chunks; reassemble offline as concat part 0..N-1.
        capped = body_str[:MAX_REQ_LOG]
        n_parts = (len(capped) + MAX_REQ_CHUNK_LOG - 1) // MAX_REQ_CHUNK_LOG or 1
        for i in range(n_parts):
            start = i * MAX_REQ_CHUNK_LOG
            log.info(j("req_body_part", req_id=req_id, part=i, n_parts=n_parts,
                       total_len=total_len,
                       body=capped[start:start + MAX_REQ_CHUNK_LOG]))
        if total_len > MAX_REQ_LOG:
            log.warning(j("req_body_truncated", req_id=req_id,
                          total_len=total_len, logged=MAX_REQ_LOG))

    # Emit each message individually for role/content/tool_call shape. `raw`
    # comes from the redacted messages (see _redact_messages_for_log above) so
    # neither whole tool/system content nor embedded tool_result blocks reach
    # this log line; content_type/content_len are computed from the original
    # message since shape/length metadata is not sensitive.
    if isinstance(parsed, dict) and isinstance(parsed.get("messages"), list):
        log_msgs = (redacted or {}).get("messages") if isinstance(redacted, dict) else None
        if not isinstance(log_msgs, list) or len(log_msgs) != len(parsed["messages"]):
            log_msgs = parsed["messages"]
        for idx, msg in enumerate(parsed["messages"]):
            # A malformed/untrusted body can put a non-dict entry in `messages`;
            # this is a debugging aid, not request validation, so log what we
            # can rather than raising AttributeError out of a logging helper
            # (copilot-pull-request-reviewer review).
            if not isinstance(msg, dict):
                log.info(j("req_message", req_id=req_id, idx=idx, role=None,
                           has_tool_calls=False, content_type=type(msg).__name__,
                           content_len=None, raw=json.dumps(msg, ensure_ascii=False)[:8000]))
                continue
            role = msg.get("role")
            raw = json.dumps(log_msgs[idx], ensure_ascii=False)[:8000]
            log.info(j("req_message", req_id=req_id, idx=idx, role=role,
                       has_tool_calls=bool(msg.get("tool_calls")),
                       content_type=("string" if isinstance(msg.get("content"), str)
                                     else type(msg.get("content")).__name__),
                       content_len=(len(msg["content"]) if isinstance(msg.get("content"), str)
                                     else None),
                       raw=raw))


MAX_REQ_LOG = 80000
# Max bytes per individual log record (keeps each CloudWatch line small enough
# for interactive grep but still fits the proxy's biggest realistic request).
MAX_REQ_CHUNK_LOG = 20000
# Cap chunks logged for a streaming response. The degenerate "!" stream emits
# ~400 chunks; logging them all bloats the log group without adding signal
# past the first handful.
MAX_RESP_CHUNKS_LOGGED = 60
# Max bytes per response chunk in the log.
MAX_RESP_CHUNK_BYTES = 800
# Detector thresholds for the "model bailed after a tool result" failure.
# Two conditions trigger rescue:
#   1. Trivial ack: trimmed model output < 20 chars (e.g. "Done.", "👍").
#   2. Disproportionate abandonment: tool result >= MIN_TOOL_LEN_FOR_RATIO
#      chars AND model output < min(RATIO_CAP_CHARS, RATIO_FRACTION * tool_len).
#      Catches cases like the 2026-05-15 Morning Brief where the model
#      received a 3446-char rendered brief but replied with 45 chars of
#      hallucinated "delivered" text. Ratio fires only when the tool result
#      is substantial — small tool results commonly get legitimate short
#      acks, and we don't want to dump 200 chars on top of a 4-char "ok".
EMPTY_RELAY_LIMIT = 20
MIN_TOOL_LEN_FOR_RATIO = 1500
RATIO_FRACTION = 0.05
RATIO_CAP_CHARS = 150

# Graceful synthesised reply when the model produces zero content in
# response to a *user* message (different failure mode from the post-tool
# silence — there's no tool output we could relay verbatim, so we just
# tell the user we dropped the turn and ask them to try again).
EMPTY_USER_MSG_FALLBACK = (
    "Sorry — I dropped that turn and didn't produce a reply. "
    "Can you say that again or rephrase?"
)


def _extract_last_tool_text(parsed) -> Optional[str]:
    """Return the trailing tool message's text content, or None if the
    last message isn't a tool result. Used to detect (and rescue) the
    post-tool empty-relay failure mode."""
    if not isinstance(parsed, dict):
        return None
    messages = parsed.get("messages")
    if not isinstance(messages, list) or not messages:
        return None
    last = messages[-1]
    if not isinstance(last, dict) or last.get("role") != "tool":
        return None
    content = last.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text":
                parts.append(block.get("text", ""))
            elif isinstance(block, str):
                parts.append(block)
        return "".join(parts)
    return None


def _last_message_role(parsed) -> Optional[str]:
    """Return the role of the trailing message in the request, or None.
    Used to discriminate empty-response failure modes (post-tool silence
    vs the model going silent when the user just spoke)."""
    if not isinstance(parsed, dict):
        return None
    messages = parsed.get("messages")
    if not isinstance(messages, list) or not messages:
        return None
    last = messages[-1]
    if not isinstance(last, dict):
        return None
    role = last.get("role")
    return role if isinstance(role, str) else None


def _synthesize_relay_chunks(tool_text: str, model_name: Optional[str],
                             streaming: bool) -> list:
    """Build response chunks that relay `tool_text` verbatim as if the
    model had produced it. Mirrors the SSE / JSON shape OpenClaw and the
    harness adapter already parse. Synthesis is the last-resort rescue
    path when retries don't dislodge the model from an empty-relay turn."""
    msg_id = f"chatcmpl-rescue-{int(time.time() * 1000)}"
    created = int(time.time())
    model = model_name or "rescue"
    if streaming:
        delta_chunk = {
            "id": msg_id,
            "model": model,
            "created": created,
            "choices": [{
                "index": 0,
                "delta": {"role": "assistant", "content": tool_text},
                "finish_reason": None,
            }],
        }
        stop_chunk = {
            "id": msg_id,
            "model": model,
            "created": created,
            "choices": [{
                "index": 0,
                "delta": {},
                "finish_reason": "stop",
            }],
        }
        sse = (
            f"data: {json.dumps(delta_chunk, ensure_ascii=False)}\n\n"
            f"data: {json.dumps(stop_chunk, ensure_ascii=False)}\n\n"
            "data: [DONE]\n\n"
        )
        return [sse.encode("utf-8")]
    # Non-streaming JSON body.
    body = {
        "id": msg_id,
        "model": model,
        "created": created,
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": tool_text},
            "finish_reason": "stop",
        }],
    }
    return [json.dumps(body, ensure_ascii=False).encode("utf-8")]


async def handle_health(_request: web.Request) -> web.Response:
    return web.Response(text="ok")


async def handle_usage(_request: web.Request) -> web.Response:
    """Return the cumulative token usage + last model id observed across all
    Mantle calls this container has proxied (issue #1083).

    agentcore_wrapper.py reads this once before adapter.process() and once
    after, then takes the delta to get a single turn's usage. Counters are
    monotonic and never reset; the delta is what matters, not the absolute.
    """
    async with _usage_lock:
        payload = {
            "input_tokens": _cumulative_input_tokens,
            "output_tokens": _cumulative_output_tokens,
            "cache_read_input_tokens": _cumulative_cache_read_tokens,
            "cache_write_input_tokens": _cumulative_cache_write_tokens,
            "model": _last_model,
            "usage_events": _usage_events,
        }
    return web.json_response(payload)


def _aws_error_name(exc: Exception) -> str:
    """The error's class, plus AWS's own code for it. Never the message."""
    name = type(exc).__name__
    response = getattr(exc, "response", None)
    error = response.get("Error") if isinstance(response, dict) else None
    code = error.get("Code") if isinstance(error, dict) else None
    if isinstance(code, str) and re.fullmatch(r"[A-Za-z0-9.]{1,64}", code) and code != name:
        return f"{name}:{code}"
    return name


async def _read_fixed_aws_request(
    request: web.Request, *, max_bytes: int
) -> dict:
    """Read a small JSON request for one of the fixed direct-AWS operations."""
    if request.content_length is not None and request.content_length > max_bytes:
        raise ValueError("AWS skill request exceeds the configured limit")
    body = bytearray()
    async for chunk in request.content.iter_chunked(64 * 1024):
        body.extend(chunk)
        if len(body) > max_bytes:
            raise ValueError("AWS skill request exceeds the configured limit")
    try:
        payload = json.loads(bytes(body))
    except (TypeError, ValueError) as exc:
        raise ValueError("invalid AWS skill request") from exc
    if not isinstance(payload, dict):
        raise ValueError("invalid AWS skill request")
    return payload


async def handle_polly_synthesize(request: web.Request) -> web.Response:
    """Run one bounded SynthesizeSpeech call without returning AWS credentials."""
    if not _invocation_authority_is_available():
        return web.json_response({"error": "Invocation authority is unavailable"}, status=503)
    try:
        payload = _validate_polly_payload(
            await _read_fixed_aws_request(
                request, max_bytes=POLLY_HTTP_REQUEST_MAX_BYTES
            )
        )
    except ValueError:
        return web.json_response({"error": "Invalid Polly request"}, status=400)
    try:
        audio = await asyncio.to_thread(_synthesize_polly, payload)
    except Exception as exc:  # noqa: BLE001
        log.warning(j("polly_synthesize_failed", error=_aws_error_name(exc)))
        return web.json_response({"error": "Polly synthesis failed"}, status=502)
    return web.Response(body=audio, content_type="audio/mpeg")


async def handle_web_search(request: web.Request) -> web.Response:
    """Run one bounded web search without returning AWS credentials."""
    if not _invocation_authority_is_available():
        return web.json_response({"error": "Invocation authority is unavailable"}, status=503)
    try:
        payload = _validate_web_search_payload(
            await _read_fixed_aws_request(
                request, max_bytes=WEB_SEARCH_HTTP_REQUEST_MAX_BYTES
            )
        )
    except ValueError as exc:
        return web.json_response({"error": str(exc)}, status=400)
    try:
        results = await asyncio.to_thread(_web_search, payload)
    except Exception as exc:  # noqa: BLE001
        # Never the message: a query can hold something a person typed.
        log.warning(j("web_search_failed", error=_aws_error_name(exc)))
        return web.json_response({"error": "Web search is unavailable"}, status=502)
    return web.json_response({"results": results})


async def handle_hyperframes_invoke(request: web.Request) -> web.Response:
    """Invoke only the configured HyperFrames function; never accept an ARN."""
    if not _invocation_authority_is_available():
        return web.json_response({"error": "Invocation authority is unavailable"}, status=503)
    try:
        payload = _validate_hyperframes_payload(
            await _read_fixed_aws_request(
                request, max_bytes=HYPERFRAMES_HTTP_REQUEST_MAX_BYTES
            )
        )
    except ValueError:
        return web.json_response({"error": "Invalid HyperFrames request"}, status=400)
    try:
        owner_bound_payload = await _owner_bound_hyperframes_payload(payload)
        result = await asyncio.to_thread(_invoke_hyperframes, owner_bound_payload)
    except Exception as exc:  # noqa: BLE001
        log.warning(j("hyperframes_invoke_failed", error=_aws_error_name(exc)))
        return web.json_response({"error": "HyperFrames invocation failed"}, status=502)
    return web.json_response(result)


async def handle_agent_media_invoke(request: web.Request) -> web.Response:
    """Invoke only the configured media function; never accept an ARN or identity."""
    if not _invocation_authority_is_available():
        return web.json_response({"error": "Invocation authority is unavailable"}, status=503)
    try:
        payload = _validate_agent_media_payload(
            await _read_fixed_aws_request(
                request, max_bytes=AGENT_MEDIA_HTTP_REQUEST_MAX_BYTES
            )
        )
    except ValueError:
        return web.json_response({"error": "Invalid media request"}, status=400)
    try:
        owner_email, workspace_prefix = await _resolve_invocation_identity()
        # Injected AFTER validation so a caller-supplied value cannot survive:
        # the allowlist above already rejects these keys outright.
        bound = {
            **payload,
            "userEmail": owner_email,
            "workspacePrefix": workspace_prefix,
        }
        result = await asyncio.to_thread(_invoke_agent_media, bound)
    except Exception as exc:  # noqa: BLE001
        log.warning(j("agent_media_invoke_failed", error=_aws_error_name(exc)))
        return web.json_response({"error": "Media invocation failed"}, status=502)
    return web.json_response(result)


AGENT_BROKER_RESPONSE_MAX_BYTES = 64 * 1024 * 1024


class AgentBrokerResponseTooLarge(RuntimeError):
    """Raised when a privileged broker exceeds the root relay response cap."""


def _resolve_agent_broker_route(relay_route: str) -> str | None:
    """Map the fixed local relay path to one exact allowlisted app route."""
    if not relay_route.startswith("api/agent/"):
        return None
    route = f"/{relay_route}"
    return route if route in ALLOWED_AGENT_BROKER_ROUTES else None


async def _read_bounded_agent_broker_response(
    response,
    max_bytes: int = AGENT_BROKER_RESPONSE_MAX_BYTES,
) -> bytes:
    """Read an upstream broker response without allowing root-memory exhaustion."""
    content_length = response.headers.get("Content-Length")
    if content_length is not None:
        try:
            declared_length = int(content_length)
        except ValueError:
            declared_length = None
        if declared_length is not None and declared_length > max_bytes:
            response.close()
            raise AgentBrokerResponseTooLarge(
                "agent broker response exceeds the configured limit"
            )

    body = bytearray()
    async for chunk in response.content.iter_chunked(64 * 1024):
        if len(body) + len(chunk) > max_bytes:
            response.close()
            raise AgentBrokerResponseTooLarge(
                "agent broker response exceeds the configured limit"
            )
        body.extend(chunk)
    return bytes(body)


async def handle_agent_broker(request: web.Request) -> web.StreamResponse:
    """Relay only fixed, typed POST operations; never expose a signing oracle."""
    route = _resolve_agent_broker_route(request.match_info.get("route", ""))
    if request.method != "POST" or route is None:
        return web.json_response({"error": "Unsupported agent operation"}, status=404)
    body = await request.read()
    try:
        parsed = json.loads(body)
    except (TypeError, ValueError):
        return web.json_response({"error": "Invalid JSON body"}, status=400)
    if not isinstance(parsed, dict):
        return web.json_response({"error": "Invalid request body"}, status=400)
    if not _workspace_flush_request_allowed(
        route,
        parsed,
        request.headers.get("X-Agent-Workspace-Flush"),
        _read_workspace_flush_token(),
        request.headers.get("X-Agent-Workspace-Sync"),
        _read_workspace_sync_token(),
    ):
        return web.json_response({"error": "Unsupported agent operation"}, status=404)
    try:
        headers = {
            "Content-Type": "application/json",
            **_authority_headers("POST", route, body),
        }
        timeout = ClientTimeout(total=920, sock_read=920, sock_connect=30)
        async with ClientSession(timeout=timeout) as session:
            async with session.post(
                f"{APP_BASE_URL}{route}",
                data=body,
                headers=headers,
                allow_redirects=False,
            ) as upstream:
                response_body = await _read_bounded_agent_broker_response(upstream)
                content_type = upstream.headers.get(
                    "Content-Type", "application/json"
                )
                return web.Response(
                    status=upstream.status,
                    body=response_body,
                    headers={"Content-Type": content_type},
                )
    except AgentBrokerResponseTooLarge:
        return web.json_response({"error": "Agent operation failed"}, status=502)
    except (OSError, ValueError):
        return web.json_response(
            {"error": "Invocation authority is unavailable"},
            status=503,
        )
    except Exception as exc:  # noqa: BLE001
        log.warning(j("agent_broker_failed", route=route, error=str(exc)[:200]))
        return web.json_response({"error": "Agent operation failed"}, status=502)


async def handle_proxy(request: web.Request) -> web.StreamResponse:
    if _read_workspace_flush_token() is not None:
        return web.json_response({"error": "Turn is finalizing"}, status=503)
    path = request.match_info.get("path", "")
    if (
        _candidate_mantle_authority_required(request.method, path)
        and not _invocation_authority_is_available()
    ):
        return web.json_response(
            {"error": "Invocation authority is unavailable"},
            status=503,
        )
    req_id = f"{int(time.time()*1000)}-{id(request) % 100000}"
    t0 = time.time()

    req_body: Optional[bytes] = None
    if request.method in ("POST", "PUT", "PATCH"):
        req_body = await request.read()
    try:
        candidate_url = _resolve_candidate_mantle_request(
            request.method, path, req_body
        )
    except (RuntimeError, ValueError) as error:
        log.warning(
            j("candidate_mantle_rejected", path=path, error=str(error)[:200])
        )
        return web.json_response(
            {"error": "Unsupported candidate model operation"}, status=404
        )
    is_candidate_mantle = candidate_url is not None
    url = candidate_url or f"{UPSTREAM}/{path}"

    # Log request summary + truncated body
    try:
        parsed = json.loads(req_body) if req_body else None
    except Exception:
        parsed = None

    # REQUEST-REWRITE STEP: two INDEPENDENT concerns, each with its own guard,
    # before anything else touches the body. Reserialize only if we actually
    # mutated the payload — keeps the wire body byte-identical otherwise.
    #   (a) tool_call_id repair — needs a messages array to walk.
    #   (b) include_usage injection — only needs `stream:true`; it must NOT be
    #       gated on `messages` (a future change to the repair guard would
    #       otherwise silently disable usage tracking). Decoupled per review.
    # The Anthropic Messages path (Claude Sonnet 5, issue #1089) needs
    # DIFFERENT handling than the OpenAI-completions path: OpenClaw sends a
    # native Anthropic request, so we inject cache_control in the Anthropic
    # shape and apply NONE of the OpenAI-only shaping (thinking:disabled,
    # stream_options, OpenAI-format cache injection) which would 400 it.
    is_anthropic = _is_anthropic_messages_path(path)
    if isinstance(parsed, dict):
        if is_anthropic:
            cache_breakpoints = inject_anthropic_cache_breakpoints(parsed)
            if cache_breakpoints:
                req_body = json.dumps(parsed, ensure_ascii=False).encode("utf-8")
                log.info(j("request_rewritten_anthropic", req_id=req_id,
                           cache_breakpoints=cache_breakpoints))
        else:
            rewrites = repair_tool_call_ids(parsed) if parsed.get("messages") else 0
            usage_injected = inject_include_usage(parsed)
            # Legacy OpenAI-completions request-shaping (GLM-5/Kimi). No-op for
            # non-Anthropic models; Anthropic traffic never reaches this branch.
            sonnet_changes = shape_request_for_sonnet(parsed)
            cache_breakpoints = inject_cache_breakpoints(parsed)
            if detect_trailing_prefill(parsed):
                log.warning(j("sonnet_trailing_prefill_detected", req_id=req_id,
                              note="last message is an assistant prefill"))
            if rewrites or usage_injected or sonnet_changes or cache_breakpoints:
                req_body = json.dumps(parsed, ensure_ascii=False).encode("utf-8")
                log.info(j("request_rewritten", req_id=req_id, rewrites=rewrites,
                           include_usage_injected=usage_injected,
                           sonnet_changes=sonnet_changes,
                           cache_breakpoints=cache_breakpoints))

    if parsed and isinstance(parsed, dict):
        summary = {
            "req_id": req_id,
            "method": request.method,
            "path": f"/{path}",
            "model": parsed.get("model"),
            "stream": parsed.get("stream"),
            "tool_choice": parsed.get("tool_choice"),
            "tools_count": len(parsed.get("tools") or []),
            "messages_count": len(parsed.get("messages") or []),
            "max_tokens": parsed.get("max_tokens"),
            "temperature": parsed.get("temperature"),
            "top_p": parsed.get("top_p"),
            "reasoning_effort": parsed.get("reasoning_effort"),
            "other_keys": sorted([
                k for k in parsed.keys()
                if k not in {"model", "stream", "tool_choice", "tools",
                             "messages", "max_tokens", "temperature",
                             "top_p", "reasoning_effort"}
            ]),
        }
        # Surface which tools were offered and their names (no schemas, keeps
        # the log small) plus message roles so we can see conversation shape.
        tool_names = [(t.get("function") or {}).get("name") for t in parsed.get("tools") or []]
        msg_shape = [
            {"role": m.get("role"),
             "has_tool_calls": bool(m.get("tool_calls")),
             "content_len": (len(m.get("content")) if isinstance(m.get("content"), str)
                             else sum(len(json.dumps(p)) for p in (m.get("content") or [])))}
            for m in (parsed.get("messages") or [])
        ]
        log.info(j("req_summary", **summary,
                   tool_names=tool_names,
                   messages_shape=msg_shape))
    else:
        log.info(j("req", req_id=req_id, method=request.method, path=f"/{path}",
                   body_size=len(req_body) if req_body else 0))

    _log_request_body(req_id, req_body, parsed)

    # Forward content headers but strip any model-supplied authority. The root
    # relay signs the final rewritten body for each upstream attempt.
    fwd_headers = {}
    for k, v in request.headers.items():
        kl = k.lower()
        if kl in {
            "host",
            "content-length",
            "connection",
            "transfer-encoding",
            "x-api-key",
            "x-agent-invocation-context",
            "x-agent-request-proof-version",
            "x-agent-request-proof-timestamp",
            "x-agent-request-proof-nonce",
            "x-agent-request-proof-body-sha256",
            "x-agent-request-proof-signature",
        }:
            continue
        if is_candidate_mantle and kl == "authorization":
            continue
        fwd_headers[k] = v

    # The total allows a full-length streamed page (psd-learning-simulation, up to
    # 32k output tokens). A stalled upstream is still dropped after 300s of silence.
    timeout = ClientTimeout(total=900, sock_read=300, sock_connect=30)

    # Capture the last tool-result text so we can detect the "model bailed
    # after tool result" signature and synthesize a verbatim relay if all
    # retries fail. See is_retryable_failure / rescue logic below.
    last_tool_text: Optional[str] = _extract_last_tool_text(parsed)
    # Also capture the last message role so we can distinguish two empty-
    # turn failure modes: (a) silence after a tool result — rescue by
    # relaying the tool text; (b) silence after a user message — rescue
    # by sending a graceful "try again" reply. The 2026-05-19 incident
    # was case (b): user accused the agent of merging a PR autonomously
    # and the model produced zero chars / finish=stop / no tool events.
    last_role: Optional[str] = _last_message_role(parsed)

    async def fetch_upstream(attempt_label: str, body_override: Optional[bytes] = None):
        """One upstream fetch. Buffers the whole body (full headers + all
        chunks) so we can inspect the response and decide whether to retry
        before committing it to the client.

        Returns (status, headers_dict, chunks_list, content_text, finish_reason,
        usage_in, usage_out, cache_read, cache_write, model). `content_text` is
        the reassembled assistant delta text (from SSE `data:` events when
        streaming), used to detect empty/degenerate outputs. `usage_in` is the
        de-cached billable input; `cache_read`/`cache_write` are the Bedrock
        prompt-caching token split (issue #1089). All usage numbers are pulled
        from the response (None/0 when absent) and fed to the cumulative
        `/usage` counters by the caller.
        """
        body_to_send = body_override if body_override is not None else req_body
        if is_candidate_mantle:
            proof_headers = {
                "Authorization": (
                    f"Bearer {CANDIDATE_MANTLE_BEARER_TOKEN}"
                )
            }
        else:
            proof_headers = _authority_headers(
                request.method,
                f"/api/agent/model-proxy/{path}",
                body_to_send or b"",
            )
        async with ClientSession(timeout=timeout) as session:
            async with session.request(
                request.method,
                url,
                data=body_to_send,
                headers={**fwd_headers, **proof_headers},
                allow_redirects=False,
            ) as upstream:
                status = upstream.status
                up_headers = {k: v for k, v in upstream.headers.items()
                              if k.lower() not in {
                                  "content-encoding", "content-length",
                                  "transfer-encoding", "connection"}}
                chunks: list = []
                total = 0
                async for ch in upstream.content.iter_any():
                    chunks.append(ch)
                    total += len(ch)
                # Reassemble SSE content for streaming responses.
                content = ""
                finish = None
                usage_in: Optional[int] = None
                usage_out: Optional[int] = None
                cache_read = 0
                cache_write = 0
                resp_model: Optional[str] = None
                joined = b"".join(chunks).decode(errors="replace")
                if is_anthropic:
                    # Native Anthropic Messages response (streaming or JSON).
                    (content, finish, usage_in, usage_out,
                     cache_read, cache_write, resp_model) = _parse_anthropic_response(joined)
                elif "data:" in joined:
                    for line in joined.splitlines():
                        line = line.strip()
                        if not line.startswith("data: "):
                            continue
                        payload = line[6:]
                        if payload == "[DONE]":
                            continue
                        try:
                            d = json.loads(payload)
                        except Exception:
                            continue
                        if isinstance(d, dict):
                            # Usage + model can ride on ANY chunk — the final
                            # usage chunk (stream_options.include_usage) carries
                            # `usage` with an empty `choices: []`, while `model`
                            # appears on every chunk. Capture both before the
                            # empty-choices skip below.
                            ui, uo, cr, cw = _extract_usage(d)
                            if ui is not None:
                                usage_in = ui
                            if uo is not None:
                                usage_out = uo
                            if cr:
                                cache_read = cr
                            if cw:
                                cache_write = cw
                            m = d.get("model")
                            if isinstance(m, str) and m:
                                resp_model = m
                        # A present-but-empty `choices: []` (the usage chunk
                        # emitted for stream_options.include_usage, which OpenClaw
                        # 2026.6.11 now requests) makes `.get("choices", [{}])`
                        # return [] — the default only applies when the key is
                        # ABSENT — so [0] would IndexError. Skip empty/usage
                        # chunks; the raw bytes still relay to OpenClaw untouched,
                        # this parse only feeds the retry/rescue classification.
                        choices = d.get("choices") or []
                        if not choices:
                            continue
                        ch_obj = choices[0]
                        delta = ch_obj.get("delta") or {}
                        if delta.get("content"):
                            content += delta["content"]
                        if ch_obj.get("finish_reason"):
                            finish = ch_obj["finish_reason"]
                else:
                    # Non-streaming: parse once.
                    try:
                        d = json.loads(joined)
                        # Same empty-`choices` guard as the streaming path: a
                        # present-but-empty list must not be indexed (the prior
                        # `[{}]` default silently dropped content here under the
                        # except: pass).
                        if isinstance(d, dict):
                            usage_in, usage_out, cache_read, cache_write = _extract_usage(d)
                            m = d.get("model")
                            if isinstance(m, str) and m:
                                resp_model = m
                            choices = d.get("choices") or []
                            if choices:
                                msg = choices[0].get("message", {})
                                content = msg.get("content") or ""
                                finish = choices[0].get("finish_reason")
                    except Exception:
                        pass
                log.info(j(
                    "upstream_fetched",
                    req_id=req_id,
                    attempt=attempt_label,
                    status=status,
                    total_bytes=total,
                    content_len=len(content),
                    finish=finish,
                    usage_in=usage_in,
                    usage_out=usage_out,
                    cache_read=cache_read,
                    cache_write=cache_write,
                    resp_model=resp_model,
                    elapsed_ms=int((time.time() - t0) * 1000),
                ))
                return (status, up_headers, chunks, content, finish,
                        usage_in, usage_out, cache_read, cache_write, resp_model)

    def is_retryable_failure(status: int, content: str, finish: Optional[str]) -> Optional[str]:
        """Classify the upstream response. Return a reason-string if the
        response should be retried, else None. Only retry when the upstream
        returned 200 but the completion was empty / obviously degenerate /
        an empty relay after a tool result — provider-level protocol errors
        (4xx/5xx) should surface unmodified.

        `empty_post_tool` is the specific failure mode the user hit on the
        2026-05-14 Morning Brief: model received a 4.6KB tool result, then
        ended the turn with effectively no user-visible text. We detect by
        (a) `finish=stop`, (b) trimmed content shorter than `EMPTY_RELAY_LIMIT`,
        (c) the trailing request message was `role=tool`. The trim length
        excludes thin acks ("Done.", " ", "👍") but lets a real summary pass.
        """
        if status != 200:
            return None
        # Degeneracy: the tail is a single-character repetition (e.g. "!!!!!").
        # Check this BEFORE the empty-content branch so a long degenerate
        # reply doesn't get reclassified as empty_completion on retry.
        if content and len(content) >= 80 and len(set(content[-80:])) <= 2:
            return "degenerate_repetition"
        # Empty / near-empty content: discriminate by what the model was
        # responding to. Post-tool silence is rescued by verbatim relay
        # of the tool text; post-user silence is rescued by a graceful
        # "try again" reply (no tool to relay).
        if finish == "stop" and last_tool_text:
            stripped_len = len(content.strip())
            tool_len = len(last_tool_text)
            # Case 1: trivial ack.
            if stripped_len < EMPTY_RELAY_LIMIT:
                return "empty_post_tool_relay"
            # Case 2: disproportionate abandonment of substantial tool result.
            if tool_len >= MIN_TOOL_LEN_FOR_RATIO:
                ratio_limit = min(RATIO_CAP_CHARS, int(RATIO_FRACTION * tool_len))
                if stripped_len < ratio_limit:
                    return "empty_post_tool_relay"
        if finish == "stop" and last_role == "user" and not content.strip():
            # Model produced zero content in reply to a user message. This
            # is the catastrophic empty-turn case — the user said something
            # and got nothing back. Always retry.
            return "empty_post_user_msg"
        # Generic empty-completion fallback for cases the above didn't catch
        # (no last_tool_text AND last_role != "user", or finish=length, etc.).
        if not content and finish in ("stop", "length"):
            return "empty_completion"
        return None

    def build_retry_body(failure_mode: str) -> bytes:
        """Reserialize the request with a system reminder appended,
        tailored to the failure mode. Only safe to call when `parsed`
        is a dict with a messages array."""
        if not (isinstance(parsed, dict) and isinstance(parsed.get("messages"), list)):
            return req_body or b""
        if failure_mode == "empty_post_tool_relay":
            reminder = (
                "Your previous attempt produced no user-visible text after a "
                "tool result. The user cannot see tool output directly. "
                "Produce the user-facing response now, relaying or "
                "summarizing the tool result so the user sees the answer."
            )
        elif failure_mode == "empty_post_user_msg":
            reminder = (
                "Your previous attempt produced no reply to the user's "
                "message. The user is waiting for a response. Even a single "
                "short sentence acknowledging what they said is better than "
                "silence. Reply now."
            )
        else:
            # Generic nudge for empty_completion / other modes; harmless
            # to include even if the model has nothing extra to say.
            reminder = (
                "Your previous attempt produced no user-visible text. "
                "Produce a reply now."
            )
        new_parsed = dict(parsed)
        new_messages = list(parsed["messages"])
        new_messages.append({"role": "system", "content": reminder})
        new_parsed["messages"] = new_messages
        return json.dumps(new_parsed, ensure_ascii=False).encode("utf-8")

    try:
        # First attempt.
        (status, headers, chunks, content, finish,
         usage_in, usage_out, cache_read, cache_write, resp_model) = await fetch_upstream("first")
        attempt_usage = _UsageAccumulator()
        attempt_usage.add(
            usage_in,
            usage_out,
            cache_read,
            cache_write,
            resp_model,
        )
        # The native Anthropic path (Sonnet 5) does not use the OpenAI-shaped
        # empty-relay/degeneracy retry+rescue — that was a GLM-5/Kimi workaround
        # and its detectors assume the OpenAI response shape. We forward the
        # response through and only account usage.
        reason = None if is_anthropic else is_retryable_failure(status, content, finish)
        retry_attempts = 0
        # Up to 2 retries (3 total upstream calls). Stop as soon as one
        # succeeds. The retry body carries the empty-relay reminder only
        # for the post-tool case; other failures retry with the original
        # body since the cause is upstream-side.
        while reason is not None and retry_attempts < 2:
            retry_attempts += 1
            # Inject a tailored reminder for the two empty-turn modes;
            # let other failures (degenerate_repetition, empty_completion
            # with no last-message context) retry against the same body
            # since the cause is upstream-side.
            retry_body = (
                build_retry_body(reason)
                if reason in ("empty_post_tool_relay", "empty_post_user_msg")
                else None
            )
            log.warning(j("retrying_on_failure", req_id=req_id, reason=reason,
                          attempt=retry_attempts,
                          first_content_len=len(content), first_finish=finish,
                          inject_reminder=bool(retry_body)))
            (status_r, headers_r, chunks_r, content_r, finish_r,
             usage_in_r, usage_out_r, cache_read_r, cache_write_r,
             resp_model_r) = await fetch_upstream(
                f"retry{retry_attempts}", body_override=retry_body
            )
            attempt_usage.add(
                usage_in_r,
                usage_out_r,
                cache_read_r,
                cache_write_r,
                resp_model_r,
            )
            reason_r = is_retryable_failure(status_r, content_r, finish_r)
            # Always adopt the latest attempt's response body — if it succeeds
            # we use it directly; if it fails we still prefer it as the most
            # recent attempt before any rescue synthesis.
            status, headers, chunks, content, finish = (
                status_r, headers_r, chunks_r, content_r, finish_r
            )
            if reason_r is None:
                log.info(j("retry_succeeded", req_id=req_id,
                           attempt=retry_attempts,
                           retry_content_len=len(content_r),
                           retry_finish=finish_r))
                reason = None
                break
            reason = reason_r
            log.warning(j("retry_also_failed", req_id=req_id,
                          attempt=retry_attempts,
                          retry_reason=reason_r,
                          retry_content_len=len(content_r)))

        # Rescue synthesis: if all retries left us with an empty-turn
        # signature, replace the response chunks with synthesised text.
        # The harness adapter will see real assistant content instead of
        # an empty final, but still writes an empty_response failure
        # record so we can dashboard rescue rate.
        rescue_text: Optional[str] = None
        rescue_label: Optional[str] = None
        if reason == "empty_post_tool_relay" and last_tool_text:
            rescue_text = last_tool_text
            rescue_label = "rescued_from_tool_result"
        elif reason == "empty_post_user_msg":
            rescue_text = EMPTY_USER_MSG_FALLBACK
            rescue_label = "rescued_from_user_msg"
        if rescue_text is not None:
            is_streaming = bool(parsed and parsed.get("stream"))
            chunks = _synthesize_relay_chunks(
                tool_text=rescue_text,
                model_name=(parsed or {}).get("model") if isinstance(parsed, dict) else None,
                streaming=is_streaming,
            )
            headers = dict(headers)
            headers["Content-Type"] = (
                "text/event-stream" if is_streaming else "application/json"
            )
            status = 200
            log.warning(j(rescue_label,
                          req_id=req_id,
                          synth_text_len=len(rescue_text),
                          retries_attempted=retry_attempts))

        # Account every paid attempt, including responses discarded by the
        # retry/rescue policy. The before/after `/usage` delta must measure
        # actual candidate cost rather than only the adopted response.
        if attempt_usage.events or attempt_usage.model:
            global _cumulative_input_tokens, _cumulative_output_tokens
            global _cumulative_cache_read_tokens, _cumulative_cache_write_tokens
            global _last_model, _usage_events
            async with _usage_lock:
                _cumulative_input_tokens += attempt_usage.input_tokens
                _cumulative_output_tokens += attempt_usage.output_tokens
                _cumulative_cache_read_tokens += attempt_usage.cache_read_tokens
                _cumulative_cache_write_tokens += attempt_usage.cache_write_tokens
                if attempt_usage.model:
                    _last_model = attempt_usage.model
                _usage_events += attempt_usage.events

        # Forward the (possibly retried) response to the client.
        resp = web.StreamResponse(status=status, headers=headers)
        await resp.prepare(request)
        total_sent = 0
        logged_chunks = 0
        for ch in chunks:
            if logged_chunks < MAX_RESP_CHUNKS_LOGGED:
                log.info(j("resp_chunk", req_id=req_id,
                           idx=logged_chunks,
                           bytes=len(ch),
                           body=ch[:MAX_RESP_CHUNK_BYTES].decode(errors="replace")))
                logged_chunks += 1
            try:
                await resp.write(ch)
                total_sent += len(ch)
            except (ConnectionResetError, asyncio.CancelledError):
                log.warning(j("resp_client_disconnect", req_id=req_id,
                              bytes_sent=total_sent))
                raise
        await resp.write_eof()
        log.info(j("resp_done",
                   req_id=req_id,
                   status=status,
                   total_bytes=total_sent,
                   chunks_logged=logged_chunks,
                   elapsed_ms=int((time.time() - t0) * 1000)))
        return resp
    except Exception as exc:  # noqa: BLE001
        log.error(j("proxy_error", req_id=req_id, err=str(exc)[:400],
                    elapsed_ms=int((time.time() - t0) * 1000)))
        return web.Response(status=502, text=f"proxy error: {exc}")


def main() -> None:
    if not UPSTREAM.startswith(("https://", "http://127.0.0.1", "http://localhost")):
        raise RuntimeError("APP_BASE_URL is not a trusted model broker URL")
    candidate_mantle = _candidate_mantle_configuration() is not None
    app = web.Application(
        client_max_size=50 * 1024 * 1024,
        middlewares=[finalization_gate_middleware],
    )
    app.router.add_get("/health", handle_health)
    app.router.add_get("/usage", handle_usage)
    app.router.add_post(
        "/internal/finalization/{action}",
        handle_finalization_transition,
    )
    app.router.add_post("/aws-skill/polly/synthesize", handle_polly_synthesize)
    app.router.add_post("/aws-skill/web-search", handle_web_search)
    app.router.add_post("/aws-skill/hyperframes/invoke", handle_hyperframes_invoke)
    app.router.add_post("/aws-skill/media/invoke", handle_agent_media_invoke)
    app.router.add_route("*", "/agent-broker/{route:.*}", handle_agent_broker)
    app.router.add_route("*", "/{path:.*}", handle_proxy)
    log.info(
        j(
            "starting",
            host="127.0.0.1",
            port=18791,
            upstream=UPSTREAM,
            candidate_mantle=candidate_mantle,
        )
    )
    web.run_app(app, host="127.0.0.1", port=18791, access_log=None,
                print=lambda *a, **k: None)


if __name__ == "__main__":
    main()
