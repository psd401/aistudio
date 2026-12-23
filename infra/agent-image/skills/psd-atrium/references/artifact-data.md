# Data inside an Atrium artifact

Read this before you write an artifact that saves what people enter, or that
shows live PSD data.

## Persist data inside an artifact (`window.AtriumData`)

Use the first-party `window.AtriumData` bridge whenever an artifact must remember
scores, responses, progress, or other small JSON records across users or devices.
The sandbox host installs it before artifact scripts run. It is live in the
authenticated `/c/<slug>` reader; signed-out/public readers and preview-only
surfaces fail the bridge closed, so always catch rejections and show a signed-out
state.

`submit`/`list` require the artifact's data-access mode to be `records` — the
default, so nothing extra is needed. They are REFUSED on an artifact created with
`--data-access query`; see "Live PSD data" below for why the two can never be
combined.

```js
const created = await window.AtriumData.submit("leaderboard", {
  score: 1250,
  durationMs: 48210,
});
// => { id: "<record uuid>", createdAt: "<ISO timestamp>" }

const result = await window.AtriumData.list("leaderboard", {
  limit: 200,       // optional; defaults to 50 and is capped at 200
  scope: "all",    // optional: "all" (default) or "mine"
});
// => { records: [{ id, displayName, payload, createdAt }, ...] }
```

- Use a namespace matching `[a-z0-9_-]{1,64}`. Keep each submitted plain-JSON
  object at or below 8 KiB. Records are append-only.
- Treat `displayName` as authoritative. The authenticated server session supplies
  identity and attributes each record. **Never ask a player to type a name, put
  `userId`/`user_id` in the payload, or implement a name profanity filter.**
- Wrap every bridge call in `try`/`catch`. A disabled bridge, signed-out reader,
  timeout, invalid input, or denied content access rejects the Promise.

## Live PSD data inside an artifact (`window.AtriumData.query`)

For a dashboard that must show CURRENT district data, create the artifact with
`--data-access query` and call `window.AtriumData.query()` at runtime. The query
runs on the PSD Data MCP **as the person viewing the page**, under that viewer's
own row-level permissions — a principal and a district admin opening the same
dashboard see different numbers, which is the point.

```bash
node run.js create-artifact --title "Enrollment dashboard" \
  --code-file /home/node/.openclaw/work/dashboard.html --body-format html --data-access query
```

```js
const { columns, rows, totalCount, returnedCount, truncated } =
  await window.AtriumData.query(
    "SELECT school_name, COUNT(*) AS enrolled FROM enrollment GROUP BY school_name",
    { limit: 200, offset: 0 }  // optional; DEFAULTS to 200, capped at 2000
  );
// rows are tuples in `columns` order: [["Peninsula HS", 1234], ...]
if (returnedCount < totalCount) { /* the result was cut off — page or aggregate */ }
```

Rules — follow all of them:

- **Never embed query results in the artifact source.** Baked-in numbers are
  stale the moment you write them AND they show every viewer data at YOUR
  permission level; the Code tab exposes them verbatim. Query at runtime.
- **Aggregate in SQL.** A chart query should return tens of rows, not a dataset.
  Every call is a Lambda + database round trip.
- **`limit` defaults to 200 and is capped at 2000.** Omitting it does not mean
  "all rows" — an unaggregated `SELECT` comes back with its first **200** rows
  and no rejection, so a total you compute in JavaScript is simply wrong.
  Compare `returnedCount` to `totalCount` before rendering a total; do not rely
  on `truncated` alone.
- **Page detail tables** with `limit` / `offset` instead of one huge read.
  **`offset` is capped at 1000000** — a larger value is clamped to it, not
  rejected, so a page past it silently repeats the last reachable page.
- **The SQL string is capped at 8000 characters**, and each query gets **30 s**
  on the server from the moment it is dispatched before rejecting with
  `timeout`. (The frame's own 45 s clock is only a safety net behind that —
  do not budget against it.)
- **Hard SQL rules from the data server.** `SELECT` only (DDL/DML is rejected);
  row-level security rewrites your query, so never write your own access
  filters; and always give a `NUMERIC`/`DECIMAL` cast a precision
  (`score::NUMERIC(10,2)`, never a bare `::NUMERIC`, which is rejected and is
  the leading suspect when a numeric column comes back blank).
- **Budget 3-8 aggregate queries per page load**, and fire them together:

  ```js
  const [enrollment, attendance, staffing] = await Promise.all([
    window.AtriumData.query(ENROLLMENT_SQL),
    window.AtriumData.query(ATTENDANCE_SQL),
    window.AtriumData.query(STAFFING_SQL),
  ]);
  ```

  Concurrent calls genuinely run in parallel (up to **6 at a time**); anything
  beyond that **queues** rather than failing, so a wide dashboard is fine. Only
  past **32 outstanding requests** (in flight plus queued) does a call reject
  with `err.code === "too_many_requests"`. The hard ceiling is
  **60 queries per minute, per viewer, per artifact** — past it
  calls reject with `err.code === "rate_limited"` and `err.retryAfterSeconds`.
  So never query inside a loop over rows, and prefer filtering one aggregate
  result in JavaScript over re-querying on every filter change.
- **There are no bound parameters.** `query()` accepts the SQL string plus
  `{ limit, offset }` and nothing else — never concatenate a user-typed value
  into the SQL. Fetch an aggregated/bounded result set and filter it in
  JavaScript, or pick between a fixed set of predicates you wrote (a dropdown of
  known values), re-querying when the choice changes.
- **Never report success you have not observed.** The preview runs in the
  viewer's browser; nothing about a failed query reaches you unless you look. In
  the Nexus workspace chat, `read_workspace_content` returns `previewDiagnostics`,
  a snapshot taken when the user sent their message — it can never show how a
  version you write during that turn behaves, because the new code only runs in
  their browser after you reply. So after a write, do not say the dashboard
  works: say the preview will report any failures, and read `previewDiagnostics`
  on the user's NEXT turn.
- **Test it before you publish it.** The bridge is live on the authoring
  surfaces — the full-screen viewer (`/atrium/<id>/view`, which the create/edit
  response links to), the editor canvas, and the "Open beside chat" panel — so
  open the returned link and confirm the query actually returns rows before you
  tell anyone the dashboard is ready. It stays OFF for embeds inside a document,
  library thumbnails, and the anonymous public reader `/p/<slug>`; a query-mode
  artifact is not usable on those surfaces at all.
- **Handle rejection, and branch on `err.code`.** Wrap every call in
  `try`/`catch`. The rejected `Error` carries a TYPED `err.code`, one of:

  | `err.code` | What it means | What the artifact should do |
  |---|---|---|
  | `unauthenticated` | No session, or the ID token expired (they last about an hour) | "Reload the page to sign in again" |
  | `forbidden` | The viewer may not see this artifact or use the data server | A no-access state |
  | `not_query_mode` | The artifact is not in `data-access query` | Fix the artifact's mode, not the code |
  | `rate_limited` | 60 queries per artifact per minute exceeded; `err.retryAfterSeconds` says how long | Back off and retry |
  | `timeout` | No answer within the budget | Offer a retry |
  | `query_error` | **The SQL itself is wrong** — bad column, bad syntax | Show `err.message` (for someone who can edit the artifact that is the database's own message, e.g. `column "school_name" does not exist`) and FIX THE SQL |
  | `too_many_requests` | Too many calls already in flight from this page | `await` them instead of firing them all at once |
  | `unavailable` | Connector unconfigured or upstream down | A generic "data unavailable" state |

  Render a no-access state **only** for `forbidden` / `unauthenticated`. Telling
  the viewer "you don't have access" when the real problem is your own broken
  column name is the failure mode this contract exists to prevent (#1787).
- **`query` and `submit`/`list` are mutually exclusive.** An artifact in `query`
  mode cannot use the record store, and vice versa. This is a security boundary,
  not a limitation to work around: records are readable by the artifact's author,
  so an artifact that could do both would leak whatever its viewers can see. Do
  not ask for both; pick the one the artifact actually needs.
- You cannot influence `format`, `export`, the tool name, or the audit reason —
  they are forced server-side, and the audit log records the viewer's identity
  with the artifact id.
- Students never reach this bridge; the connector is staff/administrator only.

### Browser features the sandbox silently swallows

The frame is `sandbox="allow-scripts"` and nothing else. Each of the following
**does nothing at all** — no dialog, no file, no new tab, and no error anywhere
a viewer or an author would see it, so never build a feature on one:

- `alert()`, `confirm()`, `prompt()` — render the message in the page instead.
- `window.print()` and "Print / Save as PDF" buttons.
- File downloads: `<a download>`, an object-URL download, an "Export CSV" or
  "Download report" button. Offer the data as an on-page table or a copyable
  `<textarea>`.
- `window.open()` and `target="_blank"` links — no new window or tab appears.

The following are **not live persistence options inside an Atrium artifact**:

- `fetch()` and `XMLHttpRequest` are blocked by the unchanged sandbox CSP
  `connect-src 'none'`.
- `localStorage` and `sessionStorage` throw because the sandboxed frame has an
  opaque origin; even device-local storage would not provide cross-device data.
- Google Forms/Sheets and Apps Script Web Apps require a network request from the
  artifact, so they are blocked by the same CSP and cannot be its live data source.
  Do not propose cron-generated JSON snapshots as a substitute for live records.

### Complete copy-pasteable leaderboard

This standalone artifact submits at game end, loads on leaderboard open, renders
server-supplied names safely, and handles a signed-out or disabled bridge. A real
game can call `window.gameEnded(score)` from its existing game-over path.

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Atrium leaderboard</title>
    <style>
      body { font: 16px system-ui, sans-serif; max-width: 36rem; margin: 2rem auto; padding: 0 1rem; }
      form, header { display: flex; gap: .75rem; align-items: center; flex-wrap: wrap; }
      input { width: 8rem; }
      #leaderboard { margin-top: 1.5rem; }
      #scores[hidden] { display: none; }
    </style>
  </head>
  <body>
    <h1>Game</h1>
    <form id="game-over-form">
      <label>Final score <input id="final-score" type="number" min="0" required /></label>
      <button type="submit">End game</button>
    </form>

    <section id="leaderboard" aria-labelledby="leaderboard-title">
      <header>
        <h2 id="leaderboard-title">Leaderboard</h2>
        <button id="open-leaderboard" type="button">Open leaderboard</button>
      </header>
      <p id="leaderboard-status" role="status">Open the leaderboard to load scores.</p>
      <ol id="scores" hidden></ol>
    </section>

    <script>
      (() => {
        "use strict";

        const NAMESPACE = "leaderboard";
        const status = document.getElementById("leaderboard-status");
        const scores = document.getElementById("scores");
        const form = document.getElementById("game-over-form");
        const scoreInput = document.getElementById("final-score");
        const openButton = document.getElementById("open-leaderboard");

        function bridgeAvailable() {
          return window.AtriumData &&
            typeof window.AtriumData.submit === "function" &&
            typeof window.AtriumData.list === "function";
        }

        function showSignedOut() {
          scores.replaceChildren();
          scores.hidden = true;
          status.textContent = "Sign in to see scores.";
        }

        function renderLeaderboard(records) {
          const ranked = records
            .filter((record) => Number.isFinite(Number(record.payload?.score)))
            .sort((a, b) => Number(b.payload.score) - Number(a.payload.score));

          scores.replaceChildren();
          for (const record of ranked) {
            const item = document.createElement("li");
            item.textContent = `${record.displayName} — ${Number(record.payload.score)}`;
            scores.appendChild(item);
          }
          scores.hidden = ranked.length === 0;
          status.textContent = ranked.length === 0 ? "No scores yet." : `${ranked.length} scores`;
        }

        async function loadLeaderboard() {
          if (!bridgeAvailable()) {
            showSignedOut();
            return;
          }
          status.textContent = "Loading scores…";
          try {
            const result = await window.AtriumData.list(NAMESPACE, {
              limit: 200,
              scope: "all",
            });
            renderLeaderboard(Array.isArray(result.records) ? result.records : []);
          } catch {
            showSignedOut();
          }
        }

        async function gameEnded(finalScore) {
          if (!bridgeAvailable()) {
            showSignedOut();
            return;
          }
          try {
            await window.AtriumData.submit(NAMESPACE, { score: Number(finalScore) });
            await loadLeaderboard();
          } catch {
            showSignedOut();
          }
        }

        form.addEventListener("submit", (event) => {
          event.preventDefault();
          void gameEnded(scoreInput.valueAsNumber);
        });
        openButton.addEventListener("click", () => void loadLeaderboard());
        window.gameEnded = gameEnded;
      })();
    </script>
  </body>
</html>
```

### Read records for a teacher-facing dashboard

Use the existing owner-bound Atrium client rather than inventing another data
client. `list-data` invokes the signed broker's `GET /<id>/data` operation:

```bash
node run.js list-data --id <artifact-uuid-or-slug> --namespace leaderboard --limit 200
```

The broker applies the signed workspace owner's visibility, confirms the target
is an artifact, and returns newest-first
`{ records: [{ id, displayName, payload, createdAt }] }`. It returns no email or
user id. This is the agent read path for building a teacher-facing dashboard;
artifact code itself must use `AtriumData.list()`. This broker surface is not an
`/api/v1/` endpoint.

Optional on both: `--visibility private|group|internal|public` and
`--grants role:staff,building:GHS` (group grants). Requesting `public` needs the
human-held `content:publish_public`; **without it the object is created PRIVATE**
and a widen-to-public request is queued for admin approval. Unlike publish, the API
returns no explicit signal for this, so the skill compares requested vs. returned
visibility and adds `approvalRequired: true` + a `visibilityNote` when they differ —
relay that the widen is **pending approval**, not that the object is public.

> New content is **private in every collection**, whatever the collection's default
> visibility (#2034). Pass `--visibility` only when the user explicitly asked who
> should see it, and always trust the returned `visibilityLevel` over what you expected.
