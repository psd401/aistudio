---
name: psd-ideas
summary: Show the user three new, specific ways the agent can help with their own week. Use for /ideas, "what can you do for me?", or when they don't know what to ask.
description: Help someone discover what the agent can do by looking at their calendar and recent email and offering three concrete things to do right now, as clickable choices. Use for /ideas, "what can you do", "how can you help me", "show me new ways to use you", or when a user seems unsure what to ask for.
allowed-tools: Bash(node:*), Read
---

# psd-ideas

Most people don't know what to ask you for, and a list of features doesn't help.
Show them three things you could do for them this week, let them click one, and
do it.

## 1. Look at their week

Only read. Keep it to a few quick calls, about 30 seconds in all.

- `USER.md` and your memory, for their job and what they already use you for.
- `memory/ideas.md`, if it exists, for the ideas you already showed them.
- Their calendar for the next 7 days, and the senders and subjects of email from
  the last 3 days (psd-workspace).
- `node /opt/psd-skills/psd-schedules/list.js`, for what already runs for them.

If Google isn't connected or a call fails, go on with what you know about their
job. Do not send a connection link unless they pick an idea that needs it.

## 2. Choose three ideas

- Each one is a finished result they would be glad to have, tied to something
  real you just saw: "Draft the agenda for Thursday's principals meeting", never
  "I can help with meetings".
- Use three different skills. Make one of them something you could do for them
  every day or week on a schedule.
- Leave out what they already use, what is in `memory/ideas.md`, and anything
  you aren't sure you can do.
- Leave out student names, and don't quote private email.

## 3. Ask with a question card

Use chat-card:

```bash
node /opt/psd-skills/chat-card/run.js \
  --question "Which one should I do first?" \
  --paragraph "Three things I could do for you this week." \
  --option "<result, under 45 characters>::<one sentence on why it helps this week>" \
  --option "<...>::<...>" \
  --option "<...>::<...>"
```

Then add one line for each idea to `memory/ideas.md`, with the date, so that next
time they see new ones. End your turn with the card.

## 4. Do the one they pick

Start right away and give them the finished result. Ask before anything is sent,
shared, changed or scheduled. At the end, say in one sentence what they could
type next time to get the same thing.
