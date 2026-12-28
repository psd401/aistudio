---
type: reference
title: Testing Overview
description: Map of AI Studio's test suites (root Jest unit, component, integration and security tests; Playwright E2E guard and functional tiers run locally; Bun Lambda, skill and smoke tests; the Python harness; and infra CDK tests), the root and infra package.json commands that run them, the focused test paths for each change area, and the CI jobs that gate them.
tags: [testing, jest, playwright, e2e, bun, smoke, cdk, ci]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-28T08:17:09.449Z
sources:
  - id: openwiki-source-baf30c604828cfde90a8ab63
    resource: repo://.githooks/pre-push
  - id: openwiki-source-164e2da859b5277df81c7d94
    resource: repo://.github/workflows/ci.yml
  - id: openwiki-source-8037e2358a2c4f9b2c722a11
    resource: repo://AGENTS.md
  - id: openwiki-source-0efee8b5157daaab729742dd
    resource: repo://docs/guides/e2e-authenticated-testing.md
  - id: openwiki-source-08835ee269fba76bb03df441
    resource: repo://docs/guides/TESTING.md
  - id: openwiki-source-af7b5c216623dca53374a651
    resource: repo://infra/agent-image/skills/psd-freshservice/package.json
  - id: openwiki-source-e5a1ed0cad88acd9756285b6
    resource: repo://infra/jest.config.js
  - id: openwiki-source-18c5cf47fbe5b25a0a023387
    resource: repo://infra/lambdas/agent-router/package.json
  - id: openwiki-source-02c1c3e7ce0e117f6c17565e
    resource: repo://infra/package.json
  - id: openwiki-source-f63014065dedcddb38b8cff4
    resource: repo://jest.config.ci.js
  - id: openwiki-source-827e7e3d0b1e5569b0a4c3da
    resource: repo://jest.config.js
  - id: openwiki-source-5b54a58d1b51cd490b0e7162
    resource: repo://package.json
  - id: openwiki-source-5e753d9d77984cb67aae1517
    resource: repo://playwright.config.ts
  - id: openwiki-source-ebbad58aaac264f700508acd
    resource: repo://scripts/test/e2e-local.sh
  - id: openwiki-source-f21df1e608a96b1d4eef8e02
    resource: repo://tests/e2e/capability-api-guards.spec.ts
  - id: openwiki-source-069570ebd9931d224ed2c4eb
    resource: repo://tests/e2e/capability-functional.spec.ts
  - id: openwiki-source-c484c171a84d342028bf0794
    resource: repo://tests/e2e/global-setup.ts
  - id: openwiki-source-06643324a8c61d2c38b795ce
    resource: repo://tests/e2e/helpers/session-auth.ts
  - id: openwiki-source-43286b3ea0ba7ad1aefee825
    resource: repo://tests/security/security-headers.test.ts
  - id: openwiki-source-1a02f5772a0f127c4e70f2c4
    resource: repo://tests/smoke/atrium-visibility-reference.smoke.ts
  - id: openwiki-source-ac16e7e979bf293e21fb2173
    resource: repo://tests/unit/agentcore-boundary.test.ts
generated: { by: "openwiki/0.9.0", at: "2026-12-28T08:17:09.449Z" }
---

# Testing Overview

AI Studio uses several independent test runners. Each suite lives in its own directory and is started by a named script in the root `package.json`, in `infra/package.json`, or in a Lambda or skill directory. This page maps those suites, states when each one is required, lists the commands to run them, and points to the focused test files for each change area. The authoritative command list is `package.json` and `infra/package.json`. Every script name below was checked against those files; scripts that no longer exist are not documented.

## When tests are required

The testing guide, [docs/guides/TESTING.md](../../docs/guides/TESTING.md), sets the rule for feature work:

- **New user-facing features and user-visible bug fixes must include E2E coverage.** The guide asks for three cases per feature: a happy path, an auth gate (unauthenticated access is blocked), and one error state.
- **Refactors with no behavior change** do not need new E2E tests, but the existing suites must still pass.
- **Docs and config-only changes** do not need E2E tests.
- **API changes** need E2E coverage when the UI consumes the endpoint.

Pick the suites by the area you change, then run the matching command from the table below. The guide's Quick Start and CI sections are partly out of date. The GitHub workflow [.github/workflows/ci.yml](../../.github/workflows/ci.yml) does not run Playwright. The E2E suite runs locally through a pre-push hook that skips pushes with no application changes (see [Local E2E runner](#local-e2e-runner)).

## Suite map

| Suite | Location | Command (from `package.json`) | Notes |
|---|---|---|---|
| Jest unit, component, integration, security | `tests/unit/`, `tests/components/`, `tests/integration/`, `tests/security/` | `bun run test`, `bun run test:ci`, `bun run test:watch` | `bun run test` runs plain `jest`, which loads the root config. `test:ci` uses a separate CI config. Details below. |
| Streaming contracts | `lib/streaming/__tests__/` | `bun run test:streaming`, `bun run test:streaming:contract`, `bun run test:streaming:integration` | `preflight:ai-sdk-upgrade` runs the contract, streaming and typecheck steps together. |
| Performance | `tests/performance/` | `bun run test:perf` (plus `test:perf:ttft`, `:concurrent`, `:long`, `:memory`, `:stress`) | Excluded from `test:ci`. Run serially with `--runInBand`. |
| Playwright E2E | `tests/e2e/` | `bunx playwright test tests/e2e/`, `bun run test:e2e:local`, `bun run test:e2e:streaming` | Guard and functional tiers, described below. `test:e2e:local` is the authenticated runner. |
| Atrium, Nexus, and other smokes | `tests/smoke/` | `bun run test:smoke:<name>`; aggregate `bun run test:smoke:atrium` | Standalone scripts, mostly run with `bun run`. `test:smoke:auth-edge-production` runs under Node and `test:oauth-public-flow` under tsx. Several need a local Postgres. |
| Lambda tests | `infra/lambdas/*`, `infra/agent-media` | `bun run test:lambda:router`, `test:lambda:cron`, `test:lambda:media`, `test:lambda:triage-poll`, `test:lambda:triage-digest`, `test:lambda:group-sync` | Each script changes into its component directory and runs `bun test`. See the Bun section for install and file-selection rules. |
| Skill tests | `infra/agent-image/skills/psd-*` | `bun run test:skill:<name>` | Mostly `bun test`; `psd-workflows` uses `node --test`. `psd-freshservice` has no root script; CI runs its own `test` script from its directory. |
| Python harness | `infra/agent-image/**/test_*.py` | `bun run test:tool:psd-observances-extraction` (uv `unittest`) | CI runs a fixed list of agent-image modules with `uv run --python 3.12 --no-project -m unittest`. |
| CDK infra | `infra/test/` and `infra/test/unit/` | `cd infra && bun run test` | Separate Jest config in `infra/jest.config.js`. CI runs it in the `cdk-validate` job. |

### Focused test paths by change area

The rows below match the task-routing table in the [Quickstart](../quickstart.md). Read the owning wiki page first, then run the narrowest focused test.

| Change area | Focused test paths | Command |
|---|---|---|
| Nexus chat route | [app/api/nexus/chat/__tests__/](../../app/api/nexus/chat/__tests__/) | `bunx jest --silent app/api/nexus/chat` |
| Streaming, SSE keep-alive, answer-less turns | [lib/streaming/__tests__/](../../lib/streaming/__tests__/) | `bun run test:streaming` |
| Model routing | [router.test.ts](../../lib/nexus/model-router/__tests__/router.test.ts) | `bunx jest --silent lib/nexus/model-router/__tests__/router.test.ts` |
| Nexus system prompt and memory scope | [nexus-data-handling-prompts.test.ts](../../tests/unit/lib/nexus/nexus-data-handling-prompts.test.ts) | `bunx jest --silent tests/unit/lib/nexus/nexus-data-handling-prompts.test.ts` |
| Generated Word, Excel, PowerPoint, PDF, or text files | [document-create-tool.test.ts](../../tests/unit/lib/tools/document-create-tool.test.ts) | `bunx jest --silent tests/unit/lib/tools/document-create-tool.test.ts` |
| Atrium visibility, sharing grants, collections | [atrium-visibility.test.ts](../../tests/unit/atrium-visibility.test.ts) | `bunx jest --silent tests/unit/atrium-visibility.test.ts` |
| Repository MCP tools and write gates | [repository-write-tools.test.ts](../../tests/unit/lib/mcp/repository-write-tools.test.ts) | `bunx jest --silent tests/unit/lib/mcp/repository-write-tools.test.ts` |
| REST API v1, OAuth scopes, OpenAPI spec | [oauth-scopes.test.ts](../../tests/unit/lib/oauth/oauth-scopes.test.ts) | `bunx jest --silent tests/unit/lib/oauth/oauth-scopes.test.ts`; `bun run openapi:check` |
| Agent schedule validation, read-back, duplicate refusal | [agent-schedules-service.test.ts](../../tests/unit/agent-schedules-service.test.ts), [cron-dow.test.js](../../infra/agent-image/skills/psd-schedules/cron-dow.test.js) | `bunx jest --silent agent-schedules-service`; `bun run test:skill:schedules` |
| Scheduled run failure streaks and owner notices | [schedule-failure-notice.test.ts](../../infra/lambdas/agent-cron/schedule-failure-notice.test.ts) | `cd infra/lambdas/agent-cron && bun test schedule-failure-notice.test.ts` |
| Single-use credential-entry links | [agent-credential-entry-token.smoke.ts](../../tests/smoke/agent-credential-entry-token.smoke.ts) | `bun run test:smoke:agent-credential-entry` |
| GitHub command broker (`github-execute`) | [command-executor.test.ts](../../tests/unit/lib/agent-github/command-executor.test.ts) | `bunx jest --silent tests/unit/lib/agent-github/command-executor.test.ts` |
| `psd-iready-report` student report | [build.test.js](../../infra/agent-image/skills/psd-iready-report/build.test.js) | `bun test infra/agent-image/skills/psd-iready-report/build.test.js` |
| Google Chat, Cloud Identity, or Vertex AI keyless auth | [google-chat-wif-mirrors.test.ts](../../tests/unit/google-chat-wif-mirrors.test.ts) | `bunx jest --silent tests/unit/google-chat-wif-mirrors.test.ts` |
| CDK stacks, Lambda bundling, IAM roles, WAF rules | [frontend-waf-body-signatures.test.ts](../../infra/test/frontend-waf-body-signatures.test.ts) | `cd infra && bun run test` |
| AgentCore session permissions and the permissions boundary | [agentcore-boundary.test.ts](../../tests/unit/agentcore-boundary.test.ts) | `bunx jest --silent tests/unit/agentcore-boundary.test.ts` |
| Middleware and security headers | [security-headers.test.ts](../../tests/security/security-headers.test.ts) | `bun run test -- tests/security/security-headers.test.ts` |
| Capability guards and authenticated UI | [capability-api-guards.spec.ts](../../tests/e2e/capability-api-guards.spec.ts), [capability-functional.spec.ts](../../tests/e2e/capability-functional.spec.ts) | `bunx playwright test tests/e2e/capability-api-guards.spec.ts`; `bun run test:e2e:local` |

### Focused commands for agent platform areas

These commands are the ones `package.json` defines for the agent platform. Run the install step first where it is listed, because the root scripts do not install Lambda dependencies.

| Area | Install first | Full suite | Narrower run |
|---|---|---|---|
| Agent router Lambda | `cd infra/lambdas/agent-router && bun install --frozen-lockfile` | `bun run test:lambda:router` | `cd infra/lambdas/agent-router && bun test index.test.ts` |
| Agent cron Lambda | `cd infra/lambdas/agent-cron && bun install --frozen-lockfile` (CI installs it; the root script does not) | `bun run test:lambda:cron` | `cd infra/lambdas/agent-cron && bun test schedule-failure-notice.test.ts` |
| Agent skills (`psd-*`) | none | `bun run test:skill:<name>`, for example `test:skill:schedules`, `test:skill:workspace`, `test:skill:atrium` | `bun run test:skill:email-triage` runs two named files |
| Agent image Python | `uv` on Python 3.12 | `bun run test:tool:psd-observances-extraction` (one module) | `uv run --python 3.12 --no-project -m unittest infra/agent-image/test_legacy_chats.py` |

The agent-image Python modules that CI runs as a group are listed in the [Bun, Python, and CDK suites](#bun-python-and-cdk-suites) section. Skills outside the root list, such as `psd-freshservice`, run from their own directory.

### Jest (root)

`bun run test` runs `jest`, which loads [jest.config.js](../../jest.config.js) by default. The config uses `next/jest`, a `jsdom` environment, and two setup files: `jest.setup.js` and `tests/setup.ts`. The config maps `@/` to the repo root and swaps several UI and third-party modules for mocks in `tests/mocks/`. Those mocks are needed so that Radix primitives and `next-auth/react` run under Jest.

The config excludes these paths:

- `tests/e2e/`, which Playwright owns.
- Most of `infra/`. The only exception is `infra/lambdas/agent-triage-poll/__tests__/`, which runs through the root gate.
- `.next/` and nested worktrees under `.claude/worktrees/`.

`bun run test:ci` uses [jest.config.ci.js](../../jest.config.ci.js), the config CI runs. It excludes `tests/performance/` as well, so performance tests stay out of PR checks. `bun run test:watch` runs `jest --watch` for local work.

Integration tests under `tests/integration/` are normal `*.test.ts` files and run in the same Jest pass. `tests/security/security-headers.test.ts` is also a Jest test. It runs with a Node environment and calls the real `middleware` export from `@/middleware`.

### Playwright E2E

[playwright.config.ts](../../playwright.config.ts) sets `testDir` to `tests/e2e`. It takes `baseURL` from `PLAYWRIGHT_BASE_URL` and falls back to `http://localhost:3000`. It runs `fullyParallel`, retries each test twice, and uses one worker when `CI` is set. The `globalSetup` file is `tests/e2e/global-setup.ts`.

Specs that call live AI providers (voice mode, assistant-architect streaming, tools, and agentic mode, nexus chat tools, nexus workspace live chat, model-compare polling, and nexus chat-core and advanced) are skipped when `E2E_EXCLUDE_EXTERNAL` is set. The regex is `EXTERNAL_PROVIDER_SPECS` in the config.

**Guard tier (unauthenticated, CI-safe).** Guard specs assert access control only. Examples are `capability-api-guards.spec.ts`, `capability-layout-guards.spec.ts`, and the `*.guard.spec.ts` files. They use the unauthenticated `{ request }` fixture and expect `401` responses or redirects after the cookies are cleared. They need no environment variables. Run them against the running dev app:

```bash
PLAYWRIGHT_BASE_URL=http://localhost:3000 bunx playwright test \
  tests/e2e/capability-api-guards.spec.ts tests/e2e/capability-layout-guards.spec.ts
```

**Functional tier (authenticated).** Functional specs drive the real UI as a logged-in user. They are named `*.functional.spec.ts`, or they are gated by the same check. Some `*.spec.ts` files, such as `admin-users.spec.ts`, also use the gate. Check each spec's own `test.skip` condition. The gate is `PLAYWRIGHT_AUTH_ENABLED`. When it is not `true`, the functional specs are skipped.

The functional tier needs three things:

1. `AUTH_SECRET` from `.env.local`. The session cookie is signed with it.
2. A host dev server on port `3100`, started with `PORT=3100 ... bun run server.ts`. The Docker app on `:3000` runs a production build and does not accept the minted cookie.
3. `PLAYWRIGHT_AUTH_ENABLED=true PLAYWRIGHT_BASE_URL=http://localhost:3100`.

The helper [tests/e2e/helpers/session-auth.ts](../../tests/e2e/helpers/session-auth.ts) mints a NextAuth (Auth.js v5) JWT with the `authjs.session-token` salt. It sets a 12-hour `tokenLifetimeMs`. Without that field, `auth.ts` refreshes the token against Cognito, the refresh fails, and the request returns `401`. `authenticateContext` injects the cookie with `context.addCookies`. A raw `Cookie:` header is not reliable. The seeded users are `test@example.com` (admin), `staff@example.com`, and `student@example.com` (no capabilities). Their `cognito_sub` values must match `scripts/db/seed-local.sql`.

When `PLAYWRIGHT_AUTH_ENABLED=true`, `global-setup.ts` writes storage state for the admin and staff users under `tests/e2e/.auth/`. When `PLAYWRIGHT_WARM=1`, it also loads the routes the suite visits so that the dev server compiles them before the parallel run.

Full setup steps, including database migrations and the seed, are in [docs/guides/e2e-authenticated-testing.md](../../docs/guides/e2e-authenticated-testing.md).

### Bun, Python, and CDK suites

Lambda and skill tests are not part of the root Jest run. Each has a root script that changes into its own directory and runs `bun test` (or `node --test` for `psd-workflows`). Some scripts pass named files instead of the whole directory: `test:lambda:triage-digest` runs only `digest-window.test.ts`, `test:skill:directory` runs only `run.test.js`, and `test:skill:email-triage` runs `run.test.js` and `parity.test.js`.

The directory must have its dependencies installed first. `infra/lambdas/agent-router`, `infra/lambdas/agent-cron`, and `infra/agent-media` each have their own `package.json`, and the root scripts `test:lambda:router`, `test:lambda:cron`, and `test:lambda:media` do not run `bun install`. CI installs those three directories with `bun install --frozen-lockfile` before their Lambda test steps. `test:lambda:triage-poll` and `test:lambda:group-sync` run the install inside the script. In a fresh checkout, run the matching install before the router script, as the [agent-router install requirement](#verification-checklist) describes.

The agent-image Python suites are split across two gates. The root script `test:tool:psd-observances-extraction` runs one module with `uv run --python 3.12 --no-project -m unittest`. CI runs a fixed list of other agent-image modules with the same `uv` command (with `openpyxl`, `boto3` and `botocore` pinned through `--with`). The direct-AWS relay tests (`test_mantle_proxy.py` and `test_tts_synthesize.py`) also run through `uv`, and CI runs one model-UID isolation test as root with `sudo` and the system `python3 -m unittest`. A Python module that is not in CI's fixed list is not run by any gate, so a new module must be added to that list.

The Bun smoke scripts under `tests/smoke/` run through their `test:smoke:*` names. Several need a local database. Those commands set `DATABASE_URL=postgresql://postgres:postgres@localhost:5432/aistudio` and `DB_SSL=false` inline. Start Postgres with `bun run db:up` and seed it before running them. The Atrium visibility smoke also needs the seed `tests/e2e/fixtures/atrium-reference-seed.sql` applied first. CI's `unified-content-integration` job migrates and seeds a pgvector Postgres service and then runs the unified-content foundation smoke against it.

Some Atrium pipelines cannot be loaded by Jest. The Atrium markdown render pipeline imports pure-ESM unified, remark and rehype packages that `next/jest` does not transform. Tests that reach it must mock `@/lib/content/render/markdown-render`, and the pipeline is verified by the Bun smoke `tests/smoke/atrium-markdown-render.smoke.ts` and by CI's `bun run test:smoke:atrium` step.

`infra/` has its own Jest config, [infra/jest.config.js](../../infra/jest.config.js). It uses SWC instead of ts-jest, and its two projects cover `infra/test` and `infra/lambdas/*/__tests__`. `cd infra && bun run test` runs `jest --runInBand`. CI runs this in the `cdk-validate` job before it synthesizes stacks. Serial execution is required. The CDK suites synthesize stacks, and parallel workers can deadlock while they stage Lambda assets into the same directories. The infra `build` script also runs `test:lambdas`, which executes the `bun test` suites for `embedding-generator` and `agent-skill-builder`.

## Local E2E runner

The full authenticated E2E suite is run by `bun run test:e2e:local`, which executes [scripts/test/e2e-local.sh](../../scripts/test/e2e-local.sh). The runner starts a dev server on port `3100` (`E2E_PORT`), or reuses a healthy server there only if that server belongs to the same worktree. If another checkout owns the port, it scans `E2E_PORT+1` through `+9` for a free port. It seeds the local database with `scripts/db/seed-local.sql` and the authenticated E2E fixtures, warms the heavy routes, and then runs Playwright with two workers (`E2E_WORKERS=2`). It exits immediately when `CI=true` or `SKIP_E2E=1` is set.

`AGENTS.md`'s quick reference lists `bun run test:e2e`, but `package.json` does not define that script. Use `bun run test:e2e:local` for the authenticated suite, or `bunx playwright test tests/e2e/` for a direct run.

The committed `.githooks/pre-push` hook runs this script before pushes. It skips two kinds of push: delete-only pushes, and pushes where every changed file is under `infra/`, `docs/`, or `openwiki/`, or is a Markdown file. The hook fails open. A new branch with no remote counterpart, or a failed diff, runs the suite. Use `SKIP_E2E=1 git push` to bypass the hook for one push.

## Verification checklist

- Changed a user-facing page, server action, or API that the UI uses: add or extend a functional E2E spec with the happy path, an auth gate case, and an error case. Run `bun run test:e2e:local` before pushing.
- Changed a module under `lib/`, `components/`, or `app/`: run `bun run test` (or the one file with `bun run test -- path/to/file.test.ts`). Run `bun run typecheck` and `bun run lint` as well.
- Changed `infra/lambdas/agent-router`: run `bun install --frozen-lockfile` in that directory, then `bun run test:lambda:router`.
- Changed a skill under `infra/agent-image/skills/psd-*`: run its `test:skill:*` script. If no root script exists (`psd-freshservice`), run the `test` script in the skill's own directory.
- Changed CDK stacks or constructs: run `cd infra && bun run test`.
- Changed streaming or the AI SDK version: run `bun run preflight:ai-sdk-upgrade`.

## Related pages

- [Quickstart](../quickstart.md) covers the local development setup that the functional tier depends on.
- [Agent Platform](../agent-platform/overview.md) describes the agent-router, skill, and Lambda components whose tests are listed above.
- [Infrastructure](../infrastructure/overview.md) covers the CDK stacks tested under `infra/test/`.
- [Operations](../operations/overview.md) covers the CI and deployment workflows that run these suites.
- [Architecture](../architecture/overview.md) describes the application layers that the Jest and E2E suites exercise.
