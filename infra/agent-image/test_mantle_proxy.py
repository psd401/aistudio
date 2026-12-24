"""Unit tests for mantle_proxy usage extraction, include_usage injection, and
the Claude Sonnet 5 request-shaping + Bedrock prompt-caching logic (issue #1089).

Covers:
  * issue #1083 capture point: read token `usage` from streaming (final usage
    chunk) and non-streaming OpenAI-compatible Mantle responses, capture the
    real model id, inject `stream_options.include_usage=true`.
  * issue #1089: de-cache the billable input, extract the cache-read/cache-write
    split, strip Sonnet-rejected sampling params, force thinking disabled, and
    inject cache_control breakpoints at the stable prefix boundary.

`mantle_proxy` imports `aiohttp` at module scope, which is part of the container
image but not the local test env. The functions under test are pure and never
touch aiohttp, so we stub it in sys.modules before import — the test exercises
the parsing logic, not the HTTP server.
"""

import base64
import datetime
import json
import os
import sys
import types
import unittest
from pathlib import Path
from unittest import mock

# Stub aiohttp BEFORE importing mantle_proxy so the module-level
# `from aiohttp import web, ClientSession, ClientTimeout` succeeds without the
# real package. The stub objects are never invoked by the pure functions.
if "aiohttp" not in sys.modules:
    _aiohttp = types.ModuleType("aiohttp")

    class _FakeJsonResponse:
        """Minimal stand-in for aiohttp.web.json_response — records the payload
        so tests can assert on the /usage body."""

        def __init__(self, payload, status=200):
            self.payload = payload
            self.status = status

    def _middleware(function):
        function.__middleware_version__ = 1
        return function

    _aiohttp.web = types.SimpleNamespace(
        Request=object, Response=object, StreamResponse=object,
        Application=object,
        json_response=lambda payload, *a, **k: _FakeJsonResponse(
            payload, status=k.get("status", 200)
        ),
        run_app=lambda *a, **k: None,
        middleware=_middleware,
    )
    _aiohttp.ClientSession = object
    _aiohttp.ClientTimeout = object
    sys.modules["aiohttp"] = _aiohttp

sys.path.insert(0, os.path.dirname(__file__))

import asyncio  # noqa: E402

import mantle_proxy  # noqa: E402
from mantle_proxy import (  # noqa: E402
    AgentBrokerResponseTooLarge,
    FINALIZATION_DRAIN_TIMEOUT_SECONDS,
    HYPERFRAMES_IDENTITY_TIMEOUT_SECONDS,
    HYPERFRAMES_INVOKE_PAYLOAD_MAX_BYTES,
    HYPERFRAMES_LAMBDA_CONNECT_TIMEOUT_SECONDS,
    HYPERFRAMES_LAMBDA_READ_TIMEOUT_SECONDS,
    HYPERFRAMES_OWNER_BINDING_RESERVE_BYTES,
    HYPERFRAMES_RELAY_TIMEOUT_SECONDS,
    POLLY_TEXT_MAX_CHARS,
    _bind_hyperframes_owner,
    _candidate_mantle_configuration,
    _decode_invocation_owner,
    _invoke_hyperframes,
    _new_lambda_client,
    _owner_bound_hyperframes_payload,
    _resolve_invocation_owner,
    _read_bounded_agent_broker_response,
    _read_signed_identity_response,
    _resolve_candidate_mantle_request,
    _candidate_mantle_authority_required,
    _resolve_agent_broker_route,
    _synthesize_polly,
    _UsageAccumulator,
    _validate_hyperframes_payload,
    _validate_polly_payload,
    _validate_web_search_payload,
    _web_search,
    _validate_agent_media_payload,
    _validate_workspace_prefix,
    _workspace_flush_request_allowed,
    _extract_usage,
    _is_anthropic_model,
    inject_include_usage,
    shape_request_for_sonnet,
    inject_cache_breakpoints,
    detect_trailing_prefill,
    handle_usage,
    CACHE_TTL,
    _is_anthropic_messages_path,
    inject_anthropic_cache_breakpoints,
    _parse_anthropic_stream,
    _parse_anthropic_response,
    handle_proxy,
)


class TestCandidateMantleRelay(unittest.TestCase):
    def _configuration(self, *, api="openai-completions", base_url=None):
        if base_url is None:
            base_url = (
                "https://bedrock-mantle.us-east-1.api.aws/v1"
                if api == "openai-completions"
                else "https://bedrock-mantle.us-east-1.api.aws/anthropic"
            )
        return mock.patch.multiple(
            mantle_proxy,
            CANDIDATE_MANTLE_API=api,
            CANDIDATE_MANTLE_BASE_URL=base_url,
            CANDIDATE_MANTLE_BEARER_TOKEN="root-only-secret",
            CANDIDATE_MANTLE_MODEL_ID="zai.glm-5",
        )

    def test_maps_only_the_configured_model_operation(self):
        body = json.dumps({"model": "zai.glm-5", "messages": []}).encode()
        with self._configuration():
            self.assertEqual(
                _resolve_candidate_mantle_request(
                    "POST", "candidate-mantle/chat/completions", body
                ),
                (
                    "https://bedrock-mantle.us-east-1.api.aws/v1"
                    "/chat/completions"
                ),
            )
            self.assertEqual(
                _resolve_candidate_mantle_request(
                    "GET", "candidate-mantle/models", None
                ),
                "https://bedrock-mantle.us-east-1.api.aws/v1/models",
            )
            with self.assertRaisesRegex(ValueError, "model does not match"):
                _resolve_candidate_mantle_request(
                    "POST",
                    "candidate-mantle/chat/completions",
                    json.dumps({"model": "other"}).encode(),
                )
            with self.assertRaisesRegex(ValueError, "unsupported"):
                _resolve_candidate_mantle_request(
                    "POST", "candidate-mantle/models", body
                )

    def test_maps_anthropic_messages_without_exposing_the_bearer(self):
        body = json.dumps({"model": "zai.glm-5", "messages": []}).encode()
        with self._configuration(api="anthropic-messages"):
            configuration = _candidate_mantle_configuration()
            self.assertIsNotNone(configuration)
            upstream = _resolve_candidate_mantle_request(
                "POST", "candidate-mantle/v1/messages", body
            )
            self.assertEqual(
                upstream,
                (
                    "https://bedrock-mantle.us-east-1.api.aws/anthropic"
                    "/v1/messages"
                ),
            )
            self.assertNotIn("root-only-secret", upstream)

    def test_rejects_lookalike_mantle_origin(self):
        with self._configuration(
            base_url=(
                "https://bedrock-mantle.us-east-1.api.aws.attacker.example/v1"
            )
        ), self.assertRaisesRegex(RuntimeError, "exact AWS endpoint"):
            _candidate_mantle_configuration()

    def test_only_paid_candidate_operations_require_turn_authority(self):
        self.assertTrue(
            _candidate_mantle_authority_required(
                "POST", "candidate-mantle/chat/completions"
            )
        )
        self.assertFalse(
            _candidate_mantle_authority_required(
                "GET", "candidate-mantle/models"
            )
        )
        self.assertFalse(
            _candidate_mantle_authority_required(
                "POST", "v1/chat/completions"
            )
        )

    def test_candidate_inference_without_authority_fails_before_body_read(self):
        class Request:
            method = "POST"
            match_info = {"path": "candidate-mantle/chat/completions"}

            def __init__(self):
                self.read_called = False

            async def read(self):
                self.read_called = True
                return json.dumps(
                    {"model": "zai.glm-5", "messages": []}
                ).encode()

        request = Request()
        with self._configuration(), mock.patch.object(
            mantle_proxy,
            "_read_workspace_flush_token",
            return_value=None,
        ), mock.patch.object(
            mantle_proxy,
            "_invocation_authority_is_available",
            return_value=False,
        ):
            response = asyncio.run(handle_proxy(request))

        self.assertEqual(response.status, 503)
        self.assertEqual(
            response.payload,
            {"error": "Invocation authority is unavailable"},
        )
        self.assertFalse(request.read_called)


class _FakeAwsStream:
    def __init__(self, body):
        self._body = body
        self._offset = 0
        self.closed = False

    def read(self, amount):
        chunk = self._body[self._offset : self._offset + amount]
        self._offset += len(chunk)
        return chunk

    def close(self):
        self.closed = True


class TestDirectAwsSkillRelay(unittest.TestCase):
    def test_polly_relay_allows_only_one_bounded_synthesis_operation(self):
        payload = _validate_polly_payload({
            "text": "EVAL 1426 synthetic audio canary",
            "voice": "Ruth",
            "engine": "generative",
        })
        stream = _FakeAwsStream(b"synthetic-mp3")
        client = mock.Mock()
        client.synthesize_speech.return_value = {"AudioStream": stream}

        with mock.patch.object(
            mantle_proxy,
            "_new_polly_client",
            return_value=client,
        ):
            audio = _synthesize_polly(payload)

        self.assertEqual(audio, b"synthetic-mp3")
        self.assertTrue(stream.closed)
        client.synthesize_speech.assert_called_once_with(
            Text="EVAL 1426 synthetic audio canary",
            OutputFormat="mp3",
            VoiceId="Ruth",
            Engine="generative",
        )

    def test_polly_relay_rejects_extra_fields_and_oversize_text(self):
        with self.assertRaises(ValueError):
            _validate_polly_payload({
                "text": "canary",
                "voice": "Ruth",
                "engine": "generative",
                "returnCredentials": True,
            })
        with self.assertRaises(ValueError):
            _validate_polly_payload({
                "text": "x" * (POLLY_TEXT_MAX_CHARS + 1),
                "voice": "Ruth",
                "engine": "generative",
            })

    def test_web_search_relay_makes_one_bounded_search(self):
        request = _validate_web_search_payload({
            "query": "Washington CTSO funding",
            "maxResults": 3,
            "domains": ["ospi.k12.wa.us"],
            "publishedAfter": "2026-09-01",
        })
        client = mock.Mock()
        client.invoke_web_search.return_value = {
            "results": [{
                "title": "CTSOs",
                "url": "https://ospi.k12.wa.us/ctso",
                "text": "Funding",
                "publishedAt": datetime.datetime(2026, 10, 1),
            }]
        }
        with mock.patch.object(
            mantle_proxy, "_new_web_search_client", return_value=client
        ):
            results = _web_search(request)

        client.invoke_web_search.assert_called_once_with(
            webSearchId="web-search.v1",
            searchQuery="Washington CTSO funding",
            maxResults=3,
            filters={
                "domainFilter": {"include": ["ospi.k12.wa.us"]},
                "publishedDateFilter": {"publishedAfter": "2026-09-01T00:00:00Z"},
            },
        )
        self.assertEqual(results[0]["publishedAt"], "2026-10-01T00:00:00")
        json.dumps(results)

    def test_web_search_request_matches_the_pinned_aws_client(self):
        # The image's botocore has to know this operation and these field names. A
        # newer one here would pass while the image fails, so check that first.
        import botocore

        pins = (Path(mantle_proxy.__file__).parent / "requirements-agentcore.txt").read_text()
        self.assertTrue(
            f"\nbotocore=={botocore.__version__} " in pins,
            f"botocore {botocore.__version__} is not the image's version",
        )
        client = mantle_proxy._new_web_search_client()
        shape = client.meta.service_model.operation_model(
            "InvokeWebSearch"
        ).input_shape.members
        request = _validate_web_search_payload(
            {"query": "q", "domains": ["a.org"], "publishedAfter": "2026-09-01"}
        )
        self.assertLessEqual({"webSearchId", *request}, set(shape))
        filters = shape["filters"].members
        self.assertIn("include", filters["domainFilter"].members)
        self.assertIn("publishedAfter", filters["publishedDateFilter"].members)

    def test_an_aws_failure_is_logged_by_code_and_never_by_message(self):
        from botocore.exceptions import ClientError

        refused = ClientError(
            {"Error": {"Code": "AccessDeniedException", "Message": "private query"}},
            "InvokeWebSearch",
        )
        self.assertEqual(
            mantle_proxy._aws_error_name(refused), "ClientError:AccessDeniedException"
        )
        self.assertEqual(mantle_proxy._aws_error_name(TimeoutError("private")), "TimeoutError")
        odd = ClientError({"Error": {"Code": "private query!"}}, "InvokeWebSearch")
        self.assertEqual(mantle_proxy._aws_error_name(odd), "ClientError")

    def test_web_search_relay_rejects_anything_else(self):
        for payload in (
            {},
            {"query": "  "},
            {"query": "x" * 201},
            {"query": "q", "maxResults": 11},
            {"query": "q", "maxResults": True},
            {"query": "q", "webSearchId": "someone-elses-tool"},
            {"query": "q", "domains": ["https://a.org/x"]},
            {"query": "q", "domains": ["a.org"] * 21},
            {"query": "q", "publishedAfter": "2026-13-45"},
        ):
            with self.subTest(payload=payload), self.assertRaises(ValueError):
                _validate_web_search_payload(payload)

    def test_hyperframes_relay_chooses_the_function_outside_the_request(self):
        payload = _validate_hyperframes_payload({
            "html": '<div data-composition-id="eval">EVAL 1426</div>',
            "durationSeconds": 1,
            "fps": 20,
            "width": 640,
            "height": 360,
        })
        payload = _bind_hyperframes_owner(
            payload,
            "owner@psd401.net",
        )
        result_body = json.dumps({
            "status": "ok",
            "url": "https://example.invalid/synthetic.mp4",
        }).encode("utf-8")
        stream = _FakeAwsStream(result_body)
        client = mock.Mock()
        client.invoke.return_value = {"Payload": stream}

        with mock.patch.dict(
            mantle_proxy.os.environ,
            {"HYPERFRAMES_RENDER_FUNCTION": "psd-hyperframes-render-dev"},
            clear=False,
        ), mock.patch.object(
            mantle_proxy,
            "_new_lambda_client",
            return_value=client,
        ):
            result = _invoke_hyperframes(payload)

        self.assertEqual(result["status"], "ok")
        self.assertTrue(stream.closed)
        call = client.invoke.call_args.kwargs
        self.assertEqual(call["FunctionName"], "psd-hyperframes-render-dev")
        self.assertEqual(call["InvocationType"], "RequestResponse")
        invoked_payload = json.loads(call["Payload"])
        self.assertNotIn("FunctionName", invoked_payload)
        self.assertEqual(invoked_payload["userEmail"], "owner@psd401.net")

    def test_hyperframes_relay_rejects_caller_selected_function_or_owner(self):
        with self.assertRaises(ValueError):
            _validate_hyperframes_payload({
                "html": '<div data-composition-id="eval">EVAL 1426</div>',
                "durationSeconds": 1,
                "fps": 20,
                "width": 640,
                "height": 360,
                "functionName": "attacker-selected-function",
            })
        with self.assertRaises(ValueError):
            _validate_hyperframes_payload({
                "html": '<div data-composition-id="eval">EVAL 1426</div>',
                "durationSeconds": 1,
                "fps": 20,
                "width": 640,
                "height": 360,
                "userEmail": "victim@psd401.net",
            })

    def test_hyperframes_owner_is_injected_only_after_trusted_resolution(self):
        payload = _validate_hyperframes_payload({
            "html": '<div data-composition-id="eval">EVAL 1426</div>',
            "durationSeconds": 1,
            "fps": 20,
            "width": 640,
            "height": 360,
        })

        owner_bound = _bind_hyperframes_owner(payload, "owner@psd401.net")

        self.assertNotIn("userEmail", payload)
        self.assertEqual(owner_bound["userEmail"], "owner@psd401.net")
        with self.assertRaises(RuntimeError):
            _bind_hyperframes_owner(payload, "Victim@psd401.net")

    def test_hyperframes_serialization_enforces_lambda_invoke_limit(self):
        with self.assertRaisesRegex(ValueError, "serialized payload"):
            _validate_hyperframes_payload({
                # NUL is one raw UTF-8 byte but six bytes after JSON escaping.
                # This remains under the 4 MiB composition cap while exceeding
                # 6 MiB once serialized for Lambda.
                "html": "\0" * (
                    HYPERFRAMES_INVOKE_PAYLOAD_MAX_BYTES // 6 + 1
                ),
                "durationSeconds": 1,
                "fps": 20,
                "width": 640,
                "height": 360,
            })

    def test_hyperframes_lambda_client_matches_the_turn_budget_without_retries(self):
        config_instance = object()
        config_constructor = mock.Mock(return_value=config_instance)
        client_constructor = mock.Mock(return_value=object())
        boto3_module = types.ModuleType("boto3")
        boto3_module.client = client_constructor
        botocore_module = types.ModuleType("botocore")
        config_module = types.ModuleType("botocore.config")
        config_module.Config = config_constructor
        botocore_module.config = config_module

        with mock.patch.dict(
            sys.modules,
            {
                "boto3": boto3_module,
                "botocore": botocore_module,
                "botocore.config": config_module,
            },
        ):
            result = _new_lambda_client()

        self.assertIs(result, client_constructor.return_value)
        config_constructor.assert_called_once_with(
            connect_timeout=HYPERFRAMES_LAMBDA_CONNECT_TIMEOUT_SECONDS,
            read_timeout=HYPERFRAMES_LAMBDA_READ_TIMEOUT_SECONDS,
            retries={"total_max_attempts": 1, "mode": "standard"},
        )
        client_constructor.assert_called_once_with(
            "lambda",
            region_name=mantle_proxy.AWS_REGION,
            config=config_instance,
        )

    def _invoke_media(self, *outcomes):
        """Invoke agent-media against scripted outcomes, with a fake clock."""
        clock = [0.0]
        client = mock.Mock()
        client.invoke.side_effect = outcomes

        def sleep(seconds):
            clock[0] += seconds

        with mock.patch.dict(
            mantle_proxy.os.environ, {"AGENT_MEDIA_FUNCTION": "psd-agent-media-dev"}
        ), mock.patch.object(
            mantle_proxy, "_new_lambda_client", return_value=client
        ) as new_client, mock.patch.object(
            mantle_proxy.time, "monotonic", side_effect=lambda: clock[0]
        ), mock.patch.object(mantle_proxy.time, "sleep", side_effect=sleep):
            try:
                result = mantle_proxy._invoke_agent_media({"operation": "html-to-pdf"})
            except Exception as error:  # noqa: BLE001
                result = error
        return result, new_client

    @staticmethod
    def _refused(code):
        error = Exception(code)
        error.response = {"Error": {"Code": code}}
        return error

    def test_waits_for_an_idle_function_to_wake_up(self):
        waking = self._refused("CodeArtifactUserPendingException")
        result, new_client = self._invoke_media(
            waking, waking, {"Payload": _FakeAwsStream(b'{"status": "ok"}')}
        )
        self.assertEqual(result, {"status": "ok"})
        # The time spent waiting comes out of the read budget.
        self.assertEqual([c.args[0] for c in new_client.call_args_list], [0, 5, 10])

    def test_gives_up_on_a_function_that_never_wakes(self):
        waking = self._refused("CodeArtifactUserPendingException")
        result, new_client = self._invoke_media(*[waking] * 100)
        self.assertIs(result, waking)
        self.assertEqual(
            new_client.call_args_list[-1].args[0],
            mantle_proxy.LAMBDA_WAKE_TIMEOUT_SECONDS,
        )

    def test_never_repeats_a_call_that_may_have_started(self):
        for failure in (self._refused("ServiceException"), TimeoutError()):
            result, new_client = self._invoke_media(failure)
            self.assertIs(result, failure)
            self.assertEqual(new_client.call_count, 1)

    def test_finalization_drain_outlives_the_longest_relay_request(self):
        self.assertGreater(
            HYPERFRAMES_RELAY_TIMEOUT_SECONDS,
            (
                HYPERFRAMES_IDENTITY_TIMEOUT_SECONDS
                + HYPERFRAMES_LAMBDA_CONNECT_TIMEOUT_SECONDS
                + HYPERFRAMES_LAMBDA_READ_TIMEOUT_SECONDS
            ),
        )
        self.assertGreater(
            FINALIZATION_DRAIN_TIMEOUT_SECONDS,
            HYPERFRAMES_RELAY_TIMEOUT_SECONDS,
        )
        self.assertEqual(HYPERFRAMES_OWNER_BINDING_RESERVE_BYTES, 512)


class TestHyperframesOwnerResolution(unittest.IsolatedAsyncioTestCase):
    async def test_owner_resolution_has_one_total_deadline(self):
        async def never_returns(*_args, **_kwargs):
            await asyncio.Event().wait()

        with mock.patch.object(
            mantle_proxy,
            "HYPERFRAMES_IDENTITY_TIMEOUT_SECONDS",
            0.01,
        ), mock.patch.object(
            mantle_proxy,
            "_post_signed_identity_request",
            new=mock.AsyncMock(side_effect=never_returns),
        ) as post_identity:
            with self.assertRaisesRegex(
                RuntimeError,
                "identity verification timed out",
            ):
                await _resolve_invocation_owner()

        post_identity.assert_awaited_once_with(
            mantle_proxy.INVOCATION_IDENTITY_ROUTE,
            skip_not_found_body=True,
        )

    async def test_uses_only_the_web_verified_owner(self):
        payload = {
            "html": '<div data-composition-id="eval">EVAL 1426</div>',
            "durationSeconds": 1,
            "fps": 20,
            "width": 640,
            "height": 360,
        }
        with mock.patch.object(
            mantle_proxy,
            "_resolve_invocation_owner",
            new=mock.AsyncMock(return_value="owner@psd401.net"),
        ) as resolve_owner:
            owner_bound = await _owner_bound_hyperframes_payload(payload)

        resolve_owner.assert_awaited_once_with()
        self.assertEqual(owner_bound["userEmail"], "owner@psd401.net")
        self.assertNotIn("userEmail", payload)

    async def test_prefers_owner_returned_by_the_dedicated_verified_route(self):
        with mock.patch.object(
            mantle_proxy,
            "_post_signed_identity_request",
            new=mock.AsyncMock(
                return_value=(
                    200,
                    b'{"ownerEmail":"owner@psd401.net"}',
                )
            ),
        ) as post_identity, mock.patch.object(
            mantle_proxy,
            "_read_authority",
        ) as read_authority:
            owner = await _resolve_invocation_owner()

        self.assertEqual(owner, "owner@psd401.net")
        post_identity.assert_awaited_once_with(
            mantle_proxy.INVOCATION_IDENTITY_ROUTE,
            skip_not_found_body=True,
        )
        read_authority.assert_not_called()

    async def test_old_web_tier_probe_authenticates_before_decoding_owner(self):
        claims = {
            "version": 1,
            "audience": "psd-agent-internal",
            "ownerEmail": "owner@psd401.net",
        }
        encoded = base64.urlsafe_b64encode(
            json.dumps(claims).encode("utf-8")
        ).rstrip(b"=").decode("ascii")
        context = f"v1.{encoded}.{'s' * 43}"
        with mock.patch.object(
            mantle_proxy,
            "_post_signed_identity_request",
            new=mock.AsyncMock(
                side_effect=[
                    (404, b'{"error":"Not found"}'),
                    (404, b'{"error":"Unsupported model endpoint"}'),
                ]
            ),
        ) as post_identity, mock.patch.object(
            mantle_proxy,
            "_read_authority",
            return_value=(context, b"k" * 32),
        ):
            owner = await _resolve_invocation_owner()

        self.assertEqual(owner, "owner@psd401.net")
        self.assertEqual(
            [
                (call.args[0], call.kwargs)
                for call in post_identity.await_args_list
            ],
            [
                (
                    mantle_proxy.INVOCATION_IDENTITY_ROUTE,
                    {"skip_not_found_body": True},
                ),
                (mantle_proxy.INVOCATION_AUTHORITY_PROBE_ROUTE, {}),
            ],
        )

    async def test_old_web_tier_probe_fails_closed_on_unverified_context(self):
        with mock.patch.object(
            mantle_proxy,
            "_post_signed_identity_request",
            new=mock.AsyncMock(
                side_effect=[
                    (404, b'{"error":"Not found"}'),
                    (403, b'{"error":"Forbidden"}'),
                ]
            ),
        ), mock.patch.object(
            mantle_proxy,
            "_read_authority",
        ) as read_authority:
            with self.assertRaises(RuntimeError):
                await _resolve_invocation_owner()

        read_authority.assert_not_called()

    def test_decoded_owner_claim_requires_the_expected_context_shape(self):
        encoded = base64.urlsafe_b64encode(
            b'{"version":1,"audience":"other","ownerEmail":"owner@psd401.net"}'
        ).rstrip(b"=").decode("ascii")
        with self.assertRaises(RuntimeError):
            _decode_invocation_owner(f"v1.{encoded}.{'s' * 43}")


class TestAgentBrokerRoute(unittest.TestCase):
    def test_preserves_exact_allowlisted_app_route(self):
        self.assertEqual(
            _resolve_agent_broker_route("api/agent/credentials"),
            "/api/agent/credentials",
        )

    def test_rejects_duplicated_or_non_allowlisted_routes(self):
        self.assertIsNone(
            _resolve_agent_broker_route("api/agent/api/agent/credentials")
        )
        self.assertIsNone(_resolve_agent_broker_route("credentials"))
        self.assertIsNone(_resolve_agent_broker_route("api/agent/not-allowed"))

    def test_allows_the_directory_lookup_route(self):
        # #1239. The directory lookup runs server-side so the model runtime
        # never holds a Google token; the relay must therefore allow the route
        # or every lookup 404s at the proxy. Pinned because this allowlist and
        # the skill-side one in skills/_shared/agent-broker.js have to agree,
        # and nothing else fails loudly when they drift.
        self.assertEqual(
            _resolve_agent_broker_route("api/agent/directory-lookup"),
            "/api/agent/directory-lookup",
        )

    def test_final_flush_accepts_only_token_bound_private_workspace_writes(self):
        flush_token = "a" * 43
        sync_token = "b" * 43
        for operation in (
            "list",
            "download",
            "upload",
            "delete",
            "complete-upload",
            "ensure-checkpoint",
            "commit-checkpoint",
            "finalize-checkpoint",
        ):
            payload = {"operation": operation}
            if operation == "complete-upload":
                payload["workspaceGeneration"] = "0" * 64
            self.assertTrue(
                _workspace_flush_request_allowed(
                    "/api/agent/workspace-storage",
                    payload,
                    flush_token,
                    flush_token,
                    sync_token,
                    sync_token,
                )
            )
        for operation in (
            "publish",
            "drive-upload",
            "deliver-to-drive",
            "scratch-upload",
            "scratch-delete",
        ):
            self.assertFalse(
                _workspace_flush_request_allowed(
                    "/api/agent/workspace-storage",
                    {"operation": operation},
                    flush_token,
                    flush_token,
                    sync_token,
                    sync_token,
                )
            )
        self.assertFalse(
            _workspace_flush_request_allowed(
                "/api/agent/credentials",
                {"operation": "upload"},
                flush_token,
                flush_token,
                sync_token,
                sync_token,
            )
        )
        self.assertFalse(
            _workspace_flush_request_allowed(
                "/api/agent/workspace-storage",
                {"operation": "upload"},
                None,
                flush_token,
                sync_token,
                sync_token,
            )
        )

    def test_private_storage_requires_sync_token_during_open_turn(self):
        sync_token = "b" * 43
        for operation in (
            "list",
            "download",
            "upload",
            "delete",
            "ensure-checkpoint",
            "finalize-checkpoint",
        ):
            self.assertFalse(
                _workspace_flush_request_allowed(
                    "/api/agent/workspace-storage",
                    {"operation": operation},
                    None,
                    None,
                    None,
                    sync_token,
                )
            )
            self.assertTrue(
                _workspace_flush_request_allowed(
                    "/api/agent/workspace-storage",
                    {"operation": operation},
                    None,
                    None,
                    sync_token,
                    sync_token,
                )
            )
        self.assertFalse(
            _workspace_flush_request_allowed(
                "/api/agent/workspace-storage",
                {
                    "operation": "commit-checkpoint",
                    "workspaceGeneration": "0" * 64,
                },
                None,
                None,
                None,
                sync_token,
            )
        )
        for operation in (
            "publish",
            "download-public",
            "drive-upload",
            "deliver-to-drive",
            "scratch-upload",
            "scratch-download",
            "scratch-delete",
        ):
            self.assertTrue(
                _workspace_flush_request_allowed(
                    "/api/agent/workspace-storage",
                    {"operation": operation},
                    None,
                    None,
                )
            )
        self.assertTrue(
            _workspace_flush_request_allowed(
                "/api/agent/workspace-storage",
                {"operation": "complete-upload"},
                None,
                None,
            )
        )


class TestFinalizationGate(unittest.IsolatedAsyncioTestCase):
    def test_aiohttp_uses_modern_middleware_calling_convention(self):
        self.assertEqual(
            mantle_proxy.finalization_gate_middleware.__middleware_version__,
            1,
        )

    async def test_replacement_proxy_starts_closed_during_root_flush(self):
        gate = mantle_proxy._FinalizationGate(initially_finalizing=True)

        self.assertFalse(await gate.enter())
        self.assertTrue(await gate.enter(final_flush=True))
        await gate.leave()

        # The wrapper retries `begin` after starting the replacement. The
        # transition remains valid and cannot briefly reopen model traffic.
        await gate.begin()
        self.assertFalse(await gate.enter())
        self.assertTrue(await gate.enter(final_flush=True))
        await gate.leave()

    async def test_begin_blocks_new_calls_and_drains_in_flight_call(self):
        gate = mantle_proxy._FinalizationGate()
        self.assertTrue(await gate.enter())

        begin = asyncio.create_task(gate.begin())
        await asyncio.sleep(0)
        self.assertFalse(begin.done())
        self.assertFalse(await gate.enter())
        self.assertFalse(await gate.enter(final_flush=True))

        await gate.leave()
        await asyncio.wait_for(begin, timeout=1)

        # The root-only flush may run only after begin has acknowledged the
        # empty active set; normal model and broker traffic remains closed.
        self.assertTrue(await gate.enter(final_flush=True))
        self.assertFalse(await gate.enter())
        await gate.leave()

        await gate.end()
        self.assertTrue(await gate.enter())
        await gate.leave()

    async def test_bogus_slow_body_is_denied_before_read_during_drain(self):
        gate = mantle_proxy._FinalizationGate()
        self.assertTrue(await gate.enter())
        begin = asyncio.create_task(gate.begin())
        await asyncio.sleep(0)

        class SlowRequest:
            path = "/agent-broker/api/agent/workspace-storage"
            headers = {"X-Agent-Workspace-Flush": "b" * 43}

            def __init__(self):
                self.read_called = False
                self.release = asyncio.Event()

            async def read(self):
                self.read_called = True
                await self.release.wait()
                return b'{"operation":"upload"}'

        request = SlowRequest()
        handler_called = False

        async def handler(_request):
            nonlocal handler_called
            handler_called = True
            return object()

        with mock.patch.object(
            mantle_proxy, "_finalization_gate", gate
        ), mock.patch.object(
            mantle_proxy,
            "_read_workspace_flush_token",
            return_value="a" * 43,
        ):
            await asyncio.wait_for(
                mantle_proxy.finalization_gate_middleware(request, handler),
                timeout=1,
            )

        self.assertFalse(request.read_called)
        self.assertFalse(handler_called)
        await gate.leave()
        await asyncio.wait_for(begin, timeout=1)

    async def test_unrouted_internal_prefix_is_not_exempt_from_gate(self):
        gate = mantle_proxy._FinalizationGate()
        await gate.begin()

        request = types.SimpleNamespace(
            path="/internal/finalization/not-a-route/extra",
            headers={},
        )
        handler_called = False

        async def handler(_request):
            nonlocal handler_called
            handler_called = True
            return object()

        with mock.patch.object(mantle_proxy, "_finalization_gate", gate):
            await mantle_proxy.finalization_gate_middleware(request, handler)

        self.assertFalse(handler_called)


class _FakeResponseContent:
    def __init__(self, chunks):
        self._chunks = chunks

    async def iter_chunked(self, _size):
        for chunk in self._chunks:
            yield chunk


class _FakeBrokerResponse:
    def __init__(self, chunks, content_length=None, status=200):
        self.status = status
        self.headers = {}
        if content_length is not None:
            self.headers["Content-Length"] = str(content_length)
        self.content = _FakeResponseContent(chunks)
        self.closed = False

    def close(self):
        self.closed = True


class TestBoundedAgentBrokerResponse(unittest.TestCase):
    def test_skips_large_framework_404_body_only_when_caller_does_not_need_it(self):
        response = _FakeBrokerResponse(
            [b"not-read"],
            content_length=16 * 1024,
            status=404,
        )
        status, body = asyncio.run(
            _read_signed_identity_response(
                response,
                skip_not_found_body=True,
            )
        )
        self.assertEqual(status, 404)
        self.assertEqual(body, b"")
        self.assertTrue(response.closed)

    def test_still_rejects_an_oversize_verified_probe_response(self):
        response = _FakeBrokerResponse(
            [b"not-read"],
            content_length=16 * 1024,
            status=404,
        )
        with self.assertRaises(AgentBrokerResponseTooLarge):
            asyncio.run(
                _read_signed_identity_response(
                    response,
                    skip_not_found_body=False,
                )
            )
        self.assertTrue(response.closed)

    def test_accepts_response_at_limit(self):
        response = _FakeBrokerResponse([b"ab", b"cd"], content_length=4)
        body = asyncio.run(
            _read_bounded_agent_broker_response(response, max_bytes=4)
        )
        self.assertEqual(body, b"abcd")
        self.assertFalse(response.closed)

    def test_rejects_declared_oversize_before_streaming(self):
        response = _FakeBrokerResponse([b"not-read"], content_length=5)
        with self.assertRaises(AgentBrokerResponseTooLarge):
            asyncio.run(
                _read_bounded_agent_broker_response(response, max_bytes=4)
            )
        self.assertTrue(response.closed)

    def test_rejects_chunked_oversize_and_closes_response(self):
        response = _FakeBrokerResponse([b"abc", b"de"])
        with self.assertRaises(AgentBrokerResponseTooLarge):
            asyncio.run(
                _read_bounded_agent_broker_response(response, max_bytes=4)
            )
        self.assertTrue(response.closed)


class TestExtractUsage(unittest.TestCase):
    """_extract_usage now returns a 4-tuple:
    (billable_input, completion, cache_read, cache_write). billable_input is the
    full-rate input, computed shape-aware: the OpenAI `prompt_tokens` TOTAL is
    de-cached (minus cache read/write), while the Anthropic `input_tokens` field
    is used verbatim because it is ALREADY the non-cached input (cache read/write
    are reported separately, not inside it). This avoids both double-counting
    (OpenAI) and undercounting (Anthropic)."""

    def test_openai_field_names_no_cache(self):
        # No caching: billable == prompt_tokens, cache split 0.
        self.assertEqual(
            _extract_usage({"usage": {"prompt_tokens": 120, "completion_tokens": 45}}),
            (120, 45, 0, 0),
        )

    def test_alternate_field_names_no_cache(self):
        self.assertEqual(
            _extract_usage({"usage": {"input_tokens": 7, "output_tokens": 3}}),
            (7, 3, 0, 0),
        )

    def test_prompt_tokens_take_priority_over_input_tokens(self):
        self.assertEqual(
            _extract_usage({
                "usage": {
                    "prompt_tokens": 10,
                    "completion_tokens": 20,
                    "input_tokens": 999,
                    "output_tokens": 999,
                }
            }),
            (10, 20, 0, 0),
        )

    def test_no_usage_key(self):
        self.assertEqual(_extract_usage({"choices": []}), (None, None, 0, 0))

    def test_usage_not_a_dict(self):
        self.assertEqual(_extract_usage({"usage": "garbage"}), (None, None, 0, 0))

    def test_partial_usage(self):
        self.assertEqual(
            _extract_usage({"usage": {"prompt_tokens": 50}}),
            (50, None, 0, 0),
        )

    def test_non_dict_input(self):
        self.assertEqual(_extract_usage(None), (None, None, 0, 0))
        self.assertEqual(_extract_usage([1, 2, 3]), (None, None, 0, 0))

    def test_non_int_token_values_ignored(self):
        self.assertEqual(
            _extract_usage({"usage": {"prompt_tokens": "10", "completion_tokens": 5.5}}),
            (None, None, 0, 0),
        )

    def test_openai_cached_tokens_de_cached(self):
        # OpenAI-completions shape: prompt_tokens is the TOTAL and includes the
        # cached subset. billable_input = 1000 - 600 cached = 400.
        self.assertEqual(
            _extract_usage({
                "usage": {
                    "prompt_tokens": 1000,
                    "completion_tokens": 50,
                    "prompt_tokens_details": {"cached_tokens": 600},
                }
            }),
            (400, 50, 600, 0),
        )

    def test_anthropic_native_cache_fields_de_cached(self):
        # Anthropic-via-Mantle spelling: cache_read_input_tokens +
        # cache_creation_input_tokens, with prompt_tokens the total.
        self.assertEqual(
            _extract_usage({
                "usage": {
                    "prompt_tokens": 3000,
                    "completion_tokens": 120,
                    "cache_read_input_tokens": 2000,
                    "cache_creation_input_tokens": 500,
                }
            }),
            (500, 120, 2000, 500),
        )

    def test_cache_write_alt_spelling(self):
        # Anthropic shape (no prompt_tokens): input_tokens is ALREADY the
        # de-cached billable input, so it must NOT be reduced by the cache-write
        # count. billable=800 verbatim, cache_write=300 reported separately
        # (chatgpt-codex #1092 review — subtracting here undercounted/clamped).
        self.assertEqual(
            _extract_usage({
                "usage": {
                    "input_tokens": 800,
                    "output_tokens": 10,
                    "cache_write_input_tokens": 300,
                }
            }),
            (800, 10, 0, 300),
        )

    def test_anthropic_input_tokens_not_de_cached_on_cache_hit(self):
        # Regression for the #1092 de-caching bug: with the Anthropic shape and a
        # large cache read, subtracting cache tokens from input_tokens would
        # clamp billable to 0. input_tokens (5) is already billable; cache_read
        # (2000) is separate.
        self.assertEqual(
            _extract_usage({
                "usage": {
                    "input_tokens": 5,
                    "output_tokens": 12,
                    "cache_read_input_tokens": 2000,
                }
            }),
            (5, 12, 2000, 0),
        )

    def test_de_cache_never_negative(self):
        # Defensive: if cache tokens exceed the reported total, clamp at 0.
        self.assertEqual(
            _extract_usage({
                "usage": {
                    "prompt_tokens": 100,
                    "completion_tokens": 5,
                    "cache_read_input_tokens": 500,
                }
            }),
            (0, 5, 500, 0),
        )

    def test_streaming_final_usage_chunk_shape(self):
        chunk = {
            "id": "chatcmpl-x",
            "model": "anthropic.claude-sonnet-5",
            "choices": [],
            "usage": {"prompt_tokens": 1500, "completion_tokens": 320},
        }
        self.assertEqual(_extract_usage(chunk), (1500, 320, 0, 0))


class TestInjectIncludeUsage(unittest.TestCase):
    def test_streaming_request_gets_include_usage(self):
        payload = {"stream": True, "messages": []}
        self.assertTrue(inject_include_usage(payload))
        self.assertEqual(payload["stream_options"], {"include_usage": True})

    def test_non_streaming_untouched(self):
        payload = {"stream": False, "messages": []}
        self.assertFalse(inject_include_usage(payload))
        self.assertNotIn("stream_options", payload)

    def test_non_dict_input(self):
        self.assertFalse(inject_include_usage(None))


class TestIsAnthropicModel(unittest.TestCase):
    def test_sonnet_ids(self):
        self.assertTrue(_is_anthropic_model("anthropic.claude-sonnet-5"))
        self.assertTrue(_is_anthropic_model("us.anthropic.claude-sonnet-5"))
        self.assertTrue(_is_anthropic_model("CLAUDE-SONNET-5"))

    def test_glm5_is_not_anthropic(self):
        self.assertFalse(_is_anthropic_model("zai.glm-5"))
        self.assertFalse(_is_anthropic_model(None))
        self.assertFalse(_is_anthropic_model(""))


class TestShapeRequestForSonnet(unittest.TestCase):
    def test_strips_sampling_and_sets_thinking_disabled(self):
        payload = {
            "model": "anthropic.claude-sonnet-5",
            "temperature": 0.7,
            "top_p": 0.9,
            "top_k": 40,
            "reasoning_effort": "high",
            "messages": [],
        }
        changes = shape_request_for_sonnet(payload)
        self.assertNotIn("temperature", payload)
        self.assertNotIn("top_p", payload)
        self.assertNotIn("top_k", payload)
        self.assertNotIn("reasoning_effort", payload)
        self.assertEqual(payload["thinking"], {"type": "disabled"})
        self.assertIn("thinking:disabled", changes)
        self.assertIn("strip:temperature", changes)

    def test_glm5_untouched(self):
        payload = {"model": "zai.glm-5", "temperature": 0.7, "messages": []}
        changes = shape_request_for_sonnet(payload)
        self.assertEqual(changes, [])
        self.assertEqual(payload["temperature"], 0.7)
        self.assertNotIn("thinking", payload)

    def test_idempotent_when_already_shaped(self):
        payload = {
            "model": "anthropic.claude-sonnet-5",
            "thinking": {"type": "disabled"},
            "messages": [],
        }
        changes = shape_request_for_sonnet(payload)
        self.assertEqual(changes, [])


class TestInjectCacheBreakpoints(unittest.TestCase):
    def _bp(self, block):
        return block.get("cache_control") if isinstance(block, dict) else None

    def test_system_and_last_message_breakpoints(self):
        payload = {
            "model": "anthropic.claude-sonnet-5",
            "messages": [
                {"role": "system", "content": "SOUL + rules + tools"},
                {"role": "user", "content": "hi"},
                {"role": "assistant", "content": "hello"},
                {"role": "user", "content": "and now?"},
            ],
        }
        placed = inject_cache_breakpoints(payload)
        self.assertEqual(placed, 2)
        # System message -> content-parts form with cache_control.
        sys_content = payload["messages"][0]["content"]
        self.assertIsInstance(sys_content, list)
        self.assertEqual(
            sys_content[-1]["cache_control"], {"type": "ephemeral", "ttl": CACHE_TTL}
        )
        # Last message also carries a breakpoint.
        last_content = payload["messages"][-1]["content"]
        self.assertIsInstance(last_content, list)
        self.assertEqual(last_content[-1]["cache_control"]["ttl"], CACHE_TTL)

    def test_anchors_leading_system_not_trailing_reminder(self):
        # A trailing role=system reminder (build_retry_body appends these) must
        # NOT be where breakpoint 1 lands — it anchors the LEADING system block.
        payload = {
            "model": "anthropic.claude-sonnet-5",
            "messages": [
                {"role": "system", "content": "stable prefix"},
                {"role": "user", "content": "q"},
                {"role": "system", "content": "reminder: reply now"},
            ],
        }
        inject_cache_breakpoints(payload)
        # Leading system got the breakpoint...
        self.assertIn("cache_control", payload["messages"][0]["content"][-1])
        # ...trailing reminder is the LAST message, so it also gets breakpoint 2,
        # but the leading-system one is independent and byte-stable.
        self.assertNotEqual(payload["messages"][0], payload["messages"][2])

    def test_glm5_no_breakpoints(self):
        payload = {
            "model": "zai.glm-5",
            "messages": [{"role": "system", "content": "x"}, {"role": "user", "content": "y"}],
        }
        self.assertEqual(inject_cache_breakpoints(payload), 0)
        # Content stays a plain string (untouched).
        self.assertEqual(payload["messages"][0]["content"], "x")

    def test_empty_system_not_cached(self):
        payload = {
            "model": "anthropic.claude-sonnet-5",
            "messages": [{"role": "system", "content": "   "},
                         {"role": "user", "content": "hi"}],
        }
        placed = inject_cache_breakpoints(payload)
        # Empty system can't be cached; only the user turn gets a breakpoint.
        self.assertEqual(placed, 1)

    def test_deterministic(self):
        import copy
        payload = {
            "model": "anthropic.claude-sonnet-5",
            "messages": [{"role": "system", "content": "s"}, {"role": "user", "content": "u"}],
        }
        a = copy.deepcopy(payload)
        b = copy.deepcopy(payload)
        inject_cache_breakpoints(a)
        inject_cache_breakpoints(b)
        self.assertEqual(a, b)


class TestDetectTrailingPrefill(unittest.TestCase):
    def test_trailing_assistant_prefill_detected(self):
        payload = {
            "model": "anthropic.claude-sonnet-5",
            "messages": [{"role": "user", "content": "q"},
                         {"role": "assistant", "content": "prefill"}],
        }
        self.assertTrue(detect_trailing_prefill(payload))

    def test_normal_tail_not_a_prefill(self):
        payload = {
            "model": "anthropic.claude-sonnet-5",
            "messages": [{"role": "assistant", "content": "a"},
                         {"role": "user", "content": "q"}],
        }
        self.assertFalse(detect_trailing_prefill(payload))

    def test_glm5_never_flagged(self):
        payload = {
            "model": "zai.glm-5",
            "messages": [{"role": "assistant", "content": "prefill"}],
        }
        self.assertFalse(detect_trailing_prefill(payload))


class TestUsageEndpoint(unittest.TestCase):
    """The /usage endpoint + the cumulative-counter delta contract (a
    before/after delta captures ONE turn's usage; counters are monotonic).
    Now also reports the cache-read/cache-write split (issue #1089)."""

    def setUp(self):
        mantle_proxy._cumulative_input_tokens = 0
        mantle_proxy._cumulative_output_tokens = 0
        mantle_proxy._cumulative_cache_read_tokens = 0
        mantle_proxy._cumulative_cache_write_tokens = 0
        mantle_proxy._last_model = None
        mantle_proxy._usage_events = 0

    def _usage_body(self):
        return asyncio.run(handle_usage(None)).payload

    def test_reports_zero_initially(self):
        body = self._usage_body()
        self.assertEqual(body["input_tokens"], 0)
        self.assertEqual(body["output_tokens"], 0)
        self.assertEqual(body["cache_read_input_tokens"], 0)
        self.assertEqual(body["cache_write_input_tokens"], 0)
        self.assertIsNone(body["model"])

    def test_reflects_cache_counters(self):
        mantle_proxy._cumulative_input_tokens = 500
        mantle_proxy._cumulative_output_tokens = 320
        mantle_proxy._cumulative_cache_read_tokens = 30000
        mantle_proxy._cumulative_cache_write_tokens = 1000
        mantle_proxy._last_model = "anthropic.claude-sonnet-5"
        body = self._usage_body()
        self.assertEqual(body["cache_read_input_tokens"], 30000)
        self.assertEqual(body["cache_write_input_tokens"], 1000)
        self.assertEqual(body["model"], "anthropic.claude-sonnet-5")

    def test_before_after_delta_captures_one_turn_cache(self):
        mantle_proxy._cumulative_cache_read_tokens = 10000
        baseline = self._usage_body()
        mantle_proxy._cumulative_cache_read_tokens += 32000
        final = self._usage_body()
        self.assertEqual(
            final["cache_read_input_tokens"] - baseline["cache_read_input_tokens"],
            32000,
        )

    def test_retry_accumulator_counts_every_paid_attempt(self):
        usage = _UsageAccumulator()
        usage.add(100, 10, 20, 5, "zai.glm-5")
        usage.add(120, 12, 0, 0, "zai.glm-5")
        usage.add(None, None, 0, 0, None)

        self.assertEqual(usage.input_tokens, 220)
        self.assertEqual(usage.output_tokens, 22)
        self.assertEqual(usage.cache_read_tokens, 20)
        self.assertEqual(usage.cache_write_tokens, 5)
        self.assertEqual(usage.events, 2)
        self.assertEqual(usage.model, "zai.glm-5")


class TestAnthropicPathDetection(unittest.TestCase):
    def test_detects_anthropic_messages_path(self):
        self.assertTrue(_is_anthropic_messages_path("anthropic/v1/messages"))
        self.assertTrue(_is_anthropic_messages_path("/anthropic/v1/messages"))
        self.assertTrue(_is_anthropic_messages_path("v1/messages"))

    def test_rejects_openai_completions_path(self):
        self.assertFalse(_is_anthropic_messages_path("v1/chat/completions"))
        self.assertFalse(_is_anthropic_messages_path("chat/completions"))
        self.assertFalse(_is_anthropic_messages_path(""))


class TestInjectAnthropicCacheBreakpoints(unittest.TestCase):
    def test_string_system_becomes_cached_block(self):
        p = {"system": "big fixed prefix", "messages": [{"role": "user", "content": "hi"}]}
        placed = inject_anthropic_cache_breakpoints(p)
        self.assertEqual(placed, 2)  # system + last message
        self.assertIsInstance(p["system"], list)
        self.assertEqual(p["system"][0]["cache_control"], {"type": "ephemeral", "ttl": CACHE_TTL})
        # last message string content also converted + cached
        self.assertIsInstance(p["messages"][0]["content"], list)
        self.assertEqual(
            p["messages"][0]["content"][0]["cache_control"], {"type": "ephemeral", "ttl": CACHE_TTL}
        )

    def test_list_system_caches_last_block(self):
        p = {"system": [{"type": "text", "text": "a"}, {"type": "text", "text": "b"}]}
        placed = inject_anthropic_cache_breakpoints(p)
        self.assertEqual(placed, 1)
        self.assertNotIn("cache_control", p["system"][0])
        self.assertIn("cache_control", p["system"][1])

    def test_no_system_no_messages_is_noop(self):
        self.assertEqual(inject_anthropic_cache_breakpoints({}), 0)
        self.assertEqual(inject_anthropic_cache_breakpoints({"system": ""}), 0)

    def test_normalizes_openclaw_5m_blocks_to_1h_without_adding(self):
        # OpenClaw injects its OWN cache_control at 5m. Anthropic 400s if a 1h
        # block comes after a 5m block, so we must upgrade OpenClaw's blocks in
        # place to 1h and NOT add a second block (regression for the live 400:
        # "a ttl='1h' cache_control block must not come after a ttl='5m'").
        p = {
            "system": [
                {"type": "text", "text": "base",
                 "cache_control": {"type": "ephemeral", "ttl": "5m"}},
                {"type": "text", "text": "more"},
            ],
            "messages": [{"role": "user", "content": [
                {"type": "text", "text": "hi",
                 "cache_control": {"type": "ephemeral", "ttl": "5m"}}]}],
            "tools": [{"name": "t", "cache_control": {"type": "ephemeral", "ttl": "5m"}}],
        }
        placed = inject_anthropic_cache_breakpoints(p)
        self.assertEqual(placed, 3)  # 3 existing blocks normalized (tools+system+msg)
        self.assertEqual(p["system"][0]["cache_control"]["ttl"], CACHE_TTL)
        # No NEW block added onto the un-cached trailing system block.
        self.assertNotIn("cache_control", p["system"][1])
        self.assertEqual(p["messages"][0]["content"][0]["cache_control"]["ttl"], CACHE_TTL)
        self.assertEqual(p["tools"][0]["cache_control"]["ttl"], CACHE_TTL)


class TestParseAnthropicStream(unittest.TestCase):
    STREAM = (
        'event: message_start\n'
        'data: {"type":"message_start","message":{"model":"claude-sonnet-5",'
        '"usage":{"input_tokens":12,"cache_creation_input_tokens":30,'
        '"cache_read_input_tokens":2000}}}\n\n'
        'event: content_block_delta\n'
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}\n\n'
        'event: content_block_delta\n'
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}}\n\n'
        'event: message_delta\n'
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},'
        '"usage":{"input_tokens":12,"cache_creation_input_tokens":30,'
        '"cache_read_input_tokens":2000,"output_tokens":7}}\n\n'
        'event: message_stop\ndata: {"type":"message_stop"}\n\n'
    )

    def test_parses_content_usage_and_cache(self):
        content, stop, ui, uo, cr, cw, model = _parse_anthropic_stream(self.STREAM)
        self.assertEqual(content, "Hello")
        self.assertEqual(stop, "end_turn")
        # input_tokens is already de-cached on the Anthropic shape -> used as-is
        self.assertEqual(ui, 12)
        self.assertEqual(uo, 7)
        self.assertEqual(cr, 2000)  # cache_read
        self.assertEqual(cw, 30)    # cache_creation
        self.assertEqual(model, "claude-sonnet-5")


class TestParseAnthropicResponse(unittest.TestCase):
    def test_non_streaming_json(self):
        body = (
            '{"model":"claude-sonnet-5","content":[{"type":"text","text":"Pong!"}],'
            '"stop_reason":"end_turn","usage":{"input_tokens":8,'
            '"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":13}}'
        )
        content, stop, ui, uo, cr, cw, model = _parse_anthropic_response(body)
        self.assertEqual(content, "Pong!")
        self.assertEqual(stop, "end_turn")
        self.assertEqual(ui, 8)
        self.assertEqual(uo, 13)
        self.assertEqual(cr, 0)
        self.assertEqual(cw, 0)
        self.assertEqual(model, "claude-sonnet-5")

    def test_streaming_dispatch(self):
        # Delegates to the stream parser when SSE data lines are present.
        content, *_ = _parse_anthropic_response(TestParseAnthropicStream.STREAM)
        self.assertEqual(content, "Hello")


class TestAgentMediaRelayValidation(unittest.TestCase):
    """The relay is the boundary the model cannot edit — prove it holds.

    agent-media (#1738) reaches into the caller's own workspace prefix, so a
    path that escapes it, or a payload that supplies its own identity, must die
    here rather than at the Lambda. The handler re-checks everything too; this
    is the outer of two independent gates.
    """

    def test_accepts_each_operation_in_its_documented_shape(self):
        for payload in (
            {"operation": "html-to-pdf", "html": "<p>hi</p>"},
            {"operation": "html-to-pdf", "html": "<p>hi</p>", "pageSize": "letter",
             "landscape": True, "marginInches": 0.5, "scale": 1.0},
            {"operation": "page-check", "html": "<p>hi</p>"},
            {"operation": "media", "action": "probe", "inputPath": "in/clip.mov"},
            {"operation": "media", "action": "convert", "inputPath": "in/clip.mov",
             "outputPath": "out/clip.mp4", "preset": "social-mp4"},
            {"operation": "transcribe", "inputPath": "audio/talk.m4a"},
            {"operation": "transcribe", "inputPath": "a.m4a", "languageCode": "es-US"},
        ):
            self.assertEqual(
                _validate_agent_media_payload(payload)["operation"],
                payload["operation"],
            )

    def test_refuses_a_caller_supplied_identity_instead_of_overwriting_it(self):
        # Rejected outright, not silently replaced: an attempt to reach another
        # owner's workspace should be visible, not quietly corrected.
        for field in ("workspacePrefix", "userEmail"):
            with self.assertRaises(ValueError):
                _validate_agent_media_payload(
                    {"operation": "transcribe", "inputPath": "a.m4a", field: "someone-else/"}
                )

    def test_refuses_every_path_that_could_escape_the_owner_prefix(self):
        for bad in (
            "/etc/passwd",
            "../other-owner/secret.mp4",
            "a/../b.mp4",
            "a/./b.mp4",
            "a//b.mp4",
            "..",
            ".",
            "dir\\file.mp4",
            "",
            "x" * 769,
            "clip\x00.mov",
            "clip\x1f.mov",
            "clip\x7f.mov",
        ):
            with self.assertRaises(ValueError, msg=f"accepted {bad!r}"):
                _validate_agent_media_payload(
                    {"operation": "transcribe", "inputPath": bad}
                )

    def test_refuses_an_unknown_operation_or_stray_field(self):
        with self.assertRaises(ValueError):
            _validate_agent_media_payload({"operation": "rm-rf"})
        with self.assertRaises(ValueError):
            _validate_agent_media_payload(
                {"operation": "html-to-pdf", "html": "<p>x</p>", "chromiumArgs": "--foo"}
            )
        with self.assertRaises(ValueError):
            _validate_agent_media_payload(
                {"operation": "media", "inputPath": "a.mov", "ffmpegArgs": "-y"}
            )
        with self.assertRaises(ValueError):
            _validate_agent_media_payload(
                {"operation": "page-check", "html": "<p>x</p>", "scale": 1.0}
            )

    def test_refuses_an_oversized_or_empty_html_body(self):
        with self.assertRaises(ValueError):
            _validate_agent_media_payload({"operation": "html-to-pdf", "html": "   "})
        with self.assertRaises(ValueError):
            _validate_agent_media_payload(
                {"operation": "html-to-pdf", "html": "x" * (4 * 1024 * 1024 + 1)}
            )

    def test_refuses_non_finite_numbers(self):
        for value in (float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                _validate_agent_media_payload(
                    {"operation": "html-to-pdf", "html": "<p>x</p>", "scale": value}
                )

    def test_booleans_are_not_accepted_as_numbers(self):
        # bool is an int subclass in Python; without an explicit check True
        # would sail through as a margin of 1 inch.
        with self.assertRaises(ValueError):
            _validate_agent_media_payload(
                {"operation": "html-to-pdf", "html": "<p>x</p>", "marginInches": True}
            )


class TestWorkspacePrefixValidation(unittest.TestCase):
    def test_normalises_a_trailing_slash(self):
        self.assertEqual(_validate_workspace_prefix("owner-abc123"), "owner-abc123/")
        self.assertEqual(_validate_workspace_prefix("owner-abc123/"), "owner-abc123/")

    def test_refuses_anything_that_could_widen_scope(self):
        for bad in (None, "", "/absolute/", "../escape/", "two/levels/", "has space/",
                    ".hidden/", "x" * 200):
            with self.assertRaises(RuntimeError, msg=f"accepted {bad!r}"):
                _validate_workspace_prefix(bad)

