---
type: Subsystem Reference
title: Cognito Token Sync
description: How Cognito identity state reaches AI Studio. Covers NextAuth web session token refresh in auth.ts and the Edge-safe refresh exchange, JIT user-record resolution by cognito_sub, and the per-user refresh-token mirror to Secrets Manager used by agent data access, with failure behavior for each.
tags: [agents, auth, cognito, sessions, jwt, edge-runtime, users, secrets-manager, consent-link, cost]
openwiki:
  roles: [integration, operations]
  change_kinds: [lifecycle, secrets, cost-control]
  source_paths:
    - lib/auth/agent-token-sync.ts
    - auth.ts
    - app/agent-connect-data/page.tsx
    - scripts/agent-workspace/purge-expired-cognito-refresh-secrets.ts
    - infra/agent-image/skills/psd-data/common.js
  symbols: [syncCognitoRefreshForAgent, SyncCognitoRefreshOptions, persistCognitoRefreshSecret, cognitoRefreshSecretId, syncCognitoRefreshForAgentBackground, secretLabel, deleteIfStillExpired]
  test_paths:
    - tests/unit/agent-token-sync.test.ts
    - tests/unit/agent-connect-data-page.test.tsx
    - tests/unit/auth-jwt-callback.test.ts
  invariants:
    - Sign-in never creates the cognito-refresh secret; it only rotates one that already exists.
    - Only the /agent-connect-data consent page passes createIfMissing: true.
    - A missing secret on sign-in returns null and writes nothing.
    - The purge deletes only secrets whose LastChangedDate is older than the cutoff, and re-checks each one immediately before deleting.
  validation_commands:
    - bunx jest --silent agent-token-sync agent-connect-data-page auth-jwt-callback
verified:
  - by: openwiki/0.9.0
    at: 2026-12-28T08:17:09.449Z
sources:
  - id: openwiki-source-03f9da4fd530a6b534a74727
    resource: repo://actions/db/get-current-user-action.ts
  - id: openwiki-source-781c41217a04065d119d100a
    resource: repo://app/agent-connect-data/page.tsx
  - id: openwiki-source-f1b1f400cd530c11899cffa3
    resource: repo://auth.ts
  - id: openwiki-source-41170b30b1df71795cf1d805
    resource: repo://infra/agent-image/skills/psd-data/common.js
  - id: openwiki-source-cc6967c25a7f474b6794428f
    resource: repo://infra/lambdas/agent-router/account-setup.ts
  - id: openwiki-source-4d6937ea85d328f4a9972422
    resource: repo://infra/lambdas/group-sync/index.ts
  - id: openwiki-source-bc200f84daee9756cd4829df
    resource: repo://infra/lib/auth-stack.ts
  - id: openwiki-source-4ba3a0168152e1b11d731bf7
    resource: repo://lib/auth/agent-token-sync.ts
  - id: openwiki-source-cf92f16defd3aaaa4f0d30c8
    resource: repo://lib/auth/cognito-refresh.ts
  - id: openwiki-source-c7db1505b76af5a21db99a83
    resource: repo://lib/auth/resolve-user.ts
  - id: openwiki-source-f9205de2cc71958eced6e2f1
    resource: repo://lib/auth/token-refresh-client.ts
  - id: openwiki-source-9166d99273c429f447e8e564
    resource: repo://middleware.ts
  - id: openwiki-source-a4bedb7db35ce05a485dd24c
    resource: repo://scripts/agent-workspace/purge-expired-cognito-refresh-secrets.ts
  - id: openwiki-source-bcf27f569bfc1f67e3cc47eb
    resource: repo://tests/unit/lib/auth/edge-refresh-boundary.test.ts
generated: { by: "openwiki/0.9.0", at: "2026-12-28T08:17:09.449Z" }
---

# Cognito Token Sync

Cognito identity state reaches the app along three separate paths. Each has its own owner, trigger, and failure behavior:

1. **Web session tokens.** The NextAuth JWT callback in `auth.ts` stores the Cognito access, ID, and refresh tokens in the encrypted session token, and refreshes them when they are near expiry. This path runs in the Edge Runtime as well as Node.
2. **User records.** A Cognito session is resolved to a row in the `users` table by `cognito_sub`. The row is created just in time when it is missing.
3. **Agent refresh-token mirror.** A copy of the user's Cognito refresh token is written to AWS Secrets Manager. The agent runs outside the Next.js web tier and cannot read the session cookie, so it reads this copy instead. This is the largest part of the page and is described in the second half.

Before #1902 every sign-in wrote a mirror secret. Measured in production on 2026-10-12 there were 438 such secrets, 313 of them never read, about $125 a month, and 134 holding refresh tokens that had already expired. The fix made sign-in update-only and moved creation to the consent flow, and a one-off script clears the backlog. The mirror lives in `lib/auth/agent-token-sync.ts`. Its secret is one of the per-user slots listed in the [Infrastructure Overview](../infrastructure/overview.md#secrets-management).

## Flow summary

| Flow | Direction | Trigger | Failure behavior |
|---|---|---|---|
| Web session tokens | Cognito token response → encrypted NextAuth JWT → `session` | Sign-in callback; refresh check on each JWT callback run | Refresh failure returns `null` from the JWT callback, which forces re-authentication |
| User record | Session claims → `users` table | Session-driven actions (`getCurrentUserAction`) and `resolveUserId()` | Role reconciliation is non-fatal; a missing email blocks JIT provisioning in `resolveUserId()` |
| Refresh-token mirror | Cognito refresh token → Secrets Manager | Sign-in and Node-runtime refresh (update-only); `/agent-connect-data` consent (create) | Best-effort. Logged without the token; login is never blocked |

Cognito itself is configured in `infra/lib/auth-stack.ts`. The app client is public (`generateSecret: false`). Access and ID tokens last 12 hours, and refresh tokens last 30 days.

## Web session tokens

### Sign-in

On the first callback with an `account` that carries an `id_token`, `initialCognitoToken()` builds the session token. It reads `sub`, `email`, the display-name claims, and `iat` from the ID token payload, and copies the access, ID, and refresh tokens from the Cognito account. If the ID token cannot be parsed, a fallback token is built from the account and user fields. The fallback lifetime is 12 hours. After a successful build, the same callback starts the background mirror sync described below.

### Silent refresh

Any other JWT callback run goes to `refreshExistingJwt()`:

- If the token has no `expiresAt`, it is kept as is.
- `shouldRefreshToken()` in `lib/auth/token-refresh-client.ts` decides whether to refresh. The threshold is 25% of the token lifetime by default, 40% for streaming, and 50% for polling or other long-running operations. A long operation with a known duration may raise the threshold to cover that duration.
- If the token is still valid and below the threshold, it is returned unchanged.
- If the token has no refresh token, or the refresh fails or throws, the callback returns `null`. The comments in `auth.ts` describe this as forcing re-authentication.
- On success, the new access, ID, and refresh tokens and the new `expiresAt` are merged into the token. The mirror sync runs with the refreshed refresh token.

```mermaid
flowchart TD
  A[JWT callback] --> B{trigger === update?}
  B -- yes --> R[return null: forced re-auth]
  B -- no --> C{account with id_token?}
  C -- yes --> D[initialCognitoToken: build token from ID token claims]
  D --> M1[background mirror sync, update-only]
  D --> T1[return token]
  C -- no --> E{expired or past refresh threshold?}
  E -- no --> T2[return token unchanged]
  E -- yes --> F{refresh token present?}
  F -- no --> R
  F -- yes --> G[refreshCognitoTokens]
  G -- ok --> M2[background mirror sync, update-only]
  G -- failure --> R
  G -- ok --> T3[return refreshed token]
```

*Caption: the mirror sync is started from the Node-side callback and is skipped on the Edge Runtime. A `trigger: "update"` call always returns `null`.*

### Session callback

The `session` callback copies the token's identity into `session.user`, and exposes `accessToken`, `idToken`, and `refreshToken` on the session for server-side use. If the token has already expired, it returns an empty session with blank identity fields, so the caller has to sign in again. The session lifetime is `SESSION_MAX_AGE` in seconds, parsed by `resolveSessionMaxAge()`. Invalid values fall back to 24 hours.

### Refresh exchange

`refreshAccessToken()` in `token-refresh-client.ts` delegates to `refreshCognitoTokens()` in `lib/auth/cognito-refresh.ts`. That module performs the exchange itself:

- It sends an unsigned `InitiateAuth` request with `AuthFlow=REFRESH_TOKEN_AUTH` to the Cognito IDP endpoint. The endpoint is the origin of `AUTH_COGNITO_ISSUER`, which must match the `cognito-idp` host pattern, or it is built from `AWS_REGION`. The request uses `fetch`, has a 10-second timeout, and refuses redirects.
- Concurrent calls for the same subject and refresh token share one in-flight request. Keying on the refresh token too means a revoked session cannot join a sibling session's refresh.
- A per-subject rate limit allows 8 attempts per 90-second window. Polling contexts get 1.5 times that budget. The limit only applies to the Node process that holds the counter, and polling context is only visible on the Node side.
- The refreshed ID token must have the same `sub` as the session. A mismatch is a permanent failure. Cognito normally does not rotate the refresh token, so the existing one is kept unless a non-empty rotated value comes back.
- Every failure is returned as data, never thrown. Cognito errors such as `NotAuthorizedException` are permanent. 5xx responses and throttling are transient. Both lead to `null` at the caller, so the user signs in again. The reason is logged so that a revoked token can be told apart from an outage.
- If `AUTH_COGNITO_CLIENT_SECRET` is set, the refresh fails closed with a configuration error. The exchange only supports a public app client, because it sends no `SECRET_HASH`.

## Edge runtime boundary

`middleware.ts` runs `auth.ts`, so the JWT callback and its helpers are bundled into the Edge Runtime sandbox. Modules on that path must not import `@/lib/logger` (which pulls in `winston`), any `@aws-sdk/*` package, or `node:*` built-ins. Their logging uses `@/lib/auth/edge-logger`, and the refresh uses `fetch`, `URL`, and `atob`. `tests/unit/lib/auth/edge-refresh-boundary.test.ts` walks the import graph to enforce this.

The mirror sync is the one exception the code handles explicitly. `auth.ts` loads `agent-token-sync` with a dynamic import. A static specifier is still bundled into the importing runtime, so the import alone does not create a runtime boundary. The `EdgeRuntime` guard is what stops the Edge sandbox from attempting that load. Any failure is caught, logged as a warning with only the error message, and does not affect login.

Because the sync is skipped on Edge, a refresh driven by middleware does not mirror the refreshed refresh token. The comment in `auth.ts` records this as existing behavior. Initial sign-in and refreshes driven by a Node-runtime `auth()` call do mirror. The consent page is the fallback for users whose token never reached the mirror.

## User records

`resolveUserId()` in `lib/auth/resolve-user.ts` maps a session to a numeric user ID for API routes and pages:

1. Look up `users` by `cognito_sub`. This is the fast path, and it performs no reconciliation so that polling routes do not write on every request.
2. If there is no match, look up by email and link the existing row to the new `cognito_sub`.
3. If there is still no match, create the user. A session without an email is rejected here, because a synthetic address would create bad data in the table. The new user gets the default role, if one applies, and managed roles are reconciled.

`getCurrentUserAction()` in `actions/db/get-current-user-action.ts` is the session-establishment path. It follows the same lookup order, but its provisioning path substitutes `{sub}@cognito.local` when the session has no email. Treat the two paths as different in that respect. On each call it updates `lastSignInAt`, the name fields, and the email when a directory rename changed it. An email uniqueness conflict keeps the last known email and still updates the other fields. It then reconciles managed roles and returns the user with its roles.

Managed (group-sync) roles are reconciled by the hourly group-sync Lambda in `infra/lambdas/group-sync/index.ts`. That Lambda reads Google Cloud Identity directory data, not Cognito. Role reconciliation in the request path is non-fatal, so a database error there does not fail authentication.

## Agent refresh-token mirror

The agent (AgentCore runtime and the container skills) uses the data MCP server on a user's behalf, and it needs that user's Cognito refresh token. The mirror copies the token from the web session into Secrets Manager at a path the agent's IAM role can read. The agent role has `GetSecretValue` on `psd-agent-creds/{env}/*`. The app task role has `CreateSecret` and `PutSecretValue` on `psd-agent-creds/{env}/user/*`. This is a one-way copy. The app writes the secret, and the agent only reads it.

### Secret path and payload

- **Path**: `psd-agent-creds/{environment}/user/{ownerEmail}/cognito-refresh`, built by `cognitoRefreshSecretId()`. The owner email must pass `SAFE_EMAIL_RE`.
- **Payload** (`CognitoRefreshTokenRecord`): `refresh_token`, `obtained_at`, `user_pool_id`, `client_id`, `region`.
- **Creation tags**: `Environment`, `ManagedBy=aistudio`, `OwnerEmail`.

### Two triggers, deliberately asymmetric

| Caller | Options | What it may do | Source |
|---|---|---|---|
| NextAuth JWT callback, initial sign-in and Node-runtime silent refresh | none (`createIfMissing` defaults to `false`) | Rotate an existing secret. Missing secret means no-op. | `auth.ts` → `syncCognitoRefreshForAgentBackground()` |
| `/agent-connect-data` consent page | `{ createIfMissing: true }` | Rotate or create. Only caller that can create. | `app/agent-connect-data/page.tsx` |

`auth.ts` runs the sync in the background and never awaits it. It is skipped on the Edge runtime, and any failure is logged without the token and does not break login. `syncCognitoRefreshForAgent()` also skips when the refresh token or owner email is missing or invalid, and skips local development unless `FORCE_AGENT_TOKEN_SYNC` is set.

### How a user gets a secret

A user who never uses the agent never gets a secret. When the agent needs data access and has no usable token, the `psd-data` skill (`infra/agent-image/skills/psd-data/common.js`, `mintConsentUrl()`) asks the consent-link route for `kind: 'cognito_data'` and sends the link to the user in chat. The consent page then verifies the signed token and the signed-in session, writes the refresh token with `createIfMissing: true`, and only then burns the one-time nonce. A failed write leaves the nonce unburned, so the same link can be retried. The link mechanism is the same signed-link pattern used by [Credential Entry](credential-entry.md), with a different kind.

`/agent-connect-data` is listed as a public path in `middleware.ts`, so the page itself performs the session check. It requires a session whose email matches the token's `sub`.

### Lifecycle

```mermaid
stateDiagram-v2
    [*] --> Absent
    Absent --> Absent: sign-in (update-only, returns null)
    Absent --> Stored: consent page writes with createIfMissing
    Stored --> Stored: sign-in rotates refresh_token via PutSecretValue
    Stored --> Stored: consent page rotates (PutSecretValue succeeds)
    Stored --> Absent: purge --apply deletes an expired secret
```

*Caption: the secret is created only by the consent page. Sign-in rotates it, and the one-off purge is the only deletion path.*

Within `persistCognitoRefreshSecret()`, `PutSecretValue` runs first. On `ResourceNotFoundException` the update-only caller logs at debug and returns `null`. The consent caller falls through to `createRefreshSecret()`. If that create loses a race (`ResourceExistsException`), it retries `PutSecretValue` once.

### Expired-secret purge

`scripts/agent-workspace/purge-expired-cognito-refresh-secrets.ts` is a one-off cleanup for the expired-secret backlog left by the pre-fix sign-in writes. It is modelled on `purge-agent-slot-tokens.ts`. Nothing in the repository calls it: no `package.json` script and no module imports it. The operator runs it by hand with `bunx tsx`, as its header describes.

- **Selection**: lists secrets with the `name` filter, then re-checks the full `…/user/{email}/cognito-refresh` shape locally, because the filter is not anchored.
- **Expiry heuristic**: deletes only secrets whose last write (`LastChangedDate`, falling back to `CreatedDate`) is older than `--max-age-days` (default 31, which is the 30-day user-pool refresh validity plus a day). The heuristic holds only because an active user re-mirrors daily, since the 24-hour session max age forces a Node-side sign-in. If `SESSION_MAX_AGE` is ever raised past the pool's refresh validity, revisit this rule.
- **Keeps**: any secret whose last write is inside the window, whether or not it has ever been read, and any secret with neither timestamp.
- **Race guard**: re-reads each secret with `DescribeSecret` right before `DeleteSecret`, and keeps it if it has been rewritten since the list.
- **Delete mode**: `ForceDeleteWithoutRecovery: true`. A scheduled-for-deletion secret would make the consent `CreateSecret` fail for up to 30 days.
- **Output**: dry run by default, printing secrets only by the random ARN suffix. `--apply` prints counts only. AWS error text is scrubbed of email addresses.

## Invariants

- Sign-in must not provision a mirror secret for a user who has never connected the agent. Keep `createIfMissing` off the sign-in path. `auth-jwt-callback.test.ts` pins that both sign-in paths call the sync with exactly `(email, refreshToken)`.
- Only `/agent-connect-data` may pass `createIfMissing: true`, and it must burn the nonce only after a successful write.
- The purge must never delete a still-valid secret, because that would force a working user back through consent.
- Edge-reachable auth code must not import the Node logger or AWS SDK. `edge-refresh-boundary.test.ts` enforces this.
- A refresh response is accepted only if its ID token `sub` matches the session subject. Otherwise the session is not updated.
- Tokens are never logged. Success and failure lines carry the subject or secret ID, or a sanitized error, and the logger scrubs email addresses from metadata.

## Change guidance

- **Web session refresh**: start with `refreshExistingJwt()` in `auth.ts`, `shouldRefreshToken()` in `token-refresh-client.ts`, and `refreshCognitoTokens()` in `cognito-refresh.ts`. Any new import on this path must stay Edge-safe.
- **Mirror**: start with `syncCognitoRefreshForAgent()` and `persistCognitoRefreshSecret()` in `lib/auth/agent-token-sync.ts`. Change the consent caller in `app/agent-connect-data/page.tsx` only when the consent contract changes.
- **Adding a mirror caller**: decide whether it may create. Creation must stay on an explicit user action. Passing an option from `auth.ts` is a cost regression, and the sign-in test is the guard.
- **Purge changes**: keep the dry-run default and the re-check before delete. Run dev first, as the script header says.
- **Non-goals**: the mirror does not manage the workspace or Google Workspace user slots. Those use separate secrets, such as `google-workspace-user`, described in the [Infrastructure Overview](../infrastructure/overview.md#secrets-management).
- **First-time agent account notice**: `infra/lambdas/agent-router/account-setup.ts` holds the one-time notice that tells a new person their first file must wait while the agent's own Google account is created. It concerns Google account provisioning, not Cognito. The file defines `saveAccountStatus()`, which sends the notice only when the save of a `requested` status succeeds and the previous status was `none`. No other file in the repository imports it, so this page does not treat that notice as part of the Cognito sync flow.

## Focused tests

- `tests/unit/agent-token-sync.test.ts`, `describe("syncCognitoRefreshForAgent")`:
  - rotates an existing secret with `PutSecretValue` and returns the ARN
  - does not create a secret by default when none exists
  - creates the secret with tags when `createIfMissing` is true
  - falls back to `PutSecretValue` when a concurrent create wins the race
  - returns null and writes nothing when no refresh token is supplied
- `tests/unit/agent-connect-data-page.test.tsx`: the consent page calls the sync with `{ createIfMissing: true }`, and a failed write (null ARN) leaves the nonce unburned.
- `tests/unit/auth-jwt-callback.test.ts`, `describe("auth JWT lifecycle")`: forced re-authentication on `trigger: "update"`, initial token construction from ID token claims, and both sign-in paths passing no options to the mirror sync.
- `tests/unit/lib/auth/cognito-refresh.test.ts`: refresh responses, refresh-token rotation, and endpoint allowlisting.
- `tests/unit/lib/auth/edge-refresh-boundary.test.ts`: the Edge import-graph boundary.

## Validation

```bash
bunx jest --silent agent-token-sync agent-connect-data-page auth-jwt-callback
```

This is the narrow check for every change in this area. Run `bun run typecheck` as well when a signature or the `SyncCognitoRefreshOptions` type changes. Changes to the refresh path should also run `cognito-refresh` and `edge-refresh-boundary`.

Conditional, operator-only: the purge script calls AWS and changes production state. Run the dry run only when you need to check the backlog, and keep `--apply` for the operator who owns the account. Agents must not run `--apply`.

```bash
ENVIRONMENT=dev AWS_REGION=us-east-1 bunx tsx scripts/agent-workspace/purge-expired-cognito-refresh-secrets.ts
```

## Related

- [Agent Platform Overview](overview.md) covers the skill catalog and the other consent flows.
- [Credential Entry](credential-entry.md) shares the consent-link route but uses `kind: 'credential_entry'`.
- [Infrastructure Overview](../infrastructure/overview.md#secrets-management) lists the secret naming scheme and the authentication files.
- [Architecture Overview](../architecture/overview.md) places the auth layer within the wider application.
