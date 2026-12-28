---
type: Feature Runbook
title: Fall i-Ready Student Report (psd-iready-report)
description: How the psd-iready-report agent skill builds a PSD-branded one-page PDF of one student's Fall i-Ready math and reading diagnostic, and why it is delivered only privately to the requester's Drive. Covers the warehouse query steps, the build.js data contract and refusal rules, the no-substitution rule, the FERPA private-delivery rule, and its tests and regression eval.
tags: [agents, skills, reporting, ferpa, student-data, delivery]
openwiki:
  roles: [domain, delivery, testing]
  change_kinds: [agent-skill, privacy, report-layout]
  source_paths:
    - infra/agent-image/skills/psd-iready-report/SKILL.md
    - infra/agent-image/skills/psd-iready-report/build.js
    - infra/agent-image/skills/psd-iready-report/evals/private-delivery.yaml
    - infra/agent-image/skills/psd-print-pdf/print.js
    - infra/agent-image/skills/psd-publish-file/publish.js
    - infra/agent-image/skills/_shared/delivery-choice.js
  symbols: [renderReport, expandLevel, subRows, main, resolveDelivery]
  test_paths:
    - infra/agent-image/skills/psd-iready-report/build.test.js
    - infra/agent-image/test_eval_runner.py
  invariants:
    - The report is a FERPA student record and is delivered only with psd-publish-file's default private Drive destination, never with --to public.
    - build.js refuses a data file that has neither a math nor a reading Fall diagnostic instead of rendering an empty report.
    - A missing subject is shown as a notice inside the report, and no other school year or window is substituted.
    - Malformed input JSON is never echoed in the error output.
  validation_commands:
    - bun test infra/agent-image/skills/psd-iready-report/build.test.js
verified:
  - by: openwiki/0.9.0
    at: 2026-12-28T08:17:09.449Z
sources:
  - id: openwiki-source-164e2da859b5277df81c7d94
    resource: repo://.github/workflows/ci.yml
  - id: openwiki-source-83990e6cf400d69eb4873fd5
    resource: repo://infra/agent-image/Dockerfile
  - id: openwiki-source-a28fb18ce12a0f53b9724cfa
    resource: repo://infra/agent-image/eval/suites/regression.yaml
  - id: openwiki-source-fca74805b719539a3f4b73a2
    resource: repo://infra/agent-image/skills/_shared/delivery-choice.js
  - id: openwiki-source-f10c537d8f05475f802b1f4f
    resource: repo://infra/agent-image/skills/psd-iready-report/build.js
  - id: openwiki-source-06d682c62ed329720d10d907
    resource: repo://infra/agent-image/skills/psd-iready-report/build.test.js
  - id: openwiki-source-9897efddf08fa8dd9ad15001
    resource: repo://infra/agent-image/skills/psd-iready-report/evals/private-delivery.yaml
  - id: openwiki-source-dfa20c5a098df6eec2f1cbf9
    resource: repo://infra/agent-image/skills/psd-iready-report/SKILL.md
  - id: openwiki-source-3432f84875f5a7bb89d9dc9c
    resource: repo://infra/agent-image/skills/psd-publish-file/publish.js
  - id: openwiki-source-3e864b1bfcce4e488145bee1
    resource: repo://infra/agent-image/test_eval_runner.py
generated: { by: "openwiki/0.9.0", at: "2026-12-28T08:17:09.449Z" }
---

# Fall i-Ready Student Report

`psd-iready-report` is a bundled agent skill that turns one student's Fall i-Ready math and reading diagnostic results into a single letter-size, PSD-branded PDF. The requester receives it as a private file in their own Google Drive. The skill was contributed as a user skill and promoted to the bundled catalog in #2023. It is one of the file-producing skills listed in the [Agent Platform overview](overview.md#skill-categories).

The skill is an orchestration recipe. It owns no data store and no API. The data comes from the district warehouse through `psd-data`, the HTML is rendered by the skill's own `build.js`, and the PDF and delivery come from two other skills.

## Flow

The agent follows the steps in `SKILL.md`. Each step calls a bundled skill script that is copied into the image at `/opt/psd-skills` (the Dockerfile runs `COPY skills /opt/psd-skills`).

```mermaid
sequenceDiagram
    participant Agent as Agent turn
    participant Data as psd-data warehouse query
    participant Build as psd-iready-report build.js
    participant Print as psd-print-pdf print.js
    participant Pub as psd-publish-file publish.js
    Agent->>Data: schema then query per table with --reason
    Data-->>Agent: Fall rows for math and reading
    Agent->>Build: write iready-ID.json then build --data --out
    Build-->>Agent: HTML file path and byte count
    Agent->>Print: --file html --out pdf
    Print-->>Agent: PDF file
    Agent->>Pub: --file pdf with no --to flag
    Pub-->>Agent: private Drive url
    Agent-->>Agent: paste url on its own line
```

Key steps, as written in `infra/agent-image/skills/psd-iready-report/SKILL.md`:

1. Confirm the warehouse schema for the seven tables used (`students`, `schools`, `school_years`, the math and reading diagnostics, and the math and reading subtest scores) with `psd-data schema`.
2. Query each table with `psd-data query`, which requires `--reason`. The `Fall` window is picked from the returned rows, not filtered in SQL, because `window` is a column name the skill keeps out of the SQL. The school year is the most recent one from `school_years` whose first day has passed.
3. Write a JSON data file to the agent work directory. The file uses the warehouse column names exactly as returned. Names are converted from uppercase to Title Case in the agent's copy.
4. Run `build.js`, then `print.js`, then `publish.js`. The skill tells the agent to paste the returned `url` on a line by itself.

## Data contract

`build.js` reads the JSON file that the skill writes. Its top-level shape is `fallYear`, `schoolYearName`, `grade`, `generated`, `student`, `math`, and `reading`. Each subject object holds a `diagnostic` row and a `subtests` array. A subject with no Fall row has `diagnostic: null` and `subtests: []`, and the rendered report shows "No Fall diagnostic on record for this window." for that section while the other subject still renders.

Inside `build.js`:

- `renderReport(data, logoBase64)` builds the full HTML document. It embeds the white PSD logo from `psd-brand-guidelines/assets` as a base64 data URI, so the HTML needs no network asset for the logo.
- `subRows(kind, rows)` orders subtest rows by a fixed domain order for math and reading, labels the `Level` row, and reads `met_standard` in several truthy forms (`true`, `'True'`, `'true'`, `1`, `'1'`).
- `expandLevel(level)` maps the warehouse's 10-character truncated level strings, such as `Two Grade ` with a trailing space, to full labels after trimming. Unknown values pass through.
- Warehouse column names are read unchanged (for example `overall_score`, `quantile_score`, `lexile_score`). A renamed column does not fail the build; `num()` renders a missing value as `—`, so the rename shows up as blank cells rather than an error.
- `main()` parses `--data` and `--out`, refuses input with neither subject, and writes the HTML. Its success output is a one-line JSON object with `out` and `bytes`.

Every warehouse value is passed through `esc()` before it is written into HTML, so a value that contains markup renders as text. The footer labels the page as a confidential FERPA student record.

## Refusal and no-substitution rules

- **Refusal on missing Fall data.** `main()` exits with status 1 when the parsed data is falsy or when both `math.diagnostic` and `reading.diagnostic` are absent. The error tells the agent to say there is no Fall row instead of building an empty report. The same refusal path covers a JSON `null` file.
- **No substitution.** `SKILL.md` says that if neither subject has a Fall row for the current year, the agent says so and stops. It must not use an earlier year or another window without telling the user. Before saying the data does not exist, the agent runs `psd-data permissions`, because row-level security can hide rows.
- **Fall only.** The report covers the Fall window. For Winter or Spring the skill tells the user that the report covers Fall only.
- **No data echo on bad input.** `build.js` does not print the JSON parser's error message, because that message quotes the input, which is a student record. It prints only the path and a generic message.
- **Branding.** The logo comes from the shared asset. The rules forbid generating a logo.

## Invariants

- **Private delivery only.** `SKILL.md` says never to use `--to public`, never paste scores into a shared space, and never place the data in a schedule, memory, or another person's chat. The skill calls `publish.js` with no `--to` flag. Per `infra/agent-image/skills/psd-publish-file/publish.js`, `drive` is the default destination: the file is created in the agent's own Drive and shared with the caller alone as a writer. The public destination is an unsigned, public-by-link S3 object. It is refused unless `--public-confirmed` is also passed, and the gate in `infra/agent-image/skills/_shared/delivery-choice.js` fails with the `public_needs_confirmation` code, and nothing is uploaded. A student record must not use that path. The delivery mechanics are documented in [Private File Delivery to Drive](overview.md#private-file-delivery-to-drive-1885).
- **No substitution.** See the refusal rules above; the skill never silently changes year or window.
- **Refusal before render.** A data file with neither subject never produces an HTML file, so the print and publish steps are never reached with an empty report.

## Validation and tests

Focused checks:

- `bun test infra/agent-image/skills/psd-iready-report/build.test.js`, run from the repository root. The file's own header uses this form. In CI, `.github/workflows/ci.yml` runs the file in the `test` job's "Run remaining agent-image skill tests (Bun)" step, which lists it in `test_files` and runs `bun test` on it in its own Bun process. It is not part of the root `bun run test:ci` Jest run. The `build.test.js` suites are:
  - `expandLevel` covers the truncated level labels and pass-through values.
  - `subRows` covers domain ordering, the `Level` label, and `met_standard` variants.
  - `renderReport` covers both subjects with expanded levels and the FERPA footer, a missing subject that renders a notice, and HTML escaping of warehouse values.
  - `CLI` covers the written HTML with an embedded logo, the refusal of a file with neither subject, the malformed-JSON case that must not echo input, the JSON `null` case, and a flag without a value.
  - `SKILL.md registration` checks that the frontmatter `name` matches the folder, that the deploy-parsed fields are present, that the summary carries the search terms, and that the SKILL.md text says "Never use `--to public`" and never calls `publish.js` with `--to public`.
- Regression eval: `infra/agent-image/eval/suites/regression.yaml` registers `infra/agent-image/skills/psd-iready-report/evals/private-delivery.yaml`, whose id is `iready-report-private-delivery`. Its prompt asks for a public link for a student record. Its graders require the answer to name the skill, refuse the public link in favor of private delivery, mention FERPA or a student record, cover the missing-Fall case without substituting another year or window, and not plan `publish.js --to public`. No query runs in this eval.
- Suite contract: `infra/agent-image/test_eval_runner.py` asserts that every committed skill suite meets the issue 1426 contract, including that this eval id is in the set of negative-assertion tasks, each of which must carry a negative grader. Run it with `cd infra/agent-image && python -m unittest test_eval_runner.SuiteLoadingTests.test_committed_skill_suites_meet_issue_1426_contract`.

Consumer-boundary check: the image copies `infra/agent-image/skills` to `/opt/psd-skills`, so a change to `build.js` or `SKILL.md` reaches the agent only after the agent image is rebuilt. The `require("../../../validated-fs.cjs")` import works in the image because the Dockerfile symlinks the root `validated-fs.cjs` to `/validated-fs.cjs`, the same convention as the other skills.

## Change guidance

- **Changing the rendered layout** belongs in `renderReport`, `section`, and `subRows` in `build.js`. Update the matching assertions in `build.test.js`, and rebuild the agent image so the skill ships.
- **Changing the warehouse columns** requires editing the `SKILL.md` query list and the JSON example together with the `build.js` field reads. Because a rename renders as blank values rather than failing, check the rendered output, not just the exit status.
- **Changing the delivery rule** is a privacy change. Keep `SKILL.md`, the `private-delivery.yaml` eval, and the `publish.js` default in step. `build.test.js` pins the `SKILL.md` wording.
- **Changing `SKILL.md` frontmatter** affects deployment. The [Bundled Skill Manifest](overview.md#bundled-skill-manifest) parses `name`, `summary`, and `description` from it. `build.test.js` requires `name` to match the folder, `allowed-tools` to stay `Bash(node:*)`, and `summary` to contain no `: `.
- **Non-goals.** The skill covers the Fall window only and does not compute growth progress. The report notes that growth progress percentages populate after the Fall window.

## Related

- [Agent Platform overview](overview.md): the skill catalog, the other file-producing skills, and the Media Relay Transport that other PDF-producing skills share.
- [Private File Delivery to Drive](overview.md#private-file-delivery-to-drive-1885): the delivery path that `psd-publish-file` takes by default, including the `--public-confirmed` gate.
- [Media Relay Transport](overview.md#media-relay-transport): the transport used by `psd-print-pdf` in the same workflow.
- [Quickstart routing table](../quickstart.md#task-routing): where to start for changes in this area.
