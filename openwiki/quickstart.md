---
type: Quickstart
title: AI Studio Codebase Overview
description: Entry point for agents working in the AI Studio repository. Summarizes what the platform does, its technology stack, the critical development rules from AGENTS.md, the local development commands, and a task-routing table that points to the owning wiki page, entry points, focused tests, and minimal validation, including the agent container lifecycle page.
tags: [quickstart, overview, navigation, routing]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-28T08:17:09.449Z
sources:
  - id: openwiki-source-164e2da859b5277df81c7d94
    resource: repo://.github/workflows/ci.yml
  - id: openwiki-source-6d4b4e707b8d60b6ccfa3425
    resource: repo://.github/workflows/openwiki-update.yml
  - id: openwiki-source-e63bde7e93caef957f70314b
    resource: repo://.github/workflows/psd-ci.yml
  - id: openwiki-source-8037e2358a2c4f9b2c722a11
    resource: repo://AGENTS.md
  - id: openwiki-source-0c106052b3286e779bed85e7
    resource: repo://docker-compose.dev.yml
  - id: openwiki-source-a0d4050e0285399cf4ea19d1
    resource: repo://docs/API/v1/context-graph.md
  - id: openwiki-source-b3278739de536f4f632967ce
    resource: repo://docs/API/v1/openapi.yaml
  - id: openwiki-source-e7f4a7e3bf6f3f4511bdf6b8
    resource: repo://docs/features/nexus-conversation-architecture.md
  - id: openwiki-source-67809c57c7abcab768f6a330
    resource: repo://infra/bin/infra.ts
  - id: openwiki-source-6e0cd6d7636d3fcbc905fe06
    resource: repo://infra/database/migrations.json
  - id: openwiki-source-23556f1fdf026b6caf77bac4
    resource: repo://infra/lambdas/agent-cron/session-age.ts
  - id: openwiki-source-2dbaac67878d35c8836d40f6
    resource: repo://infra/lib/constructs/security/service-role-factory.ts
  - id: openwiki-source-02c1c3e7ce0e117f6c17565e
    resource: repo://infra/package.json
  - id: openwiki-source-c3cfb37f81488eac9a3ed62e
    resource: repo://lib/ai/provider-factory.ts
  - id: openwiki-source-064ac5303bbcbc7fab2557fd
    resource: repo://lib/api/auth-middleware.ts
  - id: openwiki-source-7b0442ccd9c611c800a20e5b
    resource: repo://lib/db/drizzle-client.ts
  - id: openwiki-source-67fe8c9957b40a6568bbb452
    resource: repo://lib/logger.ts
  - id: openwiki-source-9f3e8518480b5aaa906408f1
    resource: repo://lib/streaming/sse-keep-alive.ts
  - id: openwiki-source-5b54a58d1b51cd490b0e7162
    resource: repo://package.json
  - id: openwiki-source-23775c3de52f3ab95a13cb8b
    resource: repo://README.md
  - id: openwiki-source-1b7eb5d92621e58cc7ece1e5
    resource: repo://scripts/db/seed-local.sql
  - id: openwiki-source-332d01f75f1145e9c6107e5e
    resource: repo://utils/roles.ts
generated: { by: "openwiki/0.9.0", at: "2026-12-28T08:17:09.449Z" }
---

# AI Studio

**Bring frontier AI to K-12 education—securely, affordably, and responsibly.**

AI Studio is an open-source platform that provides K-12 educators and students with access to generative AI models. It is built with a privacy-first architecture, is deployed within district infrastructure, and offers multi-model chat at a fraction of individual subscription costs (see [README.md](../README.md)).

## What This Codebase Does

| Domain | Description |
|--------|-------------|
| **Nexus Chat** | Conversational AI with automatic model routing (including PSD-data queries), conversation history, MCP tool integration, and real-time streaming |
| **Assistant Architect** | No-code custom AI assistant builder with visual prompt chain designer, variable substitution, and scheduled execution |
| **Atrium** | Agent-native content workspace supporting documents and interactive artifacts with viewer-scoped data bridge, drag-and-drop organization, and permission-aware publishing |
| **Agent Platform** | Extensible skill system for AI agents with Google Workspace integration, Cedar-based governance, and MCP tool exposure |
| **Knowledge Repositories** | Document upload, OCR processing, vector embeddings, and semantic search for context-aware AI responses |
| **API Platform** | REST API v1 for external integrations, OAuth2/OIDC provider, and API key management |

## Quick Navigation

Start with the group overview for your area. Each overview links to the detailed pages.

### Group Overviews
- **[architecture/overview.md](architecture/overview.md)** — Layered App Router architecture, AI provider factory, auth and edge boundaries, deployment shape
- **[app-features/overview.md](app-features/overview.md)** — Nexus Chat, Assistant Architect, Atrium, Knowledge Repositories, and the repository MCP tools
- **[agent-platform/overview.md](agent-platform/overview.md)** — Agent image and skills, router and cron Lambdas, Google Workspace broker, credential brokerage, file delivery, and email triage
- **[api-integration/overview.md](api-integration/overview.md)** — REST API v1, OAuth2/OIDC provider, API-key scopes, MCP tool versioning
- **[data-models/overview.md](data-models/overview.md)** — Drizzle schema, key tables, and the migration registry
- **[infrastructure/overview.md](infrastructure/overview.md)** — AWS CDK stacks, ECS Fargate and ALB, Aurora Serverless v2, Lambdas, WAF, and CI/CD
- **[testing/overview.md](testing/overview.md)** — Jest, Playwright, Bun and Python test suites, smoke and infra tests
- **[operations/overview.md](operations/overview.md)** — Deployment, runbooks, signing keys, shared secrets, and the OpenWiki update process

### Major System Pages
- **[architecture/streaming.md](architecture/streaming.md)** — SSE streaming, keep-alive frames, answer-less turn notices, stream error sanitization
- **[app-features/generated-documents.md](app-features/generated-documents.md)** — `generate_document` output files and the download route
- **[app-features/nexus-data-handling-and-memory-scope.md](app-features/nexus-data-handling-and-memory-scope.md)** — Nexus data handling, memory scope, and data-access modes
- **[app-features/voice-mode.md](app-features/voice-mode.md)** — Voice conversations and the standalone `voice-server.js` process
- **[agent-platform/agent-container-lifecycle.md](agent-platform/agent-container-lifecycle.md)** — Planned replacement of aged AgentCore containers before the 8-hour session limit, the workspace lock, the permission boundary, workspace restore and checkpoint rollback, and conversion of legacy OpenClaw chat databases
- **[agent-platform/agent-schedules.md](agent-platform/agent-schedules.md)** — Schedule validation (EventBridge cron dialect), read-back, duplicate refusals, and the read-only audit
- **[agent-platform/schedule-failure-notices.md](agent-platform/schedule-failure-notices.md)** — Run outcomes, failure streaks, and owner notices
- **[agent-platform/credential-entry.md](agent-platform/credential-entry.md)** — Single-use links that collect user-held secrets outside chat
- **[agent-platform/github-access.md](agent-platform/github-access.md)** — The `github-execute` command broker and its read-only scheduled policy
- **[agent-platform/personal-data-gate.md](agent-platform/personal-data-gate.md)** — The gate on agent access to personal data
- **[agent-platform/cognito-token-sync.md](agent-platform/cognito-token-sync.md)** — Cognito identity and user record synchronization
- **[agent-platform/iready-student-report.md](agent-platform/iready-student-report.md)** — The `psd-iready-report` student PDF skill and its FERPA delivery rule
- **[infrastructure/google-workload-identity.md](infrastructure/google-workload-identity.md)** — Keyless Google access through AWS workload identity federation

## Technology Stack

**Frontend**: Next.js 16 App Router • React 19 • shadcn/ui • Tailwind CSS

**Backend**: ECS Fargate (SSR) • Aurora Serverless v2 (PostgreSQL) • Drizzle ORM

**AI**: Vercel AI SDK v6 • OpenAI • Google Gemini • Amazon Bedrock • Azure OpenAI

**Auth**: AWS Cognito + Google OAuth • NextAuth v5 • RBAC • API Keys

**Infrastructure**: AWS CDK • S3 • CloudWatch • Lambda

Versions are pinned in `package.json`: `next` 16.5.0, `react` ^19.3.1, `ai` ~6.0.208, `drizzle-orm` ^0.45.4, and `next-auth` ^5.0.0-beta.30. The repository uses Bun (`packageManager` is `bun@1.4.5`; CI uses `bun-version` 1.4.x).

## Critical Development Rules

These are the critical rules in `AGENTS.md`. The full "Don't" list (silent failures, edge runtime, React, and infrastructure pitfalls) lives under "Common Pitfalls" in `AGENTS.md`; read the section for the area you change.

1. **Type safety**: No `any` types; full strict TypeScript. Run `bun run lint` and `bun run typecheck` on the entire codebase before commits.
2. **Database migrations**: Files `001`–`005` in `infra/database/schema/` are immutable. Add new migrations from `010` onward and add the filename to the `migrationFiles` array in `infra/database/migrations.json`. See [data-models/overview.md](data-models/overview.md).
3. **Logging**: Never use `console.log` or `console.error`; use `@/lib/logger`. The exception is `voice-server.js` and other CJS standalone scripts that run outside the Next.js runtime, which use `console.*` with `// eslint-disable-line no-console`.
4. **Git flow**: PRs target the `dev` branch, never `main`. Write detailed commit messages.
5. **Testing**: Add E2E tests under `tests/e2e/` for new features (see `docs/guides/TESTING.md`, E2E Expectations). Guard specs run unauthenticated; functional specs mint a session and are gated by `PLAYWRIGHT_AUTH_ENABLED`. See [testing/overview.md](testing/overview.md).
6. **Nexus conversations**: Read `docs/features/nexus-conversation-architecture.md` before modifying conversation code. Its repository bindings, readiness gates, and tool scoping have subtle invariants.
7. **API documentation**: When adding or modifying `/api/v1/` endpoints, update both `docs/API/v1/openapi.yaml` and `docs/API/v1/context-graph.md`, including request and response examples, error codes, and auth or scope requirements. See [api-integration/overview.md](api-integration/overview.md).

The rules below are also critical in `AGENTS.md`, though they sit in other sections:

- **Transactions**: Use `executeTransaction()` from `@/lib/db/drizzle-client` for multi-statement transactions. Never nest `db.transaction()` inside `executeQuery()`.
- **Two authorization systems**: Capabilities (`hasCapabilityAccess()`) gate UI features for signed-in humans; API-key scopes (`requireScope()`) gate `/api/v1/` and MCP callers. Never gate an API or MCP endpoint with capabilities, never gate a UI feature with scopes, and never share an identifier between the two. See [docs/architecture/capabilities-and-scopes.md](../docs/architecture/capabilities-and-scopes.md).
- **IAM roles**: Every new Lambda or ECS role must be created with `ServiceRoleFactory` (`infra/lib/constructs/security/service-role-factory.ts`), not by hand.
- **Long-silent SSE responses**: Emit `: keep-alive` comment frames (`lib/streaming/sse-keep-alive.ts`), never a `data-*` chunk. The ALB idles out an SSE response after 300 seconds, and a `data-*` chunk would count as rendered output and suppress the empty-turn notice.

`openwiki/` is generated. Do not hand-edit it; change source code or `/docs` and let the OpenWiki update workflow (`.github/workflows/openwiki-update.yml`, see `AGENTS.md`, "Documentation") regenerate these pages.

## Development Quick Start

```bash
# Install both manifests (CI does the same)
bun install
(cd infra/lambdas/agent-router && bun install --frozen-lockfile)
(cd infra/lambdas/agent-cron && bun install --frozen-lockfile)

# Local development with Docker PostgreSQL
bun run db:up              # Start local PostgreSQL (docker-compose.dev.yml)
bun run db:seed            # Create test users (admin/staff/student); run after db:up
bun run dev:local          # Run Next.js with local database

# Development without Docker
bun run dev                # Start dev server (port 3000)
bun run build              # Build for production
bun run lint               # MUST pass before commit
bun run typecheck          # MUST pass before commit

# Infrastructure (from infra/)
cd infra && bunx cdk synth          # Synthesize before any deploy (needs infra/cdk.local.json)
cd infra && bunx cdk deploy --all
```

The Lambda installs are not optional. A root-only install fails typecheck and one CI test suite, because `infra/lambdas/agent-router/` resolves its AWS SDK dependencies from its own `package.json`. `infra/lambdas/agent-cron/` does the same, and its tests need that install as well. Keep `--frozen-lockfile`: neither Lambda directory commits a lockfile, so the flag resolves fresh without writing a local `bun.lock` that would pin your installs while CI floats.

`bun run db:up` starts the Docker `postgres` service; `bun run db:seed` loads `scripts/db/seed-local.sql` into the `aistudio-postgres` container, so run it only after the container is up. `bun run dev:local` runs `server.ts` against `localhost:5432` with `DB_SSL=false` and `IS_LOCAL_DEV=true`.

`bun run lint` runs `eslint . --max-warnings 0`, so any warning fails it. `bun run typecheck` runs `tsc --noEmit` over the root project.

There is no `test:e2e` script in `package.json`, although `AGENTS.md` mentions `bun run test:e2e`. Run Playwright directly with `bunx playwright test tests/e2e/`, or use `bun run test:e2e:local`, which runs `scripts/test/e2e-local.sh`.

`cdk synth` runs from `infra/`, where `aws-cdk` is a dev dependency. `infra/bin/infra.ts` throws if the git-ignored `infra/cdk.local.json` is missing, so copy `infra/cdk.local.example.json` and fill in the values for your deployment (see `docs/DEPLOYMENT.md`, CDK Context Values) before synthesizing or deploying.

CI (`.github/workflows/ci.yml`) runs on pull requests to `main` and `dev` only, with no push trigger. Its test job runs `bun run lint`, `bun run typecheck`, `bun run openapi:check`, and `bun run capabilities:check`, then the agent-image Python suites, `bun run test:ci`, and the Bun smoke and skill suites.

## Key Source Locations

| Area | Path |
|------|------|
| Pages & API Routes | `app/` |
| Server Actions | `actions/*.actions.ts` |
| UI Components | `components/` |
| Core Utilities | `lib/` |
| AI provider factory | `lib/ai/provider-factory.ts` |
| AWS CDK Infrastructure | `infra/` |
| Agent Skills | `infra/agent-image/skills/` |
| Database Schema | `lib/db/schema/` (Drizzle); `infra/database/schema/` (SQL migrations) |
| E2E Tests | `tests/e2e/` |
| Feature Documentation | `docs/features/` |
| API v1 Reference | `docs/API/v1/` |

`AGENTS.md` names the provider factory as `/app/api/chat/lib/provider-factory.ts`. That path does not exist in the repository; use `lib/ai/provider-factory.ts`.

## Task Routing

Find the row that matches your change, read the wiki page first, then run the narrowest focused test. Run the root `bun run lint` and `bun run typecheck` before commits.

| Change area | Wiki page | Entry points | Focused tests | Minimal validation |
|-------------|-----------|--------------|---------------|--------------------|
| Nexus conversation code (repository bindings, readiness, tool scoping) | [app-features/overview.md](app-features/overview.md) (read `docs/features/nexus-conversation-architecture.md` first) | `app/api/nexus/chat/route.ts` | `app/api/nexus/chat/__tests__/` | `bunx jest --silent app/api/nexus/chat` |
| Streaming, SSE keep-alive, answer-less turns, stream errors | [architecture/streaming.md](architecture/streaming.md) | `lib/streaming/sse-keep-alive.ts`, `lib/streaming/provider-adapters/` | `lib/streaming/__tests__/` | `bun run test:streaming` |
| AI provider model construction (`createProviderModel`) | [architecture/overview.md](architecture/overview.md) | `lib/ai/provider-factory.ts` | `tests/unit/lib/ai/provider-factory-google.test.ts` | `bunx jest --silent tests/unit/lib/ai/provider-factory-google.test.ts` |
| Model routing and stale-model fallback | [app-features/overview.md](app-features/overview.md) | `lib/nexus/model-router/router.ts` | `lib/nexus/model-router/__tests__/router.test.ts` | `bunx jest --silent lib/nexus/model-router/__tests__/router.test.ts` |
| Nexus system prompt and memory scope | [app-features/nexus-data-handling-and-memory-scope.md](app-features/nexus-data-handling-and-memory-scope.md) | `lib/nexus/system-prompt.ts` | `tests/unit/lib/nexus/nexus-data-handling-prompts.test.ts` | `bunx jest --silent tests/unit/lib/nexus/nexus-data-handling-prompts.test.ts` |
| Generated Word, Excel, PowerPoint, PDF, or text files | [app-features/generated-documents.md](app-features/generated-documents.md) | `lib/tools/document-create-tool.ts` | `tests/unit/lib/tools/document-create-tool.test.ts` | `bunx jest --silent tests/unit/lib/tools/document-create-tool.test.ts` |
| Atrium visibility, sharing grants, and collections | [app-features/overview.md](app-features/overview.md) | `lib/content/visibility-service.ts` | `tests/unit/atrium-visibility.test.ts` | `bunx jest --silent tests/unit/atrium-visibility.test.ts` |
| Repository MCP tools and write gates | [app-features/overview.md](app-features/overview.md) | `lib/mcp/repository-tool-handlers.ts` | `tests/unit/lib/mcp/repository-write-tools.test.ts` | `bunx jest --silent tests/unit/lib/mcp/repository-write-tools.test.ts` |
| Voice mode | [app-features/voice-mode.md](app-features/voice-mode.md) | `voice-server.js` | see page | see page |
| REST API v1, OAuth scopes, or the OpenAPI spec | [api-integration/overview.md](api-integration/overview.md) | `app/api/v1/`, `lib/oauth/oauth-scopes.ts` | `tests/unit/lib/oauth/oauth-scopes.test.ts` | `bunx jest --silent tests/unit/lib/oauth/oauth-scopes.test.ts`; `bun run openapi:check` |
| Database schema or migration | [data-models/overview.md](data-models/overview.md) | `lib/db/schema/`, `infra/database/migrations.json` | see page | `bun run migration:list` |
| Agent container replacement, session stop, workspace restore or rollback, legacy chat conversion | [agent-platform/agent-container-lifecycle.md](agent-platform/agent-container-lifecycle.md) | `infra/lambdas/agent-cron/session-age.ts`, `infra/lambdas/agent-cron/index.ts`, `infra/agent-image/workspace_sync.py`, `infra/agent-image/legacy_chats.py`, `lib/agent-workspace/checkpoint-rollback.ts` | `infra/lambdas/agent-cron/session-age.test.ts`, `tests/unit/agentcore-boundary.test.ts`, `infra/agent-image/test_legacy_chats.py`, `infra/agent-image/test_workspace_sync.py` | `bun run test:lambda:cron`; `bunx jest --silent tests/unit/agentcore-boundary.test.ts`; `uv run --python 3.12 --no-project --with openpyxl==3.1.5 --with boto3==1.43.127 --with botocore==1.43.127 -m unittest infra/agent-image/test_legacy_chats.py infra/agent-image/test_workspace_sync.py` |
| Agent schedule validation, read-back, or duplicate refusal | [agent-platform/agent-schedules.md](agent-platform/agent-schedules.md) | `lib/agent-schedules/validation.ts`, `lib/agent-schedules/service.ts`, `infra/agent-image/skills/psd-schedules/common.js` | `tests/unit/agent-schedules-service.test.ts`, `infra/agent-image/skills/psd-schedules/cron-dow.test.js` | `bunx jest --silent agent-schedules-service`; `bun run test:skill:schedules` |
| Scheduled run failure streaks and owner notices | [agent-platform/schedule-failure-notices.md](agent-platform/schedule-failure-notices.md) | `infra/lambdas/agent-cron/schedule-failure-notice.ts` | `infra/lambdas/agent-cron/schedule-failure-notice.test.ts` | `cd infra/lambdas/agent-cron && bun test schedule-failure-notice.test.ts` |
| Single-use credential-entry links | [agent-platform/credential-entry.md](agent-platform/credential-entry.md) | `lib/agent-workspace/credential-entry.ts`, `lib/agent-credentials/owner-operation-broker.ts` | `tests/smoke/agent-credential-entry-token.smoke.ts` | `bun run test:smoke:agent-credential-entry` |
| GitHub command broker (`github-execute`) | [agent-platform/github-access.md](agent-platform/github-access.md) | `lib/agent-github/command-executor.ts` | `tests/unit/lib/agent-github/command-executor.test.ts` | `bunx jest --silent tests/unit/lib/agent-github/command-executor.test.ts` |
| Agent skills, file delivery, or email triage | [agent-platform/overview.md](agent-platform/overview.md) | `infra/agent-image/skills/`, `infra/lambdas/agent-triage-poll/dispatcher.ts` | skill and Lambda suites listed in [testing/overview.md](testing/overview.md) | `bun run test:lambda:triage-poll`; `bun run test:lambda:router` |
| `psd-iready-report` student report | [agent-platform/iready-student-report.md](agent-platform/iready-student-report.md) | `infra/agent-image/skills/psd-iready-report/build.js` | `infra/agent-image/skills/psd-iready-report/build.test.js` | `bun test infra/agent-image/skills/psd-iready-report/build.test.js` |
| Google Chat, Cloud Identity, or Vertex AI auth (keyless WIF) | [infrastructure/google-workload-identity.md](infrastructure/google-workload-identity.md) | `infra/lambdas/shared/google-chat-wif.ts` (copied to each Lambda mirror) | `tests/unit/google-chat-wif-mirrors.test.ts` | `bunx jest --silent tests/unit/google-chat-wif-mirrors.test.ts` |
| CDK stacks, Lambda bundling, IAM roles, or WAF rules | [infrastructure/overview.md](infrastructure/overview.md) | `infra/lib/agent-platform-stack.ts`, `infra/lib/frontend-stack-ecs.ts` | `infra/test/frontend-waf-body-signatures.test.ts` | `cd infra && bunx cdk synth` |
| Deployment, runbooks, or the OpenWiki update | [operations/overview.md](operations/overview.md) | `.github/workflows/openwiki-update.yml` | see page | see page |
| Test strategy or CI commands | [testing/overview.md](testing/overview.md) | `jest.config.js`, `playwright.config.ts`, `.github/workflows/ci.yml` | see page | `bun run lint`; `bun run typecheck` |
| Any other code change | this page, then the group overview | — | — | `bun run lint`; `bun run typecheck` |
