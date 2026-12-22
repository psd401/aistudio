---
name: psd-learning-simulation
summary: Build an interactive learning simulation (learners change something and see a model respond) as an accessible web page, written by Claude Opus 5.5 and published to Atrium.
description: Build an interactive learning simulation as a web page. REQUIRED whenever someone asks for a simulation, simulator, virtual lab, or interactive model for students or staff to explore. Never hand-write one.
allowed-tools: Bash(node:*)
---

# psd-learning-simulation

Builds one self-contained, accessible page where learners change something and see a
model respond. A stronger model (Claude Opus 5.5) writes the page, so **don't write
the simulation yourself**: your job is the brief, the check and the hand-off.

Not a simulation? A page that teaches a document is `psd-learning-page`. A report,
dashboard or editor is `psd-html-artifact`.

## Never send student information

The page may be shared with a whole class, and the model doesn't need to know who it
is for. Send only the description of the simulation. Leave out names, IDs, grades, accommodations, health,
discipline and anything else about a real student, family or employee, **even if the
person gave it to you**. Write "a student who reads below grade level", not who it is.
Don't paste emails, rosters or documents into the brief.

## 1. Write the brief

Cover these in plain sentences. Fill gaps with sensible choices and say what you
chose. Ask only if you can't tell the topic or who it is for.

- Topic, and the one idea learners should come away with
- Who it is for (grade and subject, or staff role)
- What learners can change, and what they should see happen
- The real formula, rule or data to use, if the person gave one
- Time available, and any standard it supports

## 2. Build

Say first that it takes several minutes. Then run:

    node /opt/psd-skills/psd-learning-simulation/run.js \
      --out /home/node/.openclaw/work/<short-name>.html <<'BRIEF'
    <the brief>
    BRIEF

Run it once and wait for it. If it moves to the background, wait with `process`.
Don't start a second run: each one is paid for.

To change a page this skill built, describe only the change:

    node /opt/psd-skills/psd-learning-simulation/run.js \
      --revise /home/node/.openclaw/work/<short-name>.html \
      --out /home/node/.openclaw/work/<short-name>.html <<'BRIEF'
    <what to change>
    BRIEF

Fix a typo or a single label with `edit` instead.

## 3. Publish

    node /opt/psd-skills/psd-html-artifact/deliver.js \
      --user <caller-email> --file /home/node/.openclaw/work/<short-name>.html

`<caller-email>` comes from the `[caller: Name <email>]` header. Put the returned
`url` bare on its own line in your reply. The page is private to that person. If they
want students or colleagues to open it, ask who, then follow `psd-atrium`
`set-visibility`.

Tell them to try it and check the content before using it with learners. You haven't
seen it run, so don't say that you tested it.

## Results

| Result | What to do |
|--------|------------|
| `status: ok` (exit 0) | Publish. |
| `a11y_violations` (exit 3) | The file was written. Fix each `blocking` item with `edit`, then publish. `deliver.js` checks again. |
| `incomplete` (exit 12) | Offer a smaller simulation. Don't retry the same brief. |
| `refused` (exit 12) | Say it couldn't be built and offer to rework the topic. |
| `model_error` (exit 12) | Say the simulation builder isn't available right now. Don't write one yourself instead. |
| `bad_args` (exit 1) | Fix the command. |
