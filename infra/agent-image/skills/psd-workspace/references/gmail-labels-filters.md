# Gmail labels and filters

**Gmail labels.** Creating a label in the user's own mailbox is organizing, not
authoring, so it stays on the user slot (`gmail.modify` covers it):

```bash
gws gmail users labels create --scope user --user hagelk@psd401.net \
  --json '{"name":"Digested"}'
```

**Gmail filters.** Same reasoning as labels — a filter organizes the user's own
inbox — so it is on the user slot too. List, create and delete are all allowed:

```bash
gws gmail users settings filters list --scope user --user hagelk@psd401.net

# Skip the inbox and label instead. Get label IDs from `gmail users labels list`;
# INBOX and UNREAD are built-in ids you can remove directly.
gws gmail users settings filters create --scope user --user hagelk@psd401.net \
  --json '{"criteria":{"from":"eoc-alarms@psd401.net"},
           "action":{"addLabelIds":["Label_12"],"removeLabelIds":["INBOX"]}}'

gws gmail users settings filters delete --scope user --user hagelk@psd401.net \
  --params '{"id":"<filterId>"}'
```

Filters need `gmail.settings.basic`, which `gmail.modify` does NOT include, so
a user whose connection predates 2026-08-28 gets `scope-upgrade-required` on
the first filter call. That is the ordinary re-consent path — hand them the
link and retry after they authorize; it is not a failure to report.

Two things this does NOT cover, both by design: **forwarding addresses** and
**send-as aliases / delegates** live behind `gmail.settings.sharing`, which is
not granted. If a user asks you to stop mail being forwarded away, you can
remove the FILTER that forwards it, but you cannot remove a
Settings → Forwarding rule — say so and point them at Gmail settings.
