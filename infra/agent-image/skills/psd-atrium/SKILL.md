---
name: psd-atrium
summary: Read and write AI Studio Atrium content — PSD's collaborative document + live-artifact workspace with an intranet publishing flow. Find/read/create/edit/archive/delete documents and artifacts, embed images, add first-party artifact persistence with AtriumData, control who can view them (visibility level + grants, including sharing with a named person), and publish them. Artifacts fully support HTML/CSS/JavaScript (including <script>/<style>).
description: Use this to work with Atrium, PSD's collaborative content workspace in AI Studio (documents + interactive artifacts, with an internal "intranet" publishing flow). Find and read Atrium documents/artifacts, create new ones, edit them (append or replace), add live artifact persistence with window.AtriumData, archive them, hard-delete ones you own, read and change who can view them (read-grants / set-visibility, and find-people to resolve a colleague's email to the user id a per-person grant needs), and publish/unpublish them (a Live/Draft state — it does NOT change who can read them; the visibility level does). Interactive artifacts fully support real HTML, CSS, and JavaScript — including <script>, <style>, and inline style="…" — pass raw code; the skill base64-encodes it in transit so AI Studio cannot mangle it (do NOT work around with legacy attributes like bgcolor/width). That protects the write, NOT the render: `data:` URIs are still stripped when the page is served, so images must be uploaded with upload-asset or referenced by public https URL. Atrium is REAL and live — never say the district has no content workspace. Version-based: reads return the last saved version and edits create a new version; the real-time collaborative editor rail is not reachable from here.
allowed-tools: Bash(node:*)
---

# psd-atrium

**Atrium** is AI Studio's collaborative content workspace: staff author
**documents** (markdown) and interactive **artifacts** (HTML/JS or JSX) together,
organize them into collections, control who can view them, and **publish** them to
internal destinations (the "intranet" reader) — with a review gate before anything
goes public. This skill lets you (the agent) act on that content through AI
Studio's owner-bound internal broker.

Use it to answer "what's in Atrium about X?", to read a document/artifact, to draft
a new one, to revise one, or to publish one internally.

## What this skill can and cannot do

**Version-based (what you get here):** reads return the **last saved version**;
writes create a **new version**, using the same shared services as the MCP/REST
surfaces.

**NOT reachable here** (session-only, by design — do not claim you can do these):

- The **live collaborative editor rail** (real-time keystrokes on the purple agent
  rail, `comment`, and track-changes `suggest`). Those run only for a logged-in
  human in the in-app editor. Your writes land as new versions in the history, not
  as live-editor edits.
- A document open in the editor may be **ahead** of what `read` returns until
  someone snapshots a version.
- **A document's body TEXT** is not returned by `read` at all — it lives in the
  collaborative store. `read` gives a document's metadata; only small **artifact**
  code comes back inline. Use **`read-source`** to get a document's committed
  body text, and `edit --mode replace` to write a new one.

## Authentication & identity

The skill calls an owner-bound internal broker. Its signed invocation proof names
the workspace owner; the web tier resolves that active user to an Atrium
Requester and calls the shared content services directly. No reusable content
credential enters the workspace.

You act as **the signed workspace owner** — reads and writes are visibility-,
ownership-, and capability-gated by that user's authority. Operations are
attributed to that owner, never to a shared service principal.

## Subcommands

    node /opt/psd-skills/psd-atrium/run.js <subcommand> [flags]

### Read

```bash
# Find content you can view (permission-filtered). All filters optional.
node run.js find --kind document --query "field trip" --status published --since "2026-07-27T00:00:00Z"

# Read one object + its last saved version.
# Document TEXT is NOT returned here — it lives in the collaborative store, so
# `read` gives a document's metadata only. Small ARTIFACT code IS returned inline
# (in `body`); large artifacts are offloaded to storage and not inlined.
node run.js read --id <uuid-or-slug>

# Read a DOCUMENT's committed body text. This is the one command that returns it.
node run.js read-source --id <uuid-or-slug>

# Read who can see it: the level plus the ACTUAL grant entries. `read` reports
# only a grantCount integer, and set-visibility --grants REPLACES the list.
node run.js read-grants --id <uuid-or-slug>

# Resolve a person to the numeric AI Studio user id a `user` grant needs.
# Matches email, first name, last name, or full name (2+ characters, 20 results).
node run.js find-people --query "mondryj@psd401.net"

# No match? Get (or create) the id for a district colleague who never signed in.
node run.js add-person --email "newteacher@psd401.net" [--first-name Ann] [--last-name Lee]
```

`find` filters: `--kind document|artifact`, `--collection <slug|id>`, `--tag <t>`,
`--status draft|published|archived`, `--query <title text>` (case-insensitive),
`--since <ISO-8601 timestamp>` (inclusive `updatedAt` lower bound). Each returned
item includes its canonical `url`.

`read-source` returns the last **committed** version's source. A document someone
has open in the live editor may be **ahead** of this until a version is snapshotted
— say so rather than presenting it as the current text.

### Manage collections

Every owner can create and manage an owner-bound private hierarchy. A private
collection may be nested only below another collection owned by that same user;
it cannot carry grants or widen its default visibility. Administrators can also
manage the district/shared hierarchy and assign role/group `view` and `create`
access independently.

```bash
node run.js list-collections
node run.js create-collection --name "My projects" --scope private
node run.js create-collection --name "HR" --scope district \
  --parent root --default-visibility internal \
  --grants view:role:staff,create:group:hr-editors@psd401.net
node run.js edit-collection --id <uuid> --name "People Operations" --position 2
node run.js move-collection --id <uuid> --parent <parent-uuid> --position 0
node run.js archive-collection --id <uuid>
node run.js restore-collection --id <uuid>
```

- Use the collection UUID returned by `list-collections` for mutation commands.
- `list-collections` returns active collections you can enter (including
  accessible district/shared collections) plus active and archived collections
  you can manage. Manageable rows include `archivedAt`, direct grants,
  `directContentCount`, and `subtreeContentCount`; use the command to rediscover
  a UUID before restoring a subtree.
- `--parent root` moves to the top level.
- `--grants none` clears direct grants. Grant entries are
  `view|create:role|group:<value>` (the API also accepts the other Atrium grant
  kinds).
- An archive/restore applies to the selected collection and its full subtree;
  content is retained. Content counts include both `directContentCount` and
  `subtreeContentCount`, so those meanings are never ambiguous.
- Collection slugs stay stable across renames. Sibling names must be unique and
  moving a collection below itself or a descendant is rejected.

### Images (authored assets)

> **A `data:` URI is NOT a way to put an image in Atrium.** Every `data:` URL
> is stripped from both markdown and artifact HTML before serving — the
> sanitizer's scheme allowlist is `https:`/`mailto:`/`tel:`/anchors/relative
> only. The write survives, the version saves, a read-back looks correct, and
> the served page shows nothing. Because nothing errors, the failure only
> surfaces when a human opens the page: one artifact reached a user with all
> **11** of its images blank this way (agent_failures 6408).
>
> This is a deliberate XSS/exfiltration boundary and will not be relaxed. Use
> `upload-asset` below, or reference an image already hosted at a public
> `https:` URL — `psd-image-gen`, `psd-tts` and `psd-hyperframes` all return
> exactly that kind of URL.
>
> The note in this skill's description that the body is base64-encoded "so
> nothing is stripped or blocked" is about the WRITE TRANSPORT — it stops AI
> Studio mangling your HTML in transit. It does not exempt the content from
> sanitization on the way out, and it is not a licence to inline base64 images.

An image belongs to **one object**. Embedding it is a three-step flow, and the
order matters: the object must exist before an asset can be attached to it, and
the asset must be `ready` before a version may reference it.

```bash
# 1. create the document (or use an existing one)
# 2. attach the image — reserves, uploads, and completes in one command
node run.js upload-asset --id <objectId> --file /home/node/.openclaw/work/panel.png --alt "Printer control panel"
# 3. put the returned `directive` on its OWN LINE in the body, then:
node run.js edit --id <objectId> --body "<full markdown incl. the directive>"

# List what is already attached, or copy an image OUT of an object.
node run.js list-assets --id <objectId>
node run.js get-asset --id <objectId> --asset-id <assetId> --out /home/node/.openclaw/work/copy.png
```

- **PNG, JPEG, and WebP only**, 20 MiB max. The type is detected from the file's
  magic bytes, not its name — renaming a PDF to `.png` is refused.
- **Assets do not cross objects.** A directive referencing an asset owned by a
  different object is rejected when the version is saved. To reuse an image,
  `get-asset` it from the source object and `upload-asset` it to the new one.
- Always give `--alt`. Without it the alt text becomes the filename, which is
  useless to a screen reader.
- A plain markdown `![alt](https://…)` image also works for an image already
  hosted at a stable public URL. `data:` URIs do **not** — they are stripped.

### Create (starts **private + draft**)

```bash
node run.js create-document --title "Sample" --markdown "# Hello" [--collection <slug|id>] [--tags a,b]
node run.js create-artifact --title "Chart" --code "<html><style>…</style><script>…</script></html>" --body-format html
```

> **Pass a LARGE body through a file, not an argument.** `--markdown-file`
> (create-document), `--body-file` (edit), and `--code-file` (create-artifact)
> read the content from disk. This is not just tidiness: one argv value is capped
> at 128 KiB (`MAX_ARG_STRLEN`), so a long document fails the spawn with `E2BIG`
> before this skill even starts — far below the 4 MiB the API itself accepts. If
> you have written the content to a file already, prefer the file flag every
> time. Passing both the inline and file form of the same body is an error, not
> a silent preference for one.

> **Artifact code fully supports HTML, CSS, and JavaScript — including
> `<script>`, `<style>`, and inline `style="…"`.** Pass raw code; the skill
> base64-encodes every write body automatically so it is opaque to AI Studio's
> edge firewall (which would otherwise 403 a raw body that looks like markup) and
> decoded server-side before it is stored. There is **no need** to avoid `<script>`
> / `<style>` or fall back to legacy attributes like `bgcolor`/`width` — real
> JS/CSS is the intended way to build an artifact. Artifacts render only inside a
> cross-origin sandboxed iframe, never on the app origin.

> **But that JS/CSS must be INLINE. External scripts and styles are blocked by the
> sandbox CSP, silently.** The sandbox serves `default-src 'none'` with an
> inline-only `script-src`/`style-src`, widened for one CDN origin and nothing
> else: **`https://cdnjs.cloudflare.com`**. A `<script src>` or `<link href>`
> pointing anywhere else is dropped with no error a viewer or an author can see —
> the page renders and the feature is simply dead, which is exactly how a
> Chart.js/D3/Tailwind dashboard ends up with blank charts. Rules:
>
> - Put your own JS and CSS **inline** (`<script>…</script>`, `<style>…</style>`).
> - If you need a library, load it from `https://cdnjs.cloudflare.com` and **pin an
>   exact version in the URL** — never `latest`. An allowlisted script runs with the
>   artifact's own privileges, so the pinned version is the mitigation.
> - Prefer **inline SVG** or a `<canvas>` painted by inline code for charts. It has
>   no dependency, no version to pin, and cannot be blocked.
> - `connect-src` stays `'none'` regardless, so a library that wants to fetch data
>   over the network cannot work here — see the `AtriumData` sections below for the
>   only sanctioned data path.
> - `img-src` allows `data:` URLs and the same allowlisted CDN origin; images from
>   any other host are blocked the same silent way.
> - **The allowlist is per deployment** (`atriumAllowedArtifactCdns`), and this
>   file is static text baked into the agent image, so it can only state the
>   default. The `create_artifact` / `create_version` tool descriptions are
>   generated from the deployment's real value: if they name a different set of
>   origins — or none — **believe them over this page** and inline everything.
> - **Script order is guaranteed, and `DOMContentLoaded`/`load` DO fire.** The
>   sandbox host runs your `<script>` tags in document order and holds each one
>   until the external script before it has finished loading, so inline code may
>   use a library the previous tag pulled in. After the last script it fires a
>   `DOMContentLoaded` on `document` and a `load` on `window`, exactly once, so a
>   `document.addEventListener("DOMContentLoaded", init)` bootstrap runs normally.
>   A library that fails to load does not stall the rest of the page.
> - `font-src` allows **only** `data:` — it is never widened by the CDN allowlist.
>   A Google Fonts `<link>` (or any webfont URL) silently fails and the page falls
>   back to a system font. Use a system font stack, or embed the face as a
>   `data:` URI inside your inline `<style>`.

### Data inside an artifact

An artifact can save what people enter (`window.AtriumData`) and show live PSD
data with each viewer's own access (`window.AtriumData.query`). Before you write
either one, read
`/opt/psd-skills/psd-atrium/references/artifact-data.md`. It has the declarations, error
codes, limits and a complete example. Don't write these calls from memory, and
never paste PSD data into the page instead.

In every artifact, these browser features do nothing, with no error: `alert()`,
`confirm()`, `prompt()`, printing, file downloads, new windows or tabs,
`fetch()` and `localStorage`. Never build a button on one. The same file has
alternatives.

### Edit (creates a new version)

```bash
node run.js edit --id <id> --body "new full text"                 # replace (default)
node run.js edit --id <id> --body-file /home/node/.openclaw/work/new-body.md           # same, from a file
node run.js edit --id <id> --body "extra paragraph" --mode append # append to saved body
```

`--mode append` reads the last saved body and concatenates; it only works when that
body is returned inline (small content). For a large (externally stored) body, use
`--mode replace` with the full text. Optional: `--body-format markdown|html|jsx`,
`--summary <change note>`.

### Archive (soft-remove — reversible)

```bash
node run.js archive --id <id>
```

Flips the object's status to `archived` (via the metadata PATCH; needs the
owner's Atrium authoring authority). Reversible, and the object still
shows up under `find --status archived`. Archiving also takes any live publication
offline. Prefer archive when you might want the content back; use `delete` (below)
only when it should be gone for good.

### Delete (HARD, permanent)

```bash
node run.js delete --id <id>
```

Permanently removes the object and **every** version, body, comment, and index
entry. There is **no undo** — after this, `find`/`read` no longer return it and the
reader/editor URLs 404. Needs owner-authorized content deletion.

Two guardrails the server enforces — relay either refusal verbatim:

- **Owner-only.** You delete as the signed workspace owner, so you can only delete
  content that owner owns. Deleting someone else's object returns a `403` error
  (the object's existence is masked as `404` if you couldn't view it at all).
- **Unpublish first.** A published object is refused with a clear `409` message
  ("unpublish from … first"); delete NEVER auto-unpublishes. Run
  `unpublish --id <id> --destination <d>` for each live destination, then `delete`.

Use `archive` for reversible cleanup and `delete` only for permanent removal of
throwaway/superseded content you own.

### Publish / unpublish (Live or Draft — NOT an audience)

```bash
node run.js publish   --id <id>                             # make it Live
node run.js unpublish --id <id>                             # back to Draft
```

**Publishing does not change who can read it.** It makes the object LIVE: pins
the current version, gives it a page of its own at `/c/{slug}`, and puts it in
the published library. Who may open that page is the object's **level**, changed
only with `set-visibility` (below). So:

- Level `group` + Live → a real page that opens for its grantees and 404s for
  everyone else. That is correct, not a mistake.
- Level `public` + Live → also served at the anonymous `/p/{slug}`.
- Level `public` + Draft → `/p/{slug}` 404s. Publish it.

`--destination` still exists for backward compatibility; `intranet` and
`public_web` both mean the same single Live state, so **omit it**. A completed
publish includes `readerUrl`. **Hand that value out as-is** — do not build a link
from the slug. It is the `/c/` link for most content, and the public `/p/` link
when the object's level is Public, which is the only one an outside recipient can
open. Guessing `/c/` for a public page sends them to a sign-in wall.

Publishing can still be queued for review — a section whose administrator turned
review on returns a structured **approval_required** result (HTTP 202). That is a
SUCCESS, not an error: **relay its `message` verbatim** so the user knows a human
has to approve it. `set-visibility --level public` can return the same signal when
the key may not publish publicly.

**Paste every Atrium URL BARE — no backticks, no `[label](url)`, no bold, no
trailing period.** Put it on its own line.

A code-span is the trap here, not just a style nit: the trailing `` ` `` gets
carried into the click/copy, percent-encodes to `%60`, and the reader answers a
genuine 404. That cost a real diagnosis — server-side checks all passed
(`visibilityLevel=public`, `status=published`, a raw fetch returned HTTP 200)
while the user saw 404 on both `/c/` and `/p/`, because the URL being clicked
was not the URL that was published (agent_failures 7167, 7299).

Same rule already applies to Workspace consent links, for the same mechanical
reason. If a URL needs explaining, put the sentence on a SEPARATE line.

**Do not hand out a `/c/` link for an object that is still a draft or still
private.** Create starts private + draft, so a link shared before BOTH `publish`
and `set-visibility` 404s for the recipient even though the object exists and
reads back fine (agent_failures 5946, 7233). Publish it and set a level that
admits the recipient, or say plainly that it is not yet viewable.

### Change who can view it

```bash
node run.js read-grants --id <id>                      # READ the audience FIRST
node run.js set-visibility --id <id> --level internal
node run.js set-visibility --id <id> --add-grants group:cabinet@psd401.net
node run.js set-visibility --id <id> --remove-grants building:GHS
node run.js set-visibility --id <id> --level group --grants role:staff,building:GHS
```

This is the ONLY thing that changes the audience. Setting a level never
publishes, and publishing never changes a level — the two are independent, and a
shareable page needs both (Live, plus a level that admits the recipient).

**`--grants` REPLACES the whole grant list — it does not append.** `read` shows
only a `grantCount` integer, so before #1763 an object with `grantCount: 1` gave
you no way to learn what that one grant was; re-sending a guessed list silently
destroyed access nobody could restore (Atrium keeps no grant history). Two rules
follow:

- To ADD or DROP one grant, use `--add-grants` / `--remove-grants`. They read the
  stored list, merge your change into it, and keep the object's current level
  unless you also pass `--level`. Entries are `kind:value`, comma-separated,
  deduplicated — safe to re-run.
- Only use `--grants` when you intend the list to be EXACTLY what you pass, and
  run `read-grants` first so you know what you are replacing.

A grant is `kind:value`. Valid kinds are `role`, `building`, `department`,
`grade`, `group` and `user`. Two of them constrain the value and reject anything
else with a 400: `group` takes a group EMAIL (`group:cabinet@psd401.net`), and
`user` takes the numeric AI Studio user id, never an email (`user:42`).

### Share with a named person

Per-person sharing is two steps — resolve, then grant:

```bash
node run.js find-people --query "mondryj@psd401.net"
# → { "people": [{ "id": 412, "name": "J Mondry", "email": "mondryj@psd401.net" }], … }
node run.js set-visibility --id <id> --level group --add-grants user:412
```

If `find-people` finds nothing, the colleague has probably just never signed in.
For any district staff email, `add-person` returns their id, creating it if needed;
their first sign-in keeps it, so the grant applies from then on.

**Ask before `add-person` creates someone (#2034).** Creating a person makes an
AI Studio account record for a colleague who never signed in. Do not do that on
your own: when `find-people` comes back empty, tell the requester *"<email> has
never signed in to AI Studio. To share this with them I'd create an AI Studio
account record for them. OK?"* and run `add-person` only after they say yes in a
later message. And **"share with X" never means publish**: share by granting
that person (`set-visibility --level group --add-grants user:<id>`), never with
`publish`, `--level internal` or `--level public`.

```bash
node run.js add-person --email "newteacher@psd401.net" --first-name Ann --last-name Lee
# → { "person": { "id": 913, "name": "Ann Lee", "email": "newteacher@psd401.net" }, "created": true, … }
node run.js set-visibility --id <id> --level group --add-grants user:913
```

Only `@psd401.net` staff addresses are accepted (student-number addresses and
other domains are rejected). Use the exact address — get it from the requester or
`psd-directory` — since a typo creates an id for nobody.

`find-people` matches email, first name, last name, and full name; it needs at
least 2 characters and returns at most 20 rows, with an exact email match ranked
first. The response echoes `minQueryLength` and `limit`, plus `truncated: true`
when a further match exists beyond the ones listed — narrow the query (a last name
or the full email) rather than treating a capped list as the whole answer.
**Always check the returned `email`** before granting: nothing server-side can
tell whether you picked the row the person actually meant, a `user` grant on the
wrong row shares the object with the wrong person, and two staff can share a
surname. Atrium keeps no grant history, so a wrong grant is only found by reading
the audience back.

It searches AI Studio's own user table, which has no row for someone who has
never signed in — so an empty result usually means exactly that. For district
staff, use `add-person --email` (above) to get their id. Do not invent an id.

`read-grants --id <id>` returns the level plus the actual `grants: [{kind,
value}]` entries. It needs EDIT rights on the object — the list names every
principal with access, so someone who can merely view the object cannot
enumerate its audience. Grants apply only to level `group`: on any other level
the stored list is empty, and adding a grant requires `--level group` too.

## Output contract

- **Success (exit 0):** stdout is the JSON result (object, list, created ids, new
  version id, etc.).
- **approval_required (exit 0):** `{ "status": "approval_required", "message": "…",
  "approvalRequired": true }` — a public op queued for approval. Relay the message.
- **Errors:** structured JSON on stdout/stderr with a non-zero exit (see below).

## Exit codes

| Code | Meaning | Agent response |
|------|---------|----------------|
| 0 | Success (incl. approval_required) | Use the result |
| 1 | Config / usage error | Fix the invocation; do not retry blindly |
| 11 | Unauthorized — signed owner authority is unavailable | Tell the user Atrium access isn't configured; do not retry |
| 12 | Upstream content-API error (403 forbidden / 404 not found / 422 blocked / 5xx) or network | Surface the error verbatim |
| 14 | Rate-limited | Wait a moment, retry once |

## Rules

1. **Atrium exists.** Never tell a user the district has no collaborative content
   workspace — read/list it live before answering "what's in Atrium?".
2. **Version-based only.** Your reads are the last saved version and your writes are
   new versions; you cannot type on the live editor rail or leave live
   comments/suggestions.
2b. **Preserve images.** If a source document has screenshots or diagrams, carry
   them over with `upload-asset` — do not replace a picture with a description of
   the picture.
3. **You act as the signed workspace owner.** Do not imply a shared service
   principal owns or authorized the operation.
4. **Relay approval_required verbatim.** A queued public publish is not a failure —
   tell the user it is awaiting approval.
5. **New content is private + draft.** Creating does not publish or share it; use
   `publish` (destination) and/or `set-visibility` as separate, explicit steps.
6. **Your writes use the signed owner's requester.** Keep everything you write
   appropriate; it is attributed to, and gated by, that user's permissions.
7. **Persist artifact data only with `AtriumData`.** Never substitute Sheets,
   Apps Script, direct network calls, or browser storage for live artifact data.
8. **Inline every script and style.** The sandbox CSP silently blocks external
   scripts/styles from every origin except `https://cdnjs.cloudflare.com` (pin an
   exact version there). Draw charts with inline SVG or `<canvas>` unless a
   pinned cdnjs library is genuinely worth the dependency — a blocked script
   shows up as a rendered page with a dead feature, never as an error.
