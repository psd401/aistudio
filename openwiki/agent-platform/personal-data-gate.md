---
type: Feature Guide
title: Personal Data Gate
description: The personal-data controls in the agent platform for staff and student data, covering the owner-bound PSD data warehouse path, the public-link contents check (#1886), the narration and chart gates, and where fail-closed behavior is confirmed in code. Use it to find which gate applies before an agent publishes, narrates, charts, or queries personal data.
tags: [agents, safety, privacy, public-links, narration, personal-data]
openwiki:
  roles: [domain, integration, testing]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-28T08:17:09.449Z
sources:
  - id: openwiki-source-9eb2118e289a5f196075f52c
    resource: repo://app/api/agent/credentials/route.ts
  - id: openwiki-source-fc9636339da0435aab3a0f31
    resource: repo://infra/agent-image/build-and-push.sh
  - id: openwiki-source-7593ec0663b855902017204e
    resource: repo://infra/agent-image/personal_data.py
  - id: openwiki-source-bc347e4df93bfec62c112083
    resource: repo://infra/agent-image/skills/_shared/personal-data.js
  - id: openwiki-source-9a6024059edca74191d7ad71
    resource: repo://infra/agent-image/skills/chat-chart/run.js
  - id: openwiki-source-f41f7dd6ad1d455b4ed77c17
    resource: repo://infra/agent-image/skills/psd-data/SKILL.md
  - id: openwiki-source-7316ddb0e344c60709425534
    resource: repo://infra/agent-image/skills/psd-rules/SKILL.md
  - id: openwiki-source-69392072883c7e6de2cb75d2
    resource: repo://infra/agent-image/skills/psd-tts/scripts/synthesize.py
  - id: openwiki-source-4834d5941ffa93cc4affe022
    resource: repo://lib/agent-credentials/owner-operation-broker.ts
  - id: openwiki-source-b58a7af6ab44489ef3ad208d
    resource: repo://lib/agent-workspace/invocation-context.ts
  - id: openwiki-source-92b814909d11c61a43df795e
    resource: repo://lib/agent-workspace/public-artifact-personal-data.ts
  - id: openwiki-source-4b803abf659ca2d95f55afb3
    resource: repo://lib/agent-workspace/storage-broker.ts
  - id: openwiki-source-ee12ff9ff7aa5126535a46d2
    resource: repo://lib/safety/personal-data-patterns.json
  - id: openwiki-source-5a94611da3f5d7ee4b749f07
    resource: repo://lib/safety/personal-data-scan.ts
  - id: openwiki-source-1eaf0d1a73dda3bad5cec8fa
    resource: repo://tests/unit/agent-image-personal-data-ship.test.ts
generated: { by: "openwiki/0.9.0", at: "2026-12-28T08:17:09.449Z" }
---

# Personal Data Gate

The agent platform has no single gate that decides, before a tool runs, whether an agent may read staff or student data. What the source implements is a set of checks at the points where data leaves the district or is about to be shared: the storage broker's public-link contents check, the `psd-tts` narration check, and the `chat-chart` QuickChart refusal. Reads from the PSD data warehouse are authorized by the signed owner context and by the upstream `psd-data-mcp` server, and the web tier does not inspect the content of those reads. For the wider platform, see the [Agent Platform overview](overview.md).

The rest of this page describes each implemented control, the boundary it sits on, and the failure behavior that the code confirms.

## Which control applies

| Situation | Control | Enforced where | Refusal code |
| --- | --- | --- | --- |
| `psd-publish-file --to public` or any public artifact upload | Contents scan of the staged file | `lib/agent-workspace/storage-broker.ts` | `personal_data_detected` |
| `psd-tts` with `--to public` | Narration text scan before synthesis | `infra/agent-image/skills/psd-tts/scripts/synthesize.py` | `personal_data_detected` |
| `chat-chart` with `--engine quickchart` | Sensitivity flag and PII pattern check | `infra/agent-image/skills/chat-chart/run.js` | refusal with reason |
| `psd-data` warehouse queries | Owner-bound identity and upstream MCP authorization | `app/api/agent/credentials/route.ts`, `lib/agent-credentials/owner-operation-broker.ts` | `forbidden` from upstream |
| Private Drive delivery, private workspace uploads | Not content-scanned | n/a | n/a |

The private-delivery row is deliberate. The storage broker comments state that private workspace uploads and Drive deliveries are not scanned because they are readable only with the owner's own credential, and private delivery is the answer a public refusal points to.

## Warehouse data access (`psd-data`)

`psd-data` reaches PSD's Redshift warehouse only through the `psd-data-mcp` server. Its skill text says that caller identity comes from the signed invocation context and that model-supplied identity selectors are rejected. The agent image calls the credential broker with `operation: 'psd-data-mcp'`.

```mermaid
flowchart TD
    A["psd-data skill callMcp"] --> B["POST /api/agent/credentials"]
    B --> C{"Signed invocation context valid for owner or scheduled mode?"}
    C -- no --> F1["403 Forbidden"]
    C -- yes --> D{"Body has ownerEmail, userEmail, or userId?"}
    D -- yes --> F2["400 Owner selectors are not accepted"]
    D -- no --> E["executePsdDataOperation"]
    E --> G{"Owner cognito-refresh credential usable?"}
    G -- no --> N1["needs-auth"]
    G -- yes --> H["Cognito InitiateAuth refresh"]
    H -- rejected --> N1
    H -- accepted --> I["Bearer id token to PSD_DATA_MCP_URL"]
    I --> J{"Upstream status"}
    J -- 401 --> N1
    J -- 403 --> K["forbidden, detail capped at 1024 characters"]
    J -- 429 --> R["rate-limited"]
    J -- other non-OK --> X["Error, mapped to 502"]
    J -- 2xx --> O["ok with MCP result"]
```

Points the code confirms:

- The route accepts only the `owner` and `scheduled` invocation modes for this operation. Requests carrying `ownerEmail`, `userEmail`, or `userId` in the body are rejected before any operation runs.
- `executePsdDataOperation` allows only the `tools/call` and `tools/list` MCP methods. Other methods throw.
- The owner's Cognito refresh token is read from the owner-scoped credential store. A missing or rejected token returns `needs-auth`, not a data result.
- The upstream MCP URL must be HTTPS. Redirects are disabled on both the Cognito and MCP calls, and each has a timeout.
- A 403 from the upstream server is passed back to the skill as `forbidden`. The `psd-data` client explains that this usually means the user is not yet in the warehouse's permission table, and it exits with a permission-specific code.

The route does not call `canAccessSkill` for `psd-data-mcp`, unlike the `openai-image` operation in the same file. The route's comments for Deep Research describe the same owner-context-only pattern, and the PSD data path follows it. Which rows a user can read is therefore decided by the upstream MCP server, not by this repository.

## Public-link contents check (#1886)

Before #1886, `publish` checked size and extension but never the bytes, so files with student or staff details could receive unsigned public URLs. The storage broker now reads the staged bytes of a public upload and refuses the link if they match.

The sequence in `finishClaimedUpload` is:

1. The staged object is verified against the reservation (length, SHA-256, content type, and version id).
2. For `claimed.publicArtifact` only, `assertPublicArtifactCarriesNoPersonalData` reads up to the scan budget from the staged version and calls `scanPublicArtifactForPersonalData`.
3. A refusal throws `WorkspacePublicArtifactRefusedError`, whose `code` is `personal_data_detected`. Its message names the kinds that matched, and the caller's catch routes it to `rejectFailedUpload`. That path removes the staged version and marks the reservation rejected, so no public object is written to `public-images/`.
4. Only after the scan passes does the copy into the public prefix happen.

The refusal is not retryable. The error class comment says that retrying the same upload will be refused again and the agent must deliver privately. Logs and error bodies carry the kinds and the byte count, never the matched values or the object key.

Two earlier checks run before any bytes are uploaded. `assertPublicArtifactScannable` refuses a text-extractable file larger than `MAX_PERSONAL_DATA_SCAN_BYTES` (32 MiB) for a public link, because the scan could not read it in full. Non-text types such as images, audio, and video keep the ordinary public limit and are never scanned.

### What is and is not read

Only the types in `TEXT_EXTRACTABLE` are scanned, and the declared content type must match the extension: `.csv`, `.json`, `.md`, `.txt`, `.svg` (as UTF-8 text), and `.pdf` (through the PDF text reader). A mismatch means the upload is not scanned rather than guessed at.

The scan result has three outcomes:

- **Refused**: a text-bearing read found personal data at the public-file threshold.
- **Scanned**: nothing matched.
- **Not scanned, allowed**: the file was not text-extractable, the PDF parser could not read it (`unreadable`), or a PDF page had no text layer (`needs-ocr`). The code comments say these are allowed on purpose, because "could not read it" is not evidence of personal data. The broker logs them as `Public link allowed without a contents check` with the reason, so they are distinguishable from a clean scan.

A PDF with some text pages is still refused if those pages match, even when other pages are images.

Scan failures that throw are different from unreadable files. If reading the staged object fails, or the scan throws for another reason, the exception propagates into the broker's catch and the upload is rejected rather than published. The `unreadable` outcome applies only to PDF parser errors, which the code catches and reports.

## Detection rules

The patterns live in `lib/safety/personal-data-patterns.json`, which is the only place they are written. The TypeScript scanner (`lib/safety/personal-data-scan.ts`) imports that file directly. The agent image's JavaScript loader (`infra/agent-image/skills/_shared/personal-data.js`) and the Python loader (`infra/agent-image/personal_data.py`) read it as well, but from a copy: in the image, `build-and-push.sh` stages the committed file into `skills/_shared/personal-data-patterns.json` (`/opt/psd-skills/_shared/` at runtime), and the loaders fall back to the repository copy only when running from the repository. `tests/unit/agent-image-personal-data-ship.test.ts` checks that the staging step and the ship configuration stay in place, and the staged copy is git-ignored so it cannot drift.

Four kinds are defined: `psd-student-id`, `ssn`, `email`, and `us-phone`. The `source` strings are shared, but matching flags differ by runtime: the TypeScript scanner compiles each pattern with `gi` and counts every match, the Python loader uses case-insensitive `finditer`, and the JavaScript loader uses a non-global case-insensitive `test`, which is enough for chat-chart's refuse-on-any-match rule.

Thresholds count distinct values, not occurrences:

| Kind | Public file (`publicFileMinDistinct`) | Narration (`narrationMinDistinct`) |
| --- | --- | --- |
| `psd-student-id` | 1 | 1 |
| `ssn` | 1 | 1 |
| `email` | 2 | 1 |
| `us-phone` | 2 | 1 |

A public file may carry one contact detail, such as a school phone number in a flyer footer, but two or more distinct values are treated as a contact list. Phone numbers are compared by their ten digits, so the country-code and bare forms of one number count once. Narration refuses on the first match of any kind.

Text is decoded before scanning. A byte-order mark selects UTF-16LE or UTF-16BE. Without one, a file containing NUL bytes is scanned as UTF-8, UTF-16LE, and UTF-16BE together, so spreadsheet exports in UTF-16 are not missed.

The regular expressions are not a complete personal-data detector. The `psd-publish-file` skill states that the check does not see names, grades, IEP content, or photographs of class lists, and does not read raster images, audio, or video. The code's separate Comprehend-based `pii-detection-service.ts` is a different detector and is not used by this path.

## Narration gate (`psd-tts`)

The `psd-tts` skill applies the gate only when the output is `--to public`. In `main()`, the public-confirmation check runs first, then the narration text is checked before `synthesize()` calls Polly. A refusal returns `personal_data_detected`, records a warning in `agent_failures` with kinds only, and sends nothing to Polly or S3.

The skill states two limits in its own code comments. Private delivery, which is the default, is not content-checked. Once audio exists, no later text check can read it, which is why the check runs before synthesis.

If the pattern check itself throws, `main()` exits with `gate_unavailable` and does not synthesize. `personal_data.py` loads the pattern file at import time and raises if the version is unsupported, so a broken image fails before any narration is produced.

## QuickChart gate (`chat-chart`)

The `chat-chart` skill defaults to the `local` engine, which keeps the data in PSD AWS. The `quickchart` engine sends the chart specification to a third-party service, so `chooseEngine` refuses it when `--sensitive` is set or when `firstPersonalDataKind` finds a pattern match in the data. The refusal reason tells the caller to drop `--engine quickchart` and render on the host. Requesting `quickchart` by name does not bypass the check.

## Agent behavior rules (`psd-rules`)

`psd-rules` is the agent image's operating-rules document. It is guidance the model reads, not code: it contains no pattern checks, thresholds, or refusal logic. The personal-data refusals on this page are all implemented in the storage broker, `psd-tts`, `chat-chart`, and the credential route, so a change to `psd-rules` alters what the agent is told to do but does not change what the platform allows.

Its personal-data-relevant instructions are:

- Every file is private by default. The agent must not switch to `--to public` on its own. A public link requires the requester to ask for one and to say yes after being told that anyone with the link can open it, and the agent then passes `--public-confirmed` as well.
- `create-document` takes `--visibility private`, and `publish` does not set an audience. The rule is to report the returned `visibilityLevel`, not the one requested.
- For Workspace operations, the agent must not create Drive files as the user, must not share outside the district domain, and must not write into another person's files without that person's yes.

Because these are instructions, a model that ignores them is stopped only by the code gates above. That is why the gates are described as the enforcement points on this page, and `psd-rules` as the explanation of how the agent is expected to use them.

## Tests that cover the gate

- `tests/unit/lib/agent-workspace/public-artifact-personal-data.test.ts` covers the scan rule, the size cap, decoding, and the unreadable and needs-OCR outcomes.
- `tests/unit/lib/agent-workspace/storage-broker-public-artifact-scan.test.ts` covers the broker wiring: the scan runs before promotion, a refusal leaves no public object, the staged version is deleted, and the error names kinds rather than values. Its header describes the issue's acceptance case, a CSV with three student IDs.
- `tests/unit/agent-image-personal-data-ship.test.ts` checks the shared pattern file, the image staging, and the Python loader.
- `infra/agent-image/skills/_shared/personal-data.test.js` loads the canonical file through the JavaScript loader; the loader's comment says `tests/fixtures/personal-data-cases.json` is run through all three loaders so they cannot drift on what the patterns match.
- `infra/agent-image/test_tts_synthesize.py` covers the narration refusal and the Python pattern counts.
- `infra/agent-image/skills/psd-publish-file/publish.test.js` covers how the skill reports `personal_data_detected`.
- `tests/unit/agent-owner-operation-broker.test.ts` and `tests/unit/agent-credentials-route.test.ts` cover the owner-operation broker and the route.

## Operating notes

- To change what is detected, edit `lib/safety/personal-data-patterns.json` and keep its `source` valid in both JavaScript and Python regular expressions. Do not add patterns in a single runtime.
- To change the public-file thresholds, edit `publicFileMinDistinct`. Narration thresholds are separate, and `narrationMinDistinct` is read only by the agent image.
- Raising the public scan budget requires a change to `MAX_PERSONAL_DATA_SCAN_BYTES`. The same constant bounds how much a single upload can pull into the web container.

## Related

- [Agent Platform overview](overview.md) describes the skill system and the credential broker.
- [Nexus Data Handling and Memory Scope](../app-features/nexus-data-handling-and-memory-scope.md) covers data handling in the app, which is separate from the agent-side checks on this page.
