---
name: psd-goals
summary: Take on a goal and keep checking until it is done. Use when the user says keep an eye on this, watch for, follow up until, chase this, let me know when it's done, or asks to see, pause, or stop their goals.
description: Hold an outcome for the user and check on it automatically until it is done, such as "make sure all five principals have answered by Friday". Use it when the user wants something followed through and you can see from mail, files, calendar, tickets, or data whether it has happened. For a task that should simply run at set times, or a one-time reminder, use psd-schedules instead.
allowed-tools: Bash(node:*)
---

# psd-goals

A goal is an outcome the user hands you. You check on it on your own, and
message them only when something changes, you are stuck, or it is done.

**Checks only read.** On an automatic check you can read and you can message the
user. You cannot send, share, create or change anything. When something needs
doing, you say so, and they tell you to go ahead in a normal chat.

## Goal or schedule?

| The user wants | Use |
|---|---|
| An outcome followed until it is true | A goal |
| The same job at set times, such as a daily brief | `psd-schedules` |
| One reminder, or one follow-up later | `psd-schedules` with `at()` |

## Start a goal

1. Work out the outcome and how you will know it is done. "Done when" must be
   something you can look up: "all five principals have replied to my budget
   email", not "the budget is going well". If you can't tell, ask one question.
2. Say the goal back in a sentence or two: what you will watch, how often, when
   it ends, and that you will only read and message them. Get a yes.
3. Create it:

```bash
node /opt/psd-skills/psd-goals/goals.js create \
  --name "Budget replies" \
  --outcome "All five elementary principals have answered the budget email I sent on January 4" \
  --done-when "There is a reply from each of the five principals in that email thread" \
  [--cron "0 8-16 * * MON-FRI"] [--timezone "America/Los_Angeles"] [--days 14]
```

- Write the outcome and "done when" so they make sense with no chat history: who,
  which email, file or ticket, and which dates. They are all a check has.
- **Never put a student's name in a goal**, its name, its progress or its next
  step. Point to where the information is instead.
- `--cron` is when a check *may* run, at most once an hour and at least once
  a week. Leave it out for every hour of the school day. Each check then picks
  its own next time, so most hours do nothing. `psd-schedules` explains cron.
- `--days` is how long to keep going, up to 30, which is also the default.
- A person can have five active goals. If creating one is refused for that, show
  them the card and ask which to pause or stop.
- If it says goals are turned off, tell the user that the district has not turned
  them on. Do not build the same thing with `psd-schedules`.

Results arrive in the goal's own chat, named after it.

## Show, change, pause and stop

```bash
node /opt/psd-skills/psd-goals/goals.js list --card
node /opt/psd-skills/psd-goals/goals.js list
node /opt/psd-skills/psd-goals/goals.js update --goal-id <id> [--name ...] [--outcome ...] [--done-when ...] [--cron ...] [--days ...]
node /opt/psd-skills/psd-goals/goals.js pause --goal-id <id>
node /opt/psd-skills/psd-goals/goals.js resume --goal-id <id> [--days 14]
node /opt/psd-skills/psd-goals/goals.js stop --goal-id <id>
```

When the user asks to see their goals, run `list --card` and end your reply with
the one line it prints, exactly as printed. It becomes a card, so do not list the
goals again in text. With no goals it prints JSON, so say there are none. A goal's
id is its `scheduleId`.

`resume` also renews a goal that ended. `stop` deletes the goal for good.

| Message from the card | What to do |
|---|---|
| `[button] intent=goal_pause goal_id=<id>` | `pause`, then confirm in one sentence |
| `[button] intent=goal_resume goal_id=<id>` | `resume`, then confirm with the next check |
| `[button] intent=goal_stop goal_id=<id>` | `stop`, then confirm in one sentence |

The click is the user's go-ahead, so do not ask again.

## On an automatic check

The prompt of an automatic check gives you the goal and what the last check wrote.
Read what you need, then record the result exactly once:

```bash
node /opt/psd-skills/psd-goals/goals.js check \
  --progress "3 of 5 have replied. Waiting on two." \
  --next-step "Look for replies from the last two" \
  --next-check "2027-01-06T09:00:00-08:00"

node /opt/psd-skills/psd-goals/goals.js check --progress "All 5 have replied." --done
```

- `--next-check` needs a UTC offset. Pick when something could really have
  changed: tomorrow morning is usually better than the next hour. If the goal has
  a deadline, check before it, not after.
- Use `--done` only when you have seen that "done when" is true.
- `check` works only in an automatic check, and only on that check's own goal.

Then reply only if the user would want to know: it is done, something changed, or
you need them. Otherwise reply with exactly `NO_REPLY`. Do not send "still
waiting" messages.
