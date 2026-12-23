---
name: psd-deep-research
summary: Produce full cited reports with Gemini Deep Research ($1–3, 5–20 minutes).
description: Research complex topics with Gemini Deep Research and return a full cited, multi-source report. Use for deep research, literature reviews, market scans, and evidence synthesis. For a cited answer in about three minutes, use the `deep_research` tool instead; read this skill to choose between them.
allowed-tools: Bash(node:*)
---

# psd-deep-research

## Quick or Full

There are two kinds of research. Pick one; don't run both for one question.

- **Quick: the `deep_research` tool.** For "look into", "check", "compare", or
  "find sources on", when a page of cited findings answers it. It takes three
  minutes at most and costs less than a dollar, so just run it.
- **Full: this skill.** When the user says "deep research" or asks for a report,
  a literature review or a market scan. If a request could be either, run quick
  and offer the full report afterward.

For a quick run, call the tool once with `action: "start"`, a new
`idempotencyKey`, and `request.question`. Add `asOf` for time-sensitive topics,
`sources.allowDomains` when the user names where to look, or `sources.documents`
to research text they gave you, which keeps it off the web. The call returns when
the research is done. Searches go to an outside service, so leave out student
names and other private details.

Give the findings in your own words with their source links, and say what it left
unresolved. If it comes back with no findings, say so and offer the full report.
Never fill the gap from memory.

The rest of this page is about the full report.

## Full Report

Run a paid Gemini Deep Research job through the fixed owner-bound broker. The
trusted web tier calls Google (Vertex AI, keyless); no Google credential
enters the agent process.

**Identity.** Every command requires `--user <caller-email>`. Copy the email
verbatim from the current user turn's `[caller: Name <email>]` header. Never
substitute a selected, remembered, or inferred identity.

## Before Starting

Tell the user that a standard run is district-funded, usually costs about
$1–3, and normally takes 5–20 minutes. Do not promise an exact completion
time. Agent access is the authorization gate; there is intentionally no
separate role/capability gate.

## Start and Wait

```bash
node /opt/psd-skills/psd-deep-research/research.js \
  --user <caller-email> \
  --prompt "<research question>"
```

The command starts a background interaction, checks it about every 20 seconds,
and waits up to 20 minutes by default. Override that cap when needed:

```bash
node /opt/psd-skills/psd-deep-research/research.js \
  --user <caller-email> \
  --prompt "<research question>" \
  --max-wait-min 25
```

A run is capped server-side at 25 minutes. Past that, the next status check
cancels it upstream and fails, so raising `--max-wait-min` above 25 only waits
on a run that is already being cancelled. Narrow the question instead.

Success prints:

```json
{
  "report": "# Research report...",
  "citations": [{ "url": "https://example.org/source", "title": "Source" }],
  "interactionId": "interaction-id",
  "durationMs": 540000
}
```

## Resume

The command prints `Deep Research started: interactionId …` (with the resume
command) as soon as the run starts, before it waits. If the turn is cut off
while the command waits, running the same `--prompt` command again (exactly the
same question) resumes that run: the start is refused with `user_concurrency`,
the refusal names the active `interactionId` because the question matches, and
the command follows that run instead of starting a second paid one. A
different question is never given another run's report.

If the command reaches its wait cap, preserve the printed `interactionId` and
resume in a later turn or scheduled run:

```bash
node /opt/psd-skills/psd-deep-research/research.js \
  --user <caller-email> \
  --check <interactionId>
```

`--check` performs one short status request. If the run is still active, use
the returned resume command later; do not start a duplicate paid run.

## Required Reply Format

Relay the full report to the user and preserve its citation URLs. Do not say
research succeeded unless the command returned a completed report. If the
report is too long for a useful chat response, offer to publish the complete
report with `psd-atrium` or `psd-html-artifact` instead of silently truncating
it.

## Errors

- **`user_concurrency`** — this caller already has an active run for a
  different question (or it is still starting). Tell the user one Deep
  Research run can be active at a time and offer to run this question after
  the other finishes. If you have that run's printed `interactionId`, `--check`
  it. Never retry `--prompt` in a loop: each retry after the 30-minute
  reservation expires starts another paid run.
- **`deployment_concurrency`** — all deployment run slots are occupied. Ask
  the user to retry after another run finishes.
- **`user_budget`** — the caller's rolling hourly reservation ceiling is
  exhausted. State that no report was created and retry after the window
  resets.
- **`deployment_budget`** — the deployment-wide rolling hourly ceiling is
  exhausted. State that no report was created and retry later.
- **`upstream_error`** — Google, model configuration, or the broker failed.
  Surface the message and interaction id when present. Do not automatically
  start a replacement paid run.

There is no capability-denial error for this skill. Do not invoke
`check-skill-access`.
