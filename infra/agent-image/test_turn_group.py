"""Several of one person's chats in one container (turn_group.py)."""

import asyncio
import base64
import inspect
import json
import os
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import agentcore_wrapper  # noqa: E402
# Imported from there because it stubs aiohttp, which CI does not install.
from test_mantle_proxy import mantle_proxy  # noqa: E402
from harness_adapter import OpenClawAdapter  # noqa: E402
from turn_control import TurnControl  # noqa: E402
from turn_group import TurnGroup, sharing_key  # noqa: E402


def context_for(**claims):
    body = json.dumps({
        "mode": "owner",
        "actorEmail": "person@example.test",
        "ownerEmail": "person@example.test",
        "workspacePrefix": "person",
        **claims,
    })
    encoded = base64.urlsafe_b64encode(body.encode()).decode().rstrip("=")
    return f"v1.{encoded}.{'s' * 43}"


def shared_payload(name="chat", claims=None, **extra):
    return {
        "prompt": name,
        "shared": True,
        "workspace_prefix": "person",
        "invocation_context": context_for(**(claims or {})),
        **extra,
    }


def key_of(payload):
    return sharing_key(payload, agentcore_wrapper._INVOCATION_CONTEXT_RE.fullmatch)


class SharingKeyTest(unittest.TestCase):
    def test_only_an_owners_own_chat_may_share(self):
        self.assertIsNotNone(key_of(shared_payload()))
        alone = {
            "not asked for": shared_payload(shared=False),
            "consultation": shared_payload(
                claims={"mode": "consultation", "actorEmail": "other@example.test"}
            ),
            "consultation header": shared_payload(
                invoked_by_email="other@example.test"
            ),
            "scheduled": shared_payload(claims={"mode": "scheduled"}),
            "someone else acting": shared_payload(
                claims={"actorEmail": "other@example.test"}
            ),
            "background job": shared_payload(deadline_s=7200),
            "another workspace": shared_payload(workspace_prefix="other"),
            "no workspace": shared_payload(
                claims={"workspacePrefix": ""}, workspace_prefix=""
            ),
            "bad token": shared_payload(invocation_context="v1.x.y"),
        }
        for name, payload in alone.items():
            with self.subTest(name):
                self.assertIsNone(key_of(payload))

    def test_two_people_never_get_the_same_key(self):
        other = shared_payload(
            claims={
                "actorEmail": "other@example.test",
                "ownerEmail": "other@example.test",
            }
        )
        self.assertNotEqual(key_of(shared_payload()), key_of(other))


class Chats:
    """Runs fake turns through the real wrapper."""

    def __init__(self, opens=True, save=True):
        self.log = []
        self.release = {}
        self.save_gate = asyncio.Event()
        self.save_gate.set()
        self.save_result = save
        self.group = TurnGroup()
        self.opens = opens
        self.seats = {}

        async def entrypoint(payload, context, seat):
            name = payload["prompt"]
            self.seats[name] = seat
            self.log.append(f"{name}:{'leads' if seat.leads else 'joins'}")
            if seat.leads and self.opens:
                await self.group.open()
            try:
                yield {"type": "start"}
                await self.release[name].wait()
                self.log.append(f"{name}:replies")
                yield {"result": name}
            finally:
                self.log.append(f"{name}:ends")

        self.run_turn = agentcore_wrapper._serialize_invocations(entrypoint)

    async def finalize(self, _drain):
        self.log.append("save")
        await self.save_gate.wait()
        self.log.append("saved")
        return self.save_result

    def start(self, name, **extra):
        self.release[name] = asyncio.Event()

        async def collect():
            return [
                event
                async for event in self.run_turn(shared_payload(name, **extra), None)
            ]

        return asyncio.ensure_future(collect())


async def settle():
    for _ in range(20):
        await asyncio.sleep(0)


class SideBySideTest(unittest.IsolatedAsyncioTestCase):
    def chats(self, **options):
        chats = Chats(**options)
        for name, value in {
            "_turn_group": chats.group,
            "_finalize_invocation_authority": chats.finalize,
        }.items():
            patch = mock.patch.object(agentcore_wrapper, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        return chats

    async def test_a_quick_chat_answers_while_a_slow_one_runs(self):
        chats = self.chats()
        slow = chats.start("slow")
        await settle()
        quick = chats.start("quick")
        await settle()
        chats.release["quick"].set()

        self.assertEqual((await quick)[-1]["metadata"], {
            "workspace_save_pending": True,
            "workspace_finalization_confirmed": True,
        })
        self.assertNotIn("save", chats.log)
        self.assertFalse(slow.done())

        chats.release["slow"].set()
        # Only the turn that saved, with nobody left beside it, gives the age:
        # the scheduler may stop the container on the strength of it.
        self.assertEqual((await slow)[-1]["metadata"], {
            "workspace_finalization_confirmed": True,
            "container_age_s": mock.ANY,
        })
        self.assertEqual(chats.log.count("save"), 1)
        self.assertTrue(chats.seats["slow"].overlapped)
        self.assertTrue(chats.seats["quick"].overlapped)

    async def test_the_first_chat_can_leave_before_the_others(self):
        chats = self.chats()
        first = chats.start("first")
        await settle()
        second = chats.start("second")
        await settle()
        chats.release["first"].set()
        await first
        self.assertNotIn("save", chats.log)
        third = chats.start("third")
        await settle()
        self.assertIn("third:joins", chats.log)
        chats.release["second"].set()
        await second
        chats.release["third"].set()
        await third
        self.assertEqual(chats.log.count("save"), 1)

    async def test_a_chat_that_arrives_during_the_save_starts_afresh(self):
        chats = self.chats()
        chats.save_gate.clear()
        first = chats.start("first")
        await settle()
        chats.release["first"].set()
        await settle()
        late = chats.start("late")
        await settle()
        self.assertNotIn("late:leads", chats.log)
        chats.save_gate.set()
        await first
        await settle()
        self.assertLess(chats.log.index("saved"), chats.log.index("late:leads"))
        chats.release["late"].set()
        await late

    async def test_a_chat_waits_until_the_workspace_is_ready(self):
        chats = self.chats(opens=False)
        first = chats.start("first")
        await settle()
        second = chats.start("second")
        await settle()
        self.assertEqual(chats.log, ["first:leads"])
        # The first one never got the workspace ready, so the next one tries.
        chats.release["first"].set()
        await first
        await settle()
        self.assertIn("second:leads", chats.log)
        chats.release["second"].set()
        await second

    async def test_a_turn_that_may_not_share_runs_alone(self):
        chats = self.chats()
        first = chats.start("first")
        await settle()
        job = chats.start("job", deadline_s=7200)
        await settle()
        self.assertNotIn("job:leads", chats.log)
        chats.release["first"].set()
        await first
        await settle()
        after = chats.start("after")
        await settle()
        self.assertIn("job:leads", chats.log)
        self.assertNotIn("after:joins", chats.log)
        chats.release["job"].set()
        await job
        chats.release["after"].set()
        await after
        self.assertEqual(chats.log.count("save"), 3)
        self.assertFalse(chats.seats["job"].overlapped)

    async def test_a_caller_that_goes_away_leaves_the_others_running(self):
        chats = self.chats()
        stays = chats.start("stays")
        await settle()
        leaves = chats.start("leaves")
        await settle()
        leaves.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await leaves
        self.assertIn("leaves:ends", chats.log)
        self.assertNotIn("save", chats.log)
        chats.release["stays"].set()
        await stays
        self.assertEqual(chats.log.count("save"), 1)

    async def test_the_last_chat_out_says_when_the_save_failed(self):
        chats = self.chats(save=False)
        first = chats.start("first")
        await settle()
        chats.release["first"].set()
        metadata = (await first)[-1]["metadata"]
        self.assertFalse(metadata["workspace_finalization_confirmed"])
        # The next chat is not locked out of the container by it.
        second = chats.start("second")
        await settle()
        self.assertIn("second:leads", chats.log)
        chats.release["second"].set()
        await second

    async def test_the_sdk_still_sees_only_its_own_parameters(self):
        chats = self.chats()
        self.assertEqual(
            list(inspect.signature(chats.run_turn).parameters),
            ["payload", "context"],
        )


class AbandonedTurnTest(unittest.IsolatedAsyncioTestCase):
    async def test_it_keeps_its_place_until_its_work_is_over(self):
        control = TurnControl()
        over = threading.Event()

        def work():
            while not control.stop_requested:
                over.wait(0.01)
            over.wait(0.05)
            over.set()

        task = asyncio.get_running_loop().run_in_executor(None, work)
        await agentcore_wrapper._stop_abandoned_turn(
            task, control, others_running=True
        )
        self.assertTrue(over.is_set())

    async def test_one_that_does_not_stop_cannot_hold_its_place_for_ever(self):
        stuck = asyncio.get_running_loop().create_future()
        with mock.patch.object(
            agentcore_wrapper, "ABANDONED_TURN_STOP_SECONDS", 0.01
        ):
            await agentcore_wrapper._stop_abandoned_turn(
                stuck, TurnControl(), others_running=True
            )
        self.assertFalse(stuck.done())

    async def test_a_turn_alone_is_left_to_the_save(self):
        control = TurnControl()
        running = asyncio.get_running_loop().create_future()
        await agentcore_wrapper._stop_abandoned_turn(
            running, control, others_running=False
        )
        self.assertTrue(control.stop_requested)


class SharedAuthorityTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = lambda name: os.path.join(directory.name, name)
        for module, names in (
            (agentcore_wrapper, {
                "_AUTHORITY_DIRECTORY": directory.name,
                "_INVOCATION_CONTEXT_PATH": self.path("context"),
                "_REQUEST_PROOF_KEY_PATH": self.path("key"),
                "_WORKSPACE_SYNC_TOKEN_PATH": self.path("sync"),
            }),
            (mantle_proxy, {
                "INVOCATION_CONTEXT_PATH": self.path("context"),
                "REQUEST_PROOF_KEY_PATH": self.path("key"),
                "AUTHORITY_LOCK_PATH": self.path("authority.lock"),
            }),
        ):
            patch = mock.patch.multiple(module, **names)
            patch.start()
            self.addCleanup(patch.stop)

    def install(self, letter, **options):
        return agentcore_wrapper._install_invocation_authority(
            f"v1.{letter * 40}.{letter * 43}", letter * 43, **options
        )

    def sync_token(self):
        with open(self.path("sync"), encoding="ascii") as handle:
            return handle.read()

    def test_a_joining_turn_renews_the_context_and_keeps_the_sync_token(self):
        self.assertTrue(self.install("A"))
        token = self.sync_token()
        self.assertTrue(self.install("B", joining=True))
        self.assertTrue(mantle_proxy._read_authority()[0].startswith("v1.BBB"))
        self.assertEqual(self.sync_token(), token)

    def test_a_bad_joining_turn_leaves_the_others_their_authority(self):
        self.install("A")
        self.assertFalse(
            agentcore_wrapper._install_invocation_authority(
                "bad", "bad", joining=True
            )
        )
        self.assertTrue(mantle_proxy._read_authority()[0].startswith("v1.AAA"))

    def test_the_relay_never_reads_a_mixed_pair(self):
        self.install("A")
        pairs = {}
        for letter in "AB":
            self.install(letter, joining=True)
            context, key = mantle_proxy._read_authority()
            pairs[context] = key
        done = threading.Event()

        def swap():
            while not done.is_set():
                self.install("A", joining=True)
                self.install("B", joining=True)

        writer = threading.Thread(target=swap)
        writer.start()
        try:
            for _ in range(2000):
                context, key = mantle_proxy._read_authority()
                self.assertEqual(pairs[context], key)
        finally:
            done.set()
            writer.join()


class PerTurnStateTest(unittest.TestCase):
    def test_two_chats_do_not_see_each_others_reply_settings(self):
        adapter = OpenClawAdapter()
        barrier = threading.Barrier(2, timeout=5)
        results = {}

        def fake_turn(message, *_args, **_kwargs):
            barrier.wait()
            text = adapter._format_reply(
                f"**{message}**\n<<<CHAT_FILE>>> work/{message}.pdf"
            )
            barrier.wait()
            return mock.Mock(text=text)

        def run(name, markdown):
            results[name] = adapter.process(name, name, markdown=markdown)

        with mock.patch.object(adapter, "_process_with_retry", fake_turn):
            threads = [
                threading.Thread(target=run, args=args)
                for args in (("one", True), ("two", False))
            ]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join()

        self.assertEqual(results["one"].chat_files, ["work/one.pdf"])
        self.assertEqual(results["two"].chat_files, ["work/two.pdf"])
        self.assertTrue(results["one"].markdown)
        self.assertFalse(results["two"].markdown)


if __name__ == "__main__":
    unittest.main()
