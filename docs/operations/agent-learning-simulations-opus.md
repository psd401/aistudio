# Learning simulations on Claude Opus 5.6

The agent's chat runs on Claude Sonnet 5.6. One skill,
`infra/agent-image/skills/psd-learning-simulation`, calls Claude Opus 5.6. When
someone asks for a learning simulation, the skill sends a written brief to
`us.anthropic.claude-opus-5-6`, and the agent publishes the page to Atrium as a private
page.

The skill (`run.js`) works in steps:

1. Opus writes the page at medium effort, following `system-prompt.md`. High effort
   spent about three quarters of the output limit on thinking and cut the page off
   (dev, 2026-12-23). Meanwhile the Lambda in step 2 starts its browser. Pages can use
   three.js from cdnjs, the only library host that Atrium's sandbox allows.
2. The `psd-agent-media-<env>` Lambda opens the page under Atrium's policy, presses its
   main button, and returns four pictures and any browser errors (`page-check`).
3. Opus gets the pictures, any accessibility errors and its page, following `review-prompt.md`, and returns edits.
   The Lambda opens the edited page. The edits are dropped if they made it worse.
4. The accessibility audit runs.

If step 2 or 3 fails, the first page is kept, the result says
`reviewed: false`, and `review_note` says why. A
small change to an existing page skips step 3 unless the browser reports errors.

Only the brief goes to Opus, plus the page and its pictures. The conversation doesn't.

## Before it works: AWS data retention

Bedrock serves Opus 5.6 only to accounts whose data-retention mode is `aws_review`,
or that AWS has approved for zero data retention. With `aws_review`, AWS keeps prompts
and outputs for these models for up to 30 days and AWS staff may review them. See
[AWS data retention](https://docs.aws.amazon.com/bedrock/latest/userguide/data-retention.html).

This is an account setting and a privacy decision. Get the district's approval, then
have an AWS administrator run this in each account that needs it:

```bash
aws bedrock put-account-data-retention --mode aws_review --region us-east-1
```

Until then the skill returns `model_error` and the agent says the builder isn't
available. It never falls back to another model.

The skill tells the agent to leave student and staff details out of the brief. That
is an instruction, not a filter.

Only this skill asks for Opus 5.6, but the model proxy doesn't check which skill is
calling. Another skill in the image could request it too.

## Deploy order

1. Web app and database migration 194. The app's model proxy must allow Opus 5.6, 64,000
   output tokens and requests up to 1,000,000 bytes before the image asks for them.
2. The agent platform stack, for the media Lambda's `page-check`. Then run the check in
   `infra/agent-media/README.md`. Only a deployed Lambda can show that WebGL starts there.
3. The agent image.
4. The agent router, for the "Building a simulation" progress text. It can go at any
   time.

No IAM change is needed. The proxy's Bedrock credential already covers every
foundation model in the three US regions.

## Check on dev

- Ask for a simulation in Chat. You should get a link to a private Atrium page.
- The command's result has `opened_in_browser: true` and `reviewed: true`. If not, look
  for `page check failed` or `review failed` in the agent's logs, and in the media
  Lambda's logs.
- Open the page and use it with only the keyboard, then at phone width.
- `/admin/agents` shows spend above zero for Opus 5.6.
- Look at the `upstream_fetched` log line for the request. If `elapsed_ms` is close
  to 900,000, simulations are too large for the time limit in `mantle_proxy.py`.

## Known limits

- **Usage for that turn is partial.** When a skill calls a model through the proxy,
  the turn records the proxy's tokens and model, and not the chat model's. The same
  is true of `psd-summarize`. Opus spend is counted; the Sonnet spend of that one
  turn isn't.
- **Time.** The command has to finish inside the agent's turn, so `process` stays in
  `tools.deny` in `openclaw.json`. With it, OpenClaw hands back any command after two
  minutes and tells the agent to end its turn, which cancels the model call. A turn
  that passes about 9 minutes is stopped and starts again as a background job. The skill
  saves the first page beside its output file, so the second run goes straight to step 2,
  also when the turn stopped during the review.
  A call that was running when the turn stopped is paid for again and isn't recorded.
- **Cost.** Two Opus calls instead of one. Check the first few in `/admin/agents`.
- **Size.** A page has to fit in 64,000 output tokens, including thinking. If a
  page is cut off, one more call at low effort writes the rest. A page that is cut off
  twice is rejected.

## Turn it off

Remove the skill's directory from the image, or remove `us.anthropic.claude-opus-5-6`
from `ALLOWED_MODELS` in `app/api/agent/model-proxy/[...path]/route.ts`.
