# Sharing files your agent account owns

**Exception — explicit in-district shares of YOUR OWN files.** `drive permissions create` is permitted only on files the agent owns (`--scope agent`), only as `create` (never update/delete), and only in these explicit shapes:

- **Named person in the district:** `type: "user"`, `role: "reader"`, `"commenter"`, or `"writer"`, `emailAddress` ending `@psd401.net` — the caller or any district colleague. Writer is for explicitly named individuals only (e.g. each member of a team space, enumerated by name) — when a group needs to edit, grant each person, never the domain.
- **Whole district, read-only:** `type: "domain"`, `domain: "psd401.net"`, `role: "reader"` — use when a doc's link is going into a shared Chat space so every member can open it.

**Giving a file to the CALLER is unrestricted — including ownership.** The two
shapes above bound what the agent may hand to *third parties*; they do not stand
between it and its own owner. A share whose `emailAddress` is the caller is
permitted in any role, `owner` included, with `transferOwnership: true`.

Do that whenever a user asks to own, move, organize or delete something you
made. Files you create are owned by your agent account, and Drive only lets an
**owner** trash a file — so without the transfer the user cannot delete their own
document and has to open an IT ticket (issue #1636, reported 2026-08-12).
Offer the transfer when you hand over anything they will keep.

**Transfer LAST. Write the whole file before you hand it over.** Ownership
transfer is the final step of a handover, never a step in the middle of one. Once
the file belongs to the caller it is no longer yours to author, and further
writes — `docs documents batchUpdate`, `sheets spreadsheets values update`,
`slides presentations batchUpdate`, `forms forms batchUpdate` — can come back
403 from Drive. That is what happened on 2026-08-26: a Doc was created,
transferred, and only then populated, so all three batchUpdate attempts were
refused and the user got an empty document (failure 13767).

The order is always: create → populate → verify → transfer. If you have already
transferred and still need to write, do not retry the write — say the file is
now the caller's and ask them to make the edit, or create a fresh doc.

Never allowed: `type: "anyone"` or `"group"`, external addresses/domains,
domain-wide `writer`, `owner` transfer **to anyone other than the caller**, or
any permission change on user-owned files.

Examples:

```bash
# Hand an artifact back to the caller
gws drive permissions create --scope agent --user hagelk@psd401.net \
  --json '{"fileId":"<id>","type":"user","role":"reader","emailAddress":"hagelk@psd401.net"}'

# Give the caller OWNERSHIP, so they can organize and delete it themselves.
# transferOwnership is a QUERY parameter, so it goes in --params, not --json.
gws drive permissions create --scope agent --user hagelk@psd401.net \
  --params '{"fileId":"<id>","transferOwnership":true}' \
  --json '{"type":"user","role":"owner","emailAddress":"hagelk@psd401.net"}'

# Make a doc readable district-wide before posting its link in a Chat space
gws drive permissions create --scope agent --user hagelk@psd401.net \
  --json '{"fileId":"<id>","type":"domain","role":"reader","domain":"psd401.net"}'
```

**Granting a request someone already made.** When a user hits "request access" on an
agent-owned file, Drive records an access proposal. List them with
`drive accessproposals list` and grant one with `drive accessproposals resolve`
— the same reader/commenter/writer ceiling as a named share, never `owner`:

```bash
gws drive accessproposals resolve --scope agent --user hagelk@psd401.net \
  --params '{"fileId":"<id>","proposalId":"<id>"}' \
  --json '{"action":"accept","role":"writer"}'
```

The two IDs address the endpoint, so they ride `--params`; `action` and `role`
are the request body and ride `--json` — the same split as every other command
in this skill.

Use `"action":"deny"` to decline; a denial needs no role.
