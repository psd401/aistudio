"""Tests for iteration telemetry + boot verification (#1161).

Covers:
  - agentcore_wrapper._resolve_boot_model / verify_boot_and_emit_ok (BOOT_OK)
  - agentcore_wrapper.read_proxy_usage threads usage_events
  - harness_adapter.TurnResult.nudged
  - agent_failures.emit_agent_metric shape

Run:
    uv run --with pytest python3 -m pytest infra/agent-image/test_iteration_telemetry.py
"""

import json
import os
import sys
import tempfile
import unittest
from unittest import mock

# Stub the Docker-only deps so agentcore_wrapper imports on a laptop (mirrors
# test_agentcore_wrapper.py). Idempotent: only stub what isn't already loaded,
# and remove our stubs after import so the real modules resolve for other tests.
_STUB_MODULES = ("harness_adapter", "workspace_sync", "bedrock_agentcore")
_stubbed_by_us = [_m for _m in _STUB_MODULES if _m not in sys.modules]
for _m in _stubbed_by_us:
    sys.modules[_m] = mock.MagicMock()
sys.path.insert(0, os.path.dirname(__file__))

import agentcore_wrapper  # noqa: E402

for _m in _stubbed_by_us:
    del sys.modules[_m]


def _config(providers, primary, defaults_extra=None) -> dict:
    defaults = {"model": {"primary": primary}}
    if defaults_extra:
        defaults.update(defaults_extra)
    return {
        "models": {"providers": providers},
        "agents": {"defaults": defaults},
    }


_GOOD_PROVIDERS = {
    "amazon-bedrock-mantle": {
        "apiKey": "sk-hydrated-literal-token",
        "models": [{"id": "anthropic.claude-sonnet-5"}],
    }
}
_GOOD_PRIMARY = "amazon-bedrock-mantle/anthropic.claude-sonnet-5"


class ResolveBootModelTests(unittest.TestCase):
    def _run(self, config: dict):
        d = tempfile.mkdtemp()
        p = os.path.join(d, "openclaw.json")
        with open(p, "w", encoding="utf-8") as fh:
            json.dump(config, fh)
        with mock.patch.object(agentcore_wrapper, "OPENCLAW_CONFIG_PATH", p):
            return agentcore_wrapper._resolve_boot_model()

    def test_resolves_valid_config(self):
        ok, provider, model = self._run(_config(_GOOD_PROVIDERS, _GOOD_PRIMARY))
        self.assertTrue(ok)
        self.assertEqual(provider, "amazon-bedrock-mantle")
        self.assertEqual(model, "anthropic.claude-sonnet-5")

    def test_unregistered_provider_fails(self):
        ok, _, _ = self._run(_config({}, _GOOD_PRIMARY))
        self.assertFalse(ok)

    def test_undeclared_model_fails(self):
        providers = {"amazon-bedrock-mantle": {"apiKey": "sk-x", "models": [{"id": "other"}]}}
        ok, _, _ = self._run(_config(providers, _GOOD_PRIMARY))
        self.assertFalse(ok)

    def test_unhydrated_apikey_placeholder_fails(self):
        providers = {
            "amazon-bedrock-mantle": {
                "apiKey": "env:AWS_BEARER_TOKEN_BEDROCK",
                "models": [{"id": "anthropic.claude-sonnet-5"}],
            }
        }
        ok, _, _ = self._run(_config(providers, _GOOD_PRIMARY))
        self.assertFalse(ok)

    def test_native_provider_without_apikey_ok(self):
        providers = {"amazon-bedrock": {"models": [{"id": "anthropic.claude-sonnet-5"}]}}
        ok, provider, _ = self._run(
            _config(providers, "amazon-bedrock/anthropic.claude-sonnet-5"))
        self.assertTrue(ok)

    def test_malformed_primary_fails(self):
        ok, _, _ = self._run(_config(_GOOD_PROVIDERS, "no-slash-here"))
        self.assertFalse(ok)

    def test_missing_config_file_fails(self):
        with mock.patch.object(
            agentcore_wrapper, "OPENCLAW_CONFIG_PATH", "/nonexistent/openclaw.json"):
            ok, _, _ = agentcore_wrapper._resolve_boot_model()
        self.assertFalse(ok)


class VerifyBootAndEmitOkTests(unittest.TestCase):
    def _run(self, config: dict, runtime_files=None):
        d = tempfile.mkdtemp()
        cfg = os.path.join(d, "openclaw.json")
        with open(cfg, "w", encoding="utf-8") as fh:
            json.dump(config, fh)
        for name, text in (runtime_files or {}).items():
            with open(os.path.join(d, name), "w", encoding="utf-8") as fh:
                fh.write(text)
        with mock.patch.object(agentcore_wrapper, "OPENCLAW_CONFIG_PATH", cfg), \
             mock.patch.object(agentcore_wrapper, "OPENCLAW_WORKSPACE_DIR", d), \
             mock.patch.object(agentcore_wrapper, "emit_agent_metric") as emit:
            result = agentcore_wrapper.verify_boot_and_emit_ok()
        return result, emit

    def test_emits_boot_ok_on_success(self):
        result, emit = self._run(_config(_GOOD_PROVIDERS, _GOOD_PRIMARY))
        self.assertTrue(result)
        emit.assert_any_call("BootOk")

    def test_withholds_boot_ok_on_resolution_failure(self):
        result, emit = self._run(_config({}, _GOOD_PRIMARY))
        self.assertFalse(result)
        # BootOk must NOT be emitted when resolution fails (dead-boot signature).
        self.assertNotIn(mock.call("BootOk"), emit.call_args_list)

    def test_emits_truncation_metric_when_over_budget(self):
        cfg = _config(
            _GOOD_PROVIDERS, _GOOD_PRIMARY,
            defaults_extra={"bootstrapMaxChars": 3, "bootstrapTotalMaxChars": 100},
        )
        result, emit = self._run(cfg, runtime_files={"SOUL.md": "way too long"})
        self.assertTrue(result)  # resolution still succeeds
        emit.assert_any_call("BootTruncationWarn")


class ResolveModelCallCountTests(unittest.TestCase):
    def test_prefers_proxy_delta_when_positive(self):
        # Proxy in the serving path — its usage_events delta is authoritative.
        self.assertEqual(agentcore_wrapper.resolve_model_call_count(8, 3), 8)

    def test_falls_back_to_tool_rounds_when_proxy_zero(self):
        # Direct-Mantle path (#1159): proxy bypassed -> delta 0 -> harness count.
        self.assertEqual(agentcore_wrapper.resolve_model_call_count(0, 5), 6)

    def test_no_tools_no_proxy_is_one_call(self):
        # A simple Q&A turn: no tools, proxy bypassed -> exactly one model call.
        self.assertEqual(agentcore_wrapper.resolve_model_call_count(0, 0), 1)


class ProxyDeltaPrecedenceTests(unittest.TestCase):
    """Which usage source wins when the proxy is no longer serving chat.

    Regression cover for the bug that made EVERY invocation on dev and prod
    log tokens_in=0 tokens_out=0: after #1159/#1384 the proxy stayed healthy
    but stopped seeing model traffic, so its /usage delta was a truthful 0 —
    and "both reads succeeded" alone was enough to let that 0 overwrite the
    harness's real numbers.
    """

    def test_healthy_proxy_with_no_traffic_does_not_win(self):
        self.assertFalse(
            agentcore_wrapper.proxy_delta_is_authoritative(True, 0, 0)
        )

    def test_proxy_wins_when_it_measured_the_turn(self):
        self.assertTrue(
            agentcore_wrapper.proxy_delta_is_authoritative(True, 1200, 340)
        )

    def test_output_only_delta_still_counts_as_measured(self):
        self.assertTrue(
            agentcore_wrapper.proxy_delta_is_authoritative(True, 0, 12)
        )

    def test_degraded_reads_never_win_even_with_a_delta(self):
        # A failed baseline read makes `final - 0` a whole-microVM total.
        self.assertFalse(
            agentcore_wrapper.proxy_delta_is_authoritative(False, 5000, 900)
        )


class UsageCaptureCompletenessTests(unittest.TestCase):
    def test_proxy_capture_is_complete_when_proxy_measured_the_turn(self):
        self.assertTrue(
            agentcore_wrapper.usage_capture_is_complete(True, False)
        )

    def test_harness_capture_is_complete_when_transcript_settled(self):
        self.assertTrue(
            agentcore_wrapper.usage_capture_is_complete(False, True)
        )

    def test_failed_capture_is_never_inferred_from_fallback_tokens(self):
        self.assertFalse(
            agentcore_wrapper.usage_capture_is_complete(False, False)
        )


class ReadProxyUsageTests(unittest.TestCase):
    def test_usage_events_threaded_from_proxy(self):
        payload = json.dumps({
            "input_tokens": 10, "output_tokens": 5,
            "cache_read_input_tokens": 2, "cache_write_input_tokens": 1,
            "usage_events": 4, "model": "claude-sonnet-5",
        }).encode("utf-8")

        class _Resp:
            status = 200
            def read(self):
                return payload
            def __enter__(self):
                return self
            def __exit__(self, *a):
                return False

        with mock.patch("urllib.request.urlopen", return_value=_Resp()):
            usage = agentcore_wrapper.read_proxy_usage()
        self.assertTrue(usage["ok"])
        self.assertEqual(usage["usage_events"], 4)

    def test_usage_events_defaults_zero_on_read_failure(self):
        with mock.patch("urllib.request.urlopen", side_effect=OSError("boom")):
            usage = agentcore_wrapper.read_proxy_usage()
        self.assertFalse(usage["ok"])
        self.assertEqual(usage["usage_events"], 0)


class TurnResultNudgedTests(unittest.TestCase):
    def test_turnresult_has_nudged_default_false(self):
        # Import the REAL harness_adapter (stubs already removed above).
        from harness_adapter import TurnResult
        self.assertFalse(TurnResult(text="hi").nudged)
        self.assertTrue(TurnResult(text="hi", nudged=True).nudged)


class SilentScheduledTurnWiringTests(unittest.TestCase):
    """Deliberate silence (OpenClaw NO_REPLY) is honoured for scheduled runs
    only, and reaches agent-cron as metadata.silent.

    The wrapper's invoke path is an async generator with no unit seam, so the
    two contract lines are pinned on the source. Both failure modes are
    silent in prod: drop the first and every watcher with nothing new posts
    "I processed your message but had no response." again; drop the second
    and agent-cron never learns the run was meant to be quiet.
    """

    def setUp(self):
        import pathlib
        self.source = (
            pathlib.Path(agentcore_wrapper.__file__).read_text(encoding="utf-8")
        )

    def test_turnresult_silent_defaults_false(self):
        from harness_adapter import TurnResult
        self.assertFalse(TurnResult(text="hi").silent)
        self.assertTrue(TurnResult(text="", silent=True).silent)

    def test_only_scheduled_invocations_may_end_silently(self):
        self.assertIn(
            'allow_silent = payload.get("source") == "scheduled"', self.source,
        )
        self.assertIn('process_options: dict = {"allow_silent": allow_silent}', self.source)
        self.assertRegex(
            self.source,
            r"adapter\.process, framed, conversation_session_id, model_override,\s+"
            r"deadline_s, \*\*process_options,",
        )

    def test_silent_reaches_the_metadata(self):
        self.assertIn(
            '"silent": bool(getattr(result, "silent", False)),', self.source,
        )


class UsageCaptureLooksBrokenTests(unittest.TestCase):
    """The zero-usage detector behind the UsageCaptureZero alarm.

    The 2026-07-31 regression (transcripts moved JSONL -> SQLite, adapter kept
    reading the deleted path) recorded model_call_count=10 alongside
    tokens_in=0 on every turn for ten days with no error anywhere. This
    predicate is the signal that would have caught it on day one, so it has to
    fire on that exact shape and stay quiet on the honest zeros.
    """

    @staticmethod
    def _metadata(**overrides):
        base = {
            "failed": False,
            "model_call_count": 10,
            "input_tokens": 0,
            "output_tokens": 0,
            "cache_read_input_tokens": 0,
            "cache_write_input_tokens": 0,
        }
        base.update(overrides)
        return base

    def test_fires_on_the_exact_outage_shape(self):
        # Verbatim from a real dev agent_messages row during the outage.
        self.assertTrue(
            agentcore_wrapper.usage_capture_looks_broken(self._metadata())
        )

    def test_quiet_when_any_counter_is_populated(self):
        for field in (
            "input_tokens",
            "output_tokens",
            "cache_read_input_tokens",
            "cache_write_input_tokens",
        ):
            with self.subTest(field=field):
                self.assertFalse(
                    agentcore_wrapper.usage_capture_looks_broken(
                        self._metadata(**{field: 1})
                    )
                )

    def test_quiet_on_a_cache_only_turn(self):
        # The healthy steady state: ~2 billable input tokens against a 65k
        # cache read. Must never be mistaken for a broken capture.
        self.assertFalse(
            agentcore_wrapper.usage_capture_looks_broken(
                self._metadata(input_tokens=2, cache_read_input_tokens=65_301)
            )
        )

    def test_quiet_on_a_failed_turn(self):
        # A 0-token error turn is expected, and already has an agent_failures row.
        self.assertFalse(
            agentcore_wrapper.usage_capture_looks_broken(
                self._metadata(failed=True)
            )
        )

    def test_quiet_when_no_model_call_happened(self):
        # Nothing ran, so zero is honest rather than impossible.
        for calls in (0, None, "", "not-a-number"):
            with self.subTest(model_call_count=calls):
                self.assertFalse(
                    agentcore_wrapper.usage_capture_looks_broken(
                        self._metadata(model_call_count=calls)
                    )
                )

    def test_an_unparseable_counter_counts_as_broken(self):
        # A non-numeric counter is a capture problem in its own right; treating
        # it as zero would hide it.
        self.assertTrue(
            agentcore_wrapper.usage_capture_looks_broken(
                self._metadata(input_tokens="lots")
            )
        )

    def test_missing_counters_are_treated_as_zero(self):
        self.assertTrue(
            agentcore_wrapper.usage_capture_looks_broken(
                {"failed": False, "model_call_count": 3}
            )
        )


class EmitAgentMetricTests(unittest.TestCase):
    def test_put_metric_data_shape(self):
        from agent_failures import emit_agent_metric
        fake_client = mock.MagicMock()
        with mock.patch("agent_failures._get_cloudwatch_client", return_value=fake_client):
            emit_agent_metric("BootOk")
            emit_agent_metric("AgentFailuresHarness", dimensions={"Source": "harness"})
        # First call: no dimensions; second: one Source dimension.
        first = fake_client.put_metric_data.call_args_list[0].kwargs
        self.assertEqual(first["MetricData"][0]["MetricName"], "BootOk")
        self.assertNotIn("Dimensions", first["MetricData"][0])
        second = fake_client.put_metric_data.call_args_list[1].kwargs
        self.assertEqual(second["MetricData"][0]["Dimensions"],
                         [{"Name": "Source", "Value": "harness"}])

    def test_never_raises_without_client(self):
        from agent_failures import emit_agent_metric
        with mock.patch("agent_failures._get_cloudwatch_client", return_value=None):
            emit_agent_metric("BootOk")  # must not raise


if __name__ == "__main__":
    unittest.main()
