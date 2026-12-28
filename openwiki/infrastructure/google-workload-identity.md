---
type: Integration
title: Keyless Google Auth (Workload Identity Federation)
description: How AI Studio's Lambdas and web tier authenticate to Google Chat, the Cloud Identity Groups API, and Vertex AI (every Gemini call on the web tier, including chat, image, voice Live, native tools, and Deep Research) without service-account keys, through AWS to Google workload identity federation (#1989, Vertex AI routing).
tags: [infrastructure, google, workload-identity, security, agents, group-sync, vertex-ai, gemini, deep-research, voice]
openwiki:
  roles: [infrastructure, integration, operations]
  change_kinds: [auth, deployment-config]
  source_paths:
    - lib/ai/google-provider.ts
    - lib/ai/google-vertex-wif.ts
    - lib/ai/gemini-deep-research-service.ts
    - lib/ai/provider-factory.ts
    - lib/streaming/provider-adapters/gemini-adapter.ts
    - lib/voice/gemini-live-provider.ts
    - infra/lib/constructs/ecs-service.ts
    - infra/lambdas/shared/google-chat-wif.ts
    - infra/lambdas/agent-router/google-chat-wif.ts
    - infra/lambdas/agent-cron/google-chat-wif.ts
    - infra/lambdas/agent-triage-poll/google-chat-wif.ts
    - infra/lambdas/agent-triage-digest/google-chat-wif.ts
    - infra/lambdas/group-sync/directory-auth.ts
    - infra/lambdas/group-sync/directory-client.ts
    - infra/lambdas/group-sync/config.ts
    - infra/lib/agent-platform-stack.ts
    - infra/lib/processing-stack.ts
    - lib/groups/settings.ts
  symbols: [createGoogleChatWifAuth, createDirectoryAuth, GOOGLE_CHAT_BOT_SCOPE, CLOUD_IDENTITY_GROUPS_READONLY_SCOPE, googleChatAuthEnvironment, GOOGLE_CHAT_SERVICE_ACCOUNTS, resolveConfig, readVertexWifConfig, getVertexWifAuthClient, createGoogleClient, VERTEX_INTERACTIONS_LOCATION, createGoogleModelProvider, getGoogleGenAIOptions, isGoogleConfigured, VERTEX_GEMINI_LOCATION, VERTEX_LIVE_LOCATION]
  test_paths:
    - tests/unit/lib/ai/google-provider.test.ts
    - tests/unit/lib/ai/provider-factory-google.test.ts
    - tests/unit/lib/ai/google-vertex-wif.test.ts
    - tests/unit/lib/ai/gemini-deep-research-service.test.ts
    - tests/unit/google-chat-wif-mirrors.test.ts
    - infra/lambdas/agent-router/google-chat-wif.test.ts
    - infra/lambdas/group-sync/directory-auth.test.ts
    - infra/test/agent-google-chat-wif.test.ts
    - infra/test/unit/processing-stack-group-sync-wif.test.ts
  invariants:
    - No Chat or Directory service-account JSON key is stored or read; the Lambdas exchange AWS identity for a short-lived Google token.
    - Each Chat-posting Lambda copy of google-chat-wif.ts is byte-identical to infra/lambdas/shared/google-chat-wif.ts.
    - The Chat client requests only the chat.bot scope; group sync requests only the cloud-identity.groups.readonly scope.
    - Group sync is not configured, and its runs are skipped, when GOOGLE_DIRECTORY_CUSTOMER_ID is empty.
    - A staging CDK synth fails closed because no staging Chat app service account is defined.
    - Every web-tier Gemini call (chat, image, native tools, voice Live, Deep Research) uses Vertex AI with a federated token when all three GOOGLE_VERTEX_* variables are set; with none set it uses the Gemini API key (local development only); with only some set it throws and never reads the API key.
  validation_commands:
    - bunx jest --silent tests/unit/google-chat-wif-mirrors.test.ts
    - cd infra/lambdas/agent-router && bun test google-chat-wif.test.ts
    - bun run test:lambda:group-sync
    - bunx jest --silent tests/unit/lib/ai/google-provider.test.ts tests/unit/lib/ai/provider-factory-google.test.ts tests/unit/lib/ai/google-vertex-wif.test.ts tests/unit/lib/ai/gemini-deep-research-service.test.ts
verified:
  - by: openwiki/0.9.0
    at: 2026-12-28T08:17:09.449Z
sources:
  - id: openwiki-source-a25a7844edb7706eacee6dfd
    resource: repo://infra/lambdas/agent-cron/index.ts
  - id: openwiki-source-8d4cb97b1803705370c6cbad
    resource: repo://infra/lambdas/agent-router/google-chat-wif.ts
  - id: openwiki-source-160f379d4ffe09d91a691f0b
    resource: repo://infra/lambdas/agent-router/index.ts
  - id: openwiki-source-56927226050e057d03c3bd4b
    resource: repo://infra/lambdas/agent-triage-digest/index.ts
  - id: openwiki-source-5c686e93659636aa8948cd95
    resource: repo://infra/lambdas/agent-triage-poll/chat.ts
  - id: openwiki-source-3ce98076bf897729c023981e
    resource: repo://infra/lambdas/group-sync/config.ts
  - id: openwiki-source-3113d3e51b632da172325459
    resource: repo://infra/lambdas/group-sync/directory-auth.ts
  - id: openwiki-source-4d6937ea85d328f4a9972422
    resource: repo://infra/lambdas/group-sync/index.ts
  - id: openwiki-source-3955397c375e3d9fd8c1d021
    resource: repo://infra/lambdas/shared/google-chat-wif.ts
  - id: openwiki-source-003c8a4d691b8a090a528df1
    resource: repo://infra/lib/agent-platform-stack.ts
  - id: openwiki-source-a8a90baf626ce349e826ab89
    resource: repo://infra/lib/constructs/ecs-service.ts
  - id: openwiki-source-1661375308da3859cd5c552d
    resource: repo://infra/lib/processing-stack.ts
  - id: openwiki-source-23d39841f56fff6d228688e7
    resource: repo://infra/test/agent-google-chat-wif.test.ts
  - id: openwiki-source-6c41fb79d0cce6e67e86812e
    resource: repo://lib/ai/gemini-deep-research-service.ts
  - id: openwiki-source-a810a8f4525302ced88d79b2
    resource: repo://lib/ai/google-provider.ts
  - id: openwiki-source-c5b809c1abd7c5916c90ca21
    resource: repo://lib/ai/google-vertex-wif.ts
  - id: openwiki-source-55e3311aaabc7b9f142c949e
    resource: repo://tests/unit/google-chat-wif-mirrors.test.ts
  - id: openwiki-source-58421ee2d093763c4086529f
    resource: repo://tests/unit/lib/ai/gemini-deep-research-service.test.ts
  - id: openwiki-source-6d01dd579365ffc7b3e9503b
    resource: repo://tests/unit/lib/ai/google-provider.test.ts
generated: { by: "openwiki/0.9.0", at: "2026-12-28T08:17:09.449Z" }
---

# Keyless Google Auth (Workload Identity Federation)

Before #1989, the Google Chat app and the group-sync Lambda each read a Google service-account JSON key from AWS Secrets Manager (`psd-agent-google-sa-{env}`, and a `GOOGLE_DIRECTORY_SA_SECRET_ARN` setting). Both now authenticate with workload identity federation: the Lambda's AWS role is exchanged for a short-lived Google token. No key is stored in Secrets Manager, and the group-sync settings no longer carry a key ARN.

The Google side (the `chat-app` and `directory-reader` providers in the `aws-agent-broker` pool, and the trust on each service account) lives in the separate `psd401/psd-gcp-infra` repository. This repository holds the AWS side: the audience, the service-account email, and the role names that the Google side must trust. The Vertex AI path has the same split; its Google-side `vertex-ai` provider is also in `psd-gcp-infra`.

## Three Paths, One Pattern

| Consumer | Helper | Google identity | Scope | Configured by |
|---|---|---|---|---|
| Chat posting: router, cron, triage poll and digest Lambdas | `createGoogleChatWifAuth()` (copied into each Lambda) | Chat app service account for the environment | `https://www.googleapis.com/auth/chat.bot` | `googleChatAuthEnvironment()` in `infra/lib/agent-platform-stack.ts` |
| Directory membership reads: `group-sync` Lambda | `createDirectoryAuth()` in `infra/lambdas/group-sync/directory-auth.ts` | Shared `directory-groups-reader` service account (no key, no domain-wide delegation) | `https://www.googleapis.com/auth/cloud-identity.groups.readonly` | `GOOGLE_DIRECTORY_WIF_AUDIENCE` and `GOOGLE_DIRECTORY_SERVICE_ACCOUNT_EMAIL` in `infra/lib/processing-stack.ts` |
| Every Gemini call on the web tier: chat, image, native tools, voice Live, Deep Research (Vertex AI) | `getGoogleGenAIOptions()` and `createGoogleModelProvider()` in `lib/ai/google-provider.ts`, which call `readVertexWifConfig()` and `getVertexWifAuthClient()` in `lib/ai/google-vertex-wif.ts` | `aistudio-vertex` service account in the environment's Vertex project (`googleCloud.vertexProjectIds`) | `https://www.googleapis.com/auth/cloud-platform` | `GOOGLE_VERTEX_*` variables in `infra/lib/constructs/ecs-service.ts` |

The helpers differ in one place that matters for maintenance. The Chat and Vertex helpers supply AWS credentials themselves from the AWS SDK (`defaultProvider()` and `fromNodeProviderChain()` respectively), because google-auth-library's built-in AWS source reads only `AWS_ACCESS_KEY_*` variables or EC2 instance metadata and fails on ECS Fargate tasks. The directory helper uses google-auth-library's built-in AWS source (`credential_source.environment_id: "aws1"`), which reads the Lambda runtime's environment credentials. Changing either one to match the other changes which runtimes can authenticate.

## Chat Auth Flow

```mermaid
sequenceDiagram
    participant L as Chat-posting Lambda
    participant SDK as AWS SDK default chain
    participant STS as Google STS
    participant IAM as Google IAM Credentials
    participant Chat as Google Chat API
    L->>SDK: resolve AWS credentials and region
    SDK-->>L: task or execution role credentials
    L->>STS: exchange signed GetCallerIdentity proof at the chat-app audience
    STS-->>L: federated access token
    L->>IAM: impersonate the Chat app service account
    IAM-->>L: access token with chat.bot scope
    L->>Chat: create or update messages
```

*Caption: `google-auth-library` signs and exchanges the proof. The Lambda code only supplies the AWS credentials and the URLs.*

### Mirrored Helper

`createGoogleChatWifAuth()` builds a `chatPkg.auth.AwsClient` from `GOOGLE_CHAT_WIF_AUDIENCE` and `GOOGLE_CHAT_SERVICE_ACCOUNT_EMAIL`. It throws synchronously when it is called, if either variable or the AWS region is missing. Each Lambda calls it while it builds its Chat client, so a misconfigured Lambda fails before it sends a message. The router imports it at `infra/lambdas/agent-router/index.ts` line 71 and builds its cached Chat auth at line 2863. The canonical file is `infra/lambdas/shared/google-chat-wif.ts`. The Lambda build contexts are isolated, so the same file is copied byte-for-byte into `agent-router`, `agent-cron`, `agent-triage-poll`, and `agent-triage-digest`.

**Extension rule:** edit only the shared file, then copy it to the four Lambda directories. `tests/unit/google-chat-wif-mirrors.test.ts` compares each copy to the canonical file and also checks that each `package.json` pins `@googleapis/chat` `^47.0.0`.

### Environment Wiring

`agent-platform-stack.ts` builds the audience (the `chat-app` provider; the pool's project number is `googleCloud.wifPoolProjectNumber` in git-ignored `infra/cdk.local.json`) and reads the per-environment service accounts from `googleCloud.chatServiceAccounts`. The helper `googleChatAuthEnvironment()` returns the two variables for each Chat-posting compute unit. Staging has no entry: the function throws during synthesis, because `infra/bin/infra.ts` instantiates no staging stack and no staging Chat app exists.

The stack comment lists the roles the Google provider trusts by exact name: `psd-agent-router-execution-role-{env}`, `psd-agent-cron-execution-role-{env}`, `psd-agent-triage-worker-execution-role-{env}`, `psd-agent-triage-digest-execution-role-{env}`, and `psd-agent-job-runner-task-role-{env}`. A role rename in CDK must be matched in `psd-gcp-infra` first, or Chat posts fail closed. The job-runner Fargate task receives the same two Chat variables and carries the trusted role name, but no source file in this repository imports `createGoogleChatWifAuth()` into the job runner; its Chat use is outside this repository's code. `infra/test/agent-google-chat-wif.test.ts` asserts that no Chat key secret or `GOOGLE_CREDENTIALS_SECRET_ARN` reference remains, that the four Lambdas and the job-runner task carry the WIF configuration, and that the job-runner role has its trusted name.

## Directory Auth and Group Sync

`infra/lambdas/group-sync/index.ts` calls `createDirectoryAuth()` and passes the client to `createDirectoryClient`. The sync is gated by two settings. Its runtime keys are read from the settings table by `resolveConfig` in `infra/lambdas/group-sync/config.ts`:

- `GROUP_SYNC_ENABLED` must be exactly `true` for scheduled runs. Manual runs ignore it, so an admin can sync while the hourly schedule is paused.
- `GOOGLE_DIRECTORY_CUSTOMER_ID` is required for any run. Without it the handler returns `skipped` with reason `not-configured`.

The keys `GOOGLE_DIRECTORY_SA_SECRET_ARN` and `GOOGLE_DIRECTORY_DWD_SUBJECT` were removed from both `lib/groups/settings.ts` and the Lambda. The `group-sync` execution role is named `psd-group-sync-{env}-execution-role-{env}`, which the directory-reader provider trusts. `infra/test/unit/processing-stack-group-sync-wif.test.ts` pins that name and the two WIF variables for `dev` and `prod`. The Admin → Groups membership model that consumes these rows is described in [Data Models](../data-models/overview.md).

## Vertex AI for Gemini

The web tier reaches Gemini through Vertex AI with a federated token whenever the `GOOGLE_VERTEX_*` variables are set (the deployed case). The Gemini API key in the `GOOGLE_API_KEY` settings row is used only in local development, where those variables are unset. The repository's AI-services standard (cited as standard 14 in the source comments) allows an API key only where a service has no keyless path, so every Gemini feature now goes through one seam.

### Gemini Client Selection

`lib/ai/google-provider.ts` is the single place that decides how the web app reaches Gemini. Its callers are:

- `createGoogleModelProvider()`: AI SDK provider for chat, Google Search grounding, and image models. Used by `createGoogleModel` in `lib/ai/provider-factory.ts`, `GeminiAdapter.createModel` in `lib/streaming/provider-adapters/gemini-adapter.ts`, `createGoogleNativeTools` in `lib/tools/provider-native-tools.ts`, and `generateWithGemini` in `lib/ai/image-generation-service.ts`.
- `getGoogleGenAIOptions(location)`: `@google/genai` client options for the SDK-native callers. Gemini Live (`lib/voice/gemini-live-provider.ts`) and Deep Research (`createGoogleClient` in `lib/ai/gemini-deep-research-service.ts`) use it, each with its own location.
- `isGoogleConfigured()`: the credential probe used by `getConfiguredChatProviders` in `lib/ai/provider-credentials.ts` and by `getVoiceAvailability` in `lib/voice/availability.ts`. It reports true with Vertex configured and no key, so the availability check does not require a key on deploy.

```mermaid
flowchart TD
    A["Gemini caller asks for a client"] --> B{"Are all GOOGLE_VERTEX variables set"}
    B -->|yes| C["Vertex client with WIF auth client"]
    B -->|none set| D{"Is GOOGLE_API_KEY set"}
    B -->|only some set| E["Throw naming the missing variables"]
    D -->|yes| F["Gemini API client with apiKey"]
    D -->|no| G["Throw Google API key not configured"]
```

*Caption: the seam fails closed. A partial Vertex config throws and never falls back to the key. Only the no-Vertex branch reads the key.*

The location is chosen per model family, and each caller passes its own. `VERTEX_GEMINI_LOCATION` is `global` for chat and image models (the Gemini 3.x previews and Nano Banana image models are served only there). `VERTEX_LIVE_LOCATION` is `us`, because Gemini Live is not served from `global`. Deep Research uses `VERTEX_INTERACTIONS_LOCATION` from `google-vertex-wif.ts`.

The `@ai-sdk/google-vertex` package provides `createVertex` for the AI SDK path. The `@ai-sdk/google` package still provides the key path, which is created per call and never written to `process.env.GOOGLE_GENERATIVE_AI_API_KEY`.

**Change guidance:** add a new Gemini caller through `createGoogleModelProvider()` or `getGoogleGenAIOptions()`, not through `createGoogleGenerativeAI({ apiKey })` or `new GoogleGenAI({ apiKey })`. A new key-only construction silently reintroduces the key on deploy. `tests/unit/lib/ai/provider-factory-google.test.ts` also asserts that the three source modules never assign `process.env.GOOGLE_GENERATIVE_AI_API_KEY`.

### Deep Research Interactions

Deep Research runs as a Gemini Interactions call. Before this path existed, `createGoogleClient()` in `lib/ai/gemini-deep-research-service.ts` always built a Gemini API client from the `GOOGLE_API_KEY` settings row. A dev run failed with a 402 from the Gemini API. Vertex AI documents the same agent, `deep-research-preview-04-2026`, on its Interactions API at the `global` location, so the web tier calls Vertex with a federated token. `createGoogleClient()` now delegates to `getGoogleGenAIOptions(VERTEX_INTERACTIONS_LOCATION)`.

The service's callers are unchanged. The Nexus chat route in `app/api/nexus/chat/route.ts` and the agent owner-operation broker in `lib/agent-credentials/owner-operation-broker.ts` both load `runDeepResearch` and the interaction functions from this service. Only client construction changed; create, get, cancel, and poll code is the same.

```mermaid
sequenceDiagram
    participant S as Deep Research service on the web tier
    participant SDK as AWS SDK provider chain
    participant STS as Google STS
    participant IAM as Google IAM Credentials
    participant V as Vertex AI Interactions API
    S->>SDK: resolve ECS task role credentials
    SDK-->>S: access key, secret, session token
    S->>STS: exchange signed GetCallerIdentity proof at the vertex-ai audience
    STS-->>S: federated token
    S->>IAM: impersonate the aistudio-vertex service account
    IAM-->>S: access token with cloud-platform scope
    S->>V: create, get, or cancel interaction in the global location
```

*Caption: `getVertexWifAuthClient()` builds the `AwsClient`, and the Google SDK requests tokens from it. The service never reads `GOOGLE_API_KEY` on this path.*

### Configuration and Selection

`readVertexWifConfig()` reads `GOOGLE_VERTEX_WIF_AUDIENCE`, `GOOGLE_VERTEX_SERVICE_ACCOUNT_EMAIL`, and `GOOGLE_VERTEX_PROJECT_ID`, plus `AWS_REGION` (falling back to `AWS_DEFAULT_REGION`). The three Google values are set only on the web-app container in `infra/lib/constructs/ecs-service.ts`. The audience points at the `vertex-ai` provider of the `aws-agent-broker` pool, whose project number is tenant config (`googleCloud.wifPoolProjectNumber`). None of these values is a secret.

Selection has three outcomes, shared by every Gemini caller through `google-provider.ts`:

- **None set** (local development): `readVertexWifConfig()` returns `null`, and the caller uses the `GOOGLE_API_KEY` path.
- **All set**: the caller builds a Vertex client with the project, its location, and `googleAuthOptions.authClient`. Deep Research uses `location: 'global'` (from `VERTEX_INTERACTIONS_LOCATION`), and Gemini Live uses `us`.
- **Some set**: `readVertexWifConfig()` throws and names the missing variables. The service then fails closed. It does not fall back to the key, so a half-configured deploy cannot quietly use the old path.

`getVertexWifAuthClient()` caches one `AwsClient` per process, keyed by audience, service-account email, and region. Its AWS credentials come from `fromNodeProviderChain()` for the same reason the Chat helper uses the SDK chain: ECS Fargate task credentials are not visible to google-auth-library's built-in AWS source. `__resetVertexWifCacheForTests()` clears the cache in tests only.

### Google-Side and Deploy Requirements

- The Google provider trusts the web-app task role **by its CDK-generated name**. The comment in `ecs-service.ts` says that a role replacement must first update the Google-side `vertex-ai` configuration, or Deep Research fails closed.
- The companion `psd-gcp-infra` change must be applied before this code deploys. The source commit states that Vertex AI caching must also be turned off, per a deploy runbook that is not in this repository.
- Interactions started on the Gemini API cannot be polled through Vertex. Any that are in flight at deploy time fail their next poll.
- The `GOOGLE_API_KEY` settings row is still read in local development and by the key-only fallback. Deployed chat, image, native tools, voice Live, and Deep Research all take the Vertex branch, so the key is not used for them in deployed environments.
- The `GOOGLE_VERTEX_*` values are plain container environment variables, not secrets. Changing the Vertex project or audience is a deploy change that the Google side must already trust.

### Change Guidance

Edit the Vertex config contract in `lib/ai/google-vertex-wif.ts` and its environment wiring in `ecs-service.ts` together. Renaming a variable needs changes in both files and in the test that sets the environment. Changing `VERTEX_INTERACTIONS_LOCATION`, `VERTEX_GEMINI_LOCATION`, or `VERTEX_LIVE_LOCATION` changes the endpoint the SDK or AI SDK calls, so it needs a fresh Vertex-side check. Keep the scope at `cloud-platform`, because the Google-side trust is the only place the permissions are defined.

Focused checks: `bunx jest --silent tests/unit/lib/ai/google-provider.test.ts tests/unit/lib/ai/provider-factory-google.test.ts tests/unit/lib/ai/google-vertex-wif.test.ts tests/unit/lib/ai/gemini-deep-research-service.test.ts`. The shared seam is covered by `tests/unit/lib/ai/google-provider.test.ts`:

| Behavior | Test (suite in `google-provider.test.ts` unless noted) |
|---|---|
| Chat and image use `global`, Live uses `us` | `location constants` / `serves chat/image from global and Live from the us multi-region` |
| Vertex options returned without reading the key | `getGoogleGenAIOptions` / `returns keyless Vertex options without reading the API key` |
| Key used only when every `GOOGLE_VERTEX_*` variable is unset | `falls back to the API key only when every GOOGLE_VERTEX_* variable is unset` |
| Neither Vertex nor key configured throws | `throws a configuration error when neither Vertex nor a key is configured` |
| Partly configured Vertex fails closed even with a key | `fails closed when Vertex is only partly configured` |
| Availability probe true with Vertex and no key | `isGoogleConfigured` / `is true with Vertex WIF and no API key` |
| Availability probe follows the key when Vertex is unset | `follows the API key when Vertex is unset` |
| Chat model and native tool builders use Vertex and never the key client | `tests/unit/lib/ai/provider-factory-google.test.ts`, suite `Google client construction with Vertex AI WIF configured` |
| No source module assigns `process.env.GOOGLE_GENERATIVE_AI_API_KEY` | `neither source module assigns process.env.GOOGLE_GENERATIVE_AI_API_KEY (REF-034)` |

The Vertex config reader and Deep Research path are covered by these tests:

| Behavior | Test |
|---|---|
| All three variables unset returns `null` | `returns null when no Vertex variable is set (local development)` |
| Partial config throws and names the missing variables | `throws when only some variables are set, naming the missing ones` |
| Missing AWS region throws | `throws without an AWS region` |
| Region falls back to `AWS_DEFAULT_REGION` | `reads a full config, falling back to AWS_DEFAULT_REGION` |
| `AwsClient` impersonates the environment's account with `cloud-platform` | `builds one AwsClient that impersonates the env's account with cloud-platform scope` |
| Configured service uses Vertex and never reads the API key | `uses Vertex AI with the WIF auth client and never reads the API key when configured` (`gemini-deep-research-service.test.ts`) |
| Unconfigured service uses the API key | `falls back to the Gemini API key only when Vertex is not configured` |
| Partial config fails closed before the key is read | `fails closed when the Vertex config is partial` |

Scope boundary: these tests use a stubbed token exchange and SDK. They cannot prove that Google accepts the token or that Vertex serves the agent to the organization, or that a given Gemini model is served at the chosen location. That requires a live run in the target environment after the Google-side change is applied.

## Operational Checks

- `bunx jest --silent tests/unit/google-chat-wif-mirrors.test.ts` detects drift between the four Chat helper copies.
- `cd infra/lambdas/agent-router && bun test google-chat-wif.test.ts` checks the router copy: client construction, the `chat.bot` scope, signing with injected credentials, and the `AWS_DEFAULT_REGION` fallback.
- `bun run test:lambda:group-sync` runs the group-sync suite. CI runs it as a separate step, because the root Jest configuration ignores `infra/`.
- `cd infra && bunx jest --silent test/agent-google-chat-wif.test.ts` checks the CDK wiring for the Chat path.

Scope boundary: these checks cannot prove that Google accepts the token. A real exchange needs the `psd-gcp-infra` trust in place, so a deploy that changes a role name or audience needs a manual Chat post in the target environment.

## Related Pages

- [Infrastructure Overview](overview.md) describes the Lambda inventory and the Secrets Manager paths that remain.
- [Agent Platform](../agent-platform/overview.md) describes the Chat router and cron behavior that depends on these clients.
- [Schedule Failure Streaks and Owner Notices](../agent-platform/schedule-failure-notices.md) describes the Chat messages the cron sends with this client.
- [Application Features](../app-features/overview.md) describes the Nexus Deep Research turn whose interactions use the Vertex client above.
- [Voice Mode](../app-features/voice-mode.md) describes the Gemini Live session, which connects through the `us` Vertex client selected by this seam.
