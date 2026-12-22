"""Progress and Stop for a running turn (turn_control.py and its two users)."""

import asyncio
import json
import os
import sys
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(__file__))

import agentcore_wrapper  # noqa: E402
import harness_adapter  # noqa: E402
from harness_adapter import OpenClawAdapter  # noqa: E402
from test_reply_replay import (  # noqa: E402
    FakeGateway,
    _FakeTimeout,
    aborts,
    agent_event,
    says,
    uses_tool,
)
from turn_control import (  # noqa: E402
    ActiveTurns,
    StoppedConversations,
    TurnControl,
    progress_event,
    progress_label,
)
from turn_group import TurnGroup  # noqa: E402

ZERO_USAGE = {
    "model_calls": 0, "input": 0, "output": 0, "cache_read": 0, "cache_write": 0,
}


class RunningGateway(FakeGateway):
    """A run that keeps going until chat.abort, like a long tool call."""

    def __init__(self, agent_events, on_abort=None):
        super().__init__(agent_events)
        self._on_abort = on_abort if on_abort is not None else [aborts()]

    def send(self, raw):
        message = json.loads(raw)
        if message.get("method") == "chat.send":
            self.sent.append(message)
            self._reply(message["id"], {"status": "started"})
            for event in self._agent_events:
                self._outbox.append(json.dumps(event))
            return
        super().send(raw)
        if message.get("method") == "chat.abort":
            for event in self._on_abort:
                self._outbox.append(json.dumps(event))

    @property
    def methods(self):
        return [message.get("method") for message in self.sent]


def run_turn(gateway, control=None, **options):
    adapter = OpenClawAdapter()
    adapter._ready = True
    websocket = mock.Mock()
    websocket.create_connection.return_value = gateway
    websocket.WebSocketTimeoutException = _FakeTimeout
    with mock.patch.dict(sys.modules, {"websocket": websocket}), mock.patch.object(
        OpenClawAdapter, "_read_turn_usage", return_value=ZERO_USAGE
    ), mock.patch.object(harness_adapter, "record_failure") as failure, mock.patch.object(
        harness_adapter, "STOP_GRACE_S", 0.2
    ):
        result = adapter.process("do the thing", "session-1", control=control, **options)
    return result, failure, adapter


class ProgressEventTest(unittest.TestCase):
    def test_names_the_skill_and_never_the_arguments(self):
        event = progress_event(
            "exec",
            "node /opt/psd-skills/psd-workspace/run.js --to parent@example.com",
        )
        self.assertEqual(
            event, {"type": "progress", "tool": "exec", "skill": "psd-workspace"}
        )

    def test_structured_arguments_are_searched_too(self):
        event = progress_event("read", {"path": "/opt/psd-skills/chat-card/SKILL.md"})
        self.assertEqual(event["skill"], "chat-card")

    def test_a_name_that_could_carry_content_is_dropped(self):
        for name in (None, "", "read the file for Pat", "x" * 65, "a\nb"):
            self.assertIsNone(progress_event(name, None))

    def test_writing_a_request_file_is_not_a_step(self):
        self.assertIsNone(
            progress_event("write", "to /home/node/.openclaw/work/q.json (2 chars)")
        )
        self.assertIsNotNone(
            progress_event("write", "to /home/node/.openclaw/work/report.html (9 chars)")
        )
        # Text past the scan limit must not be cut off to make a match.
        self.assertIsNotNone(
            progress_event(
                "write",
                "to /home/node/.openclaw/work/q.json (2 chars)" + " " * 4000 + "more",
            )
        )

    def test_the_agents_title_is_sent_only_in_private(self):
        title = "Read tomorrow's calendar"
        self.assertEqual(progress_event("exec", title, private=True)["label"], title)
        self.assertNotIn("label", progress_event("exec", title))
        seen = []
        TurnControl(seen.append).tool_started("exec", title)
        TurnControl(seen.append, private=True).tool_started("exec", title)
        self.assertEqual([event.get("label") for event in seen], [None, title])

    def test_a_step_is_logged_without_its_words(self):
        with self.assertLogs("turn_control", level="INFO") as logs:
            TurnControl(lambda event: None, private=True).tool_started(
                "exec", "Read tomorrow's calendar"
            )
        self.assertIn("tool=exec skill=None labelled=True", logs.output[0])
        self.assertNotIn("calendar", logs.output[0])

    def test_a_command_or_file_name_is_never_a_label(self):
        # The untitled forms are what OpenClaw 2026.12.17 really reports.
        for name, meta in (
            ("exec", "run node script /opt/x/run.js, `node run.js --to a@example.com`"),
            ("exec", "show pat.md -> search \"5\", `cat pat.md | grep 5`"),
            ("exec", "show pat.md"),
            ("exec", "cd /tmp (in /home/pat)"),
            ("exec", "Rscript a.R --name Pat"),
            ("exec", "FOO=Pat"),
            ("exec", "Get-Item ./pat.md"),
            ("read", "from /home/node/.openclaw/pat.md"),
            ("write", "to /tmp/pat.md (6 chars)"),
            ("memory_search", "Pat"),
            ("exec", ""),
            ("exec", {"command": "ls"}),
            ("exec", None),
        ):
            self.assertIsNone(progress_label(name, meta), (name, meta))

    def test_labels_are_one_short_line(self):
        self.assertEqual(
            progress_label("web_search", 'for "MTSS and AI"'),
            'Searching the web for "MTSS and AI"',
        )
        self.assertEqual(progress_label("exec", "Read\n  the list"), "Read the list")
        self.assertEqual(len(progress_label("exec", "X" * 500)), 120)
        for title in ("Check the 12/22 calendar", "Read Pat's notes - today", "Élan"):
            self.assertEqual(progress_label("exec", title), title)

    def test_a_broken_listener_cannot_fail_the_turn(self):
        def explode(_event):
            raise RuntimeError("loop closed")

        TurnControl(explode).tool_started("exec", None)


class ActiveTurnsTest(unittest.TestCase):
    def test_only_the_named_running_turn_is_stopped(self):
        turns = ActiveTurns()
        first, second = TurnControl(), TurnControl()
        turns.register("one", first)
        turns.register("two", second)
        self.assertTrue(turns.stop("one"))
        self.assertTrue(first.stop_requested)
        self.assertFalse(second.stop_requested)
        turns.release("one")
        for unknown in ("one", "missing", None, 7):
            self.assertFalse(turns.stop(unknown))

    def test_a_stop_is_mentioned_once_and_memory_is_bounded(self):
        stopped = StoppedConversations(limit=2)
        for conversation in ("a", "b", "c"):
            stopped.add(conversation)
        self.assertFalse(stopped.pop("a"))
        self.assertTrue(stopped.pop("c"))
        self.assertFalse(stopped.pop("c"))


class StopTheRunTest(unittest.TestCase):
    def test_stop_aborts_the_run_and_is_not_a_failure(self):
        control = TurnControl(lambda _event: control.request_stop())
        gateway = RunningGateway([says("Let me look."), *uses_tool("exec")])
        result, failure, _ = run_turn(gateway, control)
        self.assertTrue(result.stopped)
        self.assertFalse(result.failed)
        failure.assert_not_called()
        self.assertEqual(gateway.methods.count("chat.abort"), 1)
        self.assertEqual(gateway.methods.count("chat.send"), 1)
        self.assertIn("Stopped.", result.text)
        self.assertIn("started or finished: Running a command.", result.text)
        self.assertNotIn("Let me look", result.text)

    def test_the_stop_reply_leaves_out_lookups_and_uses_titles_only_in_private(self):
        def tool(item_id, name, meta):
            return agent_event("item", {
                "itemId": item_id, "kind": "tool", "phase": "start",
                "name": name, "meta": meta, "status": "running",
            })

        for private, expected in (
            (True, "Read tomorrow's calendar; Running a command."),
            (False, "Running a command."),
        ):
            starts = []

            def on_progress(event):
                starts.append(event)
                if len(starts) == 3:
                    control.request_stop()

            control = TurnControl(on_progress, private=private)
            gateway = RunningGateway([
                tool("1", "exec", "Read tomorrow's calendar"),
                tool("2", "read", "from /tmp/pat.md"),
                tool("3", "exec", "show pat.md, `cat pat.md`"),
            ])
            result, _, _ = run_turn(gateway, control)
            self.assertIn(f"started or finished: {expected}", result.text)

    def test_text_already_written_is_kept(self):
        control = TurnControl()
        gateway = RunningGateway([says("Here is the first half")])
        original = gateway.recv

        def recv():
            if not gateway._outbox:
                control.request_stop()
            return original()

        gateway.recv = recv
        result, _, _ = run_turn(gateway, control)
        self.assertEqual(result.text, "Here is the first half\n\nStopped.")

    def test_a_gateway_that_never_confirms_does_not_hold_the_turn(self):
        control = TurnControl(lambda _event: control.request_stop())
        gateway = RunningGateway(uses_tool("exec"), on_abort=[agent_event("tick", {})])
        started = time.monotonic()
        result, failure, _ = run_turn(gateway, control)
        self.assertLess(time.monotonic() - started, 5)
        self.assertTrue(result.stopped)
        failure.assert_not_called()

    def test_an_abort_reported_as_an_error_is_still_a_stop(self):
        control = TurnControl(lambda _event: control.request_stop())
        error = {
            "type": "event", "event": "chat",
            "payload": {"state": "error", "errorMessage": "This operation was aborted"},
        }
        result, failure, _ = run_turn(
            RunningGateway(uses_tool("exec"), on_abort=[error]), control
        )
        self.assertTrue(result.stopped)
        failure.assert_not_called()

    def test_an_answer_that_finished_first_is_delivered(self):
        control = TurnControl(lambda _event: control.request_stop())
        result, _, _ = run_turn(
            FakeGateway([*uses_tool("exec"), says("All done.")]), control
        )
        self.assertEqual(result.text, "All done.")
        self.assertFalse(result.stopped)

    def test_a_stop_before_the_send_starts_nothing(self):
        control = TurnControl()
        control.request_stop()
        gateway = RunningGateway([])
        result, _, _ = run_turn(gateway, control)
        self.assertTrue(result.stopped)
        self.assertEqual(gateway.sent, [])

    def test_a_stop_does_not_leak_into_the_next_turn(self):
        control = TurnControl()
        control.request_stop()
        _, _, adapter = run_turn(RunningGateway([]), control)
        with mock.patch.object(
            adapter, "_process_once",
            side_effect=lambda *_a, **_k: harness_adapter.TurnResult(
                text=str(adapter._turn_control)
            ),
        ):
            self.assertEqual(adapter.process("next", "session-1").text, "None")


class ReplyFormatTest(unittest.TestCase):
    TABLE = "| a | b |\n| --- | --- |\n| 1 | 2 |"

    def test_a_table_is_kept_only_when_the_caller_can_post_it(self):
        gateway = lambda: FakeGateway([says(self.TABLE)])  # noqa: E731
        native, _, _ = run_turn(gateway(), markdown=True)
        self.assertEqual((native.text, native.markdown), (self.TABLE, True))
        plain, _, _ = run_turn(gateway())
        self.assertEqual((plain.text, plain.markdown), ("a | b\n1 | 2", False))

    def test_a_consent_link_falls_back_for_the_whole_reply(self):
        link = "<https://example.com/consent?t=a_b|Connect>"
        result, _, _ = run_turn(FakeGateway([says(f"# Sign in\n{link}")]), markdown=True)
        self.assertFalse(result.markdown)
        self.assertEqual(result.text, f"*Sign in*\n{link}")


class WrapperTest(unittest.TestCase):
    def test_stop_is_answered_while_the_turn_runs(self):
        async def scenario():
            control = TurnControl()
            running, release = asyncio.Event(), asyncio.Event()

            async def invocation(_payload, _context):
                running.set()
                await release.wait()
                yield {"result": "done"}

            wrapped = agentcore_wrapper._serialize_invocations(invocation)

            async def turn():
                return [event async for event in wrapped({"prompt": "hi"}, None)]

            with mock.patch.object(
                agentcore_wrapper, "_turn_group", TurnGroup()
            ), mock.patch.object(
                agentcore_wrapper, "_finalize_invocation_authority",
                mock.AsyncMock(return_value=True),
            ) as finalize:
                agentcore_wrapper._active_turns.register("turn-1", control)
                task = asyncio.ensure_future(turn())
                await running.wait()
                events = [
                    event async for event in wrapped(
                        {"control": "stop", "turn_id": "turn-1"}, None
                    )
                ]
                finalize.assert_not_awaited()
                release.set()
                await task
                agentcore_wrapper._active_turns.release("turn-1")
            return events, control

        events, control = asyncio.run(scenario())
        self.assertEqual(
            events, [{"result": "", "metadata": {"stop_accepted": True}}]
        )
        self.assertTrue(control.stop_requested)

    def test_progress_is_relayed_and_quiet_spells_get_a_heartbeat(self):
        async def scenario():
            turn = asyncio.get_running_loop().create_future()
            queue = asyncio.Queue()
            queue.put_nowait({"type": "progress", "tool": "exec"})
            seen = []
            async for event in agentcore_wrapper._relay_turn_events(
                turn, queue, time.time(), quiet_seconds=0.02
            ):
                seen.append(event["type"])
                if seen[-1] == "heartbeat":
                    turn.set_result("reply")
            return seen

        self.assertEqual(asyncio.run(scenario()), ["progress", "heartbeat"])

    def test_a_stopped_turn_is_not_reported_as_broken_usage(self):
        self.assertFalse(
            agentcore_wrapper.usage_capture_looks_broken(
                {"stopped": True, "model_call_count": 1}
            )
        )


if __name__ == "__main__":
    unittest.main()
