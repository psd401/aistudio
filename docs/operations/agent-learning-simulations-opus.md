# Learning simulations on Claude Opus 5.5

The agent's chat runs on Claude Sonnet 5.6. One skill,
`infra/agent-image/skills/psd-learning-simulation`, calls Claude Opus 5.5. When
someone asks for a learning simulation, the skill sends a written brief to
`us.anthropic.claude-opus-5-5`, checks the page it gets back for accessibility, and
the agent publishes it to Atrium as a private page.

Only the brief goes to Opus, plus the existing page when someone asks for a change.
The conversation doesn't.

## Why Opus 5.5 and not 5.6

The district's Bedrock account uses zero data retention, so AWS doesn't keep prompts
or outputs. Opus 5.5 works under that setting. Opus 5.6 needs the `aws_review`
retention mode, which lets AWS keep prompts and outputs for up to 30 days, unless AWS
approves zero data retention for that model. See
[AWS data retention](https://docs.aws.amazon.com/bedrock/latest/userguide/data-retention.html).

Check this before switching to a newer model. The failure is easy to misread: on
2026-12-22 a test call to Opus 5.6 in dev returned only `ValidationException: The
provided request is not valid`. The two models cost the same.

If a call fails, the skill returns `model_error` and the agent says the builder isn't
available. It never falls back to another model.

The skill tells the agent to leave student and staff details out of the brief. That
is an instruction, not a filter.

Only this skill asks for Opus 5.5, but the model proxy doesn't check which skill is
calling. Another skill in the image could request it too.

## Deploy order

1. Web app and database migration 195. The app's model proxy must allow Opus 5.5
   before the image asks for it.
2. The agent image.
3. The agent router, for the "Building a simulation" progress text. It can go at any
   time.

No IAM change is needed. The proxy's Bedrock credential already covers every
foundation model in the three US regions.

## Check on dev

- Before the image goes out, make one test call from an identity with AWS Marketplace
  permissions. The first call to a model accepts its terms for the account, and the
  web app's own Bedrock user can't do that:

  ```bash
  aws bedrock-runtime converse --region us-east-1 \
    --model-id us.anthropic.claude-opus-5-5 \
    --messages '[{"role":"user","content":[{"text":"Reply with OK."}]}]'
  ```

- Ask for a simulation in Chat. You should get a link to a private Atrium page.
- Open the page and use it with only the keyboard, then at phone width.
- `/admin/agents` shows spend above zero for Opus 5.5.
- Look at the `upstream_fetched` log line for the request. If `elapsed_ms` is close
  to 900,000, simulations are too large for the time limit in `mantle_proxy.py`.

## Known limits

- **Usage for that turn is partial.** When a skill calls a model through the proxy,
  the turn records the proxy's tokens and model, and not the chat model's. The same
  is true of `psd-summarize`. Opus spend is counted; the Sonnet spend of that one
  turn isn't.
- **Size.** A page has to fit in 32,768 output tokens, including thinking. The skill
  rejects a page that was cut off.

## Turn it off

Remove the skill's directory from the image, or remove `us.anthropic.claude-opus-5-5`
from `ALLOWED_MODEL_PRICES` in `app/api/agent/model-proxy/[...path]/route.ts`.
