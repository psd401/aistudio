# Agent goals

A goal is an outcome a staff member hands to the Google Chat agent, such as "all
five principals have answered my budget email". The agent checks on it during the
working day and messages the owner only when something changes, it is stuck, or the
goal is done.

Goals are **off** until an administrator turns them on.

## Turn goals on or off

In AI Studio, go to **Admin > Settings** and set `AGENT_GOALS_ENABLED` to `true`.
Don't use an environment variable: the cron Lambda reads only the saved setting, so
goals could be created but would never be checked.
Any other value, or no value, stops every new check within seconds, for everyone,
and no new goals can be created (the web app can take up to five minutes to notice
the change). A check that is already running finishes. Goals that exist are kept
and continue when the setting is `true` again.

## How it works

A goal is a schedule record with a `goal` on it
(`lib/agent-schedules/goals.ts`), so it uses the same timer, locks, run history and
failure notices as schedules. There is no new table, timer or Lambda.

1. The owner agrees on an outcome and a "done when" in chat. The `psd-goals` skill
   saves them through `/api/agent/schedules`.
2. The timer fires at most once an hour, by default on the hour from 8 to 4,
   Monday to Friday. The cron Lambda (`infra/lambdas/agent-cron/goal-check.ts`)
   starts the agent only if the goal is due. Otherwise no model runs.
3. The agent reads what it needs, records the progress, the next step and the time
   of the next check, and then either messages the owner or stays silent.
4. When "done when" is true, the goal is marked as done and its timer is turned
   off.

## What a check can do

A check runs in its own signed invocation mode, `goal`, and the web app decides
what that mode may reach. A route that does not list the mode refuses it.

| Allowed | Refused |
|---|---|
| Read Gmail, Calendar, Drive, Docs, Sheets and Chat | Any Workspace write, including Chat messages, drafts and sharing |
| Read GitHub, Freshservice, PSD Data, Plaud and public records | Any write to them |
| Look up a colleague in the directory | Atrium, Canva, AI Studio assistants, workflows, email triage |
| Save the agent's own private workspace | Publishing or delivering files, images, deep research, video |
| Record progress on its own goal | Creating, changing or deleting any schedule or goal |
| Reply to the owner | |

"The agent's own private workspace" is the folder of working files and memory that the
container opens before every turn and saves after it. A check can therefore add, change
or delete those files, as any turn can. It can't change the owner's Google Drive. Only
the container's sync process holds the token for these storage operations; the local
proxy (`infra/agent-image/mantle_proxy.py`) refuses them from the agent. Saving needs
`delete` too, or a file removed during a check would come back.

The goal's id is part of the signed token, so a check cannot write to another goal.
A check that runs out of time is not handed to the background job runner, because
that runner signs a full owner turn.

The mode limits what the agent can do with the district's credentials. It does not
change the container's network rules, which are the same as for a scheduled run.

## Limits

| Limit | Value |
|---|---|
| Active goals per person | 5 |
| Length | 30 days, then the owner can renew it |
| Checks | At most one an hour, at least one a week |
| Failed checks in a row before the goal is paused | 3 |

The owner is told when a goal ends or is paused. Goals also count toward the
50-schedule limit. The agent is told never to put a student's name in a goal; this
is an instruction, not something the platform can check.

## Show, pause and stop

"Show me my goals" answers with a card that has Pause or Resume, and Stop. Goals do
not appear on the `/schedules` card.
