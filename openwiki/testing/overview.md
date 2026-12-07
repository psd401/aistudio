---
type: reference
title: Testing Strategy and Commands
description: Map of AI Studio's test suites (Jest unit, component, integration and security tests; Playwright E2E guard and functional tiers; Bun Lambda, skill and smoke tests; the Python harness; and CDK infra tests), the root package.json commands that run them, and when each is required.
tags: [testing, jest, playwright, e2e, bun, smoke, cdk, ci]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-07T08:19:19.671Z
sources:
  - id: openwiki-source-baf30c604828cfde90a8ab63
    resource: repo://.githooks/pre-push
  - id: openwiki-source-164e2da859b5277df81c7d94
    resource: repo://.github/workflows/ci.yml
  - id: openwiki-source-0efee8b5157daaab729742dd
    resource: repo://docs/guides/e2e-authenticated-testing.md
  - id: openwiki-source-08835ee269fba76bb03df441
    resource: repo://docs/guides/TESTING.md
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
generated: { by: "openwiki/0.9.0", at: "2026-12-07T08:19:19.671Z" }
---

# Testing Strategy and Commands

AI Studio uses several independent test runners. Each suite lives in its own directory and is started by a named script in the root `package.json` (or in a Lambda or skill directory). This page maps those suites, states when each one is required, and lists the commands to run them. The authoritative command list is `package.json`; the commands below were checked against its `scripts` block.

## When tests are required

The testing guide, [docs/guides/TESTING.md](../../docs/guides/TESTING.md), sets the rule for feature work:

- **New user-facing features and user-visible bug fixes must include E2E coverage.** The guide asks for three cases per feature: a happy path, an auth gate (unauthenticated access is blocked), and one error state.
- **Refactors with no behavior change** do not need new E2E tests, but the existing suites must still pass.
- **Docs and config-only changes** do not need E2E tests.
- **API changes** need E2E coverage when the UI consumes the endpoint.

Pick the suites by the area you change, then run the matching command from the table below. The guide's Quick Start and CI sections are partly out of date. The GitHub workflow [.github/workflows/ci.yml](../../.github/workflows/ci.yml) does not run Playwright. The E2E suite runs locally through a pre-push hook (see [Local E2E runner](#local-e2e-runner)).

## Suite map

| Suite | Location | Command (from `package.json`) | Notes |
|---|---|---|---|
| Jest unit, component, integration, security | `tests/unit/`, `tests/components/`, `tests/integration/`, `tests/security/` | `bun run test`, `bun run test:ci`, `bun run test:watch` | Root Jest config, jsdom environment. Details below. |
| Streaming contracts | `lib/streaming/__tests__/` | `bun run test:streaming`, `bun run test:streaming:contract`, `bun run test:streaming:integration` | `preflight:ai-sdk-upgrade` runs the contract, streaming and typecheck steps together. |
| Performance | `tests/performance/` | `bun run test:perf` (plus `test:perf:ttft`, `:concurrent`, `:long`, `:memory`, `:stress`) | Excluded from `test:ci`. Run serially with `--runInBand`. |
| Playwright E2E | `tests/e2e/` | `bunx playwright test tests/e2e/`, `bun run test:e2e:local`, `bun run test:e2e:streaming` | Guard and functional tiers, described below. |
| Atrium, Nexus, and other Bun smokes | `tests/smoke/` | `bun run test:smoke:<name>`; aggregate `bun run test:smoke:atrium` | Standalone Bun scripts. Several need a local Postgres. |
| Lambda tests | `infra/lambdas/*` | `bun run test:lambda:router`, `test:lambda:cron`, `test:lambda:media`, `test:lambda:triage-poll`, `test:lambda:triage-digest`, `test:lambda:group-sync` | `bun test` inside each Lambda directory. |
| Skill tests | `infra/agent-image/skills/psd-*` | `bun run test:skill:<name>` | Mostly `bun test`; `psd-workflows` uses `node --test`. |
| Python harness | `infra/agent-image/**/test_*.py` | `bun run test:tool:psd-observances-extraction` (uv `unittest`) | CI also runs a list of `python3 -m unittest` modules. |
| CDK infra | `infra/test/` and `infra/test/unit/` | `cd infra && bun run test` | Separate Jest config in `infra/jest.config.js`. |

### Jest (root)

`bun run test` runs `jest` with [jest.config.js](../../jest.config.js). It uses `next/jest`, a `jsdom` environment, and two setup files: `jest.setup.js` and `tests/setup.ts`. The config maps `@/` to the repo root and swaps several UI and third-party modules for mocks in `tests/mocks/`. Those mocks are needed so that Radix primitives and `next-auth/react` run under Jest.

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

Lambda and skill tests are not part of the root Jest run. Each has a root script that changes into its own directory and runs `bun test` (or `node --test`). The rule is that the directory must have its dependencies installed first. For `infra/lambdas/agent-router`, the root script `test:lambda:router` does not run `bun install`. CI installs it in a separate step with `bun install --frozen-lockfile` (see the "Install agent-router dependencies" step in `ci.yml`). Run that install before `bun run test:lambda:router` in a fresh checkout. The agent-router directory has its own `package.json`, and its tests import AWS and Google SDK packages from there.

The Bun smoke scripts under `tests/smoke/` run directly with `bun run`. Several need a local database. Those commands set `DATABASE_URL=postgresql://postgres:postgres@localhost:5432/aistudio` and `DB_SSL=false`. Start Postgres with `bun run db:up` and seed it before running them. The Atrium visibility smoke also needs the seed `tests/e2e/fixtures/atrium-reference-seed.sql` applied first.

`infra/` has its own Jest config, [infra/jest.config.js](../../infra/jest.config.js). It uses SWC instead of ts-jest, and its two projects cover `infra/test` and `infra/lambdas/*/__tests__`. `cd infra && bun run test` runs `jest --runInBand`. Serial execution is required. The CDK suites synthesize stacks, and parallel workers can deadlock while they stage Lambda assets into the same directories.

## Local E2E runner

The full authenticated E2E suite is run by `bun run test:e2e:local`, which executes [scripts/test/e2e-local.sh](../../scripts/test/e2e-local.sh). The runner starts or reuses a dev server on `:3100`, seeds the test data, warms the routes, and then runs Playwright with two workers. It exits immediately when `CI=true`. It also exits when `SKIP_E2E=1` is set.

The committed `.githooks/pre-push` hook runs this script on every push. It skips delete-only pushes. Use `SKIP_E2E=1 git push` to bypass it for one push.

## Verification checklist

- Changed a user-facing page, server action, or API that the UI uses: add or extend a functional E2E spec with the happy path, an auth gate case, and an error case. Run `bun run test:e2e:local` before pushing.
- Changed a module under `lib/`, `components/`, or `app/`: run `bun run test` (or the one file with `bun run test -- path/to/file.test.ts`). Run `bun run typecheck` and `bun run lint` as well.
- Changed `infra/lambdas/agent-router`: run `bun install --frozen-lockfile` in that directory, then `bun run test:lambda:router`.
- Changed a skill under `infra/agent-image/skills/psd-*`: run its `test:skill:*` script.
- Changed CDK stacks or constructs: run `cd infra && bun run test`.
- Changed streaming or the AI SDK version: run `bun run preflight:ai-sdk-upgrade`.

## Related pages

- [Quickstart](../quickstart.md) covers the local development setup that the functional tier depends on.
- [Agent Platform](../agent-platform/overview.md) describes the agent-router, skill, and Lambda components whose tests are listed above.
- [Infrastructure](../infrastructure/overview.md) covers the CDK stacks tested under `infra/test/`.
- [Operations](../operations/overview.md) covers the CI and deployment workflows that run these suites.
- [Architecture](../architecture/overview.md) describes the application layers that the Jest and E2E suites exercise.
