"""Starting OpenClaw ahead of the next turn."""

import subprocess
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))

import agentcore_wrapper  # noqa: E402
import workspace_sync  # noqa: E402
from gateway_standby import GatewayStandby  # noqa: E402
from harness_adapter import OpenClawAdapter  # noqa: E402
from turn_group import TurnGroup  # noqa: E402


class Gateway:
    """A gateway whose start takes until `ready` is set, or it is stopped."""

    def __init__(self, fails=False):
        self.log = []
        self.fails = fails
        self.starting = threading.Event()
        self.ready = threading.Event()
        self.standby = GatewayStandby(self.start, self.stop, enabled=True)

    def start(self):
        self.log.append("start")
        self.starting.set()
        self.ready.wait(5)
        if self.fails:
            raise RuntimeError("not ready")

    def stop(self):
        self.log.append("stop")
        self.ready.set()


class GatewayStandbyTest(unittest.TestCase):
    def test_a_turn_waits_for_the_start_and_keeps_it(self):
        gateway = Gateway()
        gateway.standby.begin()
        gateway.standby.begin()
        self.assertTrue(gateway.standby.active)
        gateway.starting.wait(5)
        gateway.ready.set()
        gateway.standby.wait()
        self.assertEqual(gateway.log, ["start"])
        self.assertFalse(gateway.standby.active)

    def test_stop_ends_a_start_that_is_under_way(self):
        gateway = Gateway()
        gateway.standby.begin()
        gateway.starting.wait(5)
        gateway.standby.stop()
        self.assertEqual(gateway.log, ["start", "stop", "stop"])
        self.assertFalse(gateway.standby.active)

    def test_a_failed_start_is_cleared_for_the_turn(self):
        gateway = Gateway(fails=True)
        gateway.ready.set()
        gateway.standby.begin()
        gateway.standby.wait()
        self.assertEqual(gateway.log, ["start", "stop"])

    def test_off_by_default(self):
        gateway = Gateway()
        standby = GatewayStandby(gateway.start, gateway.stop, enabled=False)
        standby.begin()
        self.assertFalse(standby.active)
        self.assertEqual(gateway.log, [])

    def test_a_gateway_stopped_while_starting_ends_the_wait(self):
        adapter = OpenClawAdapter()
        process = mock.Mock()
        process.poll.return_value = None
        adapter._process = process

        def stopped(*_args, **_kwargs):
            adapter._process = None
            process.poll.return_value = -15
            raise ConnectionRefusedError

        with mock.patch("http.client.HTTPConnection", side_effect=stopped):
            with self.assertRaisesRegex(RuntimeError, "exited with status -15"):
                adapter._wait_for_ready(timeout=5)


class AfterASaveTest(unittest.IsolatedAsyncioTestCase):
    async def run_turn(self, saved, **state):
        order = []
        group = TurnGroup()

        async def finalize(_drain):
            order.append("save")
            return saved

        standby = mock.Mock()
        standby.begin.side_effect = lambda: order.append("begin")
        closed = group.closed

        async def record_closed():
            order.append("closed")
            await closed()

        group.closed = record_closed

        async def turn(_payload):
            yield {"result": "done"}

        values = {
            "_workspace_prefix_hydrated": True,
            "_workspace_local_clean": True,
            "_shutdown_started": False,
            **state,
        }
        with mock.patch.multiple(
            agentcore_wrapper,
            _turn_group=group,
            _standby=standby,
            _finalize_invocation_authority=finalize,
            **values,
        ):
            async for _ in agentcore_wrapper._serialize_invocations(turn)({}):
                pass
        return order

    async def test_the_next_start_begins_before_another_turn_can_enter(self):
        self.assertEqual(await self.run_turn(True), ["save", "begin", "closed"])

    async def test_nothing_starts_unless_the_work_was_saved(self):
        self.assertEqual(await self.run_turn(False), ["save", "closed"])
        for state in (
            {"_workspace_prefix_hydrated": False},
            {"_workspace_local_clean": False},
            {"_shutdown_started": True},
        ):
            with self.subTest(state=state):
                self.assertEqual(
                    await self.run_turn(True, **state), ["save", "closed"]
                )


class RefreshTest(unittest.TestCase):
    def refresh(self, held, committed):
        order = []

        def snapshot(generation):
            return workspace_sync._RemoteWorkspaceSnapshot(
                paths=(), sizes={}, e_tags={}, generation=generation
            )

        with mock.patch.dict(
            workspace_sync._remote_workspace_snapshots,
            {"owner": snapshot(held)},
            clear=True,
        ), mock.patch.multiple(
            workspace_sync,
            _committed_workspace_generations={},
            _atomic_checkpoint_finalization_capabilities={},
            _force_exact_workspace_restores=set(),
            _discard_retired_local_control_state=mock.Mock(),
            ensure_work_directory=mock.Mock(),
            _ensure_workspace_checkpoint=mock.Mock(
                return_value=workspace_sync._EnsuredWorkspaceCheckpoint(
                    generation=committed, snapshot=snapshot(committed)
                )
            ),
            pull_workspace=mock.Mock(
                side_effect=lambda *_: order.append("restore") or 0
            ),
        ):
            workspace_sync.refresh_workspace(
                "owner", lambda: order.append("stop")
            )
        return order

    def test_the_waiting_gateway_stops_only_for_a_changed_workspace(self):
        self.assertEqual(self.refresh("a" * 64, "a" * 64), [])
        self.assertEqual(self.refresh("a" * 64, "b" * 64), ["stop", "restore"])


class SlowStartTest(unittest.IsolatedAsyncioTestCase):
    """The first start after an OpenClaw upgrade can take minutes."""

    async def events(self, configure):
        with mock.patch.object(agentcore_wrapper.adapter, "configure", configure):
            return [
                event["type"]
                async for event in agentcore_wrapper._start_gateway_events(0.02)
            ]

    async def test_sends_heartbeats_until_it_is_ready(self):
        events = await self.events(lambda _config: time.sleep(0.2))
        self.assertGreater(len(events), 1)
        self.assertEqual(set(events), {"heartbeat"})

    async def test_a_quick_start_sends_nothing(self):
        self.assertEqual(await self.events(lambda _config: None), [])

    async def test_a_failed_start_still_reaches_the_turn(self):
        with self.assertRaisesRegex(RuntimeError, "not ready"):
            await self.events(mock.Mock(side_effect=RuntimeError("not ready")))

    async def upgrade_log(self, needed, failure=None):
        """What a start does, in order."""
        log = []

        def upgrade():
            log.append("upgrade")
            if failure:
                raise failure

        with mock.patch.multiple(
            agentcore_wrapper,
            chats_need_upgrade=lambda: needed,
            migrate_openclaw_workspace=upgrade,
        ):
            await self.events(lambda _config: log.append("start"))
        return log

    async def test_older_chats_are_upgraded_before_openclaw_opens_them(self):
        self.assertEqual(await self.upgrade_log(True), ["upgrade", "start"])

    async def test_current_chats_start_without_an_upgrade(self):
        self.assertEqual(await self.upgrade_log(False), ["start"])

    async def test_a_failed_upgrade_still_lets_openclaw_try(self):
        failure = subprocess.CalledProcessError(1, "openclaw")
        self.assertEqual(
            await self.upgrade_log(True, failure), ["upgrade", "start"]
        )

    async def test_an_upgrade_out_of_time_fails_the_start(self):
        with self.assertRaises(subprocess.TimeoutExpired):
            await self.upgrade_log(
                True, subprocess.TimeoutExpired("openclaw", 600)
            )

    def test_a_slow_start_comes_out_of_the_turn(self):
        after = agentcore_wrapper._deadline_after_start
        self.assertIsNone(after(None, 30))
        self.assertEqual(after(None, 500), 170)
        self.assertEqual(after(None, 605), 65)
        self.assertEqual(after(100, 500), 100)
        self.assertEqual(after(7200, 500), 7200)


if __name__ == "__main__":
    unittest.main()
