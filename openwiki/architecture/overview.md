---
type: Architecture Overview
title: System Architecture & Design Patterns
description: Layered architecture of the Next.js 16 App Router application (presentation, server actions, lib services and adapters, AI provider factory, auth and Edge middleware boundary) and how it runs on ECS Fargate with Aurora PostgreSQL.
tags: [architecture, patterns, design, nextjs, edge-runtime, server-actions, drizzle, ai-providers]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-28T08:17:09.449Z
sources:
  - id: openwiki-source-82011d1f415d0854aea9e374
    resource: repo://actions/agent-credential-entry.actions.ts
  - id: openwiki-source-8037e2358a2c4f9b2c722a11
    resource: repo://AGENTS.md
  - id: openwiki-source-8598af3cbb76444be7b81922
    resource: repo://app/api/healthz/route.ts
  - id: openwiki-source-0368f31087d0a0318a6cceef
    resource: repo://app/api/nexus/chat/route.ts
  - id: openwiki-source-f1b1f400cd530c11899cffa3
    resource: repo://auth.ts
  - id: openwiki-source-cc296de3321d505225566dd5
    resource: repo://docs/guides/edge-runtime-boundaries.md
  - id: openwiki-source-a8a90baf626ce349e826ab89
    resource: repo://infra/lib/constructs/ecs-service.ts
  - id: openwiki-source-64c01987a2506e27af756285
    resource: repo://infra/lib/database-stack.ts
  - id: openwiki-source-91f15b5ba54df65745493f6a
    resource: repo://instrumentation.ts
  - id: openwiki-source-c3cfb37f81488eac9a3ed62e
    resource: repo://lib/ai/provider-factory.ts
  - id: openwiki-source-389cb1a50099e643cf918ad5
    resource: repo://lib/auth/edge-logger.ts
  - id: openwiki-source-7b0442ccd9c611c800a20e5b
    resource: repo://lib/db/drizzle-client.ts
  - id: openwiki-source-734cf0140c5e2cd98649f2fa
    resource: repo://lib/db/drizzle/chain-prompts.ts
  - id: openwiki-source-3f98ffc69f4eee58071b8942
    resource: repo://lib/db/drizzle/settings.ts
  - id: openwiki-source-7577d9b47339cfb7adad31af
    resource: repo://lib/db/drizzle/user-roles.ts
  - id: openwiki-source-62985db8ce54dcef8787e00e
    resource: repo://lib/db/pool-guard.ts
  - id: openwiki-source-b8ede4d5392657fa082ef6c5
    resource: repo://lib/error-utils.ts
  - id: openwiki-source-67fe8c9957b40a6568bbb452
    resource: repo://lib/logger.ts
  - id: openwiki-source-f95c8c0860d320891c9861d1
    resource: repo://lib/settings-manager.ts
  - id: openwiki-source-b11f3f650c7aebe52c10ca0e
    resource: repo://lib/streaming/nexus/nexus-provider-factory.ts
  - id: openwiki-source-29c0388d4723c4e610581cf7
    resource: repo://lib/streaming/provider-adapters/index.ts
  - id: openwiki-source-9166d99273c429f447e8e564
    resource: repo://middleware.ts
  - id: openwiki-source-1d42cf5eaa38a60f3f82dc05
    resource: repo://next.config.mjs
  - id: openwiki-source-af559fee7f56cc7abf2bba79
    resource: repo://server.ts
  - id: openwiki-source-bcf27f569bfc1f67e3cc47eb
    resource: repo://tests/unit/lib/auth/edge-refresh-boundary.test.ts
  - id: openwiki-source-cb712da9f7adbe006a096a39
    resource: repo://types/actions-types.ts
  - id: openwiki-source-332d01f75f1145e9c6107e5e
    resource: repo://utils/roles.ts
generated: { by: "openwiki/0.9.0", at: "2026-12-28T08:17:09.449Z" }
---

# System Architecture

AI Studio is a Next.js 16 App Router application (`next` 16.4.6 in `bun.lock`) that is built with `output: 'standalone'` and served by a Node process. The code is organized in layers: route and page code under `app/`, server actions under `actions/`, shared domain services and adapters under `lib/`, and a small set of process-level entrypoints (`middleware.ts`, `auth.ts`, `instrumentation.ts`, `server.ts`) that define the Edge and Node boundaries. Deployment runs the container on ECS Fargate behind an ALB, with Aurora Serverless v2 PostgreSQL as the database.

## Layered Architecture

### Presentation Layer (`app/`, `components/`)

`app/` is the App Router tree. Its top-level route groups and folders are:

- `app/(protected)/` holds authenticated pages. Its subfolders include `nexus/`, `admin/`, `atrium/`, `repositories/`, `settings/`, and `skills/`.
- `app/(public)/` holds unauthenticated pages such as the root page, `signout/`, and the public reader under `p/`.
- `app/api/` holds Route Handlers (for example `app/api/nexus/chat/route.ts`, whose `POST` drives the Nexus chat stream). Route Handlers are the HTTP surface for non-action endpoints such as health checks, MCP, OAuth, and the `v1` API.
- `app/layout.tsx` is the root layout. It is marked `dynamic = 'force-dynamic'` so branding values are read from the database at request time, and it wraps the tree in the session provider and branding context.

Components live in `components/`. Interactive UI is built with client components (`"use client"`). The repository uses `components.json` for the shadcn setup and lists `react-hook-form` among its dependencies.

### Application Layer (`actions/`)

Server actions in `actions/` are the main mutation and query surface used by pages. Most exported server actions return `ActionState<T>` and build their results with the helpers in `lib/error-utils.ts` (`createSuccess` and `handleError`). Not every exported function in `actions/` follows this shape, so treat it as the convention rather than a guarantee.

The shape is defined in `types/actions-types.ts` and is a discriminated union on `isSuccess`:

```typescript
export type ActionState<T = unknown> =
  | { isSuccess: true; message: string; data: T }
  | {
      isSuccess: false
      message: string
      error?: Error | unknown
      data?: never
      approvalRequired?: boolean
    }
```

Callers narrow on `isSuccess`. On success `data` is present. On failure `message` is always present, and `error` carries the underlying value. `approvalRequired` is an optional flag that marks a pending-approval outcome (for example the Atrium public-publish gate) rather than a hard failure.

Server action patterns used across the codebase:

- Each action creates a request ID with `generateRequestId()` and a scoped logger with `createLogger({ requestId, action })` from `lib/logger.ts`.
- Some actions validate their input with Zod schemas before any database work; this is not applied uniformly across `actions/`.
- Sensitive arguments are not logged. The credential-entry action, for example, logs no `params` line because its arguments are a link token and a secret (`actions/agent-credential-entry.actions.ts`).

### Services and Adapters (`lib/`)

`lib/` holds domain services and the adapters to external systems. The directory roles below were checked against the current tree:

| Directory | Role |
|-----------|------|
| `lib/db/` | Drizzle ORM client (`drizzle-client.ts`), schema, and query modules under `lib/db/drizzle/` |
| `lib/auth/` | Edge-safe token refresh (`token-refresh-client.ts`, `cognito-refresh.ts`), server session helpers, and user resolution |
| `lib/ai/` | AI provider factory (`provider-factory.ts`), Bedrock and Google provider modules, and model configuration |
| `lib/streaming/` | Unified streaming service, provider adapters, SSE helpers, and the circuit breaker |
| `lib/aws/` | S3 client, document upload, Lambda trigger, and SNS helpers |
| `lib/settings-manager.ts` | Database-first settings with environment fallback (see below) |
| `lib/logger.ts` | Node logger (winston-backed) and request-scoped logger factory |
| `lib/capabilities/`, `lib/tools/` | Code-defined manifests that are synced into the database at startup |

`lib/README.md` and `lib/db/README.md` still describe the database layer as using the RDS Data API. That is out of date. The current client is `postgres.js` through Drizzle (`lib/db/drizzle-client.ts`), so use the source rather than those READMEs for database behavior.

## Request Flow

Requests enter through `middleware.ts`, which runs in the Edge runtime, then reach either a page or Route Handler or a server action. Services in `lib/` reach the database through the `executeQuery` and `executeTransaction` helpers and reach model providers through the AI provider factory.

```mermaid
flowchart TD
  B["Browser or API client"] --> M["middleware.ts with authMiddleware from auth.ts"]
  M -->|"public or signed in"| R["Page or Route Handler under app"]
  M -->|"API without session"| U["401 JSON response"]
  M -->|"page without session"| S["Redirect to sign-in"]
  R --> A["Server action in actions"]
  R --> N["Streaming route such as app api nexus chat"]
  A --> L["Services in lib"]
  N --> L
  L --> D["executeQuery or executeTransaction in lib db drizzle-client"]
  D --> P["Aurora PostgreSQL"]
  L --> F["createProviderModel in lib ai provider-factory"]
  F --> X["OpenAI Google Bedrock Azure Latimer"]
```

Caption: the request path from the browser through the Edge middleware, the page, route, or server action, the `lib` services, and out to the database and AI providers.

Two details matter when reading this flow. First, the middleware gate applies to every route its `matcher` covers, which excludes `api/auth`, `_next/static`, `_next/image`, and `favicon.ico`. Second, the streaming route does not call providers itself. `app/api/nexus/chat/route.ts` hands the request to `unifiedStreamingService` in `lib/streaming/`, and that service resolves models through the provider factory.

## Edge and Node Runtime Boundary

This is the central invariant of the layout. `middleware.ts` is compiled for the Next.js Edge Runtime sandbox, even though the production deployment is a Node standalone server. Because `middleware.ts` imports `authMiddleware` from `@/auth`, the NextAuth configuration and everything its callbacks import is part of the Edge graph.

Rules for code reachable from `middleware.ts`, `auth.ts`, and `lib/auth/token-refresh-client.ts`:

- Do not import `@/lib/logger`, which pulls in `winston`. Use `@/lib/auth/edge-logger` instead.
- Do not import `@aws-sdk/*`. Call the service's HTTP API with `fetch`. `lib/auth/cognito-refresh.ts` calls Cognito `InitiateAuth` this way.
- Do not import `node:*` builtins such as `node:crypto`, `node:fs`, or `node:async_hooks`.
- Do not import `@/actions/*` from Edge code. A `"use server"` action imported from server or Edge code is inlined into the caller's bundle rather than becoming an RPC hop.
- `await import()` with a static specifier is not a runtime boundary. The module is still bundled into the importing runtime's chunk, so dynamic imports do not keep Node-only code out of the Edge bundle.

The Edge-safe logger keeps the same log call shape but behaves differently from the Node logger. It always writes `warn` and `error` entries so that Edge auth and token-refresh failures stay visible in production, writes `info` and `debug` entries only in development, and replaces long token-like metadata values with a redaction marker before output. Token-shaped values and the token subject are therefore not emitted verbatim.

Crossing into Node needs a real network hop, such as a Route Handler with `export const runtime = "nodejs"` called over HTTP, or an Edge-primitive reimplementation. A function call is not a boundary.

One deliberate exception exists. `auth.ts` reaches `@/lib/auth/agent-token-sync`, which imports `@/lib/logger` and therefore `winston`. The import is lazy and the function `syncCognitoRefreshForAgentBackground` returns early when `globalThis.EdgeRuntime` is defined, so the module is never evaluated on Edge. This edge is listed in `GUARDED_EDGES`, and the test requires the guard to remain in `auth.ts`. Do not add new entries to silence a violation.

Regression coverage:

- `tests/unit/lib/auth/edge-refresh-boundary.test.ts` walks the static import graph from `middleware.ts`, `auth.ts`, and `lib/auth/token-refresh-client.ts`. It follows `import`, dynamic `import()`, and `require` specifiers and fails when it reaches `winston`, `@/lib/logger`, `@aws-sdk/*`, `node:*`, or `@/actions/*`. It runs in normal CI with no build step. A new Edge entrypoint must be added to its `ENTRIES` list.
- CI also runs a production `next build` and `scripts/test/auth-edge-production.smoke.cjs`, which loads the emitted middleware through Next's Edge sandbox and checks that an expired session refreshes.

The same rules are summarized in the Edge Runtime section of [AGENTS.md](../../AGENTS.md). See [the Edge runtime boundaries guide](../../docs/guides/edge-runtime-boundaries.md) for the full rationale, including the known footgun in `next.config.mjs` where `isServer` is also true for the Edge compiler.

## Middleware Responsibilities

`middleware.ts` wraps `authMiddleware` from `auth.ts` and makes these decisions for each request:

- **Public paths** pass through without a session. They include `/api/health`, `/api/healthz`, `/api/auth`, `/api/v1` and `/api/mcp` (which authenticate with bearer tokens inside the handler), `/api/oauth`, `/.well-known`, `/api/agent`, `/agent-connect`, `/agent-connect-data`, `/p` (the anonymous public reader), `/sitemap.xml`, and `/robots.txt`. Exact-match exceptions are kept in a separate set, which currently holds only the Google Drive webhook path.
- **Static assets** under `/_next`, `/static`, and common image and script extensions pass through.
- **Unauthenticated API calls** receive a 401 JSON response. **Unauthenticated page requests** redirect to `/api/auth/signin` with a callback URL built by `inAppSignInCallbackUrl`.
- **Security headers** are set on every response, including `Cache-Control: no-store`, `X-Frame-Options: DENY`, and `X-Content-Type-Options: nosniff`. The Content Security Policy is built in middleware rather than in `next.config.mjs`, so `frame-src` can include the runtime-known Atrium artifact sandbox origin from `getArtifactSandboxOrigin()`. HSTS and `Referrer-Policy` are set only on direct responses, because passthrough responses receive them from `next.config.mjs`.

Authorization for individual routes is not done in middleware. Public-path comments state that `/api/v1/*` routes must use the `withApiAuth()` wrapper, and that `/api/agent`, `/api/mcp`, and `/api/oauth` handle their own bearer or signed-token checks.

## Authentication

`auth.ts` configures NextAuth v5 with the Cognito provider and a JWT session strategy. Session lifetime comes from `SESSION_MAX_AGE` through `resolveSessionMaxAge`, which falls back to 24 hours when the value is missing or invalid. Token refresh runs in the Edge-safe client, and the best-effort mirror of the refresh token to Secrets Manager runs only on Node.

Roles are `student`, `staff`, and `administrator` (`utils/roles.ts`). Capability checks and the capability catalog are stored in the database and synced from `lib/capabilities/manifest.ts` at startup (see below).

External API access uses bearer API keys (`lib/api-keys/`) and OAuth2/OIDC endpoints under `/oauth`. See [api-integration/overview.md](../api-integration/overview.md) for those flows.

## Key Design Patterns

### 1. Provider Factory

`createProviderModel(provider, modelId)` in `lib/ai/provider-factory.ts` returns an AI SDK `LanguageModel`. It lowercases the provider name and switches over five cases:

- `openai`: `createOpenAI` with the key from `Settings.getOpenAI()`.
- `google`: `createGoogleModelProvider()` from `lib/ai/google-provider.ts`.
- `amazon-bedrock`: `createBedrockOpenAIModel` for OpenAI GPT model IDs (which use the Responses API on bedrock-runtime), otherwise `createAmazonBedrock` with a credential provider from `getBedrockCredentialProvider`.
- `azure`: `createAzure` with the key and resource name from `Settings.getAzureOpenAI()`.
- `latimer`: delegated to the Latimer adapter.

Any other provider value throws a validation error. `isSupportedProvider` and `getSupportedProviders` expose the same five names.

The factory's location is `lib/ai/provider-factory.ts`. [AGENTS.md](../../AGENTS.md) describes AI calls as going through `/app/api/chat/lib/provider-factory.ts`, but that path does not exist in this repository. Use `lib/ai/provider-factory.ts` for AI provider changes.

A second entrypoint, `createProviderModelWithCapabilities`, resolves a provider adapter from the registry in `lib/streaming/provider-adapters/index.ts` and returns the model together with `ProviderCapabilities`. `NexusProviderFactory` in `lib/streaming/nexus/nexus-provider-factory.ts` uses it, and the streaming layer uses that factory to select models. The adapter registry maps `amazon-bedrock` to `ClaudeAdapter`, which means Bedrock adapter behavior is Claude-oriented, with OpenAI GPT models on Bedrock handled by the separate Responses API path described in [streaming.md](streaming.md#amazon-bedrock-adapter-and-openai-gpt-models).

Bedrock clients take their signing credentials from stored keys or the ECS task role. See [Credential Resolution for Bedrock Clients](streaming.md#credential-resolution-for-bedrock-clients).

Extension point: a new provider needs a `case` in `createProviderModel`, an entry in the supported-provider lists, and an adapter in the streaming registry if it should expose capabilities.

### 2. Settings Resolution

`getSetting(key)` in `lib/settings-manager.ts` reads the database first and falls back to the environment variable of the same name:

- Cache entries have a 5-minute TTL and are served stale-while-revalidate. A background refresh fetches a new value without blocking the caller.
- On a database error the fallback is retried after 30 seconds rather than the full TTL. A transient error does not overwrite a previously good cached value.
- On a cold start, a missing database value falls back to `process.env[key]`.
- In AWS Lambda, Bedrock credential keys bypass the cache and are never read from environment variables, so IAM role credentials are used.

Settings are stored in the `settings` table (read through `getSettingValue` in `lib/db/drizzle/settings.ts`). Credential-like key names are masked in logs by `maskKey`.

### 3. Database Access: Critical Rules

All application database work goes through the helpers in `lib/db/drizzle-client.ts`. The client is a `postgres.js` pool created lazily and wrapped in a Proxy (`db`). Each helper adds a pool deadline, retry with backoff, and the circuit breaker from `rds-error-handler.ts`.

- `executeQuery(queryFn, context)` runs a single query or a set of independent statements with retry and a per-attempt deadline (`DB_QUERY_DEADLINE_MS`, default 90 seconds).
- `executeTransaction(transactionFn, context, options)` runs a transaction with optional isolation level, access mode, and deferrable settings. Its deadline defaults to `DB_TX_DEADLINE_MS` (300 seconds).
- `withUnretriedDatabaseSession` reserves one postgres.js connection for session-scoped primitives such as advisory locks. Its callbacks and its transactions (explicit `BEGIN`, `COMMIT`, and `ROLLBACK` on that same backend) are never retried. It draws from a separate advisory pool sized by `DB_ADVISORY_SESSION_MAX_CONNECTIONS` (1 to 8, default 4).

The deadline is applied to each retry attempt, not to the whole retry sequence. Expiry rejects with `DbPoolDeadlineError`, which is non-retryable, so a starved pool is not re-queued into. The pool guard also detects a wedged pool: three consecutive deadline failures with no success in between trigger `rebuildWedgedPool`, which replaces the client. Rebuilds are rate-limited to one per 60 seconds, and the old pool is closed with a 5-second timeout. `closeDatabase()` ends both the query pool and the advisory pool during shutdown.

**Critical:**

- Always use `executeTransaction()` for multi-statement atomic work. Never nest `db.transaction()` inside `executeQuery()`. The documented form is `executeQuery((db) => db.transaction(...))` marked as wrong, and `executeTransaction(async (tx) => { ... })` as correct (`lib/db/drizzle-client.ts`).
- Transaction callbacks are retried on transient failure, so they must be idempotent and must contain database work only. Email, external API calls, S3 writes, and queue publishes belong after the transaction commits.
- Note that some existing modules still wrap `db.transaction` inside `executeQuery`, for example `lib/db/drizzle/user-roles.ts` and `lib/db/drizzle/chain-prompts.ts`. Do not copy that pattern into new code. Move such work to `executeTransaction`.

`DbTransaction` is exported as the type of the `tx` argument for helpers that participate in a caller-owned transaction. These rules match the Drizzle guidance in [AGENTS.md](../../AGENTS.md). Table definitions, migrations, and schema ownership are covered in [data-models/overview.md](../data-models/overview.md).

### 4. Request Tracing

Every action and route creates a request ID and scoped logger. `lib/logger.ts` obtains `AsyncLocalStorage` from `node:async_hooks` only when `globalThis.EdgeRuntime` is undefined, so the Node logger can carry request context without breaking the Edge bundle. Logger output is sanitized before it is written.

### 5. Streaming

Long AI responses use Server-Sent Events. The streaming layer in `lib/streaming/` provides keep-alive frames during silent phases, a circuit breaker for provider failures, and deferred UI message streams. See **[streaming.md](streaming.md)** for the adapter design, keep-alive behavior, and deferred responses.

## Process Lifecycle (Node)

`instrumentation.ts` exports `register()`. It runs only when `NEXT_RUNTIME` is `nodejs`, and it does the following:

- Registers `SIGTERM` and `SIGINT` handlers with `process.once`. The handler first awaits the Atrium collab flush hook if one is registered, then calls `closeDatabase()` (which ends the pools), then exits.
- Warms the database pool with `validateDatabaseConnection()`. Warmup failures are logged and do not stop startup.
- Verifies deployment schema readiness with `verifyDeploymentSchemaReadiness()`. The result is recorded for `/api/healthz`.
- Syncs the capability manifest (`lib/capabilities/sync`) and the tool catalog manifest (`lib/tools/catalog/sync`) into the database. Both use advisory locks and never block startup.

`/api/healthz` reports unhealthy until the schema readiness state is `ready`. The ECS task definition uses this path for ALB health checks, so a task built from newer code does not receive traffic until Aurora has the required migrations.

`server.ts` is a custom Node server used in development (`bun run dev:voice`) and wrapped by `voice-server.js` in production. It handles WebSocket upgrades. Voice traffic at `/api/nexus/voice` uses a 64 KB payload limit, and Atrium collaboration traffic at `/api/atrium-collab` uses a 16 MB limit. In production both paths validate the `Origin` header and reject missing or mismatched origins with 403.

## Deployment

- **Build**: `next.config.mjs` sets `output: 'standalone'`. The `Dockerfile` copies the standalone output and checks for the voice and collab handler bundles.
- **Compute**: `infra/lib/constructs/ecs-service.ts` defines the ECS service with Fargate capacity providers (`FARGATE` and `FARGATE_SPOT`). The frontend stack in `infra/lib/frontend-stack-ecs.ts` puts an Application Load Balancer in front of it and uses `/api/healthz` as the target health check.
- **Database**: `infra/lib/database-stack.ts` provisions an Aurora cluster with Serverless v2 scaling. The application connects directly with `postgres.js`. `DATABASE_URL` or `DB_HOST`, `DB_USER`, and `DB_PASSWORD` configure the connection. Production credentials are injected at container start.
- **Edge**: CloudFront fronts the Atrium artifact sandbox, which is a separate origin. Its origin is allowed through the middleware CSP only when it is configured at runtime.

Operational knobs such as `DB_MAX_CONNECTIONS`, `DB_IDLE_TIMEOUT`, `DB_STATEMENT_TIMEOUT_MS`, and `SESSION_MAX_AGE` are read from the environment in the modules named above. See [infrastructure/overview.md](../infrastructure/overview.md) for the CDK stacks and deployment steps.

## K-12 Safety Layer

Content safety is implemented as services that run around AI calls and durable-content writes, not in the request layering itself:

- `lib/safety/bedrock-guardrails-service.ts` wraps Amazon Bedrock Guardrails for AI input and output filtering.
- Content screening in `lib/content/` uses Amazon Comprehend and custom patterns from `lib/safety/custom-pii-patterns.ts` on durable content writes.

Nexus memory and data-handling rules are covered in [Nexus Data-Handling Rules and User-Only Memory Scope](../app-features/nexus-data-handling-and-memory-scope.md).

## Related Pages

- **[streaming.md](streaming.md)**: SSE keep-alive, deferred responses, and provider adapters.
- **[../infrastructure/overview.md](../infrastructure/overview.md)**: CDK stacks, ECS, Aurora, and deployment.
- **[../data-models/overview.md](../data-models/overview.md)**: database schema and migrations.
- **[../app-features/overview.md](../app-features/overview.md)**: application feature architecture.
- **[../api-integration/overview.md](../api-integration/overview.md)**: external API authentication and routes.
- **[../quickstart.md](../quickstart.md)**: local setup.
