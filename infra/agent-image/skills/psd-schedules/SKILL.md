---
name: psd-schedules
summary: Schedule agent work to run later — recurring cron or rate jobs, and one-shot at() reminders. Use when the user says remind me, wants a daily brief, morning brief, or weekly brief, needs a cron job, or when you promise to follow up later.
description: Schedule an agent task to run later using Amazon EventBridge Scheduler — either a recurring cron/rate, OR a ONE-SHOT follow-up at a specific time. Use this for morning briefs, weekly summaries, reminders, cron jobs, AND ALSO for any "I'll get back to you in N minutes" promise you make to the user. Do NOT use OpenClaw's built-in cron subsystem; it is disabled in this deployment.
allowed-tools: Bash(node:*)
---

# psd-schedules

Create and manage the caller's scheduled agent tasks. The trusted AI Studio
broker derives the owner and Google Chat destination from the signed invocation;
commands accept only schedule content and timing. At the scheduled time the
platform loads the authoritative schedule row, starts a fresh agent session,
and delivers the response to that row's owner.

To follow an outcome until it is done, rather than run a job at set times, use
`psd-goals`.

This skill supports three expression types — use the right one:

| Expression | When | Example |
|---|---|---|
| `cron(<5 or 6 fields>)` | Recurring on a calendar | `cron(0 9 * * MON-FRI)` — every weekday 9am |
| `rate(N unit)` | Recurring on an interval | `rate(1 hour)` — every hour |
| `at(YYYY-MM-DDTHH:MM:SS)` | **One-shot — fires once then deletes** | `at(2026-04-22T15:30:00)` — 3:30pm today |

**Use `at()` whenever you tell the user "I'll get back to you" or "give me a
few minutes" or "I need to do more research first".** That promise is only
real if you schedule the follow-up; otherwise the user has to ping you again
and you look broken. See the *One-shot follow-ups* section below.

**Identity.** Never pass a user, owner, Google identity, workspace prefix, or
Chat space. Those fields are rejected. The broker derives identity from the
router-signed invocation and trusted platform records.

## Commands

### `create_schedule` — create a new schedule

```bash
node /opt/psd-skills/psd-schedules/create.js \
  --name "<display name>" \
  --prompt "<what to prompt the agent at fire time>" \
  --cron "<5-field cron>" \
  --timezone "<IANA TZ, default America/Los_Angeles>" \
  [--confirm-new]
```

**Run `list` before every `create`.** Not as a courtesy — the broker refuses
creates that look like duplicates, and `list` is how you find the schedule you
should have been changing instead.

### `list_schedules` — list the caller's schedules

```bash
node /opt/psd-skills/psd-schedules/list.js
```

Each listed schedule includes its last-run time, status, and truncated error
detail when applicable. Schedules that have not fired yet report
`lastRunStatus: "never run"`. If run telemetry is temporarily unavailable,
the status is `"unknown"` instead of being reported as never run.

A schedule with 3 or more consecutive failed runs also reports
`failing: true` and a `failingReason` naming the streak. When the streak is
long enough to saturate the window the count is measured over, the reason says
"at least N" — report it that way rather than as an exact total. Treat that as
actionable, not informational: say so plainly in your reply, run
`runs.js --schedule-id <id>` for the reason, and fix or disable the schedule.

The platform usually sends the owner one Chat message of its own when a
schedule starts failing, so lead with what you FOUND rather than repeating a
generic "this is broken" warning. Do not assert that they were already told —
you cannot see whether that message went out, and for a schedule that was
already failing before this existed, or whose message failed to send, it may
not have.

`signInNeeded` names a service the schedule cannot sign in to. The platform has
already messaged the owner with a link.

- `paused: true`: it does not run, and each fire shows as `skipped`. It resumes
  by itself at its next scheduled time after the owner signs in. Send a fresh
  sign-in link from that service's own skill if they ask for one.
- `paused: false`: it keeps running without that service.

If the owner says to resume it anyway, run
`update.js --schedule-id <id> --enabled true`. It then runs without that
service.

Run statuses you will see in `lastRunStatus` and in `runs`:

| Status | Meaning |
|---|---|
| `success` | Ran and the answer reached the owner. |
| `error` | Ran and failed, or produced nothing usable. Read `errorMessage`. |
| `deferred` | Ran and produced an answer, but the Chat post failed and is queued for retry. **Not** "has not run yet" — the owner has nothing in hand, so count it as a failure. It becomes `success` or `error` when the retry finishes. |
| `skipped` | Never ran: the fire was coalesced away, or the schedule is waiting for a sign-in (`signInNeeded`). Not a failure. |
| `promoted` | Handed to the background job runner; its own row carries the outcome. |

### Showing the user their schedules: `list.js --card`

When the user asks to see their schedules, run:

```bash
node /opt/psd-skills/psd-schedules/list.js --card
```

It prints one line, such as `<<<CHAT_CARD>>> 0f8f...`. End your reply with that
line exactly as printed. It is replaced by a card that shows each schedule with
its next run, its last run and buttons. One-time schedules that already ran are
left out, and the card says how many. Do not list the schedules again in text.
Add at most one sentence, for something the card can't say. With no schedules
it prints the usual JSON, so say there are none. Use plain `list.js` when you
need the ids or prompts yourself, and in a scheduled run.

A click on the card arrives as your next message:

| Message | What to do |
|---|---|
| `[button] intent=schedule_pause schedule_id=<id>` | `update.js --schedule-id <id> --enabled false`, then confirm in one sentence |
| `[button] intent=schedule_resume schedule_id=<id>` | `update.js --schedule-id <id> --enabled true`, then confirm with the next run |
| `[button] intent=schedule_run_now schedule_id=<id>` | Find the schedule with `list.js`, do what its prompt says now, and reply with the result. Do not create or change a schedule |
| `[button] intent=schedule_change schedule_id=<id>` | Say what it does now and ask what to change. Change nothing until they answer |

The click is the user's go-ahead for pause, resume and run now, so do not ask
again. If the prompt itself would send something to other people, show it and
ask first.

A schedule with a `goal` is a goal the user gave you. It is left out of the card.
Show and change those with `psd-goals`, not here.

### `update_schedule` — change fields on an existing schedule

```bash
node /opt/psd-skills/psd-schedules/update.js \
  --schedule-id <id> \
  [--name "<name>"] [--prompt "<prompt>"] [--cron "<cron>"] \
  [--timezone "<tz>"] [--enabled true|false] [--confirm-new]
```

### `delete_schedule` — remove a schedule permanently

```bash
node /opt/psd-skills/psd-schedules/delete.js \
  --schedule-id <id>
```

## The reply IS the delivery — never hunt for the owner's own DM

A scheduled run always delivers to the owner's Google Chat DM. The platform
does that itself, using the destination on the authoritative schedule row; the
model never chooses it and cannot change it. **Your final reply in the fired
turn is the message the owner receives.**

So: **never write DM-space discovery into a schedule prompt.** A prompt that
tells future-you to run `chat spaces.findDirectMessage`, then `chat spaces
list`, then `chat +send`, is instructing it to re-deliver something the reply
path already delivered — and to fail the whole run when that lookup does not
resolve. One "ParentSquare Daily Summary" failed six days straight on exactly
that, for a digest the reply path was sending the entire time.

Bad — do not write this into a prompt:

> Find my DM space with `chat spaces.findDirectMessage`; if that fails, run
> `chat spaces list` and match my name; if that fails, just reply.

Good:

> Produce the digest and reply with it. That reply is the delivery.

**`chat +send` to a SHARED space stays completely legitimate.** A schedule
whose job is to post into a team space, a project room, or any space other
than the owner's own DM should absolutely use it. The rule is narrow: do not
go looking for the owner's own DM, because you are already in it.

## Each schedule has its own chat

A schedule posts into a chat of its own, named after the schedule, in the
owner's direct messages with you. Every later run posts into that same chat, and
the owner can reply there to ask about the latest result. It is never the chat
where the schedule was set up. So when you confirm one, don't say results will
arrive "here" or "in this chat". Say:

> Results will show up in their own chat, called "Evening heads-up".

## What a scheduled run may do to schedules

A fired schedule runs in `scheduled` mode, and the broker splits read from
write:

| Command | In a scheduled run |
|---|---|
| `list.js`, `runs.js` | **Allowed** — audit your own cadence and history |
| `create.js`, `update.js`, `delete.js` | **Refused (403)** — owner-mode only |

So a "review my schedules" job can read everything it needs and report what
should change, but it cannot mutate anything on its own — an autonomous job
that could create or delete schedules is a privilege escalation, not a
convenience. Report the recommended change to the owner and let them ask for
it in a live turn.

## Cron translation cheat sheet

Cron is **5 fields**: `minute hour day-of-month month day-of-week`. The skill
expands to EventBridge Scheduler's 6-field format and handles the DoM/DoW
mutual-exclusion rule for you.

**Always NAME the days — `MON-FRI`, never `1-5`.** Numeric day-of-week is
rejected, because the two cron dialects disagree about it and nothing downstream
notices: ordinary cron counts `0=SUN` (so `1-5` is Mon-Fri), EventBridge counts
`1=SUN` (so `1-5` is Sun-Thu). A weekday brief written `30 6 * * 1-5` ran
Sunday through Thursday for a week — an unwanted Sunday edition, no Friday one,
and no error anywhere. Names mean the same thing in both dialects.

Two more shapes that are accepted and then behave wrongly, so do not hand-write
them:

- **Never prepend a seconds field.** `cron(0 45 6 * ? MON-FRI)` is Quartz shape;
  EventBridge has no seconds field, so every field shifts and the expression
  either errors or silently runs at the wrong time. Write the 5-field form and
  let the skill expand it.
- **Never wrap it yourself.** Pass `45 6 * * MON-FRI`, not `cron(...)`. The
  5-field path is the one that sets `?` correctly for you.

| Request | Cron |
|---|---|
| every weekday at 9am | `0 9 * * MON-FRI` |
| every Monday at 3pm | `0 15 * * MON` |
| every day at 6pm | `0 18 * * *` |
| every Tuesday and Thursday at noon | `0 12 * * TUE,THU` |
| 8am on the 1st and 15th of each month | `0 8 1,15 * *` |

Not expressible in standard cron (offer nearest equivalent and explain):

- "first Friday of the month" — offer "every Friday" or a narrower day-of-month window
- "every other week" — suggest two separate schedules
- Dates relative to events ("day before each board meeting") — out of scope

## One-shot follow-ups (`at(...)`)

Pass an `at()` expression through the `--cron` flag (flag name is historical;
the validator accepts cron/rate/at). The schedule fires once and is then
deleted automatically by EventBridge — no cleanup required.

**Format.** `at(YYYY-MM-DDTHH:MM:SS)` — local-time wall-clock in the timezone
you pass to `--timezone` (default `America/Los_Angeles`). Seconds required.

**Compute the fire time in Pacific.** The top of every user turn carries a
`[now: <Pacific time>]` header — use that as your anchor. Add the delay the
user asked for (or a reasonable delay for research), format as ISO 8601
without a timezone suffix, and pass it through.

**When to use one-shot scheduling.**

Any time you catch yourself about to say one of these, schedule instead:

- "Let me do a deeper dive and get back to you."
- "Give me a few minutes to research this."
- "I'll look into that and follow up."
- "Remind me about X in an hour."
- "Check on the deploy in 10 minutes."

**Required: never make the promise without actually scheduling it.** If you
say "I'll get back to you in 10 minutes" and don't create a schedule, that
message is a lie — the architecture has no way to send a follow-up on its
own. Either do the work in-turn, or schedule it. Nothing in between.

**Example.**

User: "Can you figure out the best way to integrate Google Workspace with
OpenClaw? Take your time."

You (correct):

```bash
node /opt/psd-skills/psd-schedules/create.js \
  --name "Google Workspace + OpenClaw research" \
  --prompt "You promised Kris at 8:05pm PT on 2026-04-22 that you'd research the best way to integrate Google Workspace with OpenClaw and come back with a recommendation. Do the web research now (clawhub.ai, OpenClaw docs, community plugins). Compare the gog CLI approach vs a custom plugin. Give a concrete recommendation with trade-offs and next steps. The user is Kris, CIO of PSD — match the communication style in USER.md." \
  --cron "at(2026-04-22T20:15:00)" \
  --timezone "America/Los_Angeles"
```

Then tell the user: "I've scheduled a deep-dive research pass for 8:15pm PT
(10 minutes). The recommendation will arrive in its own chat, called "Google
Workspace + OpenClaw research"."

**Prompt-writing rules for `at()` schedules.** The fired turn starts a brand-
new session with zero conversational history. The prompt is the *only*
context the future-you will have. So:

1. Include the **why** (what the user asked, what you promised).
2. Include the **when** (the original time/date) so future-you can tell the
   user "here's what I said I'd get back to you on at 8:05pm".
3. Include concrete **sources to investigate** if you already started.
4. Include the **deliverable** (recommendation? summary? draft?).
5. Reference **USER.md / IDENTITY.md** for voice so the reply matches your
   persona with this user.

## Workflow

**Creating.** Gather name, prompt, time-of-day, day(s), timezone (default
Pacific). Translate to cron. **Run `list` first** and check whether this job
already exists. State the full schedule back in plain language and confirm.
Run `create`. Then read back what was actually saved — see below.

**Modifying.** If you don't know the `scheduleId`, run `list` first. Then
`update` or `delete`. Confirm what changed — don't echo raw JSON. Read back
the saved schedule the same way you do on create.

### Read back what was SAVED, not what you sent

`create`, `update` and `list` each return, per schedule:

| Field | Meaning |
|---|---|
| `schedulerExpression` | the normalized expression EventBridge actually holds |
| `description` | plain-language reading of it, e.g. `At 6:30 AM, Monday through Friday` |
| `nextRuns` | the next 3 fire times, ISO 8601 in the schedule's timezone — always empty for a disabled schedule, which cannot fire |

A `rate(N unit)` schedule has no fixed clock time: EventBridge counts the
interval from when the schedule was last saved, so its `nextRuns` shift every
time it is updated. Use `cron` when the user asked for a particular time.

`nextRuns` is accurate to the minute, which is all EventBridge promises — it
invokes every schedule type with 60-second precision, so a 6:15 PM schedule
fires somewhere in the 6:15 PM minute. Tell the user the minute, not the
second.

**Confirm from `description` and `nextRuns` — never from the cron string you
typed.** Your own expression is what you *meant*; these fields are what the
platform will *do*. They are the only place the two can be seen to disagree.

> Saved "Evening heads-up" — At 6:15 PM, every day. Next runs: Oct 13 6:15 PM,
> Oct 14 6:15 PM, Oct 15 6:15 PM (Pacific).

If `description` or `nextRuns` is not what the user asked for, say so and fix
it before confirming. If `nextRuns` is empty, say the next fire time could not
be computed rather than inventing one — or, when `enabled` is false, say the
schedule is paused and will not fire until it is enabled. Schedules created
before this read-back existed were never re-checked — several have been firing on the wrong days or
in the wrong month for weeks, unnoticed, because nothing ever showed the owner
what was stored.

## Never create a second schedule for the same job

Creating is not how you change a schedule. `update` is.

- **The user is changing an existing job** — a different time, a tweaked
  prompt, a new name — then `list`, find it, and `update` it. Do not create.
- **You are replacing a job** with a differently-shaped one, then retire the
  old schedule **first** — `delete` it, or `update` it with `--enabled false`
  — and only then create the replacement. Retiring it first also keeps a
  replacement that happens to share the old cadence and opening prompt from
  being refused as a duplicate of the thing it replaces. An old schedule left
  enabled beside its replacement keeps firing; one assistant principal
  received both for weeks.
- **A `create` failed** — read the error and act on it. Never retry the same
  create under a new name.

The broker enforces this, and both refusals are HTTP 409 carrying the existing
schedule's id:

| `code` | Meaning | What to do |
|---|---|---|
| `name_conflict` | A schedule with that name already exists | `update` the schedule at `existingScheduleId`, or `delete` it first |
| `possible_duplicate` | An **enabled** schedule already runs the same cadence and the same opening prompt | `update` the schedule at `existingScheduleId`, or pass `--confirm-new` |

`update` gets the same `possible_duplicate` refusal when it would leave the
schedule an enabled copy of another one — re-enabling it, or changing the
cadence or prompt of an enabled one. A rename alone is never refused. If the
user is replacing the other schedule, retire that one first, then retry the
update.

A 409 that carries no `code` is neither of these — it is a data-integrity
refusal on an existing record, not a duplicate. Report its message to the user
and stop; renaming or `--confirm-new` will not clear it.

If `list` does not show the schedule the 409 names, do **not** force the
create through with `--confirm-new`. That combination means the broker and the
listing disagree — report the id from the error to the user and ask, rather
than adding a schedule nobody can see.

`--confirm-new` is for the rare case where a second copy is genuinely wanted
(same cadence, deliberately duplicated job). It is **not** the way past an
error — if you cannot explain to the user why they want two, you want
`update`. Four near-identical 15-minute form watchers landed in one counselor's
account in a single day because each failed create was retried under a new
name; one of them had a stale baseline and messaged "no new submissions" every
ten minutes.

**Rules.**

- Minimum 5-minute interval (enforced server-side to prevent cost abuse)
- No every-minute cron expressions
- If a command fails, show the error to the user. Do not retry silently and
  do not try to "fix" unrelated infrastructure (gateway pairing, device
  approval, etc.) — those are signs of a wrong tool choice, not a real
  problem to solve.

## Diagnosing a failed run

`list` reports each schedule's last status but never the reason. When a user
asks why a scheduled job failed, read the run history — it carries the error
message:

```bash
node /opt/psd-skills/psd-schedules/runs.js
node /opt/psd-skills/psd-schedules/runs.js --schedule-id <id> --limit 10
```

Newest first, up to 50, scoped to the caller's own schedules. Each run reports
`status`, `errorMessage`, `latencyMs` and `createdAt`.

Do NOT tell the user you have no access to the scheduled job's logs — you do.
Read the runs, quote the error, and say what you will change. Observed
2026-08-06: a nightly filing job failed, the user asked how to fix it, and the
agent replied that it had no way to see that job's run logs.

