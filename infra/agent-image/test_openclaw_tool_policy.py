"""Tool-policy contracts that keep the agent from inventing user interruptions.

`ask_user` is a BLOCKING tool: it registers a question on the OpenClaw gateway
and waits for `question.resolve`. That contract cannot hold here, because this
runtime stops the gateway after every turn (harness_adapter "Stopping OpenClaw
gateway", ~3ms after the final event) and starts a fresh one for the next
invocation. The question dies with the gateway it was registered on.

Measured on prod between 2026-08-31 and 2026-09-05: nineteen `question.resolve`
attempts, nineteen `ok=False`, every one paired with
`errorCode=INVALID_REQUEST errorMessage=question '<id>' was not found`. Zero
successes in the whole retained log history.

The cost is not the failed resolve, it is the wreckage it leaves. The assistant
turn keeps its `ask_user` toolCall and never gets a toolResult, so on EVERY
later turn OpenClaw repairs the pairing with a synthetic `isError: true` result
reading "[openclaw] missing tool result in session history; inserted synthetic
error result for transcript repair." The model reads its own question coming
back as an error and concludes the user stopped it. Observed verbatim in dev
session 5a1baef7 on 2026-09-06: the thinking block "The user stopped their
request" (the user had said "It's in a private collection"), and four turns
later "Got it — pausing since you interrupted that run." The scar is permanent
for the life of the session, which is why it reads as the agent doing this
"all the time" rather than once.

Asking in prose loses nothing: the question text is delivered to Google Chat
either way, and Chat renders no option chips for `ask_user`.
"""

from __future__ import annotations

import json
import subprocess
import os
import unittest

SOURCE_DIR = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(SOURCE_DIR, "openclaw.json")
RULES_PATH = os.path.join(SOURCE_DIR, "skills", "psd-rules", "SKILL.md")

# The literal OpenClaw inserts for an orphaned tool call
# (DEFAULT_MISSING_TOOL_RESULT_TEXT in the shipped ai-transport-runtime-host
# bundle). psd-rules quotes it so the model can recognise the marker; if
# upstream ever reworks the wording the rule silently stops matching, so the
# two are pinned together here.
SYNTHETIC_REPAIR_MARKER = (
    "[openclaw] missing tool result in session history; "
    "inserted synthetic error result for transcript repair."
)


def _load_config() -> dict:
    with open(CONFIG_PATH, encoding="utf-8") as handle:
        return json.load(handle)


class AskUserIsDenied(unittest.TestCase):
    def test_ask_user_is_in_the_tool_deny_list(self):
        deny = _load_config()["tools"]["deny"]
        self.assertIn(
            "ask_user",
            deny,
            "ask_user must stay denied: the gateway is restarted between "
            "turns, so its question can never be resolved and the orphaned "
            "tool call poisons the session with a synthetic error result the "
            "model reports as the user interrupting it",
        )

    def test_the_existing_denials_survive(self):
        # A replacement rather than an append would silently hand the model
        # back cron/gateway/nodes/sessions/agents.
        deny = set(_load_config()["tools"]["deny"])
        self.assertLessEqual(
            {"cron", "nodes", "gateway", "sessions", "agents"},
            deny,
        )

    def test_long_commands_finish_inside_the_turn(self):
        # While `process` is available, exec hands back a running command after
        # at most two minutes and tells the model "Its exit wakes this
        # conversation ... end this turn now; do not poll it". Nothing can wake
        # it here: the gateway stops with the turn and takes the command with
        # it, which cancelled a paid learning simulation. With `process`
        # denied, exec waits for the command instead.
        tools = _load_config()["tools"]
        self.assertIn("process", tools["deny"])
        # Guards against someone shortening exec's own limit; unset, OpenClaw
        # uses 1800. The longest skill command is 25 minutes of
        # psd-deep-research, in a background job (an interactive turn stops
        # after about 9 minutes and the job resumes the same research run).
        self.assertGreaterEqual(
            tools.get("exec", {}).get("timeoutSeconds", 1800), 1800
        )

    def test_new_2026_12_tools_that_bypass_our_skills_are_denied(self):
        # OpenClaw 2026.12 turned these on by default. GitHub and secrets have
        # our own approval-gated skills, and skills_read/skills_search hide the
        # skill descriptions from the prompt when they are available.
        deny = set(_load_config()["tools"]["deny"])
        self.assertLessEqual(
            {
                "github_publish",
                "github_read",
                "github_search",
                "plugins",
                "secrets",
                "sessions_create",
                "skills_read",
                "skills_search",
            },
            deny,
        )

    def test_session_and_subagent_tools_are_denied_by_exact_name(self):
        # "sessions" and "agents" are tools of their own. They deny neither
        # sessions_spawn nor sessions_history, so the model kept both while
        # psd-rules Rule 15 said they were gone.
        deny = set(_load_config()["tools"]["deny"])
        self.assertLessEqual(
            {
                "agents_list",
                "agents_wait",
                "conversations_list",
                "conversations_send",
                "conversations_turn",
                "sessions_history",
                "sessions_list",
                "sessions_search",
                "sessions_send",
                "sessions_spawn",
                "sessions_yield",
                "subagents",
            },
            deny,
        )

    def test_one_chat_cannot_read_another(self):
        # OpenClaw 2026.12 defaults to "all". A shared space or a colleague's
        # consultation could then read the owner's direct messages.
        sessions = _load_config()["tools"].get("sessions", {})
        self.assertEqual(sessions.get("visibility"), "self")

    def test_quick_research_is_available(self):
        # `deep_research` finishes inside the call (three minutes at most), so it
        # doesn't need the gateway to outlive the turn.
        config = _load_config()
        self.assertNotIn("deep_research", config["tools"]["deny"])
        plugin = config["plugins"]["entries"].get("deep-research", {})
        self.assertIsNot(plugin.get("enabled"), False)

    def test_the_agent_cannot_write_its_own_skills_unapproved(self):
        # Self-learning is on by default since 2026.12 and saves without
        # approval. Mode "off" stops the background review; the deny removes
        # the tool the model would use during a turn.
        config = _load_config()
        self.assertIn("skill_workshop", config["tools"]["deny"])
        workshop = config["plugins"]["entries"]["skill-workshop"]["config"]
        self.assertEqual(workshop["autonomous"]["mode"], "off")

    def test_the_deny_name_matches_the_registered_tool_name(self):
        # The shipped gate is
        #   isToolAllowedByPolicyName("ask_user", { deny })
        # in shouldIncludeAskUserToolForOpenClawTools, and that matcher
        # compares NORMALIZED names. A near-miss spelling ("askUser",
        # "ask-user") denies nothing and fails open.
        deny = _load_config()["tools"]["deny"]
        self.assertNotIn("askUser", deny)
        self.assertNotIn("ask-user", deny)


class InstallPolicyTests(unittest.TestCase):
    def test_every_plugin_and_skill_install_is_blocked(self):
        # doctor --fix updates official plugins from npm on its own, and
        # update.checkOnStart does not stop it. OpenClaw reads this answer.
        policy = _load_config()["security"]["installPolicy"]
        self.assertTrue(policy["enabled"])
        self.assertNotIn("targets", policy)  # unset covers skills and plugins
        command = [policy["exec"]["command"], *policy["exec"]["args"]]
        answer = json.loads(subprocess.check_output(command, text=True))
        self.assertEqual(answer["protocolVersion"], 1)
        self.assertEqual(answer["decision"], "block")
        self.assertTrue(answer["reason"])


class RulesNameTheRepairMarker(unittest.TestCase):
    def test_psd_rules_quotes_the_synthetic_repair_text_verbatim(self):
        # Denying ask_user stops new orphans; it does not clean the ones
        # already sitting in long-lived sessions, and a turn killed at the
        # AgentCore deadline can still orphan a tool call. The rule is what
        # covers those, and it only works if it quotes the exact string.
        with open(RULES_PATH, encoding="utf-8") as handle:
            rules = handle.read()
        collapsed = " ".join(rules.split())
        self.assertIn(SYNTHETIC_REPAIR_MARKER, collapsed)


if __name__ == "__main__":
    unittest.main()
