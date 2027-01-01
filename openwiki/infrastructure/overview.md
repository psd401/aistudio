---
type: Infrastructure Overview
title: AWS CDK Infrastructure
description: AWS CDK infrastructure with ECS Fargate, Aurora Serverless v2, Cognito authentication, modular construct library, and chat delivery budget enforcement for K-12 AI platform deployment.
tags: [infrastructure, cdk, aws, deployment, ecs]
openwiki:
  roles: [infrastructure, operations]
  source_paths:
    - Dockerfile
    - Dockerfile.dev
    - Dockerfile.graviton
    - infra/hyperframes-render/handler.js
    - infra/lib/constructs/compute/hyperframes-render-function.ts
    - infra/lib/agent-platform-stack.ts
    - infra/lib/frontend-stack-ecs.ts
    - infra/lib/constructs/ecs-service.ts
    - infra/lib/constructs/processing/unified-content-processing.ts
    - infra/test/unit/unified-content-processing.test.ts
    - infra/test/ecs-scheduled-scaling.test.ts
    - infra/test/frontend-waf-body-signatures.test.ts
    - infra/test/agent-skill-cdn-allowlist.test.ts
    - infra/test/atrium-sandbox-csp.test.ts
    - infra/lib/atrium-sandbox-stack.ts
    - infra/lib/atrium-sandbox-host-page.ts
    - infra/sandbox-host/render.html
    - infra/agent-image/check_config_consistency.py
    - infra/lambdas/agent-router/chat-text-budget.ts
    - infra/lambdas/agent-cron/chat-text-budget.ts
    - infra/database/schema/186-agent-sonnet-5-5-pricing.sql
    - infra/lambdas/agent-cron/index.ts
    - infra/lambdas/agent-cron/thread-session-map.ts
    - infra/lambdas/agent-router/thread-session-map.ts
    - infra/lib/agent-platform-stack.ts
    - infra/lambdas/document-processor-v2/index.ts
    - infra/lambdas/document-processor-v2/package.json
    - infra/lambdas/document-processor-v2/processors/factory.ts
    - infra/lib/document-processing-stack.ts
    - .github/workflows/ci.yml
    - .github/workflows/security-scan.yml
    - .github/workflows/sdk-version-guard.yml
    - .github/workflows/claude-code-review.yml
    - .github/workflows/openwiki-update.yml
    - .gitleaksignore
  test_paths:
    - infra/test/ecs-scheduled-scaling.test.ts
    - infra/test/frontend-waf-body-signatures.test.ts
    - infra/test/agent-skill-cdn-allowlist.test.ts
    - infra/agent-image/test_check_config_consistency.py
    - tests/e2e/atrium-sandbox-script-order.spec.ts
    - tests/smoke/atrium-artifact-sandbox-host.smoke.ts
    - infra/lambdas/agent-router/chat-text-budget.test.ts
    - infra/lambdas/agent-router/chat-delivery-budget.test.ts
    - infra/lambdas/agent-cron/chat-text-budget.lockstep.test.ts
    - infra/lambdas/agent-cron/silent-scheduled-run.test.ts
    - infra/lambdas/agent-cron/thread-session-map.test.ts
    - infra/lambdas/agent-router/thread-session-map.test.ts
    - infra/lambdas/document-processor-v2/__tests__/handler.test.ts
verified:
  - by: openwiki/0.9.0
    at: 2026-12-28T08:17:09.449Z
sources:
  - id: openwiki-source-79b37831c9c81206da1d88ec
    resource: repo://.github/dependabot.yml
  - id: openwiki-source-164e2da859b5277df81c7d94
    resource: repo://.github/workflows/ci.yml
  - id: openwiki-source-be5cf73d76241cd97cfddc1d
    resource: repo://.github/workflows/claude-code-review.yml
  - id: openwiki-source-6d4b4e707b8d60b6ccfa3425
    resource: repo://.github/workflows/openwiki-update.yml
  - id: openwiki-source-e63bde7e93caef957f70314b
    resource: repo://.github/workflows/psd-ci.yml
  - id: openwiki-source-2ec11422580d5c42b11b6396
    resource: repo://.github/workflows/security-scan.yml
  - id: openwiki-source-bb1ebe868e35e9e500714501
    resource: repo://Dockerfile
  - id: openwiki-source-e812d102af10bc9c3f207495
    resource: repo://Dockerfile.graviton
  - id: openwiki-source-63ecefac1c699245c13cdb5e
    resource: repo://infra/AGENTS.md
  - id: openwiki-source-67809c57c7abcab768f6a330
    resource: repo://infra/bin/infra.ts
  - id: openwiki-source-645a4d7913fd03cc4404c954
    resource: repo://infra/database/lambda/db-init-handler.ts
  - id: openwiki-source-7b65f5a21dcae4b63c49dc99
    resource: repo://infra/database/lambda/schema-file-reader.ts
  - id: openwiki-source-53a3f45281a2ff2d66b2ee61
    resource: repo://infra/deploy-dev.sh
  - id: openwiki-source-6e389f8b45b4a5357d77adc1
    resource: repo://infra/lambdas/document-processor-v2/index.ts
  - id: openwiki-source-bc82c1f92fd16a14c4b973c0
    resource: repo://infra/lib/constructs/config/environment-config.ts
  - id: openwiki-source-a8a90baf626ce349e826ab89
    resource: repo://infra/lib/constructs/ecs-service.ts
  - id: openwiki-source-99244d8bcc2c9687aacd8384
    resource: repo://infra/lib/constructs/network/vpc-provider.ts
  - id: openwiki-source-af74b808b179900c7986f351
    resource: repo://infra/lib/constructs/processing/unified-content-processing.ts
  - id: openwiki-source-2dbaac67878d35c8836d40f6
    resource: repo://infra/lib/constructs/security/service-role-factory.ts
  - id: openwiki-source-64c01987a2506e27af756285
    resource: repo://infra/lib/database-stack.ts
  - id: openwiki-source-3c9f11250b349dec2c4bbbfc
    resource: repo://infra/lib/document-processing-stack.ts
  - id: openwiki-source-ca01366fdba9944a1d613e1f
    resource: repo://infra/lib/frontend-stack-ecs.ts
  - id: openwiki-source-02c1c3e7ce0e117f6c17565e
    resource: repo://infra/package.json
  - id: openwiki-source-862443b88cee5adeb9e4ba55
    resource: repo://infra/README.md
  - id: openwiki-source-233b6bbec7a3460c4ef735a8
    resource: repo://infra/test/frontend-waf-body-signatures.test.ts
generated: { by: "openwiki/0.9.0", at: "2026-12-28T08:17:09.449Z" }
---

# Infrastructure

AI Studio is deployed on AWS using CDK (Cloud Development Kit) with TypeScript. The infrastructure prioritizes security, cost optimization, and educational compliance requirements.

## Overview

**IaC Tool**: AWS CDK v2
**Location**: `/infra/`

### Deployment Commands

```bash
cd infra && bunx cdk deploy --all                          # Deploy all stacks
cd infra && bunx cdk deploy AIStudio-FrontendStack-ECS-Dev # Deploy single stack
cd infra && bunx cdk diff                                  # Preview changes
```

The package scripts in `/infra/package.json` drive the local and CI checks for this tree:

- `bun run build` runs `tsc`, the `typecheck:unified-content` and `typecheck:google-content-sync` projects, and `test:lambdas`.
- `bun run test` runs `jest --runInBand`. The serial flag is required, not a preference; see [CI wiring](#ci-wiring).
- `bun run build:lambdas` runs `./build-lambdas.sh`; `build:all` runs the build followed by the Lambda build.

Deploy runbooks, approval steps, and rollback procedures are in [Operations](../operations/overview.md). This page describes what the stacks contain and how they are wired.

---

## Stack Architecture

### Core Stacks

`/infra/bin/infra.ts` is the CDK app. It instantiates one set of stacks per environment (`-Dev` and `-Prod` suffixes); the stack classes live in `/infra/lib/*-stack.ts`.

| Stack (Dev name) | Class | Purpose |
|------------------|-------|---------|
| `AIStudio-DatabaseStack-Dev` | `DatabaseStack` | Aurora Serverless v2 cluster and the VPC-owning database network |
| `AIStudio-AuthStack-Dev` | `AuthStack` | Cognito and Google sign-in configuration |
| `AIStudio-StorageStack-Dev` | `StorageStack` | S3 buckets for documents, content, and agent workspaces |
| `AIStudio-ProcessingStack-Dev` | `ProcessingStack` | Async Lambda processing (embeddings, Textract, URL, content sync) |
| `AIStudio-DocumentProcessingStack-Dev` | `DocumentProcessingStack` | The `document-processor-v2` Standard and HighMemory functions |
| `AIStudio-AgentPlatformStack-Dev` | `AgentPlatformStack` | Agent router, cron, skills, triage, and the agent alarm topics |
| `AIStudio-FrontendStack-ECS-Dev` | `FrontendStackEcs` | Next.js SSR on ECS Fargate behind an ALB and WAF |
| `AIStudio-AtriumSandboxStack-Dev`, `AIStudio-AtriumEventsStack-Dev`, `AIStudio-GuardrailsStack-Dev`, `AIStudio-SecretsManagerStack-Dev`, `AIStudio-MonitoringStack-Dev`, `AIStudio-AccessAnalyzer-Dev`, `AIStudio-PowerTuningStack-Dev` | — | Sandbox origin, Atrium events, Bedrock guardrails, secrets, dashboards and alarms, IAM Access Analyzer, and Lambda power tuning |

`bin/infra.ts` also defines the `AIStudio-PermissionBoundary-{env}` stack, which holds the permission boundary policy, and `AIStudio-InfraStack`.

The app entrypoint has these load-time rules:

- It requires the git-ignored `infra/cdk.local.json` (tenant configuration such as `googleCloud` and `chatIngress`). If the file is missing, the app throws before any stack is created. Keys from that file must not also be set in `cdk.json` or by `--context`.
- The Dev and Prod frontend stacks are created only when the `baseDomain` context is set. `setupDns` is false when `baseDomain` is `example.com`, which is the CI synthesis placeholder.
- The `retireLegacyContent` context flag suppresses both `AIStudio-DocumentProcessingStack-{env}` stacks.
- Standard tags `Project` and `Owner` are applied to every per-environment stack, alongside `Environment`.

### Stack Dependencies

Ordering is declared with explicit `addDependency` calls in `bin/infra.ts`, not inferred from references alone. `FrontendStackEcs` (`AIStudio-FrontendStack-ECS-Dev` and `-Prod`) depends on the database stack (for its VPC), storage, auth, guardrails, agent platform, Atrium sandbox, Atrium events, processing, and, when enabled, document-processing stacks, because it reads their exports.

```mermaid
flowchart LR
    DB["DatabaseStack (owns VPC)"] --> FE["FrontendStackEcs"]
    ST["StorageStack"] --> FE
    AU["AuthStack"] --> FE
    GR["GuardrailsStack"] --> FE
    AP["AgentPlatformStack"] --> FE
    AS["AtriumSandboxStack"] --> FE
    AE["AtriumEventsStack"] --> FE
    PR["ProcessingStack"] --> FE
    DP["DocumentProcessingStack (optional)"] --> FE
```

*Caption: per-environment dependencies declared in `bin/infra.ts`; the same edges exist for Dev and Prod.*

The `DatabaseStack` → `StorageStack` edge is declared explicitly because `DatabaseStack` reads the documents bucket name from an SSM parameter through a CloudFormation dynamic reference, which CDK cannot infer (see the `#1330` comments in `bin/infra.ts`). `ProcessingStack` also declares explicit edges to `DatabaseStack`, `StorageStack`, and `AuthStack`. Within the agent platform, the cron Lambda depends on the router (see [Agent Cron](#agent-cron)).

---

## Reusable Constructs

**Location**: `/infra/lib/constructs/`

CDK constructs provide consistent, secure patterns:

### Security Constructs
- `/security/` — IAM roles, policies, secrets management
- Cedar policy enforcement via `/infra/policies/cedar/`

### Network Constructs
- `/network/` — VPC, subnets, security groups, VPC endpoints
- Multi-AZ deployment with isolated subnets

### Compute Constructs
- `/compute/` — Lambda, ECS patterns
- Hyperframes render function for video generation

### Monitoring Constructs
- `/monitoring/` — CloudWatch dashboards, alarms, ADOT

### Configuration Constructs
- `/config/` — Environment-specific settings (`EnvironmentConfig` in `/infra/lib/constructs/config/environment-config.ts` holds the dev, staging, and prod database, compute, and network values)

### Construction Conventions

These rules apply to new code under `/infra`:

- **IAM roles come from `ServiceRoleFactory`.** New Lambda and ECS roles use `ServiceRoleFactory.createLambdaRole` or `ServiceRoleFactory.createECSTaskRole` (`/infra/lib/constructs/security/service-role-factory.ts`), which take the environment for tag-based scoping. Roles built directly with `iam.Role` do not get that scoping and should not be added.
- **Networking comes from `VPCProvider.getOrCreate`.** `VPCProvider` (`/infra/lib/constructs/network/vpc-provider.ts`) creates the VPC in the owning stack and imports it elsewhere. The owner is chosen by stack name: `getOrCreate` creates the shared VPC only when the stack ID contains `DatabaseStack`; every other caller goes through the provider's `import` path, which calls `Vpc.fromLookup` for the VPC named `aistudio-{env}-vpc`. New stacks call `VPCProvider.getOrCreate` rather than `Vpc.fromVpcAttributes`, and `Vpc.fromLookup` is used only inside the provider. Lookups resolve at synthesis time, so CI synthesizes with `--no-lookups` against a placeholder context fixture.
- **New resources carry `Environment` and `ManagedBy` tags.** Examples: the unified content worker sets both on its Lambda (`/infra/lib/constructs/processing/unified-content-processing.ts`), the WAF log group sets `ManagedBy`, and the frontend stack applies `Environment` to itself. Tags are the basis of the tag-conditioned IAM statements in the service role factory.

---

## CI Wiring

The `cdk-validate` job in `/.github/workflows/ci.yml` ("Validate CDK Infrastructure") is the only CI job that builds and checks this tree. On `ubuntu-latest` it:

1. Installs the root and `infra` dependencies with `bun install --frozen-lockfile`, plus the `aws-cdk@2` CLI.
2. Builds the CDK TypeScript with `cd infra && bun run build`.
3. Runs the infra and Lambda Jest suites with `cd infra && bun run test`. The suites run serially (`--runInBand`) because parallel workers deadlock while staging CDK Lambda assets on a clean checkout. The job comment records about 58 suites and roughly 100 seconds of runtime.
4. Synthesizes every stack with `bunx cdk synth --all --no-lookups --context baseDomain=example.com`. It first copies `test/fixtures/cdk.context.json` to `cdk.context.json` (placeholder accounts) and `cdk.local.example.json` to `cdk.local.json`, and it sets `CDK_DEFAULT_ACCOUNT=123456789012` and `CDK_DEFAULT_REGION=us-east-1`. These values are for synthesis only.
5. Runs the exact Lambda artifact smokes for the unified-content and embedding Lambdas.
6. On pull requests only, runs `cdk diff` and appends its output to the job summary.

Because the job synthesizes with dummy values, it validates templates but not deployment. Deploy runbooks are in [Operations](../operations/overview.md).

## ECS Fargate (Frontend)

### Configuration

**Next.js 16 SSR** deployed on ECS Fargate with:
- Application Load Balancer
- Auto-scaling based on CPU/memory
- Run tasks for streaming responses

### Container Definition

| File | Purpose |
|------|---------|
| `/Dockerfile` | Production container |
| `/Dockerfile.dev` | Development container |
| `/Dockerfile.graviton` | ARM64 support |
| `/infra/lib/constructs/ecs-service.ts` | Service definition |

#### ARM64 Build Requirements

**Source**: `/Dockerfile.graviton` lines 19–31

The Graviton (ARM64) Dockerfile requires a capped network concurrency for `bun install` to prevent build failures:

```bash
bun install --frozen-lockfile --network-concurrency 8
```

**Why this is required**: At the default concurrency (48), ARM64 builds inside Docker fail intermittently with tarball integrity errors on different packages each run (e.g., sharp, mermaid). The `--network-concurrency 8` flag prevents parallel fetch truncation that surfaces as:

- `Integrity check failed for tarball: sharp`
- `Fail extracting tarball for mermaid`

**Root cause**: Bun's parallel fetch under high concurrency causes tarball truncation inside Docker builds. This was isolated by ruling out lockfile integrity, VM disk space, network issues, memory, and disk I/O.

**Critical**: This flag is load-bearing, not tuning. Removing it will cause inconsistent ARM64 builds even when the same lockfile installs successfully on the host.

#### Build Reliability

**Source**: `/Dockerfile` lines 5–28, `/Dockerfile.dev`, `/Dockerfile.graviton`

All Dockerfiles implement two reliability measures to prevent build failures during deployment:

**Base Image Digest Pinning**

All `FROM` directives are pinned to their multi-arch index digest:

```dockerfile
FROM oven/bun:1.4-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b AS deps
FROM node:22-alpine@sha256:b6f26b36c8ff49624cfdac716b8ea1138d606df02586a77d364bb5536a634f85 AS builder
```

**Why this is required**: A floating tag (`oven/bun:1.4-alpine` without `@sha256:...`) re-resolves whenever upstream retags the image. This silently invalidates every cached layer and forces all `apk add` and install steps to run against the network on the next deploy. On 2026-09-22, a routine `cdk deploy` failed because the floating tag triggered a full cache rebuild during an Alpine mirror outage.

**Update procedure** (when bumping base images):

```bash
# 1. Inspect current multi-arch digest
docker buildx imagetools inspect oven/bun:1.4-alpine
docker buildx imagetools inspect node:22-alpine

# 2. Update ALL Dockerfiles in one commit (Dockerfile, Dockerfile.dev, Dockerfile.graviton)
```

**Alpine Package Install Retry**

Every `apk add` command includes a retry loop:

```bash
RUN for i in 1 2 3 4 5; do \
      apk add --no-cache <packages> && break; \
      [ "$i" = 5 ] && exit 1; \
      echo "apk add failed (attempt $i/5), retrying in 10s"; sleep 10; \
    done
```

**Why this is required**: Alpine's `apk` refetches the package index from `dl-cdn.alpinelinux.org` on every run. A transient mirror error makes every package look nonexistent, causing builds to fail with "package not found" errors even though the packages exist. The retry logic (5 attempts with 10s delays) allows the build to survive brief mirror outages.

**Affected stages**: deps (libc6-compat), builder (python3, make, g++), runner (curl, su-exec)

**Historical context**: The 2026-09-22 deploy failure occurred because both issues happened simultaneously—floating tag caused cache invalidation, and Alpine mirror was experiencing transient issues. The combination made the build dependent on network availability at deploy time.

### Auto-Pause (Dev)

Dev environments pause the Aurora cluster when idle, saving ~$44/month:
- Aurora dev: `autoPause: true` with a 0.5 ACU minimum; prod: auto-pause off with a 1 ACU minimum (see [Aurora Serverless v2](#aurora-serverless-v2))
- Prod keeps a 2-task ECS floor (`ecsDesiredCount: 2`) and does not use Fargate Spot
- Configured in `EnvironmentConfig` (`/infra/lib/constructs/config/environment-config.ts`) and the ECS construct's scaling settings

### Scheduled Scaling (Prod)

**Source**: `/infra/lib/constructs/ecs-service.ts` — `PROD_SCALING_SCHEDULES`, `PROD_SCALING_TIME_ZONE`

Production ECS services use scheduled scaling to ensure adequate capacity during peak usage hours. The schedules run in **Pacific time** (`America/Los_Angeles`) to align with district schedules, automatically adjusting for daylight saving transitions (PST/PDT).

**Schedule Table** (from `PROD_SCALING_SCHEDULES`):

| Schedule | Local Time | Days | Min | Max | Purpose |
|----------|-----------|------|-----|-----|---------|
| MorningScaleUp | 6:00 AM | Mon-Fri | 4 | 20 | Ahead of agent briefs at 6:30 |
| EveningScaleDown | 8:00 PM | Mon-Fri | 2 | 10 | After business hours |
| WeekendScaling | 12:00 AM | Sat | 1 | 5 | Weekend floor until Monday scale-up |

**Why 6:00 AM**: The previous schedule ran at 7:30 AM PST, but agent morning briefs start landing around 6:30 AM. On 2026-09-23, the 2-task overnight floor was overwhelmed: one task sat at 100% CPU from 6:38 to 6:41 AM PDT, ALB target response time peaked at 101 seconds, and the third task only started at 6:40 AM. Agent workspace save/restore calls timed out during this window.

**Timezone Handling** (`PROD_SCALING_TIME_ZONE`): Application Auto Scaling evaluates cron expressions in the configured timezone, so schedules follow PST/PDT automatically. The previous UTC-based schedules assumed PST year-round and were never hand-adjusted for daylight saving, so all summer they ran an hour late in local time.

**Target-Tracking Auto-Scaling**: CPU 70% and memory 80% thresholds still scale capacity above these floors during unexpected load.

**Focused Tests**:
- `/infra/test/ecs-scheduled-scaling.test.ts` — Schedule table validation

---

## Aurora Serverless v2

### Cluster Configuration

| Environment | Min ACU | Max ACU | Auto-Pause | Backup retention |
|-------------|---------|---------|------------|------------------|
| **Dev** | 0.5 | 2 | Yes | 1 day |
| **Staging** | 1 | 4 | No | 3 days |
| **Prod** | 1 | 6 | No | 7 days |

Prod was right-sized from 2–8 ACU to 1–6 based on CloudWatch metrics; the `maxCapacity` of 6 covers an observed 6.0 ACU peak, because Aurora cannot scale past its maximum. Prod also has `deletionProtection: true` and `multiAz: false`.

### Connection Management

- PostgreSQL driver with connection pooling
- Max 20 connections per container
- 20s idle timeout
- Graceful shutdown via `/instrumentation.ts`

### Backups

- Automated snapshots with the retention shown in the table above (`backupRetentionPeriod` is set from `config.database.backupRetention`)

### Migrations

Schema migrations are applied by the `db-init` Lambda defined in `DatabaseStack`:
1. `DatabaseStack` hashes and bundles `/infra/database/migrations.json` and the SQL files in `/infra/database/schema/`
2. The handler (`/infra/database/lambda/db-init-handler.ts`) reads each bundled SQL file through `schema-file-reader.ts`, which refuses paths outside the schema directory
3. Applied steps are recorded in the `migration_log` table, and the next step number is computed from `MAX(step_number)`

**Key Files**:
- `/infra/database/` — Migration manifest and SQL files (`schema/`)
- `/infra/database/lambda/` — Migration runner (`db-init-handler.ts`)

**Notable Migrations**:
- **Migration 186**: Claude Sonnet 5.5 pricing for agent platform harness model (#1851, dev trial) — seeds `ai_models` rows for `us.anthropic.claude-sonnet-5-5` and `anthropic.claude-sonnet-5-5` to prevent silent $0 pricing on agent turns

---

## Lambda Functions

### Processing Lambdas

**Location**: `/infra/lambdas/`

| Lambda | Purpose |
|--------|---------|
| `textract-processor/` | OCR document processing (Textract) |
| `group-sync/` | Google Directory synchronization, reading Cloud Identity groups through keyless workload identity federation (#1989); see [Keyless Google Auth](google-workload-identity.md) |
| `atrium-content-key-bootstrap/` | Atrium key provisioning |
| `agent-router/` | Agent request routing with promoted turn recovery, and settlement of deferred scheduled runs (#1890) |
| `agent-cron/` | Scheduled run invocation, telemetry, silent reply delivery (#1853), and owner notices for failing schedules (#1890) |
| `document-processor-v2/` | SQS-driven document text extraction (PDF, Office, text) with a standard and a high-memory processor |
| `unified-content-processor/` | Unified repository content processing worker, built by `UnifiedContentProcessing`; its asset size is governed by the [Unified Content Worker Bundle](#unified-content-worker-bundle) rules |

### Document Processor v2

**Location**: `/infra/lambdas/document-processor-v2/` (own `package.json` and `package-lock.json`; the handler is `index.ts`)

The `document-processor-v2` Lambda consumes document-processing jobs from SQS, downloads the source object from S3, selects a processor by file type, and records job progress in DynamoDB. `DocumentProcessorFactory.create()` in `processors/factory.ts` maps the detected type to the PDF, Office (XLSX, DOCX, PPTX), or text (TXT, CSV, MD) processor.

**Two deployments of one bundle.** `DocumentProcessingStack` in `/infra/lib/document-processing-stack.ts` defines two `NodejsFunction`s from the same `index.ts` entry:

| Function | `PROCESSOR_TYPE` | Memory | Timeout | Retries |
|----------|------------------|--------|---------|---------|
| `AIStudio-DocumentProcessor-Standard-{env}` | `STANDARD` (default) | 3008 MB | 15 min | 2 |
| `AIStudio-DocumentProcessor-HighMemory-{env}` | `HIGH_MEMORY` | 1536 MB | 15 min | 1 |

The standard function hands any file larger than 50 MiB to `HIGH_MEMORY_QUEUE_URL` instead of processing it. The high-memory function never re-routes, so it is the only path for large files. Failed documents are reported through `batchItemFailures`, so SQS retries and then redrives them to the processing DLQ.

```mermaid
flowchart TD
    A["SQS job message"] --> B["Set job status: processing"]
    B --> C{"STANDARD and size over 50 MiB?"}
    C -- yes --> D["Send job to high-memory queue"]
    D --> E["Status: routing_to_high_memory"]
    C -- no --> F["Download object from S3"]
    F --> G["DocumentProcessorFactory.create by fileType"]
    G --> H["Extract text with the selected processor"]
```

*Caption: routing decision in the `document-processor-v2` handler; the high-memory function runs the same path without the size check.*

**Dependency packaging.** `DocumentProcessingStack` bundles the Lambda with `externalModules: ["@aws-sdk/*"]` and installs `pdf-parse`, `mammoth`, `@e965/xlsx`, `csv-parse`, `marked`, `jszip`, and `xml2js` from the processor's own lockfile. Its `pdf-parse` v1 API depends on that lockfile, so changes to those packages must go through `/infra/lambdas/document-processor-v2/package.json`.

**Audit override (mammoth → argparse).** `package.json` has a scoped npm override `"overrides": { "mammoth": { "argparse": "^2.0.1" } }`. It exists because `npm audit --omit=dev` reported a sprintf-js denial-of-service advisory through `mammoth → argparse@1.0.10 → sprintf-js`, and no mammoth release dropped argparse 1.x. The override is scoped to mammoth so the dev-only `js-yaml@3` chain keeps argparse 1.x. The processor only calls mammoth's library API (`extractRawText`, `convertToHtml`); the mammoth CLI, which requires argparse, is not used by the Lambda. Do not remove or widen the override without re-running the audit; keep `package-lock.json` regenerated together with `package.json`.

**Focused checks**:
- `cd infra/lambdas/document-processor-v2 && npm ci && npm run build && npm test` — the same steps as the CI job.
- `cd infra/lambdas/document-processor-v2 && npm audit --omit=dev` — the CI runtime-audit gate. The full `npm audit` still reports dev-only findings that CI does not gate on.
- `processors/__tests__/office-processor-docx-parse.test.ts` mocks `mammoth`, so the Jest suite does not exercise the real library. Confirming the override needs a real-library check, which the override commit ran as a manual smoke test outside the repo.

### Unified Content Worker Bundle

**Location**: `/infra/lib/constructs/processing/unified-content-processing.ts` (`UnifiedContentProcessing`, which defines the `NodejsFunction`); the handler is `/infra/lambdas/unified-content-processor/index.ts`. The construct is instantiated from the processing stack in `/infra/lib/processing-stack.ts`.

The worker's deployed asset is assembled in three steps, and each one decides what ends up in the zip:

1. esbuild inlines the handler with `externalModules: ["@aws-sdk/*"]`, so AWS SDK clients are not bundled.
2. `bundling.nodeModules` installs `sharp`, `pdf-parse`, `@aws-sdk/client-bedrock-data-automation-runtime`, and `@aws-sdk/client-cloudwatch` into the asset. CDK takes each module's version from `/infra/package.json`, and falls back to the installed copy only for modules not listed there.
3. `afterBundling` runs `bun install --frozen-lockfile --os linux --cpu arm64 --backend copyfile` in the asset directory, against the copied `/infra/bun.lock`.

**Why `@aws-sdk/client-cloudwatch` is pinned (#2044).** Before the fix, the client was not an `infra` dependency, so CDK took 3.982.0 from the root `node_modules`, and none of its `@smithy/*` packages were in `infra/bun.lock`. The newest `@smithy/*` helpers depend on `@smithy/core` 3.40.0, while the lock pins 3.38.1, so bun nested about 27 extra `@smithy/core` copies. The asset reached 418 MB, over Lambda's unzipped limit of 262,144,000 bytes, and the dev `ProcessingStack` update failed with "Unzipped size must be smaller than 262144000 bytes". The fix pinned `"@aws-sdk/client-cloudwatch": "3.1160.0"` in `/infra/package.json`, locked in `/infra/bun.lock` with its two new transitive packages. The current pin in `/infra/package.json` is `3.1193.0`, still exact. The synthesized worker asset measured 222,261,899 bytes after it. The pin is exact on purpose: `^3.1160.0` resolved to 3.1169.0, which brought newer `@smithy/*` packages and nested `@smithy/core` copies back into the lock.

**Invariants and change rules**
- Keep an `infra` pin for every AWS SDK client that a bundled module needs, in the same SDK release as the other `infra` clients. A module that is only in the root `node_modules` is versioned by the root lock, not by `infra/bun.lock`.
- A caret range on a bundled SDK client can pull newer `@smithy/*` versions that the lock does not cover. Keep exact pins for these clients.
- After any change to `/infra/package.json` or `/infra/bun.lock`, check that `bun install --frozen-lockfile` in `infra` makes no changes, and that the worker asset stays under the limit with headroom. At the time of the fix the headroom was about 40 MB, because darwin and musl `sharp` and `canvas` binaries from CDK's host-side install are still in the asset.
- The prod `ProcessingStack` builds the same asset from the same construct, so a fix that is only verified in dev does not cover prod.

**Focused checks**:
- `cd infra && bunx jest --silent test/unit/unified-content-processing.test.ts` — stack-level synthesis of `UnifiedContentProcessing` with a test VPC and queues. It does not assert the bundle contents or size.
- `cd infra && bun install --frozen-lockfile` — the lock-consistency check. It is quick and does not need AWS credentials.
- Asset size is only verified by a real synth of the processing stack (for example `AIStudio-ProcessingStack-Dev`). That is expensive and needs AWS configuration, so run it when `nodeModules`, the lock, or the SDK pins change, not for every construct edit.

### Agent Cron

The `agent-cron` Lambda handles scheduled agent runs (watchers, monitors, periodic briefs):

**Scheduled Run Delivery**: On success, posts `📋 *{scheduleName}*\n\n{response}` to the owner's DM (single-asterisk bold, because Google Chat shows `**` literally). On failure, records the error. For scheduled runs that deliberately end in silence (e.g., watchers with no changes), the Lambda skips the Chat post entirely — no bare header, no fallback text.

**Silent Reply** (#1853): When the harness surfaces `metadata.silent`, `toInvokeResult()` maps it to `InvokeResult.silent` and `deliverScheduledResult()` records success without posting. This prevents noise from filling DMs with empty "📋 name" headers on every run.

**Failure Notices and Deferred Settlement** (#1890): A scheduled run whose Chat post is queued for retry is recorded `deferred`, not `success`, and the router settles that row once the queued post lands or dead-letters. A failure that makes a schedule visibly broken (three consecutive failed runs, or one Google Workspace authorization failure such as a revoked grant) sends its owner one DM. The cron Lambda reads `APP_BASE_URL` and `AGENT_INTERNAL_API_KEY_SECRET_ID` only to mint the owner's fix-it link for that DM (a re-authorization link, or a credential-entry link for a PSD Public Records token), and falls back to link-free wording when either is unset. Behavior, invariants, and tests are in **[agent-platform/schedule-failure-notices.md](../agent-platform/schedule-failure-notices.md)**.

**Deploy order**: `infra/lib/agent-platform-stack.ts` makes the cron Lambda depend on the router (`cronLambda.node.addDependency(routerLambda)`). The router parses the Chat-delivery envelope with a strict key allowlist, so it must accept the new `scheduledRun` reference before the cron sends it. The dependency runs one way only, because the router does not reference the cron.

For harness implementation details including the NO_REPLY token and `allow_silent` contract, see **[agent-platform/overview.md → Scheduled Run Silent Reply](../agent-platform/overview.md#scheduled-run-silent-reply-1853)**.

**Thread Mapping Writes** (#1891): After a scheduled post lands, `deliverScheduledResult()` records the Chat thread Google assigned to it in the `psd-agent-thread-sessions-{env}` DynamoDB table (`THREAD_SESSIONS_TABLE`), so a reply in that thread resolves to the run's transcript. The write is best-effort and sits outside the delivery try/catch. The cron role has `dynamodb:PutItem` on that table only. Stack wiring is in `/infra/lib/agent-platform-stack.ts`. Behavior and invariants are in **[agent-platform/overview.md → Scheduled Post Thread Mapping](../agent-platform/overview.md#scheduled-post-thread-mapping-1891)**.

### Agent Router

The `agent-router` Lambda handles agent request routing with automatic failure telemetry hygiene:

**Promoted Turn Recovery**: When an interactive turn times out (~550s ceiling) or overflows context but is promoted to a job queue, `markPromotedTurnRecovered()` downgrades the failure row from `error` to `warn` with `system:job-promotion` acknowledgment. This preserves latency trending while ensuring the Failures tab shows what actually broke.

**Dead-Letter Telemetry**: When a chat turn exhausts its SQS retries and is about to dead-letter, `recordIfHeadedForDlq()` writes a failure row *before* the redrive happens. The function:

- **Extracts owner attribution**: Parses the record body to capture `userId` (sender email) and `sessionId` (space name), so "who was affected?" is answerable from the failure table without decoding SQS bodies by hand
- **Fails safe on missing attributes**: If `ApproximateReceiveCount` is missing or unparseable, records anyway—the prior default of "skip" meant records with no attributes dead-lettered silently
- **Receives retry limit via env var**: `ROUTER_QUEUE_MAX_RECEIVE_COUNT` is passed from the stack (line 122 of `/infra/lib/agent-platform-stack.ts`) to ensure Lambda and queue redrive policy stay synchronized
- **Decouples retry latency from DB health**: Visibility shortening runs before the telemetry write, so a slow or exhausted DB pool cannot block prompt retry

Without this telemetry, deferred retries could vanish with no `agent_failures` row, no metric, and nothing on the usage dashboard. In production (2026-08-20 to 2026-08-31), 50 real user messages died across 8 people while the failure table recorded only 2 router-sourced rows that week—the DLQ alarm had been publishing to a topic with no subscribers.

**Thread Mapping Reads** (#1891): For an owner DM turn that is not a `/btw` aside, `resolveOwnerConversationSessionId()` reads the thread-sessions table (`THREAD_SESSIONS_TABLE`; the router role has `dynamodb:GetItem` only) before choosing the conversation session. It fails open: a missing table, row, owner mismatch or read error falls back to the ordinary `space + thread` session. See **[agent-platform/overview.md → Scheduled Post Thread Mapping](../agent-platform/overview.md#scheduled-post-thread-mapping-1891)** for the owner check and expiry rules.

Chat replies are sent with the keyless client built by `google-chat-wif.ts`, so the router holds no Google key; see **[Keyless Google Auth](google-workload-identity.md)**.

For multi-turn agent architecture, see **[agent-platform/overview.md](../agent-platform/overview.md)**.

### Chat Text Budget (#1845)

**Sources**: `/infra/lambdas/agent-router/chat-text-budget.ts`, `/infra/lambdas/agent-cron/chat-text-budget.ts`

Google Chat messages carry **32,000 bytes** of text plus cards—a combined budget measured in serialized request bytes, not character count. The `chat-text-budget` module enforces this limit with:

- **Byte-aware truncation**: Measures `wireBytes(text)` — the size inside JSON, including escaping — not UTF-8 character count
- **Grapheme-safe cutting**: Uses `Intl.Segmenter` to cut at grapheme boundaries, preserving emoji ZWJ sequences, surrogate pairs, and combining marks
- **Card reservation**: Reserves bytes for `cardsV2`, `accessoryWidgets`, and request metadata (`thread` object) before cutting text
- **Metadata reserve**: `REQUEST_METADATA_RESERVE_BYTES = 1,200` held back for fields added after body construction (thread name validated at ≤1024 chars upstream)

**Ordering invariant**: Rich envelopes (`PSD_AGENT_RICH_V1`) are extracted before truncation. Cutting inside the sentinels would leave malformed JSON visible to users (`rich_envelope_malformed`).

**Durable outbox bounds**: `MAX_CHAT_DELIVERY_ENVELOPE_BYTES = 240 KiB` ensures the SQS retry queue never rejects a reply the primary Chat call accepted. Text bound: `MAX_CHAT_DELIVERY_TEXT_CHARS = 128 Ki` in UTF-16 units (double the worst-case serialized size).

**Lockstep test**: `/infra/lambdas/agent-cron/chat-text-budget.lockstep.test.ts` fails if the router and cron copies of `chat-text-budget.ts` drift. Both must stay byte-identical in budget logic.

**Focused Tests**:
- `/infra/lambdas/agent-router/chat-text-budget.test.ts` — grapheme boundaries, multi-byte prose, card reservation
- `/infra/lambdas/agent-router/chat-delivery-budget.test.ts` — outbox round-trip with cards
- `/infra/lambdas/agent-cron/chat-text-budget.lockstep.test.ts` — router/cron parity

### Agent Platform Lambdas

| Lambda | Purpose |
|--------|---------|
| `hyperframes-render/` (`/infra/hyperframes-render/`) | HTML to video rendering |
| `agent-media/` | HTML-to-PDF, ffmpeg transcode/probe, and Amazon Transcribe |
| `agent-triage-poll/` | Email triage dispatcher and worker: a 5-minute poll and a daily learning run fan out one FIFO message per opted-in user. See [agent-platform triage topology](../agent-platform/overview.md#runtime-topology) |
| `agent-triage-digest/` | Per-user daily triage digest, invoked by EventBridge Scheduler and summing `dailyStats` through `digest-window.ts`. See [agent-platform triage](../agent-platform/overview.md#email-triage-content-first-classification-1855-1861) |

### Hyperframes Render Function (#2034)

**Source**: `/infra/lib/constructs/compute/hyperframes-render-function.ts`, `/infra/hyperframes-render/handler.js`, `/infra/lib/agent-platform-stack.ts` (bucket lifecycle and policy)

**When to consult**: changing where the rendered MP4 is staged, the `agent-renders/` lifecycle rule, the render role's S3 statement, or the workspace bucket's public-read statement. The skill side of the same flow is in [Private File Delivery to Drive](../agent-platform/overview.md#private-file-delivery-to-drive-1885).

**Why it changed**: the render function used to write to the unsigned `public-images/` prefix and return a public URL for every video. Since #2034 it stages the MP4 privately, and the agent skill moves the bytes into the requester's Drive. Nothing this Lambda writes is public.

**Flow**: the `psd-hyperframes` skill invokes the container Lambda synchronously with a composition. The handler renders with the `hyperframes` CLI, puts the MP4 under `agent-renders/<email>/<uuid>.mp4`, and returns a presigned GET valid for `DOWNLOAD_URL_TTL_SECONDS` (900 s). The skill fetches that URL at once and then delivers it, so the URL never reaches a chat client.

```mermaid
sequenceDiagram
    participant Skill as psd-hyperframes render.js
    participant Lambda as hyperframes-render handler.js
    participant S3 as workspace bucket agent-renders/
    participant Drive as deliverFileToDrive
    Skill->>Lambda: composition payload (userEmail injected by relay)
    Lambda->>Lambda: hyperframes CLI renders MP4 in a work dir
    Lambda->>S3: PutObject agent-renders/email/uuid.mp4
    Lambda-->>Skill: downloadUrl (presigned GET, 900 s), s3Key, sharing private-staging
    Skill->>S3: GET downloadUrl (https only, redirects refused)
    Skill->>Drive: create Drive file shared with the caller only
```

*The skill's `--to public --public-confirmed` branch publishes through `publishArtifact` instead of Drive. Both branches are resolved before the render, so a refused public link costs no render.*

**Runtime invariants**:
- **No public write.** The render role's statement `StageRenderedVideoInAgentRenders` grants `s3:PutObject` and `s3:GetObject` only on `agent-renders/*`. `GetObject` exists so the presigned URL is valid; the function never lists or deletes.
- **Staging expires.** The `expire-agent-renders` lifecycle rule deletes `agent-renders/` objects after one day. The skill moves the bytes within the same turn.
- **Public-read carve-out is opt-in.** The bucket's `PublicReadOnPublicImagesPrefix` statement is kept, and `BlockPublicPolicy` and `RestrictPublicBuckets` stay false so it can exist. Every default path is private; the chat-chart card PNG is the one remaining default public write (see [Private File Delivery to Drive](../agent-platform/overview.md#private-file-delivery-to-drive-1885)).
- **No fallback to public.** A Drive failure in the skill ends with the broker error code. It never retries as a public link.
- **Presign is a test seam.** `uploadMp4` accepts an injected `presign` function, so the handler test does not call AWS.

**Focused tests**:
- `infra/hyperframes-render/handler.test.js` — the result carries an `agent-renders/<email>/<uuid>.mp4` `s3Key` and the private sharing value.
- `infra/test/hyperframes-render.test.ts` — the render role's S3 access is scoped to `agent-renders/*`, and the role never mentions `public-images`.
- `infra/test/agent-workspace-lifecycle.test.ts` — the `expire-agent-renders` rule exists with the `agent-renders/` prefix.
- `infra/agent-image/skills/psd-hyperframes/render.test.js` — the skill's download and delivery path.

**Validation**:
- `cd infra/hyperframes-render && bun test` (the Lambda package's own suite).
- `bun run test:skill:hyperframes` (the skill's suite).
- `cd infra && bunx jest --silent test/hyperframes-render.test.ts test/agent-workspace-lifecycle.test.ts` (CDK assertions).

**Escalation**: a change to the bucket policy or lifecycle rules should also synthesize the `AIStudio-AgentPlatformStack-Dev` stack. This is conditional: run it when a construct-level error is possible that the assertion tests above would not catch. Changing the result shape needs the skill's `downloadRenderedVideo` and the handler test in the same edit.

### Agent Media Function

**Source**: `/infra/lib/constructs/compute/agent-media-function.ts`, `/infra/agent-media/`

A container-image Lambda providing three capabilities the agent kept having to refuse (issue #1738):

| Operation | Purpose |
|-----------|---------|
| `html-to-pdf` | Headless Chromium print-to-PDF, honouring `@page` CSS |
| `media` | ffprobe inspection + ffmpeg transcode via named presets |
| `transcribe` | Amazon Transcribe over audio in owner's private workspace |

**Why separate from hyperframes-render**: IAM isolation. The render role may only put and get under the private `agent-renders/` prefix (see [Hyperframes Render Function](#hyperframes-render-function-2034)); this one reads/writes owners' private workspace prefixes and carries an explicit DENY on `public-images/`. A scanned IEP or staff recording must never become a public-by-link object.

**Security model**: The function never accepts an identity from its caller. The relay injects `workspacePrefix` after the web-verified invocation context; the caller supplies only workspace-relative paths, validated against traversal, backslashes, and control characters. Publishing stays a separate act through `psd-publish-file`.

**Configuration**: x86_64 container (Chromium + FFmpeg cannot live in agent image), 4096 MB memory, 900s timeout, 6144 MB ephemeral storage, reserved concurrency 5. Amazon Transcribe scoped to `agent-media-*` job name prefix so this role cannot disturb other account jobs.

#### Chromium Lambda Sandbox Compatibility

**Source**: `/infra/agent-media/handler.js` — `CHROMIUM_BASE_FLAGS`

Chromium requires a specific set of flags to start inside Lambda's sandbox. The `CHROMIUM_BASE_FLAGS` constant (frozen array) captures the flags that answer each stderr failure from the 2026-09-06 production incident:

| Flag | Answers |
|------|---------|
| `--no-sandbox` | setuid sandbox unavailable |
| `--disable-gpu` | GPU rendering disabled |
| `--in-process-gpu` | GPU process launch failure (FATAL) |
| `--disable-software-rasterizer` | SwiftShader fallback process blocked |
| `--no-zygote` | Zygote fork failure |
| `--disable-crash-reporter` | crashpad ptrace denied |
| `--disable-dev-shm-usage` | `/dev/shm` too small |

**`--single-process` is deliberately NOT a base flag.** On 2026-09-06, a build carrying it exited 0 and wrote no PDF at all—the shape that failure takes when the flag interacts with `--print-to-pdf`. It also breaks `@font-face { src: local(...) }`, which needs the browser process's font service.

**Critical: Local tests do not prove Lambda compatibility.** On 2026-09-06, Docker Desktop smoke tests passed (correct 612×792pt PDF geometry) while the deployed function could not print a single page. Lambda's sandbox refuses the GPU-process spawn, zygote fork, and crashpad ptrace attach—none of which reproduce locally, even with `--cap-drop=ALL --security-opt no-new-privileges`. Local runs prove output quality (geometry, layout, codecs); they prove nothing about whether the binary can start where it has to.

#### Two-Attempt Execution and Artifact Gating

The `htmlToPdf` function uses a two-attempt strategy ordered by what the captured stderr actually said:

1. **Primary attempt**: `CHROMIUM_BASE_FLAGS` only — full fidelity, no known print interaction
2. **Fallback attempt**: Adds `--single-process` only if primary produces nothing — addresses remaining sandbox uncertainty without another deploy cycle

Each attempt gates success on `fileExists(target)` rather than the exit code. Chromium can exit 0 and write nothing; the artifact is the only thing worth believing. The log line reports which attempt won so the next reader does not have to guess.

The handler also logs Chromium stderr on success (not just on failure), filtered through `notableStderr()` to drop the ~2KB of benign dbus/UPower/font-lookup chatter each headless run emits. Anything not matching the filter is kept, so new failure modes still surface rather than being silenced.

**Required post-deploy check** (after any Dockerfile, Chromium flag, or base image change):

```bash
aws lambda invoke --function-name psd-agent-media-dev --cli-read-timeout 200 \
  --payload '{"operation":"html-to-pdf","workspacePrefix":"probe/","userEmail":"probe@psd401.net","html":"<!doctype html><h1>probe</h1>","pageSize":"letter"}' \
  /tmp/agent-media-probe.json >/dev/null && python3 -c "import json;d=json.load(open('/tmp/agent-media-probe.json'));print(d['status'], d.get('bytes') or d.get('message'))"
```

`ok <bytes>` means Chromium started and printed. Anything else prints the real diagnostic. Since 2026-09-06, errors are also logged to CloudWatch (previously the log group held only `START`/`END`/`REPORT`).

**Focused Tests**: `/infra/agent-media/handler.test.js` — validates that `--single-process` is NOT in `CHROMIUM_BASE_FLAGS`, confirms required flag pairing, and asserts the set is frozen

### Workspace Contract Validation

**Source**: `/infra/agent-image/workspace_contract.py`

During agent image builds, a cutover guard fingerprints the workspace contract (proof version, checkpoint manifest, journal shapes) and compares it against the deployed image. This prevents false-positive cutover triggers from comment or validation-logic changes.

For details, see **[agent-platform/overview.md → Workspace Checkpoint Recovery → Cutover Guard](../agent-platform/overview.md#cutover-guard-build-time-contract-validation)**.

### Lambda Optimization

PowerTuning results documented in `/docs/infrastructure/lambda-powertuning-results.md`:
- 66% memory reduction achieved
- Cold start optimization

---

## Authentication

### AWS Cognito + Google OAuth

- User pools with Google federation
- Crystal PSAD domain (`hd=psd401.net`)
- Role extraction from Cognito groups
- Session management via NextAuth v5

### Key Files

| File | Purpose |
|------|---------|
| `/auth.ts` | NextAuth configuration |
| `/lib/auth/` | Authentication utilities |
| `/docs/diagrams/05-authentication-flow.md` | Visual flow diagram |

---

## Secrets Management

### AWS Secrets Manager

All credentials stored in Secrets Manager with structured naming:

```
psd-agent/{env}/google-oauth-client
psd-agent/{env}/internal-api-key
psd-agent/{env}/gcp-dwd-config
psd-agent/{env}/agent-gateway
psd-agent-creds/{env}/user/{email}/google-workspace-user
```

There is no Google service-account JSON key in Secrets Manager. The Chat app, Chat-posting Lambdas, and the group-sync Lambda authenticate to Google through workload identity federation, The agent-platform CDK stack no longer creates `psd-agent-google-sa-{env}`, and the group-sync settings no longer carry a key ARN (`GOOGLE_DIRECTORY_SA_SECRET_ARN`). Deep Research on the web tier also authenticates to Vertex AI keylessly; its `GOOGLE_VERTEX_*` settings are plain container environment variables in `infra/lib/constructs/ecs-service.ts`, not secrets. The Gemini API key in the settings table remains for the other Gemini features. See [Keyless Google Auth](google-workload-identity.md#deep-research-interactions).

### Access Pattern

- IAM role grants least-privilege access
- 5-minute cache for settings
- No secrets in environment variables or code

---

## Storage

### S3 Buckets

| Bucket | Purpose |
|--------|---------|
| Document uploads | Knowledge repository files |
| Atrium content | Published content storage |
| Attachments | Nexus chat attachments |

### Storage Optimization

- Lifecycle policies for cost management
- Presigned URLs for large file access
- Versioning enabled for content buckets

See `/docs/features/s3-storage-optimization.md` for details.

---

## Monitoring

### CloudWatch

- Structured JSON logging via `/lib/logger.ts`
- Request ID tracing across all operations
- OpenTelemetry (ADOT) for distributed tracing

### Dashboards

- Per-environment CloudWatch dashboards
- Custom metrics for AI usage
- Alarm thresholds for reliability

### Alarm Delivery

All agent platform alarms use **dual-topic delivery** to prevent silent failures:

1. **Dedicated topic**: `psd-agent-alarms-{env}` with optional email subscription
2. **Shared topic**: `aistudio-{env}-monitoring-alarms` (cross-stack, always has confirmed subscriber)

This pattern exists because SNS email subscriptions can silently disappear. In production (2026-07-24), an email subscription was created but nobody clicked the confirmation link; SNS deleted it after 3 days while CloudFormation still showed `CREATE_COMPLETE`. The router DLQ alarm fired for 36 days with zero subscribers, and 50 user messages died in the DLQ unnoticed.

**Implementation**: The `notifyAgentAlarm()` helper in `/infra/lib/agent-platform-stack.ts` ensures every alarm publishes to both topics. The helper now throws at synth time if called before `agentAlarmTargets` is populated—preventing the previous `?? []` fallback that could silently produce a valid synth with no alarm actions.

**Self-Monitoring**: The `AgentAlarmDeliveryFailures` alarm watches `AWS/SNS NumberOfNotificationsFailed` on the shared monitoring topic. If SNS publish fails, the alarm fires—catching the case where an alarm is in ALARM state but nobody receives notification. This alarm itself publishes to the same dual topics.

**Tests**: `/infra/test/agent-alarm-delivery.test.ts` validates that every notifying alarm reaches the shared topic and that `notifyAgentAlarm()` refuses to wire before targets exist.

#### Threshold Tuning

Agent platform alarms are tuned to eliminate false positives while preserving real-fault detection:

**Dead-Boot Alarm**: Uses threshold ≥2 across 3 consecutive periods (previously ≥1 over 1 period). A microVM that logs `BUILD_MARKER` just before a period boundary logs `BootOk` just after it, showing a transient +1 difference. Over 7 days of production, `BuildMarkerBoot` and `BootOk` were exactly equal (9562 each) while 18% of periods crossed the old threshold—about 52 pages a day. A straddle self-corrects in the next period, so requiring the deficit to persist across 3 periods eliminates timing artifacts. A genuine r10 dead boot (gateway/provider/model resolution failing outright) affects every boot in the window and crosses immediately.

**Cron Error Alarm**: Watches a filtered metric (`CronUnexpectedInvokeError`) that excludes `JobLockAcquisitionError`. The cron handler intentionally throws this error so Lambda re-invokes the fire—it is control flow, not a failure. Over 24h of production, 100% of cron invoke errors were this retry mechanism, none were genuine. The metric filter `"Invoke Error" -JobLockAcquisitionError` ensures new/unknown error types still alarm immediately.

Neither change makes the platform quieter about real faults: the DLQ, delivery, throttle, and schedule-rejection alarms are untouched, and both alarms still fire on the conditions they were written for.

#### Namespace Assignment Ordering

When adding new alarms or metric filters that depend on `resources.failureMetricNamespace`, the assignment must occur BEFORE any Metric construction reads it. CloudFormation synthesizes successfully when a Metric receives `namespace: undefined`, but deploy fails with "Namespace must not be blank". This class of bug passes synth and unit tests but fails at deploy time.

**Invariant**: `resources.failureMetricNamespace` is set at the start of `createBaseMonitoring()` in `/infra/lib/agent-platform-stack.ts`, before `createCronAlarms()` or any other method that builds Metric objects.

**Test Coverage**: `/infra/test/agent-alarm-delivery.test.ts` includes `'gives every alarm a metric namespace'` which iterates all CloudWatch alarms in the synthesized template and asserts non-math-expression alarms have a Namespace property. This catches the synth-succeeds/deploy-fails class of bug before reaching production.

### Key Files

| File | Purpose |
|------|---------|
| `/lib/monitoring/` | Monitoring utilities |
| `/infra/lib/constructs/monitoring/` | Dashboard definitions |
| `/infra/test/agent-alarm-delivery.test.ts` | Alarm routing validation |
| `/docs/operations/PERFORMANCE_TESTING.md` | Load testing procedures |

---

## Atrium Sandbox Configuration

### Sandbox Host Page Assembly (#1785)

**Source**: `/infra/lib/atrium-sandbox-host-page.ts`, `/infra/sandbox-host/render.html`

The sandbox host page is assembled from a shared module that ensures the CSP, token substitution, and page rendering are consistent across:

1. **Deployed stack** — `AtriumSandboxStack` uses `buildAtriumSandboxCsp()` and `renderAtriumSandboxHostPage()`
2. **Smoke tests** — `tests/smoke/atrium-artifact-sandbox-host.smoke.ts` imports the same functions to load the page exactly as deployed
3. **E2E tests** — `tests/e2e/atrium-sandbox-script-order.spec.ts` uses the same builder for Chromium testing

**Why extraction matters**: Before #1785, the CSP was constructed inline in `atrium-sandbox-stack.ts` and duplicated in the smoke test. A change to policy shape required updating multiple locations. The extracted module `atrium-sandbox-host-page.ts` is deliberately free of `aws-cdk-lib` and file I/O so test runners can import it directly—callers provide the template content and normalized origins.

**Key Exports**:

| Function | Purpose |
|----------|---------|
| `buildAtriumSandboxCsp(input)` | Constructs CSP string from parent origins, CDN allowlist, media origins |
| `renderAtriumSandboxHostPage(template, parentOrigins, cspPolicy)` | Substitutes `__ALLOWED_PARENT_ORIGINS__` and `__CSP_POLICY__` tokens |

**Test Alignment**: Both jsdom smoke tests and Chromium E2E tests load the real committed `infra/sandbox-host/render.html` template with production token substitution. A CSP change that reaches the stack automatically reaches the tests—no separate test fixture to maintain.

### Content Security Policy Configuration (#1750)

**Source**: `/infra/lib/atrium-sandbox-stack.ts`, `/infra/lib/frontend-stack-ecs.ts`, `/infra/cdk.json`

The Atrium artifact sandbox enforces a Content Security Policy that restricts external script and style sources. The CSP allowlist is configured in **`infra/cdk.json`** under the `atriumAllowedArtifactCdns` context key, ensuring:

1. **Single source of truth**: The same comma-separated origin list feeds both the sandbox CSP (enforcement) and the ECS task environment (guidance)
2. **No silent empty allowlist**: The default lives in `cdk.json` instead of a `--context` flag, preventing deployments from accidentally shipping an empty allowlist
3. **Deterministic catalog generation**: The capability catalog snapshot (`docs/API/v1/generated/capability-catalog.json`) pins the allowlist from `cdk.json` for byte-identical output across environments

**Configuration Location**: `/infra/cdk.json` → `context.atriumAllowedArtifactCdns`

Example:
```json
{
  "context": {
    "atriumAllowedArtifactCdns": "https://cdnjs.cloudflare.com"
  }
}
```

The allowlist is:
- Baked into the sandbox CSP by `AtriumSandboxStack` (`script-src`/`style-src`/`img-src`)
- Injected as `ATRIUM_ALLOWED_ARTIFACT_CDNS` on the ECS task
- Dynamically appended to MCP tool descriptions and agent skill guidance

**Invariant**: Every origin in the allowlist enlarges the trusted surface for ALL artifacts. Keep the list minimal and add origins only on request. The `connect-src` directive remains `'none'`, so the no-egress invariant holds regardless of CDN entries.

### Agent-Skill CDN Drift Guard (#1764)

**Source**: `/infra/test/agent-skill-cdn-allowlist.test.ts`

Agent skills are static prose documents baked into the agent image, built and deployed separately from the app. Without a gate, a skill can confidently instruct a model to load a library from an origin the CSP then blocks silently—the page renders, the feature is dead, and nothing errors. This is the exact failure mode that #1750 fixed, relocated to a surface with no automated link to the source of truth.

The drift guard test prevents this by asserting alignment between `atriumAllowedArtifactCdns` and the guidance files:

**Default-Deny Host Detection**: Every absolute URL extracted from `.md`/`.html` files under `/infra/agent-image/skills/` must have its host classified into one of three categories:

| Category | Meaning | Example |
|----------|---------|---------|
| **Allowlisted** | Origins in `atriumAllowedArtifactCdns` | `cdnjs.cloudflare.com` |
| **Documented-as-blocked** | Counter-examples steering models away from known failures | `fonts.googleapis.com` (font-src is hardcoded `data:`) |
| **Non-asset reference** | Documentation links, API endpoints, PSD properties—exempt from script/style checks | `github.com`, `docs.google.com` |

**Key Invariants**:

1. **No unclassified hosts**: Every extracted host must appear in one of the three sets—default-deny catches unpredicted origins
2. **Allowlist documents all usable CDNs**: If an origin is in the CSP, the skills must name it
3. **Blocked and allowlisted sets stay disjoint**: A host cannot be both usable and documented as blocked
4. **Known CDN vendors flagged even as bare hosts**: "just use unpkg.com" without scheme is still caught
5. **Non-asset exemption cannot waive through CDNs**: The exemption list is for documentation hosts only; a real CDN can never be parked there

**Why predetermined lists cannot work**: The risk is a skill naming an origin nobody predicted. A shortlist of known CDN hosts would pass exactly the drift it should catch. Default-deny is structural.

**Focused Tests**: `/infra/test/agent-skill-cdn-allowlist.test.ts`

**CI Integration**: Runs in the same "Validate CDK Infrastructure" job as other infrastructure tests (`.github/workflows/ci.yml`).

### Build-Time Drift Guard (#1771)

**Source**: `/infra/agent-image/check_config_consistency.py` — `check_skill_cdn_allowlist()`

The PR-level drift guard protects the pull-request path, but `build-and-push.sh` builds from the working tree. An image can be built and pushed from a checkout that never saw a PR. The build-time gate provides equivalent protection for this path.

**How it works**:

1. Extracts `atriumAllowedArtifactCdns` from `infra/cdk.json`
2. Scans `.md`/`.html` files under `psd-atrium` and `psd-html-artifact` skills
3. Extracts `https://` origins (scheme-anchored to exclude blocked-origin counter-examples without scheme)
4. Validates bidirectional agreement:
   - Every named origin is in the allowlist (skill never recommends blocked CDN)
   - Every allowlisted origin is named by some skill (CSP never grants unseen capability)
5. Rejects contradictions where a non-loadable reference host is allowlisted

**Key invariants**:

- **Port-sensitive matching**: `https://cdn.example.com:8443` and `https://cdn.example.com` are different origins; the regex preserves ports to match CSP normalization
- **Non-loadable exemption**: Hosts like `psd401.ai` (documentation links) and `app.example` (RFC 2606 placeholders) are exempt from CDN checks—they're never in `<script src>`
- **Scheme-anchored matching**: Counter-examples like "fonts.googleapis.com is blocked" (no scheme) are excluded without prose intent analysis

**Focused Tests**: `/infra/agent-image/test_check_config_consistency.py` — `SkillCdnAllowlistTests`

**Test Command**:
```bash
cd infra/agent-image && python -m pytest test_check_config_consistency.py::SkillCdnAllowlistTests -v
```

**Why two gates**: The PR test catches drift before merge; the build check catches drift in direct builds. Both are required because the skills ride the agent image (separate deploy pipeline) while the allowlist lives in `cdk.json` (app deploy pipeline).

### Deployment Requirement

When changing `atriumAllowedArtifactCdns`, both stacks must be deployed together:

```bash
cd infra && bunx cdk deploy AIStudio-AtriumSandboxStack-Dev AIStudio-FrontendStack-ECS-Dev
```

This ensures the CSP enforced by the sandbox matches the guidance the app provides to artifact authors.

**CSP Guidance**: The `ATRIUM_ALLOWED_ARTIFACT_CDNS` environment variable is consumed by `/lib/content/artifact-sandbox-config.ts` → `buildArtifactCspGuidance()` to generate a one-sentence CSP note for artifact authors. This guidance is appended to MCP tool descriptions and agent skills. See **[app-features/overview.md](../app-features/overview.md#atrium--content-workspace)** for the feature-level CSP documentation.

**Focused Tests**:
- `/infra/test/atrium-sandbox-csp.test.ts` — validates CSP construction from allowlist
- `/infra/test/agent-skill-cdn-allowlist.test.ts` — gates agent skill guidance against CSP allowlist (PR path, #1764)
- `/infra/agent-image/test_check_config_consistency.py` — gates agent skill guidance against CSP allowlist (build path, #1771)
- `/tests/smoke/atrium-artifact-sandbox-config.smoke.ts` — smoke test for runtime CSP config
- `/tests/unit/atrium-mcp-content-tools.test.ts` — validates CSP guidance in MCP tools

---

## Security

### K-12 Content Safety

**Documentation**: `/docs/features/k12-content-safety.md`

Amazon Bedrock Guardrails operate in **detect-and-log mode**:
- `HarmInstruction` topic evaluates inputs and outputs for direct how-to/encouragement of self-harm, violence, weapons, illegal drugs, harassment, and eating disorders
- Detections are logged to CloudWatch only; no content is blocked (all content filters removed due to false positives on legitimate K-12 educational content, #639–#929)
- PII is handled via Amazon Comprehend detect-only telemetry on durable content boundaries
- SNS violation notifications are published only when guardrail blocks content (none occur under current detect-only configuration)
- COPPA/FERPA/CIPA compliance via provider zero-data-retention agreements and logging infrastructure

### IAM Least Privilege

**Documentation**: `/docs/security/USING_IAM_SECURITY.md`

- Tag-based access control
- Role-filtered capabilities
- Isolated agent execution
- The ECS task role grants `bedrock:InvokeModel` on the foundation-model, inference-profile, provisioned-model, and `arn:aws:bedrock:*:*:project/default` resources in `infra/lib/constructs/ecs-service.ts`. The `project/default` grant is required for OpenAI GPT models on bedrock-runtime's Responses API, which [Bedrock GPT models](../architecture/streaming.md#amazon-bedrock-adapter-and-openai-gpt-models) use. Prod currently authenticates with stored keys, so the task-role path is not yet exercised there. When an environment stores no Bedrock keys, every AI SDK Bedrock client (Converse, Claude and Nova streaming, embeddings, and GPT Responses) signs as this task role instead, so these grants are what those clients depend on. The selection logic is in [Credential Resolution for Bedrock Clients](../architecture/streaming.md#credential-resolution-for-bedrock-clients).
- **Permissions boundary.** Roles built by `ServiceRoleFactory.createECSTaskRole` in `infra/lib/constructs/security/service-role-factory.ts` attach the managed policy `AIStudio-PermissionBoundary-{env}` through `BaseIAMRole`. `PermissionBoundaryConstruct` builds that policy from `infra/lib/constructs/security/permission-boundaries/{env}-boundary.json` (staging uses the dev document). Dev and prod share one AWS account, so each document grants only its own environment's job-runner role. The `AllowPassRoleToEcsTasks` statement limits `iam:PassRole` to `ecs-tasks.amazonaws.com`. The agent container lifecycle these roles serve is described in [Agent Container Lifecycle](../agent-platform/agent-container-lifecycle.md).
- **Job-runner PassRole.** The router and cron Lambdas promote long turns by calling `ecs:RunTask` on the job-runner task definition (`createJobRunner` in `infra/lib/agent-platform-stack.ts`). RunTask needs `iam:PassRole` on both roles the task assumes: the task role `psd-agent-job-runner-task-role-{env}`, whose name is fixed since #1990, and the CDK-generated execution role. The boundary's original `arn:aws:iam::*:role/*JobRunner*` pattern is case-sensitive and does not match the lowercase task-role name. Promotions therefore failed with "no permissions boundary allows the iam:PassRole action" until the boundary also lists the task role per environment (#1995). The promotion flow itself is described under [Agent Router](#agent-router).
  - Change guidance: when the job-runner role name changes, update both boundary documents, the stack's `JobRunnerPassRole` statements, and `tests/unit/job-runner-passrole-boundary.test.ts` together. The test asserts that dev and prod each allow only their own task role and that the `iam:PassedToService` condition stays `ecs-tasks.amazonaws.com`.
  - Validation: `bunx jest --silent job-runner-passrole-boundary` from the repository root. This test reads the JSON and does not call AWS. A deployed check is needed only when a role or boundary is actually renamed.

### Network Security

- VPC with public/private/isolated subnets
- Security groups for each tier
- VPC endpoints for AWS services

See `/docs/diagrams/02-vpc-network-topology.md` for network diagram.

### Web Application Firewall (WAF)

**Source**: `/infra/lib/frontend-stack-ecs.ts`, `/infra/test/frontend-waf-body-signatures.test.ts`

#### Body Signature Handling for AI Paths

AWS WAF protects the ALB with managed rule groups, but body-inspection signatures were blocking legitimate AI traffic:

**Problem** (2026-09-22):
- `CrossSiteScripting_BODY` blocked Nexus chat when conversation history contained Gemini Google Search grounding HTML (`<style>…` markup in tool results)
- `SQLi_BODY` blocked agent runtime credential fetches during scheduled briefs
- From 2026-10-21, `SQLiExtendedPatterns_BODY` (SQL database group Version_2.5, which the ACL runs unpinned) blocked `psd-data query` calls to `/api/agent/credentials` with 161 bare 403s in five days, while `tables` and `schema` still worked
- Requests returned HTTP 403 without reaching the app, making attribution impossible

**Solution**: Label-based pattern for AI body paths:

| Path | Why Exempt | Traffic Type |
|------|------------|--------------|
| `/api/nexus/chat` | Re-sends full conversation history each turn, including model output | Authenticated user prose |
| `/api/agent/*` | Server-to-server agent runtime calls with proxy-signed context | Authenticated internal traffic |

**Implementation**:
- Managed rule groups run once for all traffic with body rules overridden to COUNT
- Rules still add labels and maintain per-rule CloudWatch metrics
- Custom `BodySignaturesBlock` rule (priority 5) BLOCKs on those labels for NON-AI paths
- Maintains blocking behavior everywhere else while counting only on AI paths

**Body Signatures Covered**:
- Core: `CrossSiteScripting_BODY`, `GenericLFI_BODY`, `EC2MetaDataSSRF_BODY`
- Known Bad Inputs: `JavaDeserializationRCE_BODY`, `Log4JRCE_BODY`, `ReactJSRCE_BODY`
- SQLi: `SQLi_BODY`, `SQLiExtendedPatterns_BODY` (added 2026-10-26; both labels are `awswaf:managed:aws:sql-database:…`)

**Long-standing COUNT rules**: `SizeRestrictions_BODY` and `GenericRFI_BODY` remain COUNT-only everywhere (8 KB cap breaks uploads, RFI fires on normal prompts). These are NOT re-blocked.

#### WAF Logging Configuration

Full WAF request logging to CloudWatch Logs for forensic attribution:

**Log Group**: `aws-waf-logs-aistudio-{env}`
- **Retention**: 30 days (prod), 7 days (dev)
- **ManagedBy**: `cdk` tag for governance consistency

**Logged Data**: Terminating rule, all labels, URI path, headers, client IP

**Redacted Fields**:
- **Credential headers** (`WAF_LOG_REDACTED_HEADERS`): authorization, cookie, x-agent-invocation-context, x-agent-request-proof-version/timestamp/nonce/signature, x-goog-channel-token, mcp-session-id
- **Query string**: Protects `?token=` in collab WebSocket connects and agent-connect consent links

**Why logging matters**: Before this change, the only record of a block was the per-rule metric plus `get-sampled-requests` (keeps 3 hours, no body). HTTP 403 reports from morning could not be attributed by afternoon.

#### Security Invariants

1. **All credential headers MUST be redacted** — any header that authenticates a request must not appear in logs
2. **Body signatures block on non-AI paths** — XSS, SQLi, LFI, SSRF protections remain enforced for form posts
3. **Label strings are exact** — wrong label name silently disables that signature everywhere, so test pins verbatim strings from `aws wafv2 describe-managed-rule-group`
4. **Every managed `_BODY` rule is listed** — AWS can add a body rule to a managed group. Every such rule must appear in `BODY_SIGNATURE_RULES` (re-blocked rules) or in `ALWAYS_COUNTED_CORE_RULES` (the two count-only Core rules, `SizeRestrictions_BODY` and `GenericRFI_BODY`), and in the test's `MANAGED_BODY_RULES`. The test checks that `MANAGED_BODY_RULES` matches the COUNT overrides on the managed groups. Without the new entry, the new rule can block AI bodies again. Re-check the groups with `describe-managed-rule-group` when a new 403 appears on `/api/agent/*` or `/api/nexus/chat`.

**Focused Tests**: `/infra/test/frontend-waf-body-signatures.test.ts` — 7 tests validating rule configuration, AI path exemptions, credential header redaction, and label names

**Minimal validation (quiet)**: `cd infra && bunx jest --silent test/frontend-waf-body-signatures.test.ts`. This is a configuration check; it does not call AWS. The expected rule and label lists come from a `describe-managed-rule-group` snapshot, so a live check against AWS is needed only when the managed rule version changes.

---

## Deployment Safety

### Synthesize Before Deploying

**Rule:** run `cdk synth` before any `cdk deploy`, so template errors surface before anything reaches AWS. The CI job "Validate CDK Infrastructure" does the same with `bunx cdk synth --all --no-lookups` (with dummy account and region values), so a synth failure there also blocks deployment.

```bash
cd infra && bunx cdk synth AIStudio-FrontendStack-ECS-Dev   # one stack
cd infra && bunx cdk synth --all                            # every stack
```

Synthesis does not prove a stack will deploy. Some resource cycles and alarm-namespace errors pass synth and fail only in CloudFormation; `/infra/test/agent-platform-resource-cycles.test.ts` and the namespace check in `/infra/test/agent-alarm-delivery.test.ts` (see [Alarm Delivery](#alarm-delivery)) cover those classes.

### Pre-Deployment Checklist

From `/infra/DEPLOYMENT_SAFETY_CHECKLIST.md`:

1. Run `bun run lint` and `bun run typecheck`
2. Verify migrations in `/infra/database/migrations.json`
3. Run tests: `bun run test:e2e`
4. Review CDK diff
5. Check secrets are current

### Deployment Commands

**Full documentation**: `/infra/DEPLOYMENT_COMMANDS.md`

```bash
# Deploy all stacks
cd infra && bunx cdk deploy --all

# Deploy with context
bunx cdk deploy -c environment=dev

# Hotswap for fast iteration (dev only)
bunx cdk deploy --hotswap
```

---

## Testing Infrastructure

### Infrastructure Jest Tests

**Location**: `/infra/test/`, `/infra/**/__tests__/`

Infrastructure uses Jest with @swc/jest transformer (migrated from ts-jest for TypeScript 7 compatibility). Tests validate stack synthesis, IAM policies, Lambda configurations, and CSP constructions.

**Test Categories**:

| Category | Location | Purpose |
|----------|----------|---------|
| Stack synthesis | `/infra/test/*stack*.test.ts` | Validate stack outputs, resources |
| Lambda tests | `/infra/**/__tests__/*.test.ts` | Unit tests for Lambda handlers |
| CSP validation | `/infra/test/atrium-sandbox-csp.test.ts` | Artifact sandbox CSP construction |
| WAF rule validation | `/infra/test/frontend-waf-body-signatures.test.ts` | Body signature handling, AI path exemptions, credential redaction |
| Alarm routing | `/infra/test/agent-alarm-delivery.test.ts` | Dual-topic alarm delivery validation |
| CDN drift guard | `/infra/test/agent-skill-cdn-allowlist.test.ts` | Agent skill guidance vs. sandbox CSP allowlist consistency |

**Execution**:

```bash
cd infra && bun run test                # Run all infrastructure Jest suites (serial, --runInBand)
cd infra && bunx jest --silent test/atrium-sandbox-csp.test.ts  # Run one suite
```

`bun test` is Bun's own runner and does not load the Jest configuration, so use `bun run test` for the infra suites.

**Serial execution required**: Infrastructure tests must run with `--runInBand` (set in the `test` script of `/infra/package.json`) because concurrent workers deadlock on CDK Lambda asset staging. The serial run completes 58 suites / 543 tests in ~95s.

**CI Integration**: Infrastructure jest runs in the "Validate CDK Infrastructure" job (`.github/workflows/ci.yml`), gated alongside the root test suite.

---

## CI/CD Workflows

**Location**: `.github/workflows/`

AI Studio uses GitHub Actions for continuous integration and deployment. Non-trivial workflows consume reusable workflows from the org repository (`PSD401/.github`) for consistency across district projects.

### Reusable Workflow Consumers

| Workflow | Reusable Source | Purpose |
|----------|-----------------|---------|
| `claude-code-review.yml` | `PSD401/.github/.github/workflows/reusable-claude-review.yml@c911a6a7e23f5a9fa4673576f164b7b6f2149ffd` (v1.27.0) | AI-assisted PR review |
| `openwiki-update.yml` | `PSD401/.github/.github/workflows/reusable-openwiki.yml@c911a6a7e23f5a9fa4673576f164b7b6f2149ffd` (v1.27.0) | Automated documentation regeneration |
| `psd-ci.yml` | `PSD401/.github/.github/workflows/reusable-psd-ci.yml@bf041d7e251023502d143a5af3b19bdf449ac65c` (v1.22.4) | Org-standard CI gate (check `psd-ci / psd-ci`) |
| `security-scan.yml` | `PSD401/.github/.github/workflows/reusable-security-scan.yml@bf041d7e251023502d143a5af3b19bdf449ac65c` (v1.22.4) | Org-standard security scan |

The `psd-ci.yml` caller passes no secrets and sets `build-command` to empty, so the gate runs install, lint, typecheck, and `test:ci` without `next build` or `AUTH_*` environment. Its install command mirrors the root install plus the `infra/lambdas/agent-router` and `infra/lambdas/agent-cron` installs, because those Lambdas resolve AWS SDK dependencies from their own `package.json`; a root-only install fails typecheck. The Postgres-backed suites and the production auth build remain in `ci.yml`. The Claude review caller passes only the one secret the reusable workflow reads, `BEDROCK_API_KEY`, by name instead of `secrets: inherit`, so the review job does not receive every other org and repo secret. The `claude-review` job is skipped only when the PR was opened by `dependabot[bot]` (`github.event.pull_request.user.login`), the last push was made by `dependabot[bot]` (`github.actor`), and the head repository is this repository (`github.event.pull_request.head.repo.full_name`). A fork PR that Dependabot pushed to therefore still goes to the reusable review, which fails for unexpected actors instead of skipping. A sibling job `claude-review-dependabot` with the same check name runs only for the skipped case, with empty `permissions` and no secrets, and calls the no-op skip reusable. A skipped job alone reports only `claude-review` and would never satisfy the required `claude-review / claude-review` check on production rulesets. The OpenWiki caller follows the same rule with two named secrets: `BEDROCK_API_KEY` for the model and `PSD_AUTOMATION_APP_PRIVATE_KEY` for the psd-automation GitHub App that opens and merges the docs PR. Keep new callers on explicit secret names; pass only the secrets the reusable workflow actually reads.

### Workflow Hardening Rules

Recent workflow changes establish conventions to follow when editing or adding workflows:

- **Pin every `uses:` reference to a commit SHA.** Every live `uses:` line in `.github/workflows/` (first-party actions, third-party actions, and the org reusable workflows) is a full 40-character SHA with the release as a trailing comment, for example `actions/checkout@3d3c42e5…  # v7.0.1`. The org reusable callers are pinned to `PSD401/.github` release SHAs rather than `@main`: `claude-code-review.yml` and `openwiki-update.yml` to v1.27.0 (`c911a6a7…`), and `psd-ci.yml` and `security-scan.yml` to v1.22.4 (`bf041d7e…`). An org-side fix reaches this repository only when that pin is bumped in each caller. The earlier `@main` exception with zizmor ignores has been removed. A commented-out example (`codecov/codecov-action@v3` in `ci.yml`) is the only tag left. The eval-harness contract test `EvalAutomationContractTests` in `infra/agent-image/test_eval_summary.py` checks that the eval workflows' checkout is SHA-pinned and checks out `dev`, so keep those lines in the expected shape when editing them.
- **Pass expressions to scripts through `env:`, not inline interpolation.** `sdk-version-guard.yml` previously interpolated `${{ steps.version-check.outputs.* }}` and `${{ github.base_ref }}` directly into `run:` and `script:` bodies, which is a template-injection risk. The steps now declare those values in a step-level `env:` block and read them as shell variables or `process.env`. Use the same pattern for any new step that handles branch names, PR fields, or step outputs.
- **Secret scanning uses a reviewed baseline.** The root `.gitleaksignore` lists fingerprints of reviewed historical findings (documentation placeholders, test fixtures, and one SQL column name). Its header states that anything not listed still fails `security-scan.yml`. Do not add fingerprints for new code to make a scan pass; fix the finding or review it explicitly.

### Dependency Update Policy

**Source**: `/.github/dependabot.yml`

Dependabot opens weekly update PRs against `dev`. It covers three ecosystems: `bun` for the root `package.json` and `bun.lock` and `bun` for `/infra` (both scheduled Monday 10:00 America/Los_Angeles), and `github-actions` (weekly on Monday, with no time or timezone set). The root and `/infra` entries ignore semver-major updates, because majors are migration work that people schedule; the `github-actions` entry does not, since Action majors are tag bumps that carry runner and security fixes. The file has no `pip` entry, so the agent image's Python pins are outside it (see [Agent Container Python Dependencies](../agent-platform/overview.md#agent-container-python-dependencies)).

Invariants to keep:

- Use the `bun` ecosystem for bun repositories. An `npm` entry edits `package.json` without updating `bun.lock`, which makes the frozen-lockfile install in `psd-ci` refuse the PR.
- Ignore rules do not suppress Dependabot security alerts, so majors can be ignored without hiding vulnerabilities.
- Do not use YAML anchors or aliases in this file. Dependabot's parser rejects them, and the config check fails.
- `infra/lambdas/agent-router` is deliberately not listed, because it ships no committed lockfile and installs with `--frozen-lockfile` to resolve fresh. A Dependabot entry there would reintroduce the `package.json`/lockfile drift this config prevents.

Validation: no unit test covers this file. After an edit, check that the file still parses as YAML and that each ecosystem entry keeps its `directory`, `target-branch`, and `schedule`.

### Caller Pattern

Caller workflows are minimal—granting permissions and passing configuration:

```yaml
jobs:
  openwiki:
    permissions:
      contents: write
      pull-requests: write
    uses: PSD401/.github/.github/workflows/reusable-openwiki.yml@c911a6a7e23f5a9fa4673576f164b7b6f2149ffd # v1.27.0
    with:
      base_branch: dev
    secrets:
      BEDROCK_API_KEY: ${{ secrets.BEDROCK_API_KEY }}
      PSD_AUTOMATION_APP_PRIVATE_KEY: ${{ secrets.PSD_AUTOMATION_APP_PRIVATE_KEY }}
```

The OpenWiki caller grants `contents: write` and `pull-requests: write` because the reusable declares those scopes, even though repository writes use a down-scoped App token (see the comment in `openwiki-update.yml`).

Benefits:
- Single source of truth for workflow logic
- Centralized security and dependency updates
- Reduced boilerplate in repository callers

### Index of Workflows

| Workflow | Trigger | Purpose |
|----------|---------|---------|
| `ci.yml` | Pull requests to main and dev (no push trigger) | Lint, typecheck, tests; separate `Document Processor v2` job runs `npm ci`, build, test, and `npm audit --omit=dev` in `/infra/lambdas/document-processor-v2` (see [Document Processor v2](#document-processor-v2)) |
| `claude-code-review.yml` | PR opened, synchronized, ready for review, or reopened | AI-assisted code review; Dependabot-authored PRs get a no-op `claude-review` check instead |
| `claude.yml` | Issue and PR comments, issue opened/assigned, PR review submitted | Interactive Claude assistant triggered from GitHub events |
| `sdk-version-guard.yml` | PRs touching `package.json`, `bun.lock`, or `lib/streaming/**`; weekly schedule; manual | SDK version guard for streaming changes |
| `openwiki-update.yml` | Push to dev (excluding openwiki/**), weekly schedule (Mondays 08:00 UTC), manual | Regenerate OpenWiki docs; passes only `BEDROCK_API_KEY` and `PSD_AUTOMATION_APP_PRIVATE_KEY` by name |
| `agent-eval-nightly.yml` | Manual dispatch only (nightly schedule removed 2026-10-07) | Agent skill evaluation baseline (55 regression and capability tasks) |
| `agent-eval-l2.yml` | Manual dispatch only (weekly schedule removed 2026-10-07) | Live-dev fixture-drift eval run |
| `agent-eval-upstream-inventory.yml` | PRs and pushes to main/dev touching the agent image, eval coverage, or upstream inventory files; weekly schedule; manual | Upstream skill inventory and eval coverage check |
| `security-scan.yml` | PRs, push to dev, weekly schedule (Mondays 09:00 UTC), manual | Calls the org reusable security scan |
| `codeql.yml` | Push and PR to main/dev, weekly schedule | Security analysis |
| `psd-ci.yml` | Pull requests (`pull_request` only) | Org-standard `psd-ci / psd-ci` gate calling the reusable `reusable-psd-ci.yml` pinned at `bf041d7e` (v1.22.4) (install, lint, typecheck, `test:ci`; no build, no secrets) |

---

## Key Source Files

| File/Directory | Purpose |
|----------------|---------|
| `/infra/bin/infra.ts` | CDK app entrypoint |
| `/infra/lib/*-stack.ts` | Stack definitions (`frontend-stack-ecs.ts`, `processing-stack.ts`, `agent-platform-stack.ts`, `database-stack.ts`, and others; `/infra/lib/stacks/` holds only example and v2 variants) |
| `/infra/lib/constructs/` | Reusable patterns |
| `/infra/database/` | Migrations |
| `/infra/lambdas/` | Lambda function code |
| `/infra/policies/` | Cedar policies |
| `/infra/agent-image/` | Agent container |
| `/.github/workflows/` | CI/CD workflows |
| `/.github/dependabot.yml` | Dependency update policy (see [Dependency Update Policy](#dependency-update-policy)) |
| `/.gitleaksignore` | Reviewed secret-scan baseline (see [Workflow Hardening Rules](#workflow-hardening-rules)) |

---

## Related Concepts

- **[architecture/overview.md](../architecture/overview.md)** — Overall architecture
- **[data-models/overview.md](../data-models/overview.md)** — Database schema
- **[agent-platform/overview.md](../agent-platform/overview.md)** — Agent-specific infrastructure
specific infrastructure
