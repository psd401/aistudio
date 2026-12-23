# Agent harness on Claude Sonnet 5.6: dev trial checklist

The agent image moves from `us.anthropic.claude-sonnet-5-5` to
`us.anthropic.claude-sonnet-5-6`. This trial runs on **dev only**. It needs the
OpenClaw 2026.12.17 image: earlier hosts don't send the setting that keeps an
edited history from failing (see below).

## What changed

| Where | Change |
|-------|--------|
| `infra/agent-image/openclaw.json` | Provider model and `agents.defaults.model.primary` |
| `infra/agent-image/agentcore_wrapper.py` | `DEFAULT_AGENT_MODEL_ID` (telemetry fallback) |
| `infra/agent-image/openclaw_runtime_patch.mjs` | Gives 5.6 the 1-hour prompt cache |
| `infra/lib/agent-platform-stack.ts` | `BedrockChatModelInvoke` also grants 5.6; older Sonnets stay granted |
| `infra/database/schema/193-agent-sonnet-5-6-pricing.sql` | Pricing rows; without them every turn prices at $0 (#1083) |
| `infra/database/schema/196-agent-claude-bedrock-us-prices.sql` | Corrects those rows to the billed rates |
| `lib/agents/platform-model.ts` | Recorded and request ids, aliases |
| `infra/agent-image/skills/psd-summarize/run.js` | Default `SUMMARIZE_MODEL_ID` |
| `app/api/agent/model-proxy/[...path]/route.ts` | `ALLOWED_MODELS` admits 5.6 |
| `infra/agent-image/eval/candidates/` | Baseline is 5.6; `sonnet-5-5-native` is kept for side-by-side runs |

## What is different about 5.6

- **An edited history fails by default.** Thinking blocks are tied to the
  conversation that produced them, and Bedrock returns a 400 if earlier turns
  changed. Our agent prunes and compacts history, so it does change. OpenClaw
  2026.12.17 asks Bedrock to drop the affected thinking blocks instead.
- **Prompt cache.** The 2026.12.17 Bedrock plugin predates 5.6 and would use a
  5-minute cache without saying so. Our patch restores 1 hour, which
  [AWS supports for 5.6](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-sonnet-5-6.html).
  Remove the patch once the plugin lists the model.
- **Quota.** AWS counts each output token as 10 against the Bedrock quota. Check
  the account's Sonnet 5.6 tokens-per-minute quota before the trial.
- **Price.** Migration 193 copies the Sonnet 5.5 rates we already record ($3 in,
  $15 out per million tokens). Anthropic lists $2 and $10. Compare against the
  AWS bill; if we have been recording too much, fix both models together.

## Deploy order (dev)

1. Web app and database migration 193, before the first 5.6 turn.
2. `AIStudio-AgentPlatformStack-Dev` (IAM grant).
3. Build and push the agent image, then deploy it to dev by digest.

## Check on dev

Run the 10 prompts in
[agent-sonnet-5-5-dev-trial.md](./agent-sonnet-5-5-dev-trial.md#the-10-prompts).
Then check:

- **Errors:** no Bedrock `ValidationException` in the dev runtime logs, above all
  `block_binding`, `thinking` or `tool_choice`; no `AccessDenied` or throttling.
- **Cache:** `agent_messages.cache_read_input_tokens` is above 0 on a second turn
  sent 10 to 50 minutes after the first. That proves the 1-hour cache.
- **Cost:** `/admin/agents` shows non-zero spend for Sonnet 5.6. Migration 196 sets
  the price rows to what AWS bills for the `us.` profile. When Sonnet 5.6 and
  Opus 5.6 first appear in Cost Explorer, compare them with those rows.
- **New chats:** start two new chats a minute apart. The first model call of the
  second one should write far fewer cache tokens than the first one's. The image
  puts one cache point before the files the agent edits and one before the
  prompt's `## Runtime` section (`openclaw_shared_prompt_cache.mjs`), so a new
  chat reuses the tools, rules and skill list. It can still miss: chats that
  start in the same second can't read what the others are still writing, and each
  new image starts with an empty cache.
- **Long threads:** a thread long enough to be pruned still answers.

## Rollback

Redeploy the previous image digest. If it is also on OpenClaw 2026.12.17, nothing
else needs to change. Going back to OpenClaw 2026.7.2 is harder; see "Upgrading to
OpenClaw 2026.12" in [agent-platform-setup.md](./agent-platform-setup.md).
