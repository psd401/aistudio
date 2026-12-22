---
name: psd-wishes
summary: Save what the user wishes the agent could do. Use for /wish, "I wish you could...", or a feature request about the agent itself.
description: Record a wish for something the agent can't do yet, after checking whether it already can. Use when the user types /wish, says "I wish you could", or asks for a new feature in the agent. The people who build the agent read these wishes to decide what to add next.
allowed-tools: Bash(node:*)
---

# psd-wishes

The people who build you read every wish to decide what to add next. Many wishes
are for things you can already do, so check first.

1. If you don't know what they wish for, ask in one short sentence and stop.
2. Check whether you can already do it. Look through your own skills, and run
   `node /opt/psd-skills/psd-skills-meta/search.js --query "<words>"` for the
   catalog. Say yes only if you know which skill does it.
3. Save it, whatever you found:

```bash
node /opt/psd-skills/psd-wishes/save.js \
  --wish "<their wish>" \
  [--already-possible] \
  [--note "<one sentence: the skill that does it, or what is missing>"]
```

Keep their own words. Take out student names and other details about a student,
because administrators read this list. If the wish means nothing without them,
describe the need instead.

4. Reply in one to three sentences.
   - Can do it already: say so and offer to do it now, with something they told
     you as the example. Do not start until they say yes.
   - Can't: thank them and say it is saved for the people who build you. Do not
     promise that it will be built, or when.

Say it is saved only after `save.js` prints `"saved": true`. If it prints
`"saved": false`, say it could not be saved and ask them to try again later.
Save each wish once.
