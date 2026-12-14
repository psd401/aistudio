---
type: "Reference"
title: "API Integration: REST v1, OAuth2/OIDC, MCP, Scopes"
openwiki_generated: true
verified:
  - by: openwiki/0.9.0
    at: 2026-12-14T08:21:03.451Z
sources:
  - id: openwiki-source-164e2da859b5277df81c7d94
    resource: repo://.github/workflows/ci.yml
  - id: openwiki-source-8037e2358a2c4f9b2c722a11
    resource: repo://AGENTS.md
  - id: openwiki-source-13bebe41f9819c62ffbbf607
    resource: repo://app/api/v1/agents/delegated-token/route.ts
  - id: openwiki-source-9b6f15ccea96f5cb113618b5
    resource: repo://app/api/v1/assistants/%5Bid%5D/execute/route.ts
  - id: openwiki-source-de585b3c56c9f62e371b4d19
    resource: repo://app/api/v1/content/%5Bid%5D/publish/route.ts
  - id: openwiki-source-15f32ab9f27e3b660444ce77
    resource: repo://app/api/v1/content/%5Bid%5D/visibility/route.ts
  - id: openwiki-source-9bf2eb0e1a40a8aaa4d1dbf3
    resource: repo://infra/database/schema/189-openclaw-repository-write-scopes.sql
  - id: openwiki-source-477de436546ec7c7937e5b9a
    resource: repo://infra/database/schema/191-atrium-capture-execute-scope.sql
  - id: openwiki-source-06b56cb860f4cd4534e91399
    resource: repo://lib/api-keys/scopes.ts
  - id: openwiki-source-064ac5303bbcbc7fab2557fd
    resource: repo://lib/api/auth-middleware.ts
  - id: openwiki-source-59910e9a041838e7dae47266
    resource: repo://lib/api/rate-limiter.ts
  - id: openwiki-source-6ffa3cfb03cf13999cd166d3
    resource: repo://lib/api/with-api-auth.ts
  - id: openwiki-source-7b57c5d11055f9eba665f933
    resource: repo://lib/content/rest.ts
  - id: openwiki-source-e4cd81ac54fc321df96d6cff
    resource: repo://lib/content/surface-helpers.ts
  - id: openwiki-source-3eea96bd38bb7eca88fd255a
    resource: repo://lib/mcp/jsonrpc-handler.ts
  - id: openwiki-source-8b6ca50bf9c1ccf0822a46f5
    resource: repo://lib/mcp/tool-registry.ts
  - id: openwiki-source-d0b005b45bc0f885bb2a1eb8
    resource: repo://lib/oauth/first-party-grants.ts
  - id: openwiki-source-a2d19698b0256c87cb376be6
    resource: repo://lib/oauth/oauth-scopes.ts
  - id: openwiki-source-5edbed5492f107698c0d0e9a
    resource: repo://lib/oauth/openclaw-client.ts
  - id: openwiki-source-d64991d1180b96c666ff7ef7
    resource: repo://lib/tools/catalog/catalog.ts
  - id: openwiki-source-4d4e1e83afa581e25f836874
    resource: repo://lib/tools/catalog/manifest.ts
  - id: openwiki-source-7ee273ca7e9042bec0300b3d
    resource: repo://lib/tools/catalog/sync.ts
  - id: openwiki-source-64dc829db5cf63af5bafa241
    resource: repo://lib/tools/catalog/version-resolver.ts
  - id: openwiki-source-5b54a58d1b51cd490b0e7162
    resource: repo://package.json
  - id: openwiki-source-7a30b22cf5bfbfb7e48fcf4d
    resource: repo://scripts/openapi/generate-from-catalog.ts
generated: { by: "openwiki/0.9.0", at: "2026-12-14T08:21:03.451Z" }
---


# API Integration: REST v1, OAuth2/OIDC, MCP, Scopes

AI Studio exposes four cooperating parts to external callers: the REST API under `/app/api/v1/`, the OAuth2/OIDC provider under `/lib/oauth/`, the MCP JSON-RPC endpoint at `/app/api/mcp/route.ts`, and the scope definitions that gate all of them. Scopes are the authorization language for API and MCP callers. UI features are gated by capabilities instead, and the two are kept separate on purpose.

## Scopes versus capabilities

- API and MCP endpoints are gated by scopes: `requireScope` on REST routes and the catalog's `requiredScopes` on MCP and internal dispatch. `hasCapabilityAccess` gates UI features and must not gate `/api/v1` endpoints.
- There is one documented, bounded exception. `assertContentAuthoringCapability` in `/lib/content/surface-helpers.ts` checks the `atrium-content` capability only when the caller is a browser session. Its comment states that `api_key` and `jwt` callers are purely scope-gated and that the exception must not be extended to them.
- The repository write MCP tools additionally re-check the live `knowledge-repositories` capability inside the MCP handlers. Holding the scope is necessary but not sufficient for them (see [API key scopes](#api-key-scopes)).

## Authentication and request pipeline

Every `/api/v1` handler is wrapped by `withApiAuth` in `/lib/api/with-api-auth.ts`. The wrapper runs three steps in order: authenticate, rate-limit, then call the handler. The handler receives the resolved `[param]` values as a plain object. The wrapper then sets `X-Request-Id` and the rate-limit headers on the response and records usage.

```mermaid
flowchart TD
    A["Incoming request"] --> B{"Authorization Bearer present?"}
    B -- "no" --> S["Session lookup, scopes derived from roles"]
    B -- "sk- prefix" --> K["validateApiKey, scopes from the key row"]
    B -- "other token" --> J["JWKS verify with issuer and audience"]
    J --> P{"delegated_for claim?"}
    P -- "no" --> Q["Persisted OIDC token check: jti, client, expiry, scope snapshot"]
    P -- "yes" --> D["Stateless delegated token path"]
    K --> R["Rate limit reservation"]
    Q --> R
    D --> R
    S --> R
    R --> H["Route handler with requireScope"]
```

*Caption: the authentication dispatch in `authenticateRequest`, followed by the rate-limit reservation that every authenticated request passes through.*

The three authentication modes:

1. **API key** (`Authorization: Bearer sk-...`). The key is validated, the owning user is resolved, and the key's scopes become the auth context. `last used` is updated asynchronously. Invalid keys and keys whose user cannot be found both return `401 INVALID_TOKEN`.
2. **OIDC access token** (any other Bearer value). The JWT is verified against the JWKS with both `issuer` and `audience` set to the issuer. Because ID tokens carry `aud` equal to the client id, this rejects token-confusion replays. The `sub` claim must be a canonical decimal user id. For ordinary tokens, the persisted `oauth_access_tokens` row must still be unrevoked and unexpired, its client must be active, and the scope set in the token must equal the persisted snapshot. Tokens with a `delegated_for` claim (minted by the agent delegation route) skip this stateful check. The `delegated_for` value becomes `delegatedForUserId`. Trust is never inferred from the RFC 8693 `act` claim.
3. **Session cookie** (no Bearer header). `getServerSession` resolves the user, and scopes come from `getScopesForRoles`. Administrators receive every scope. Other roles receive only their mapped scopes, so a student session cannot satisfy admin-only scopes. Missing or unknown sessions return `401 UNAUTHORIZED`.

Scope checks happen in the route. `requireScope` returns `403 INSUFFICIENT_SCOPE` with `Missing required scope: <scope>`. The API key path does not bypass role-based checks in the services the route calls.

### Rate limiting

`checkRateLimit` in `/lib/api/rate-limiter.ts` reserves one slot per request before dispatch. It serializes per principal with a PostgreSQL advisory transaction lock and counts reservations in a sliding 60-second window. The principal is the authentication type plus the key id, client id, or user id. The limit is the key's `rate_limit_rpm` when set, otherwise 60, or the value of `API_RATE_LIMIT_DEFAULT_RPM` when that environment variable is a positive integer. The file header describes the limiter as shared by every authentication mode, and the code applies it to session, OAuth, and JWT principals as well as API keys. The doc comment on `checkRateLimit` is stale and still says it applies only to `api_key` auth. When the limit is exceeded the response is `429` with `Retry-After` and `X-RateLimit-*` headers. If the limit check itself fails, the request is denied.

### Response conventions

- Errors use `createErrorResponse`: `{ error: { code, message, details? }, requestId }` with an `X-Request-Id` header.
- Successful responses are `{ data, meta: { requestId } }` through `createApiResponse`.
- List endpoints use cursor pagination. Pass `cursor` from the previous response's `meta.nextCursor`.

## REST API v1

**Location**: `/app/api/v1/`

**OpenAPI specification**: `/docs/API/v1/openapi.yaml`. The human-readable reference is `/docs/API/v1/context-graph.md`.

### Documentation rule

Adding or changing an `/api/v1` endpoint requires updating both `docs/API/v1/openapi.yaml` and `docs/API/v1/context-graph.md`, as stated in `AGENTS.md`. Include request and response examples, error codes, and auth and scope requirements. Tool-derived REST bindings come from `TOOL_MANIFEST` through the generator, so a manifest `rest` binding is also part of the documented surface.

The generator, `scripts/openapi/generate-from-catalog.ts`, writes the tool-endpoint portion of the spec to `docs/API/v1/generated/tool-catalog.openapi.json`. `bun run openapi:generate` regenerates it, and `bun run openapi:check` (the `openapi:check` script in `package.json`) exits non-zero when the committed file drifts from the manifest. CI runs `openapi:check` in `.github/workflows/ci.yml`, so a manifest change that is not regenerated fails the build. The hand-written `openapi.yaml` and `context-graph.md` are not covered by this check, so they still need manual review under the rule above.

### Key endpoint categories

| Category | Path | Purpose |
|----------|------|---------|
| **Health** | `/api/v1/health` | Service health checks |
| **Context Graph** | `/api/v1/graph` | Node, edge, decision, and package operations for decision capture |
| **Assistants** | `/api/v1/assistants` | List, import, read, replace, fork, conversations, and execute assistants |
| **Jobs** | `/api/v1/jobs/{jobId}` | Async job polling and cancellation |
| **Content** | `/api/v1/content` | Atrium content objects, versions, assets, source, publishing, collections, and OKF import and export (Issue #1055) |
| **Content Visibility** | `/api/v1/content/{id}/visibility` | Read an object's visibility level and grant entries, and set them (#1763) |
| **Repositories** | `/api/v1/repositories` | List, describe, search, read source, list changes, and presigned item uploads |
| **Agents** | `/api/v1/agents/delegated-token` | Delegated token minting for autonomous agents (Epic #1059) |
| **Tools** | `/api/v1/tools/{identifier}` and `/api/v1/tools/{identifier}/versions/{n}` | Tool catalog inspection, including pinned versions (#927) |
| **Voice** | `/api/nexus/voice` | Nexus voice routes, outside the `/api/v1` surface |

#### Assistant Execution API

**Endpoint**: `POST /api/v1/assistants/{id}/execute`, handler `POST` in `/app/api/v1/assistants/[id]/execute/route.ts`. The request contract is in `/docs/API/v1/openapi.yaml` and `/docs/API/v1/context-graph.md`. The polling side is `/docs/API/v1/assistant-execution.md`.

The route has two response modes, chosen by the `Accept` header. `Accept: application/json` without `text/event-stream` selects async mode. The route returns `202` with a `jobId`, status `pending`, and a `pollUrl` (`/api/v1/jobs/{jobId}`). Any other `Accept` value gets the SSE stream from `executeAssistant`.

**Order of checks.** Each step can end the request before any job or stream exists.

1. **Catalog state and scope** (`requireExecuteScope`). If the catalog row `assistants.execute` exists and is inactive, the route returns `404 NOT_FOUND`, so a disabled tool looks the same as a missing one. The per-assistant scope `assistant:{id}:execute` short-circuits the check. Otherwise every REST scope the catalog declares must be held, with all-of semantics. Today that is `assistants:execute`.
2. **Access and grants** (`verifyAssistantAccess`, `verifyAssistantResourceGrants`). API-key and JWT callers must reach an approved assistant. Session callers are not required to have approval.
3. **Assistant and model.** The assistant must exist, or the route returns `404`. Its final prompt, ordered by `position`, must have a `modelId`. Otherwise it returns `400 CONFIGURATION_ERROR` "Assistant has no model configured" in both modes.
4. **Repository ACL preflight** (`preflightAssistantRepositoryAccess`). An inaccessible binding returns `403 REPOSITORY_BINDING_INACCESSIBLE`. A repository that is not searchable yet returns `409`.
5. **Body.** The body is parsed with a 128 KB limit and checked by `validateExecutionInputs`.
6. **Input preparation.** `prepareAssistantExecutionInputs` resolves owner-bound temporary repositories, and `assertRepositoriesSearchable` checks readiness. Readiness failures map to `403` or `409`. Invalid temporary repository inputs map to `400 VALIDATION_ERROR`. Async mode reuses this same preparation in the background run, so no job is created for an unavailable source.

```mermaid
sequenceDiagram
    participant C as API client
    participant R as POST execute route
    participant P as prepareAssistantExecutionInputs
    participant J as jobManagementService
    participant S as executeAssistantForJobCompletion
    C->>R: POST /api/v1/assistants/{id}/execute
    R->>R: authorizeExecution (catalog state, scope, ACL, final prompt model)
    R->>P: prepare temporary repository inputs, assert searchable
    alt Accept: application/json
        R->>J: createJob(modelId = finalPromptModelId, modelIdString "pending")
        R-->>C: 202 jobId, status pending, pollUrl
        R--)S: background run (not awaited)
        S-->>J: completeJob or failJob
        C->>J: GET /api/v1/jobs/{jobId}
    else streaming (text/event-stream)
        R->>S: executeAssistant
        S-->>C: SSE stream
    end
```

*Caption: the v1 execute route admits both modes through the same checks. Only the async branch creates a polling job.*

**Async job record.** `handleAsyncExecution` calls `jobManagementService.createJob` with `modelId: finalPromptModelId`, `modelIdString: "pending"`, and `source: "assistant_execution"`. A background task then runs `executeAssistantForJobCompletion` and calls `completeJob`, or `failJob` on error. The job's `modelId` is bookkeeping only: each prompt still runs on its own model. The job record must hold a real model row because `ai_streaming_jobs.model_id` is a NOT NULL foreign key and `createJob` rejects falsy IDs. An earlier version used `modelId: 0`, so every async call failed with `400 "Field is required"`. That was fixed in #2033, and the unit test in `tests/unit/api/assistant-v1-execute-runtime-inputs.test.ts` guards it.

**Focused tests**: `tests/unit/api/assistant-v1-execute-runtime-inputs.test.ts`, describe `v1 async assistant runtime repository inputs` (preparation before job creation, the case "creates the polling job with the final prompt's model, never 0", and the repository-rejection cases), and describe `v1 streaming assistant execution coordination`. `tests/unit/api/assistant-import-openapi-contract.test.ts` is the unit test that reads the v1 docs.

**Minimal validation**: `bunx jest --silent tests/unit/api/assistant-v1-execute-runtime-inputs.test.ts`. After changing the OpenAPI or context-graph text, also run `bunx jest --silent tests/unit/api/assistant-import-openapi-contract.test.ts`. Run the full suite only if the shared execution service changes, because the route depends on it (see [Assistant Architect execution](../app-features/overview.md)).

#### Content Publishing API

**Endpoint**: `POST /api/v1/content/{id}/publish`, handler in `/app/api/v1/content/[id]/publish/route.ts`. It requires `content:publish_internal`.

The publish endpoint makes content Live: it pins the version, gives it a reader page, and adds it to retrieval. **Publishing does not change audience.** Audience is controlled by the object's visibility level.

**Request**:
- `destination` is optional and defaults to `intranet`. The accepted values are `intranet`, `public_web`, `schoology`, `google`, and `okf`. `intranet` and `public_web` are aliases for the same Live state.
- `visibility` is not accepted. Use `PATCH /content/{id}/visibility` instead.
- An `If-Match` header is parsed as a content ETag precondition. The mutation runs through `runIdempotentMutation`, and the destination alias is normalized into the idempotency request hash.

**Response**:
- `readerUrl` returns `/p/{slug}` for public objects and `/c/{slug}` otherwise. Relay it verbatim.
- `destination` reports the normalized value that was actually written. For the live surface this is always `intranet`.

**Public-publish gate.** The public gate uses the token's explicit `content:publish_public` scope (`hasPublishPublicScope`). A session's wildcard scope does not grant it. Admin humans pass through `req.isAdmin` inside the service. When the service requires approval, the route returns HTTP `202` with a structured `approval_required` body instead of an error. The shared mapping lives in `/lib/content/rest.ts`.

**Key sources**:
- `/docs/API/v1/openapi.yaml`: full schema
- `/docs/API/v1/context-graph.md`: the publish gate explanation (§26.4)
- `/lib/content/publish-service.ts`: implementation

#### Content Visibility API (#1763)

**Endpoint**: `GET /api/v1/content/{id}/visibility` and `PATCH /api/v1/content/{id}/visibility`.

Returns an object's visibility level plus the actual grant entries, so callers can manage audiences safely.

- `GET` requires `content:read`, and the caller must hold EDIT permission on the object, not only VIEW. The grant list names every principal with access, including numeric user IDs behind `user` grants, so a viewer must not be able to enumerate the audience. This matches the UI's `getVisibilityAction` behavior.
- `PATCH` requires `content:update`. Its `grants` parameter REPLACES the entire grant list and does not append. Widening to `public` additionally requires `content:publish_public`, which is enforced inside `visibilityService.setLevel`.

```json
{
  "id": "uuid",
  "visibility": {
    "visibilityLevel": "group",
    "grants": [
      { "kind": "role", "value": "staff" },
      { "kind": "building", "value": "GHS" }
    ]
  }
}
```

**Why this exists**: before #1763, API consumers had to guess the grant list, and a wrong guess silently revoked access. The GET endpoint lets agents and scripts read the current list before they modify it.

**Grant types**:

| Kind | Value Format | Validation |
|------|--------------|------------|
| `role` | Role name | Must be valid role |
| `building` | Building code | Alphanumeric |
| `department` | Department name | String |
| `grade` | Grade level | String |
| `group` | Group email | Email format required, must exist in synced groups |
| `user` | Numeric user ID | Positive integer, must exist in users.id |

**Grant target existence (#1777)**: `user` and `group` grants are checked to exist before they are stored. The grant is rejected with a 400 error if a `user` references a missing or out-of-range ID (Google directory personIds are rejected explicitly), or if a `group` references an email that the hourly group sync has not yet imported. Such a group requires a `pick` rule in Admin → Groups. `role`, `building`, `department`, and `grade` are not existence-checked. Role matches by name, and the others are free-text attributes.

**Key sources**:
- `/app/api/v1/content/[id]/visibility/route.ts`: GET and PATCH implementations
- `/lib/content/visibility-read.ts`: shared `readVisibilityForEdit()` helper
- `/docs/API/v1/openapi.yaml`: `getContentVisibility` operation schema

#### Artifact Content CSP

When creating artifacts through the REST API (`POST /api/v1/content` with `kind: "artifact"`), the body renders in a cross-origin sandbox under a strict Content Security Policy:

- **Inline scripts and styles** are permitted and are the intended way to build artifacts.
- **External scripts** are allowed only from the deployment's CDN allowlist, `atriumAllowedArtifactCdns` in `infra/cdk.json`. The current value is `https://cdnjs.cloudflare.com`. Every entry widens the policy for every artifact.
- **Network requests** are blocked. `connect-src` is `'none'`, so there is no fetch, XHR, or WebSocket.
- **Silent failures**: external scripts from non-allowlisted origins load silently, and the page renders with that feature dead.

The OpenAPI spec deliberately omits the origin list to avoid stale documentation. For the live allowlist, see the `create_artifact` MCP tool description or `infra/cdk.json`. For infrastructure details, see **[infrastructure/overview.md](../infrastructure/overview.md#atrium-sandbox-configuration)**.

### Rate limits and pagination

These are described under [Authentication and request pipeline](#authentication-and-request-pipeline). Clients should honor `Retry-After` on `429` responses.

---

## OAuth2/OIDC Provider

**Location**: `/lib/oauth/`

AI Studio includes an OAuth2/OIDC provider built on `oidc-provider` (Issue #686) for third-party and first-party application authorization.

### Key components

| Module | Purpose |
|--------|---------|
| `/lib/oauth/oidc-provider-config.ts` | OIDC provider configuration with node-oidc-provider |
| `/lib/oauth/first-party-grants.ts` | First-party grant policy, scope partitioning, and consent policy |
| `/lib/oauth/drizzle-adapter.ts` | Drizzle adapter for OAuth token and client storage |
| `/lib/oauth/jwt-signer.ts` | KMS-backed JWT signing |
| `/lib/oauth/oauth-scopes.ts` | Scope definitions and mappings |
| `/lib/oauth/openclaw-client.ts` | Scopes requested by the first-party OpenClaw client |
| `/lib/oauth/delegated-token.ts` | Short-lived delegated token minting for agents |

### Supported grant types

- **Authorization Code**: interactive user login flow, with PKCE for public clients.
- **Client Credentials**: machine-to-machine access. Tokens without a user are persisted only when `ATRIUM_SYSTEM_USER_ID` is a valid positive integer.
- **Delegated Token**: agent-initiated short-lived tokens (Atrium §26.1). See the next section.

### Delegated agent tokens

`POST /api/v1/agents/delegated-token` (`/app/api/v1/agents/delegated-token/route.ts`) lets an autonomous agent exchange its own JWT for a short-lived token that acts for a named human. The caller must hold `content:delegate`, authenticate as a JWT whose client maps to an active `agent_identities` row, and not already be delegated, so re-delegation is impossible. The minted scope is the requested scope intersected with the agent's content scopes and the user's role-derived content scopes. `content:delegate` is never included in a minted token. The token is stateless and is signed by the same OIDC signer. Its TTL, `DELEGATED_TOKEN_TTL_SECONDS`, is the mitigation for non-revocability.

### First-party clients and grants

`/lib/oauth/first-party-grants.ts` is the only place that grants first-party trust. Trust comes solely from the persisted `is_first_party` client metadata flag. Client names, application type, redirect shape, and requested scopes do not imply it.

- `partitionRegisteredFirstPartyScopes` intersects the requested scopes with the client's registered `allowed_scopes`, then splits them into OIDC, `content:*`, and `assistants:execute` buckets. Unregistered scopes are dropped.
- `createFirstPartyLoadExistingGrant` builds or updates the oidc-provider grant for a first-party client with those buckets. It keeps the login prompt when no account is present, and it rejects an existing grant whose principal does not match the account and client.
- `createOAuthInteractionPolicy` keeps the default login and consent policy with two narrow changes. The OIDC-scope check considers only real OIDC scopes, and the native-client re-consent prompt is skipped for explicitly trusted first-party clients. Scopes for the API resource server are still checked against the grant.

### OAuth-advertised scopes

`/lib/oauth/oauth-scopes.ts` is the single source of truth for scopes the provider advertises.

- Standard OIDC scopes are `openid`, `profile`, `email`, and `offline_access`. Public authorization-code clients must always include `openid`, `profile`, and `offline_access` (`withPublicClientRequiredScopes`).
- `RESOURCE_SERVER_SCOPES` advertises the API resource server scopes: every `mcp:*`, `content:*`, `platform:*`, and `repositories:*` scope, plus `assistants:execute`.
- The other API key scopes, such as `chat:*`, `graph:*`, `documents:*`, `models:read`, `tools:read`, and `assistants:read`, `assistants:write`, and `assistants:list`, are not advertised to OAuth clients. An OAuth client cannot manage assistants.

Focused tests: `tests/unit/lib/oauth/oauth-scopes.test.ts` asserts the advertised set, including `assistants:execute` and the absence of the other assistant scopes. Run it with `bunx jest --silent tests/unit/lib/oauth/oauth-scopes.test.ts`. Run `bun run openapi:check` alongside it when the tool manifest changes.

### OpenClaw client scopes (migration 189)

The first-party OpenClaw client that agents connect through requests `AISTUDIO_OPENCLAW_SCOPES` from `/lib/oauth/openclaw-client.ts`. These are `openid`, `profile`, `email`, `offline_access`, `platform:read`, the `repositories:list`, `repositories:read`, `repositories:search`, and `repositories:changes` read scopes, and the write scopes `repositories:write` and `repositories:create`. The OIDC provider rejects an authorization request that asks for a scope not listed in the registered client's `allowed_scopes`, so the two must stay in step. Migration 189 (`/infra/database/schema/189-openclaw-repository-write-scopes.sql`) widened that column with `repositories:write` and `repositories:create` (#1907).

- The migration is only permission to request a scope. Each write is still checked on the server. Repository creation is gated by the live `knowledge-repositories` capability, and adding an item requires owner or administrator rights on the target repository.
- The migration updates only the first-party client, and only when its current `allowed_scopes` set equals the pre-change set. Containment in both directions is used instead of array equality, because JSONB array equality is order-sensitive. An administrator-modified client is therefore not overwritten, and re-running the migration is a no-op.
- Access tokens keep the scope snapshot they were issued with. An already-connected user must reconnect to obtain the new scopes. The `psd-aistudio` skill's insufficient-scope hint prints that remediation.
- Changing the constant without a migration, or the migration without the constant, produces either a rejected consent request or a scope the client is not asked for. Keep both together. Tests: `/tests/unit/openclaw-repository-write-scopes-migration.test.ts`.
- Historical rationale: `docs/learnings/workflow/2026-10-15-oauth-scope-add-requires-code-and-migration-in-order.md` (ordering of the code and migration change) and `docs/learnings/database/2026-10-15-jsonb-array-equality-order-sensitive-migration-guard.md` (why the migration's guard uses set containment instead of array equality).

### Atrium Capture execute scope (migration 191)

The two first-party Atrium Capture OAuth clients (client IDs `ae781263-20c0-4b0c-8a34-8be01ab72fb1` and `fbdaa815-1b0f-435b-805f-1732805720c1`, registered by migration 134) can request `assistants:execute`. The Capture Guide Writer uses it to run a district assistant on the user's behalf. Only that one assistant scope is exposed to OAuth. `assistants:read`, `assistants:write`, and `assistants:list` stay API-key only, so an OAuth client cannot manage assistants.

The scope has to move through four layers in step:

- **Provider advertisement.** `ASSISTANT_EXECUTION_SCOPES` in `/lib/oauth/oauth-scopes.ts` is spread into `RESOURCE_SERVER_SCOPES` and `ALL_OAUTH_SCOPES`. If the provider does not advertise the scope, it rejects any token request carrying it before the grant is consulted.
- **Grant partitioning.** `partitionRegisteredFirstPartyScopes` in `/lib/oauth/first-party-grants.ts` returns an `assistantScopes` bucket. `createFirstPartyLoadExistingGrant` adds the registered assistant scope to the resource-server grant together with content scopes. A requested scope that is not registered on the client is dropped.
- **Client allowance.** Migration 191 (`/infra/database/schema/191-atrium-capture-execute-scope.sql`, registered in `/infra/database/migrations.json`) appends `assistants:execute` to `allowed_scopes` only for those two client IDs. It applies only while each row still matches the first-party public PKCE profile (`is_first_party`, `token_endpoint_auth_method = 'none'`, no `client_secret_hash`, `require_pkce`, active, array-typed `allowed_scopes`). It is idempotent through the `NOT allowed_scopes ? 'assistants:execute'` guard.
- **Enforcement.** The migration only permits the client to request the scope. The execute route `/app/api/v1/assistants/[id]/execute/route.ts` checks each returned scope with `requireScope`, and the assistant-level checks still apply.

Invariants to keep:

- Keep the constant and the migration together, following the same ordering rule as migration 189. The constant without the migration means the client never gets the scope. The migration without the constant means the provider rejects the request.
- Access tokens keep the scope snapshot they were issued with, so an already-connected Capture user must reconnect to receive `assistants:execute`.
- Do not add `assistants:read`, `assistants:write`, or `assistants:list` to these constants. The tests assert that they stay absent.

Focused tests: `/tests/unit/lib/oauth/oauth-scopes.test.ts` (`advertises assistants:execute but keeps the other assistant scopes API-key only`, `ALL_OAUTH_SCOPES`), `/tests/unit/lib/oauth/first-party-grants.test.ts` (`partitions a registered assistants:execute and drops it when unregistered`, `adds a registered assistants:execute to the resource grant alongside content scopes`), and `/tests/unit/atrium-capture-execute-scope-migration.test.ts` (the two exact client IDs, the PKCE guard, idempotency, and registration as the last migration file).

Validation: `bunx jest --silent tests/unit/lib/oauth/oauth-scopes.test.ts tests/unit/lib/oauth/first-party-grants.test.ts tests/unit/atrium-capture-execute-scope-migration.test.ts`

---

## MCP Tools

**Endpoint**: `/api/mcp` (JSON-RPC, `/app/api/mcp/route.ts`). `/lib/mcp/jsonrpc-handler.ts` dispatches `initialize`, `tools/list`, and `tools/call`.

AI Studio exposes a Model Context Protocol server so AI agents can invoke platform capabilities. The MCP tool definitions in `/lib/mcp/tool-registry.ts` are only schemas and descriptions. Scope checks no longer live there. The legacy `TOOL_SCOPE_MAP` was removed in the epic #922 audit, and enforcement now happens in the unified tool catalog (`/lib/tools/catalog/`).

### How MCP calls are authorized

- **`tools/list`** asks the catalog for active tools on the `mcp` surface, filtered by the caller's scopes. By default it returns one entry per identifier, the latest non-deprecated version, falling back to the latest deprecated version only when every version is deprecated. `include: "all"` (or `?include=all`) returns every version and tags deprecated ones.
- **`tools/call`** calls `toolCatalogInstance.dispatch`. This resolves the wire `name`, confirms the tool is exposed on the requested surface, checks the required scope and active state, and invokes the in-process handler. It returns one of three failures: `unknown` (no active tool on that surface, which also prevents cross-surface leakage), `scope_denied`, or `no_handler`. Caller arguments are rebuilt with a null prototype and without the prototype-pollution keys before they reach the handler.
- **Pinned calls** use `name@vN`. A pinned call dispatches exactly that version, and a removed or never-existing pin fails with `unknown` instead of falling back to latest.

### Catalog mapping

`MCP_TOOL_CATALOG_MAP` in `/lib/tools/catalog/manifest.ts` maps each MCP wire name to a catalog identifier (`domain.action`), its required MCP scope, optional `internalScopes` and REST binding, a `destructive` flag, and a version. `MCP_MANIFEST_ENTRIES` projects every `MCP_TOOLS` definition into a manifest entry with surfaces `mcp` and `internal`. Any MCP tool without a mapping throws at module load, so a new tool cannot be silently dropped from the catalog. The manifest is pure metadata. The handler is resolved lazily at dispatch, which keeps the Edge-compiled sync module free of Node-only dependencies.

### MCP tool categories

| Scope | Tool | Purpose |
|-------|------|---------|
| `platform:read` | `describe_capabilities` | Read the capability catalog (actions, features, scopes), exposed as `platform.describe_capabilities` |
| `mcp:search_decisions` | `search_decisions` | Search decision graph nodes (catalog `decisions.search`, v2) |
| `mcp:capture_decision` | `capture_decision` | Create decision nodes and edges (destructive, v2) |
| `mcp:execute_assistant` | `execute_assistant` | Execute an assistant via MCP (catalog `assistants.execute`, v2) |
| `mcp:list_assistants` | `list_assistants` | List available assistants (v2) |
| `mcp:create_assistant`, `mcp:update_assistant`, `mcp:fork_assistant` | `create_assistant`, `update_assistant`, `fork_assistant` | Assistant authoring (destructive, pending-approval results) |
| `mcp:get_decision_graph` | `get_decision_graph` | Get decision node details (v2) |
| `repositories:list` (`repositories_list`, `repositories_describe`), `repositories:search`, `repositories:read` (`repositories_get_source`), `repositories:changes` | `repositories_list`, `repositories_describe`, `repositories_search`, `repositories_get_source`, `repositories_list_changes` | Read authorized repositories (#1266) |
| `repositories:create` | `repositories_create` | Create a private repository owned by the caller (#1907, MCP only, destructive) |
| `repositories:write` | `repositories_add_item` | Add a UTF-8 text item to a repository the caller owns or administers (#1907, MCP only, destructive) |

The two repository write tools are destructive in the catalog, so an agent loop confirms before running them. Their handlers re-check the live `knowledge-repositories` capability on every call. Their handlers, ingestion states, and authorization contract are documented in **[app-features/overview.md](../app-features/overview.md#repository-mcp-tools-1266-1907)**.

**Atrium content tools** (`create_document`, `create_artifact`, `get_content`, `get_visibility`, `list_content`, `update_content`, `create_version`, `set_visibility`, `publish_content`, `unpublish_content`, `export_okf`, `import_okf`) are scoped by `content:*`. Mutating tools are marked destructive. `publish_content` and `unpublish_content` require `content:publish_internal`. See **[app-features/overview.md](../app-features/overview.md#mcp-tools)** for the full tool list and **[app-features/overview.md](../app-features/overview.md#visibility--grant-management-1763)** for visibility and grant management, including the grant target existence validation added in #1777.

### MCP tool versioning contract

Tool identifiers are `domain.action`. The MCP wire name stays snake_case for backward compatibility, and `name` is distinct from `identifier`. Versions are `v1`, `v2`, and so on, and the manifest defaults to `v1`. A `(identifier, version)` pair is the stable key.

**Published schemas are frozen.** The boot sync in `/lib/tools/catalog/sync.ts` compares each manifest entry's input and output schema with the stored row using stable, key-sorted JSON. If a published `(identifier, version)` has a different schema, the row is left untouched, the key is reported in `schemaViolations`, and the runtime keeps serving the published contract. The fix is always a version bump. Top-level fields such as `name`, `description`, `surfaces`, and `requiredScopes` are updated in place. Descriptions nested inside a schema property count as schema, so a description-only edit to an input schema also needs a bump.

**Why immutability matters**: external agents and MCP clients cache tool schemas by identifier and version. Changing a schema in place would break those callers silently.

**Version bump history**: in September 2026 the `dataAccess` field (artifact sandbox data-bridge mode) was added to the `create_artifact` and `update_content` input schemas without bumping their versions. From 2026-09-02, every boot rejected the update and the catalog kept serving the schema from before `dataAccess`. The fix bumped `create_artifact` from v3 to v4 and `update_content` from v1 to v2. The superseded versions were kept as frozen legacy entries. Other current versions include `list_content` v2 (#1414), `set_visibility` v3 (#1763), and `create_document` v3 (#1290).

**Legacy snapshots**: `LEGACY_MCP_MANIFEST_ENTRIES` in `/lib/tools/catalog/manifest.ts` holds three explicit, literal snapshots: `content.list@v1` (`list_content`), `content.create_artifact@v3`, and `content.update@v1` (`update_content`). They are not derived from `MCP_TOOLS`, because deriving them from the live registry would silently mutate an old contract the next time its schema changed. The snapshots were copied from production catalog rows so the boot sync finds identical schemas. `TOOL_MANIFEST` concatenates them after the live MCP entries. The sync owns these rows, so `deactivateOrphans` does not retire them, and pinned callers keep resolving the old versions. Unpinned callers get the latest version.

**Resolution rules** (`/lib/tools/catalog/version-resolver.ts`):
- An unpinned reference resolves to the latest non-deprecated version. It falls back to a deprecated version only when every version is deprecated.
- A pinned reference resolves to that exact version. If the version is missing, the result is `unknown_version`, and the caller gets a clear error.
- Malformed references such as `@2`, `@v01`, `@v1.2`, or `@v1@v2` are rejected instead of being treated as unpinned.
- The REST route `GET /api/v1/tools/{identifier}/versions/{n}` accepts `v2` or `2`, and returns `404` with an actionable message when the version was removed. It requires `tools:read`.

**Deprecation**: a deprecated version stays callable, emits a `deprecated_tool_invocation` event, and carries `replacedBy`. Its grace period, 90 days by default, is snapshotted when it is deprecated. Removal is a hard delete and is admin-only.

**Adding a version**: add a new manifest entry with the same `identifier` and a new `version`, and keep the old entry. The sync reconciles both rows. Unpinned callers move to the new version, and pinned callers keep the old one. Deprecate the old version once consumers have moved. The full lifecycle is in `docs/features/tool-versioning.md`.

**Key sources**:
- `/lib/tools/catalog/manifest.ts`: versions, MCP mapping, and legacy entries
- `/lib/tools/catalog/sync.ts`: catalog synchronization and schema immutability
- `/lib/tools/catalog/version-resolver.ts`: version parsing, resolution, and deprecation
- `/lib/tools/catalog/catalog.ts`: `list`, `resolve`, and `dispatch`

**Focused tests**: `tests/unit/atrium-mcp-content-tools.test.ts` covers version bump expectations and legacy version coexistence.

### MCP connector tokens

Per-user MCP connector tokens are stored in `nexus_mcp_user_tokens` with encryption:

- `/lib/mcp/mcp-oauth-provider.ts`: OAuth client provider implementation
- `/lib/mcp/connector-service.ts`: MCP connector management
- `/lib/mcp/tool-handlers.ts`: MCP tool execution handlers

---

## API Key Scopes

**Location**: `/lib/api-keys/scopes.ts`

`API_SCOPES` is the single list of scope definitions. `ROLE_SCOPES` maps roles to scopes for session callers, and the settings UI uses the same definitions to filter scope checkboxes. `getScopesForRoles` takes the union of the roles' scopes.

### Scope categories

**Chat and assistants**
- `chat:read`, `chat:write`: conversation access
- `assistants:read`, `assistants:write`, `assistants:list`, `assistants:execute`: assistant management and execution. `assistants:execute` is the only assistant scope advertised to OAuth clients. A per-assistant `assistant:{id}:execute` scope is also accepted by the execute route.

**Knowledge and content**
- `documents:read`, `documents:write`: document management
- `content:read`, `content:create`, `content:update`, `content:delete`: Atrium content operations. `content:delete` is owner or administrator gated in the service.
- `content:publish_internal`, `content:publish_public`: publishing. The public scope is granted deliberately and is not given to staff.
- `content:delegate`: the agent's authority to mint delegated tokens. It is never included in a delegated token.

**Repositories**
- `repositories:list`, `repositories:read`, `repositories:search`, `repositories:changes`: read authorized repositories (catalog reads, #1266)
- `repositories:write`: add uploaded items, or MCP text items, to repositories the principal can modify
- `repositories:create`: create repositories owned by the principal (MCP only, with no REST route; #1907)

Granting a write scope is necessary but not sufficient. The write handlers also check the live `knowledge-repositories` capability. See **[app-features/overview.md](../app-features/overview.md#repository-mcp-tools-1266-1907)**.

**Platform and tools**
- `models:read`: list AI models
- `tools:read`: view tool catalog entries and their versions
- `platform:read`: read the capability catalog (actions, features, scopes). It exposes product metadata only.
- `graph:read`, `graph:write`: context graph access

**MCP**
- `mcp:search_decisions`, `mcp:capture_decision`: decision graph via MCP
- `mcp:execute_assistant`, `mcp:list_assistants`, `mcp:get_decision_graph`, `mcp:create_assistant`, `mcp:update_assistant`, `mcp:fork_assistant`: assistant operations via MCP

### Role-based scope assignment

| Role | Key capabilities |
|------|------------------|
| **Student** | `chat:read`, `chat:write`, `platform:read` |
| **Staff** | Chat, assistants (read, list, execute), documents, graph read, MCP tools (execute, not capture), repository read and write scopes (`repositories:*`, including `repositories:create`), Atrium content read, create, update, delete, and `content:publish_internal`. Staff never receives `content:publish_public`. |
| **Administrator** | Every scope, including `graph:write`, `mcp:capture_decision`, `content:publish_public`, and `content:delegate` |

Browser sessions have no API key. Their scopes are derived from these role mappings on each request.

---

## Key Source Files

| Area | Path |
|------|------|
| REST API routes | `/app/api/v1/*` |
| Authentication and pipeline | `/lib/api/auth-middleware.ts`, `/lib/api/with-api-auth.ts`, `/lib/api/rate-limiter.ts` |
| MCP server endpoint | `/app/api/mcp/route.ts` |
| OpenAPI spec | `/docs/API/v1/openapi.yaml` |
| API key scopes | `/lib/api-keys/scopes.ts` |
| OAuth/OIDC provider | `/lib/oauth/oidc-provider-config.ts` |
| MCP tool handlers | `/lib/mcp/tool-handlers.ts` (repository tools in `/lib/mcp/repository-tool-handlers.ts`) |
| Tool catalog | `/lib/tools/catalog/catalog.ts` |
| Capability catalog | `/lib/capabilities/capability-catalog.ts` |
