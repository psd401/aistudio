---
type: Feature Runbook
title: One-Time Credential Entry (#1887)
description: How agents collect a user-held secret, such as a vendor API key or personal token, through a single-use, 15-minute entry link instead of chat. Covers the consent-link mint route, the entry page server action, claim-before-write ordering, and the psd-credentials request_entry skill.
tags: [agents, credentials, security, consent-link, secrets]
openwiki:
  roles: [architecture, domain, operations]
  change_kinds: [security, lifecycle, public-api]
  source_paths:
    - lib/agent-workspace/credential-entry.ts
    - actions/agent-credential-entry.actions.ts
    - app/agent-connect-credential/page.tsx
    - app/agent-connect-credential/_components/credential-entry-form.tsx
    - app/api/agent/consent-link/route.ts
    - lib/agent-workspace/consent-token.ts
    - lib/agent-credentials/name-grammar.ts
    - lib/agent-credentials/broker.ts
    - middleware.ts
    - infra/agent-image/skills/psd-credentials/request_entry.js
    - infra/database/schema/187-agent-credential-entry-consent-kind.sql
    - infra/database/schema/198-agent-consent-request-detail.sql
    - lib/db/schema/tables/agent-workspace-consent-nonces.ts
    - infra/lambdas/agent-workspace-nonce-cleanup/index.ts
  test_paths:
    - tests/unit/agent-credential-entry.test.ts
    - tests/unit/credential-entry-form.test.tsx
    - tests/unit/agent-consent-link-route.test.ts
    - tests/unit/lib/agent-credentials/broker-put-audit.test.ts
    - tests/smoke/agent-credential-entry-token.smoke.ts
    - tests/e2e/agent-credential-entry.spec.ts
    - infra/agent-image/skills/psd-credentials/request_entry.test.js
    - infra/agent-image/skills/psd-freshservice/lib/api.key-missing.test.js
  invariants:
    - A credential-entry link is single-use, expires after 15 minutes, and is bound to the owner in the token sub claim.
    - The nonce is claimed before the secret is written; a refusal before the claim spends nothing.
    - The secret arrives only in a POST body and is never placed in a URL, log line, or return value.
  validation_commands:
    - bun run test:smoke:agent-credential-entry
    - bun run test:skill:credentials
verified:
  - by: openwiki/0.9.0
    at: 2026-12-28T08:17:09.449Z
sources:
  - id: openwiki-source-82011d1f415d0854aea9e374
    resource: repo://actions/agent-credential-entry.actions.ts
  - id: openwiki-source-50ed26e34c43554165a9680b
    resource: repo://app/agent-connect-credential/page.tsx
  - id: openwiki-source-a94ed6fe8fe4405879ddf033
    resource: repo://app/api/agent/consent-link/route.ts
  - id: openwiki-source-51fec8b2af84613d8647a1c5
    resource: repo://infra/agent-image/skills/psd-aistudio/common.js
  - id: openwiki-source-d7e40e1557c7995f779d76b9
    resource: repo://infra/agent-image/skills/psd-credentials/common.js
  - id: openwiki-source-4a2690e1c7b53977a2308a64
    resource: repo://infra/agent-image/skills/psd-credentials/request_entry.js
  - id: openwiki-source-e8de7f20f09752f28ae66092
    resource: repo://infra/agent-image/skills/psd-credentials/request_entry.test.js
  - id: openwiki-source-6b9f6634877ad63aea51bdf5
    resource: repo://infra/agent-image/skills/psd-credentials/SKILL.md
  - id: openwiki-source-358da3554fe7e207bb24f2d4
    resource: repo://infra/agent-image/skills/psd-freshservice/lib/api.js
  - id: openwiki-source-fdeadc95ff3c94339fa989cc
    resource: repo://infra/agent-image/skills/psd-github/SKILL.md
  - id: openwiki-source-63a0ae09f1c82f026f83f2b8
    resource: repo://infra/agent-image/skills/psd-prr/run.js
  - id: openwiki-source-1e596d415facff589a8e501b
    resource: repo://infra/agent-image/SOUL.md
  - id: openwiki-source-aa7dee72bbc53f24fef84cdc
    resource: repo://infra/agent-image/USER.md
  - id: openwiki-source-b6956ea4b04fa5a92b5c73f3
    resource: repo://infra/database/schema/198-agent-consent-request-detail.sql
  - id: openwiki-source-598d1fa73675201d59f0cd1a
    resource: repo://infra/lambdas/agent-workspace-nonce-cleanup/index.ts
  - id: openwiki-source-26291d88253cba1a550f0643
    resource: repo://lib/agent-credentials/broker.ts
  - id: openwiki-source-6cf119151a0a4b6687ec9567
    resource: repo://lib/agent-credentials/name-grammar.ts
  - id: openwiki-source-d8502063ded79361402e3cd9
    resource: repo://lib/agent-workspace/consent-token.ts
  - id: openwiki-source-3e44fbaa1dd4725c2740d70b
    resource: repo://lib/agent-workspace/credential-entry.ts
  - id: openwiki-source-f438128c2a0fabddef2aeaf6
    resource: repo://lib/db/schema/tables/agent-workspace-consent-nonces.ts
  - id: openwiki-source-9166d99273c429f447e8e564
    resource: repo://middleware.ts
  - id: openwiki-source-9156fafe9d7c967bed17ca5c
    resource: repo://tests/smoke/agent-credential-entry-token.smoke.ts
  - id: openwiki-source-763d600ce019fc0585723e2b
    resource: repo://tests/unit/agent-consent-link-route.test.ts
  - id: openwiki-source-38ba2a1f787f82de56562f6f
    resource: repo://tests/unit/agent-credential-entry.test.ts
  - id: openwiki-source-f5e6ff3d5ed05f761247613b
    resource: repo://tests/unit/lib/agent-credentials/broker-put-audit.test.ts
generated: { by: "openwiki/0.9.0", at: "2026-12-28T08:17:09.449Z" }
---

# One-Time Credential Entry

Agents sometimes need a secret that only the user holds, such as a Freshservice API key, a personal AI Studio key, or a GitHub token. Before this path existed, the agent asked the user to paste the value into chat, where it was stored unredacted in `agent_message_content.content_text`. This feature replaces that with a one-time link: the agent mints it, the user types the value into a password field on an AI Studio page, and the value goes straight to the owner-scoped credential broker. The agent never sees the value.

The change is tracked as issue #1887. The feature design note is `docs/features/agent-credential-entry.md`, which this page summarizes for agents and maintainers.

## Flow

A skill that needs a user-held secret, for example `psd-freshservice` exiting with `freshservice_key_missing`, runs `psd-credentials/request_entry.js --name <slot>`. The script calls `requestConsentLink` in `psd-credentials/common.js`, which posts `kind: "credential_entry"` and the slot name to `POST /api/agent/consent-link`. The route persists an open nonce that records the slot name in `request_detail`, signs a token that carries the same name in its `cred` claim, and returns a URL to `/agent-connect-credential`. The agent sends that URL to the user on a line by itself.

```mermaid
sequenceDiagram
    participant Agent
    participant Skill as psd-credentials request_entry
    participant Route as consent-link route
    participant Page as credential entry page
    participant Action as storeCredentialFromEntryLink
    participant Logic as credential-entry module
    participant Broker as AgentCredentialBroker
    Agent->>Skill: request_entry --name slot
    Skill->>Route: POST kind credential_entry with name
    Route-->>Skill: url with 15m signed token
    Skill-->>Agent: url and chat instructions
    Agent->>Page: user opens link
    Page->>Logic: inspectCredentialEntry read only
    Logic-->>Page: ready or refusal
    Page->>Action: user submits value in POST body
    Action->>Logic: submitCredentialEntry
    Logic->>Logic: verify token and session owner
    Logic->>Logic: validate value and storage config
    Logic->>Logic: claim nonce where consumed_at IS NULL
    Logic->>Broker: put owner name value
    Broker-->>Logic: created or rotated
    Logic-->>Action: stored outcome
    Action-->>Page: outcome without value
```

*Mint happens on the skill-to-route leg. The value is only present in the final POST from the page to the action; the agent sees the URL, never the value.*

## Components and symbols

| Layer | Symbol or file | Responsibility |
|---|---|---|
| Name grammar | `CREDENTIAL_NAME_RE`, `isCredentialName` in `lib/agent-credentials/name-grammar.ts` | The one definition of a legal slot name, 1 to 128 letters, digits, dot, hyphen, or underscore. It has no AWS import, so the token layer and the mint route can share it. |
| Token | `signConsentToken`, `verifyConsentToken`, `consentTokenExpiry` in `lib/agent-workspace/consent-token.ts` | A `credential_entry` token carries the slot name in a `cred` claim and expires in `15m`. Other kinds keep the 24-hour expiry. Signing and verifying both fail closed when `cred` is missing or invalid. |
| Mint route | `POST` in `app/api/agent/consent-link/route.ts` (`resolveCredentialName`) | Requires `name` for `credential_entry` and rejects `name` for every other kind. The owner comes from the signed invocation context (`owner` or `scheduled` mode), never from the body; a body containing `ownerEmail`, `userEmail`, or `userId` gets a 400. Mints are limited to 20 per owner per hour across all consent kinds, counted from the nonce table; the 21st returns 429 with `Retry-After: 3600`. The count is not atomic, so concurrent requests can slip slightly past the cap. |
| Nonce table | `psd_agent_workspace_consent_nonces`, migrations `187-agent-credential-entry-consent-kind.sql` and `198-agent-consent-request-detail.sql` | Migration 187 widens the `token_kind` check to include `credential_entry`. Migration 198 adds the nullable `request_detail` column and an owner-and-`created_at` index. The nonce gives single use and feeds the per-owner rate limit. Rows older than `RETENTION_DAYS` (default 7) are deleted daily, in batches of 1000, by the `agent-workspace-nonce-cleanup` Lambda. There is no PKCE verifier because there is no OAuth round trip. |
| Logic | `inspectCredentialEntry`, `submitCredentialEntry` in `lib/agent-workspace/credential-entry.ts` | `inspectCredentialEntry` is read-only and drives the GET render. `submitCredentialEntry` validates, claims, and then writes. The broker is injectable for tests. |
| Server action | `storeCredentialFromEntryLink` in `actions/agent-credential-entry.actions.ts` | Receives the token and value as arguments, reads the session, and delegates to `submitCredentialEntry`. It logs no arguments. |
| Write | `AgentCredentialBroker.put` in `lib/agent-credentials/broker.ts` | Writes `psd-agent-creds/{env}/user/{email}/{name}` and records a write-audit row with a longer retry budget (`CREDENTIAL_AUDIT_RETRY`). |
| UI | `app/agent-connect-credential/page.tsx`, `_components/credential-entry-form.tsx`, `_components/outcome-card.tsx` | A single masked input and outcome cards. The page is off the navigation and is only reached through the link. |
| Auth gate | `middleware.ts` `PUBLIC_PATHS` | `/agent-connect-credential` is intentionally absent, so a live AI Studio session is required. |
| Skill | `request_entry.js` in `infra/agent-image/skills/psd-credentials/` | Mints the link and emits `url`, `credentialName`, `expiresInMinutes`, and chat instructions. It rejects `--value`. |

## Link lifecycle

```mermaid
stateDiagram-v2
    [*] --> Minted: route persists open nonce
    Minted --> Refused: anonymous, wrong user, bad token, or missing row
    Minted --> AlreadyUsed: nonce consumed
    Minted --> Ready: inspect passes
    Ready --> Ready: GET render again
    Ready --> Ready: invalid value, nonce still open
    Ready --> Ready: no storage config, nothing claimed
    Ready --> Claimed: submit wins the conditional update
    Claimed --> Stored: broker put succeeds
    Claimed --> WriteFailed: broker put throws
    Minted --> Expired: token exp passes after 15 minutes
    Stored --> [*]
    WriteFailed --> [*]
    Refused --> [*]
    AlreadyUsed --> [*]
    Expired --> [*]
```

*Rejecting a value before the claim keeps the link open. Once the claim succeeds the link is spent, even if the write fails. The 15-minute limit lives in the token `exp`, not in the nonce row, so every GET and POST re-verifies it.*

## Invariants

- **One person.** `verifyLink` compares the session email to the token `sub`, case-insensitively. A different user gets `wrong-user`. That refusal object carries the expected owner internally, but the page renders a generic message that does not name the owner, because the link may have been forwarded. The mismatch is logged with both addresses so repeated probing is traceable. The write always uses the token owner, never the session address.
- **Expiry is enforced on every request.** Both `inspectCredentialEntry` and `submitCredentialEntry` call `verifyConsentToken`, which rejects an expired `exp`. A form opened at minute 14 and submitted at minute 16 is refused as `invalid-token`, and nothing is claimed.
- **Single use, claim before write.** The nonce is claimed with `UPDATE ... WHERE consumed_at IS NULL RETURNING`, so concurrent submits have one winner. This is the opposite ordering from `/agent-connect-data`, on purpose: a replayable secret form is worse than asking for a second link. A zero-row claim is reported as `already-used` only when the nonce is actually consumed, and as `invalid-token` when the row is gone.
- **Validate before claim.** Empty, too-short (under 8), too-long (over 4096), and placeholder-shaped values are rejected before the claim, so a typo does not cost the link. Slot-specific shape rules run at the same point: `SLOT_PREFIXES` in `lib/agent-workspace/credential-entry.ts` requires the `prr_pat` slot to start with `prr_pat_`, the PSD Public Records token that [psd-prr](overview.md#psd-public-records-psd-prr-1991) uses. Storage configuration is checked before the claim too, so a deployment without `ENVIRONMENT` returns `not-configured` and does not burn links.
- **Secret never leaves the POST body.** It is not in the URL, not in logs, and not in any outcome. `submitCredentialEntry` never echoes it.
- **Audit failure is not a write failure.** Secrets Manager and the audit row cannot share a transaction. `AgentCredentialBroker.put` logs an audit-insert failure after the longer retry budget instead of throwing, so the user is not told a stored credential failed to save.
- **Name is required only for this kind.** The mint route rejects a `name` on OAuth kinds, so a slot name cannot be smuggled into a link that ignores it. `signConsentToken` and `verifyConsentToken` both reject a `credential_entry` token without a valid `cred`.
- **Owner selectors are rejected.** The mint route refuses any body containing `ownerEmail`, `userEmail`, or `userId` with a 400, so the owner comes only from the signed invocation context.
- **Request detail is a label, never a secret.** For a `credential_entry` link the nonce row's `request_detail` holds the slot name; for a `user_account` link asked for with `reason: "scope-upgrade"` it holds `scope-upgrade`; otherwise it is null. The route's comment says agent-cron reads it to decide whether a paused schedule must wait for its owner. The value is typed into the form, not stored on the row, so the secret never reaches this column.
- **Cleanup can erase a link.** The nonce cleanup deletes rows by `created_at`, not by `consumed_at` or token expiry. A link whose row has been deleted resolves to `invalid-token` at inspect or submit, even though its signature still verifies.
- **Agent prompts never ask for paste.** `USER.md`, `SOUL.md`, and the `psd-credentials`, `psd-freshservice`, `psd-aistudio`, `psd-github`, and `psd-prr` skill docs tell the agent to mint a link and not to store a pasted value with `put.js`, because `--value` puts plaintext into the tool-call record.

Middleware keeps `/agent-connect-credential` out of `PUBLIC_PATHS`, unlike `/agent-connect`. Matching is by path segment (exact path or a `/` descendant), so the public `/agent-connect` entry does not cover `/agent-connect-credential`. This rule must stay: a signed token alone proves integrity, not who opened it, so the session is the second factor. The page source states the same rule.

## Failure handling

Each failure leaves the link in a known state. The rule is that the link is spent only when a write has been attempted.

| Failure | Outcome | Link state |
|---|---|---|
| Inspection throws (database read error on GET) | Page shows "Something went wrong on our side" and asks the user to reload | Open; inspection never claims |
| Missing, tampered, expired, or wrong-purpose token | `invalid-token` ("not valid, or it expired") | Untouched |
| Nonce row missing at inspect or submit | `invalid-token` | Nothing to spend |
| Deployment without storage config | `not-configured`; the form says the problem is on the AI Studio side | Open; checked before the claim |
| Empty, short, long, placeholder, or wrong-prefix value | `invalid-value` with a reason; the form re-renders | Open |
| Claim query throws | The action returns an error result and the form shows a failure message | Open, since no row was updated |
| Broker write throws after the claim | `write-failed`; the user is asked for a new link | Spent |
| Write succeeds but the audit insert fails | Logged after the longer retry budget; still `stored` | Spent |

## Agent-side contract

The skill side is `psd-credentials/request_entry.js`. It validates the name, refuses `--value` when a value is supplied, and calls `requestConsentLink` in `common.js`, which forwards to the relay at `/api/agent/consent-link`. The agent must send `url` on a line by itself, with no markdown, parentheses, or trailing period, because markdown corrupts the JWT in Google Chat. The `psd-freshservice` missing-key prompt (`promptForKey` in `lib/api.js`) emits an `entryLinkCommand` with no `storeCommand` and no `%%VALUE%%` marker.

The PRR path is a second caller. The `psd-prr` skill mints a `credential_entry` link with `name: "prr_pat"` when the PRR token is rejected. The cron Lambda's `mintOwnerConsentLink` in `infra/lambdas/agent-cron/index.ts` posts a consent body to the same route for a schedule's failure DM; see [Schedule Failure Streaks and Owner Notices](schedule-failure-notices.md#prr-token-failures).

## Change navigation

- **Start in** `lib/agent-workspace/credential-entry.ts`. The claim and write ordering lives in `submitCredentialEntry`, and the refusal branches live in `verifyLink` and `inspectCredentialEntry`.
- **Name rules** belong only in `lib/agent-credentials/name-grammar.ts`. Do not copy the regex into a skill or route, because drift surfaces only after the user has typed a secret.
- **Expiry** is set by `consentTokenExpiry` in `consent-token.ts`. The 15-minute window is asserted by the Bun smoke, not by jest, because `jose` is ESM-only and cannot be transformed by `next/jest`.
- **Adding a consent kind** touches the `ConsentTokenKind` union, `CONSENT_TOKEN_KINDS`, the route's `Kind` and `ALLOWED_KINDS`, `resolveConsentPath`, the DB `token_kind` check (new migration, plus `infra/database/migrations.json`), and the schema type in `lib/db/schema/tables/agent-workspace-consent-nonces.ts`. Migration 187 is the most recent example of this seam.
- **Do not** add `/agent-connect-credential` to `PUBLIC_PATHS` or move the claim after the write. Both change the security model described above.

## Tests

Each row is a behavior and its narrowest test location.

| Behavior | Test location |
|---|---|
| Owner sees the form; case-insensitive owner match; anonymous visitor asked to sign in without touching the nonce; a wrong user is refused without touching the nonce | `tests/unit/agent-credential-entry.test.ts`, suite `inspectCredentialEntry` |
| Spent link reports `already-used`; unknown nonce reports invalid | same file, `inspectCredentialEntry` |
| Identity on submit: value stored under the token owner, wrong user and anonymous submit write nothing | same file, `submitCredentialEntry — identity` |
| Single use: reused link writes nothing; claim happens before the broker write; a broker throw leaves the link spent | same file, `submitCredentialEntry — single use` |
| Deployment without storage config refuses before the claim | same file, `refuses to spend the link when the deployment cannot store secrets` |
| Over-long and non-string values are rejected without spending the link; the value is never echoed | same file, `submitCredentialEntry — value validation` |
| `prr_pat` values need the `prr_pat_` prefix; other slots have no prefix rule | same file, `submitCredentialEntry — PRR personal access token (prr_pat)` |
| Form masks input, sends only the token and value, shows outcomes, and blocks duplicate in-flight submits | `tests/unit/credential-entry-form.test.tsx` |
| Consent-link route mints a `credential_entry` link, requires `name`, rejects `name` on OAuth kinds, and needs signed context | `tests/unit/agent-consent-link-route.test.ts`, suite `credential_entry` |
| Real sign and verify: 15-minute expiry, tampering, and missing `cred` fail | `tests/smoke/agent-credential-entry-token.smoke.ts` |
| Broker write audit uses the longer retry budget and still reports stored after retries are spent | `tests/unit/lib/agent-credentials/broker-put-audit.test.ts` |
| Browser guard tier: anonymous redirect, signed link cannot bypass sign-in, owner gets a password field, spent and other-user links show no input | `tests/e2e/agent-credential-entry.spec.ts` (needs a running app; see [Validation](#validation)) |
| Skill: mints the link, tells the agent not to ask for paste, refuses `--value`, fails closed | `infra/agent-image/skills/psd-credentials/request_entry.test.js` |
| Freshservice missing-key prompt sends an entry link and has no paste instruction | `infra/agent-image/skills/psd-freshservice/lib/api.key-missing.test.js` |

A successful write of a valid value is not covered end to end. The broker writes to AWS Secrets Manager, which local development does not have, so the success path is pinned by the unit tests. The valid-value round trip is checked by an agent after deployment.

## Validation

Narrow checks, in increasing scope:

```bash
bun run test:smoke:agent-credential-entry
bun run test:skill:credentials
bunx jest --silent tests/unit/agent-credential-entry.test.ts tests/unit/credential-entry-form.test.tsx tests/unit/agent-consent-link-route.test.ts
```

The E2E guard spec needs a running app and is conditional. Run it only when the page, the action, or the middleware changes:

```bash
PLAYWRIGHT_BASE_URL=http://localhost:3000 bunx playwright test tests/e2e/agent-credential-entry.spec.ts
```

Changes to the `token_kind` check or migration 187 also need a database check, and changes to the consent route or entry types should run `bun run typecheck` before commit, as the root rules require. The `psd-freshservice` prompt test is run with `cd infra/agent-image/skills/psd-freshservice && bun run test`.

## Related

- [Agent Platform Overview](overview.md) covers the skill catalog and the other consent and delivery flows that share the signed-link pattern.
- CI runs the skill and smoke checks as steps in `.github/workflows/ci.yml`, next to the other skill gates.
- [Data Models Overview](../data-models/overview.md) lists the consent nonce table that this feature widens.
