---
type: operations-map
title: "Operations: Deployment, Runbooks, and Maintenance"
description: "Operational map for deploying and running the AI Studio platform: deployment and safety checklists, database migration gates, the agent-platform image build gate, OAuth signing keys, shared secrets, agent runbooks, and the OpenWiki update workflow. Routes each task to its runbook."
tags: [operations, deployment, runbook, cdk, migrations, secrets, oauth, agent-platform, openwiki]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-28T08:17:09.449Z
sources:
  - id: openwiki-source-79b37831c9c81206da1d88ec
    resource: repo://.github/dependabot.yml
  - id: openwiki-source-164e2da859b5277df81c7d94
    resource: repo://.github/workflows/ci.yml
  - id: openwiki-source-0767dcdcf3570ba72e794f9b
    resource: repo://.github/workflows/dependabot-auto-merge.yml
  - id: openwiki-source-6d4b4e707b8d60b6ccfa3425
    resource: repo://.github/workflows/openwiki-update.yml
  - id: openwiki-source-2ec11422580d5c42b11b6396
    resource: repo://.github/workflows/security-scan.yml
  - id: openwiki-source-8037e2358a2c4f9b2c722a11
    resource: repo://AGENTS.md
  - id: openwiki-source-cb8dbb28d49f672186ae4f68
    resource: repo://app/api/health/route.ts
  - id: openwiki-source-1f2994ce2c818471371d726c
    resource: repo://docs/DEPLOYMENT.md
  - id: openwiki-source-c3d7720e0891d0227dd9cf88
    resource: repo://docs/operations/agent-image-build-gate.md
  - id: openwiki-source-21bb25bbfaf68e158b208164
    resource: repo://docs/operations/agent-platform-setup.md
  - id: openwiki-source-09fe40d15733b2ae20511737
    resource: repo://docs/operations/agent-schedule-legacy-backfill.md
  - id: openwiki-source-5bf659b1d956073e0b4d5f37
    resource: repo://docs/operations/email-triage.md
  - id: openwiki-source-df7f97825fa3ff529a74a532
    resource: repo://docs/operations/oauth-signing-keys.md
  - id: openwiki-source-a4f812e2c41aef86bdee8131
    resource: repo://docs/operations/OPERATIONS.md
  - id: openwiki-source-fa59a30c3c400fece36deed2
    resource: repo://docs/operations/production-migration-checklist.md
  - id: openwiki-source-694665ef143d7395d38ed5f0
    resource: repo://docs/operations/repository-reliability-recovery.md
  - id: openwiki-source-cac3c3a3892797ab0c5da02e
    resource: repo://docs/operations/shared-secret-provisioning.md
  - id: openwiki-source-fc9636339da0435aab3a0f31
    resource: repo://infra/agent-image/build-and-push.sh
  - id: openwiki-source-10a71d410750efa77c3defb7
    resource: repo://infra/agent-image/skills/psd-atrium/SKILL.md
  - id: openwiki-source-143b76de393ceb87a36a7e36
    resource: repo://infra/cdk.json
  - id: openwiki-source-645a4d7913fd03cc4404c954
    resource: repo://infra/database/lambda/db-init-handler.ts
  - id: openwiki-source-6e0cd6d7636d3fcbc905fe06
    resource: repo://infra/database/migrations.json
  - id: openwiki-source-60b77937cf0a84cce789c9ab
    resource: repo://infra/database/PRE-DEPLOYMENT-CHECKLIST.md
  - id: openwiki-source-f01e37141874b40d4b54b417
    resource: repo://infra/DEPLOYMENT_COMMANDS.md
  - id: openwiki-source-82d2cf959c0dea4db0b4a847
    resource: repo://infra/DEPLOYMENT_SAFETY_CHECKLIST.md
  - id: openwiki-source-003c8a4d691b8a090a528df1
    resource: repo://infra/lib/agent-platform-stack.ts
  - id: openwiki-source-bc200f84daee9756cd4829df
    resource: repo://infra/lib/auth-stack.ts
  - id: openwiki-source-a8a90baf626ce349e826ab89
    resource: repo://infra/lib/constructs/ecs-service.ts
  - id: openwiki-source-64c01987a2506e27af756285
    resource: repo://infra/lib/database-stack.ts
  - id: openwiki-source-ca01366fdba9944a1d613e1f
    resource: repo://infra/lib/frontend-stack-ecs.ts
  - id: openwiki-source-5b54a58d1b51cd490b0e7162
    resource: repo://package.json
  - id: openwiki-source-e3621c9f8cdb643c6c65c2db
    resource: repo://scripts/agent-workspace/agent-pause.sh
  - id: openwiki-source-9b0326aa7cf8209e2e5f1b8e
    resource: repo://scripts/agent-workspace/roll-back-workspaces.ts
generated: { by: "openwiki/0.9.0", at: "2026-12-28T08:17:09.449Z" }
---

# Operations: Deployment, Runbooks, and Maintenance

This page is the entry point for operating AI Studio. It states the rules that
apply across every deployment and names the runbook that owns each task. It
does not repeat runbook steps; follow the linked file for the procedure.

## Start here: which runbook to use

| Task | Owning document |
|------|-----------------|
| First-time environment setup, stack order, DNS, post-deploy checks | [docs/DEPLOYMENT.md](../../docs/DEPLOYMENT.md) |
| Exact single-stack deploy commands and required parameters | [infra/DEPLOYMENT_COMMANDS.md](../../infra/DEPLOYMENT_COMMANDS.md) |
| Pre-deploy safety checks and the dev OAuth/SSM rollout | [infra/DEPLOYMENT_SAFETY_CHECKLIST.md](../../infra/DEPLOYMENT_SAFETY_CHECKLIST.md) |
| Any deploy that runs database migrations (Aurora HTTP endpoint, migration SQL review) | [infra/database/PRE-DEPLOYMENT-CHECKLIST.md](../../infra/database/PRE-DEPLOYMENT-CHECKLIST.md) |
| Production VPC consolidation cutover (dated one-off: snapshot, stack replacement, rollback) | [docs/operations/production-migration-checklist.md](../../docs/operations/production-migration-checklist.md) |
| Agent platform (Google Chat, Pub/Sub, AWS wiring) setup | [docs/operations/agent-platform-setup.md](../../docs/operations/agent-platform-setup.md) |
| Agent image build, boot probe, canary, and eval gate | [docs/operations/agent-image-build-gate.md](../../docs/operations/agent-image-build-gate.md) |
| Pausing agent work for a cutover, resuming it, workspace checkpoint rollback | [scripts/agent-workspace/agent-pause.sh](../../scripts/agent-workspace/agent-pause.sh), [roll-back-workspaces.ts](../../scripts/agent-workspace/roll-back-workspaces.ts), and the cutover and rollback sections of [agent-platform-setup.md](../../docs/operations/agent-platform-setup.md) |
| Agent schedule record and EventBridge target backfill | [docs/operations/agent-schedule-legacy-backfill.md](../../docs/operations/agent-schedule-legacy-backfill.md) |
| Email triage runtime and operations | [docs/operations/email-triage.md](../../docs/operations/email-triage.md) |
| OIDC RSA signing keys, cookie secret, rotation, incidents | [docs/operations/oauth-signing-keys.md](../../docs/operations/oauth-signing-keys.md) |
| District-wide shared agent secrets | [docs/operations/shared-secret-provisioning.md](../../docs/operations/shared-secret-provisioning.md) |
| Repository and content-platform recovery and promotion | [docs/operations/repository-reliability-recovery.md](../../docs/operations/repository-reliability-recovery.md) |
| ECS streaming, load balancer, and streaming troubleshooting | [docs/operations/streaming-infrastructure.md](../../docs/operations/streaming-infrastructure.md) |
| Monitoring, backups, user management, cost tags | [docs/operations/OPERATIONS.md](../../docs/operations/OPERATIONS.md) |
| Dependabot auto-merge eligibility and the reusable workflow pin | [.github/workflows/dependabot-auto-merge.yml](../../.github/workflows/dependabot-auto-merge.yml) |
| Dependabot update schedule and grouping | [.github/dependabot.yml](../../.github/dependabot.yml) |
| Security scan on pull requests, `dev` pushes, and schedule | [.github/workflows/security-scan.yml](../../.github/workflows/security-scan.yml) |
| Refreshing the OpenWiki pages | [.github/workflows/openwiki-update.yml](../../.github/workflows/openwiki-update.yml) |

Other operational runbooks in `docs/operations/` (for example tool management,
guardrail tuning, and performance testing) are not covered by this map; find
them through [docs/README.md](../../docs/README.md).

## Non-negotiable deployment rules

These rules apply to every change, regardless of which runbook is in use.

- **Run `cdk synth` before any deploy.** [AGENTS.md](../../AGENTS.md) tells
  agents not to deploy infrastructure without running `bunx cdk synth` first,
  and the agent-schedule backfill runbook starts with a full synth. CI runs
  `cdk synth --all --no-lookups` with dummy account context in its
  `cdk-validate` job, but only on pull requests to `main` and `dev`, in
  [.github/workflows/ci.yml](../../.github/workflows/ci.yml). That CI synth is a
  compile-time gate only; it does not deploy anything.
- **Deploy single stacks with the documented commands.** Incremental changes use
  `cdk deploy <stack> --exclusively` with the parameters listed in
  [infra/DEPLOYMENT_COMMANDS.md](../../infra/DEPLOYMENT_COMMANDS.md). Use
  `--exclusively` so a focused deploy does not pull in dependent stacks. The
  "Deploy Individual Stack" examples in [docs/DEPLOYMENT.md](../../docs/DEPLOYMENT.md)
  omit `--exclusively`; follow the command reference instead. Reserve
  `cdk deploy --all` for full rebuilds, because it rolls every stack. The
  command reference also calls for a full deploy on the first deployment after
  OAuth or SSM parameter changes, so that the SSM parameters exist.
- **Complete the database pre-deployment checklist before any deploy that runs
  migrations.** The checklist in
  [PRE-DEPLOYMENT-CHECKLIST.md](../../infra/database/PRE-DEPLOYMENT-CHECKLIST.md)
  requires the Aurora HTTP endpoint to be enabled and the migration SQL to be
  reviewed. The one-off production VPC consolidation cutover has its own dated
  checklist, [production-migration-checklist.md](../../docs/operations/production-migration-checklist.md),
  which covers snapshot, stack replacement, and rollback for that cutover only.
- **Stack removal is not a deploy.** Removing a stack from `infra/bin/infra.ts`
  does not delete it from AWS. Tear it down by name with
  `aws cloudformation delete-stack` (or `cdk destroy` from the pre-removal
  commit), following the ordered runbook for the retired stack. The example is
  [decommission-scheduled-executions.md](../../docs/operations/decommission-scheduled-executions.md),
  referenced from [docs/DEPLOYMENT.md](../../docs/DEPLOYMENT.md).

```mermaid
flowchart TD
  A["Change ready on dev branch"] --> B["Run cdk synth for target stacks"]
  B --> C{"Includes a database migration?"}
  C -->|Yes| D["Complete database pre-deployment checklist"]
  C -->|No| E["Deploy single stack with --exclusively"]
  D --> E
  E --> F["Run post-deploy checks in the owning runbook"]
```

The flow above is the operator's gate sequence. It is a summary of the rules
above, not a replacement for the commands in the linked runbooks.

## Deployment model

The platform is split into CDK stacks per environment (dev and prod). The
stack names, dependencies, and deploy order are documented in
[docs/DEPLOYMENT.md](../../docs/DEPLOYMENT.md) and
[infra/DEPLOYMENT_COMMANDS.md](../../infra/DEPLOYMENT_COMMANDS.md). Two
dependencies matter for operations:

- The `ProcessingStack` depends on the `AuthStack` content OAuth secret, so
  `AuthStack` must exist before `ProcessingStack` is deployed on its own.
- Group-sync alarms publish to the shared `aistudio-<environment>-monitoring-alarms`
  topic, which `MonitoringStack` owns exclusively. A focused `ProcessingStack`
  deploy never creates or removes its subscriptions, so verify `MonitoringStack`
  and a confirmed subscription before enabling group sync in a new environment.

[docs/DEPLOYMENT.md](../../docs/DEPLOYMENT.md) also covers Atrium artifact
sandbox CSP changes: `atriumAllowedArtifactCdns` is consumed by both
`AtriumSandboxStack` and the frontend stack, so the two stacks are deployed
together. Changing the origin list also requires rebuilding the agent image,
because the agent skills state the allowed origins in their prose
(see the note in [infra/cdk.json](../../infra/cdk.json)).

## Database migrations

Migrations are applied by the database initialization Lambda, not by hand.
[infra/database/lambda/db-init-handler.ts](../../infra/database/lambda/db-init-handler.ts)
runs the initial setup files only when the database is empty, runs every entry
of the migration list that is not yet recorded, and records each result. The
list comes from the single source of truth
[infra/database/migrations.json](../../infra/database/migrations.json). The
`db-init` custom resource is defined in `DatabaseStack`, so a pending migration
is applied during that stack's deploy.

Operational consequences:

- A new migration is added to `migrations.json`; it runs once and is tracked.
- A failed migration is recorded as failed and fails the deployment; recovery
  follows the owning runbook in [docs/DEPLOYMENT.md](../../docs/DEPLOYMENT.md),
  not manual reruns in production.
- A migration that renames or drops a column the app queries must land before,
  or atomically with, the code deploy. Old tasks otherwise read an un-migrated
  schema. The rule and its verification query are in
  [docs/DEPLOYMENT.md](../../docs/DEPLOYMENT.md).
- Production is never patched by hand. The recovery runbook forbids running a
  migration file, editing repository rows, or redriving queues in production
  outside the normal pipeline; see
  [repository-reliability-recovery.md](../../docs/operations/repository-reliability-recovery.md).

## Agent platform

The agent platform has two operator-facing gates that are easy to bypass by
accident.

**Build gate.** `infra/agent-image/build-and-push.sh` refuses to push an agent
image unless it passes eight checks. Before the Docker build, it fails on any
`BLOCKER(prod)` marker in the Dockerfile and runs three static checks: the
instruction-budget gate, config self-consistency, and the cross-language
workspace persistence contract. It then audits every registered dev and prod
workspace read-only. Plugin-aware config validation runs during the image build.
After the build and flatten, the probes run against the image before the push:
a restored host-state contract probe, an upgrade probe on the previous release's
workspace, a boot probe that waits for `BOOT_OK`, and a canary turn through
`/invocations`. The script header still says seven checks, but the list has
eight. The full list and the reasoning are in
[agent-image-build-gate.md](../../docs/operations/agent-image-build-gate.md). The
flags that skip parts of this gate are deliberately separate:

- `SKIP_STATIC_GATE=1` skips only the file checks; the dev and prod inventory
  audit still runs.
- `ALLOW_UNVERIFIED_IMAGE=1` turns a skipped runtime probe into a warning, and
  the build prints a "WAIVED" banner rather than "PASSED".
- `REQUIRE_PROBE_GATE=1`, intended for CI, outranks `ALLOW_UNVERIFIED_IMAGE`.

**Signing material.** The runtime probe and production containers use a signed
invocation context. The signing key `psd-agent/<env>/invocation-signing-key`
is denied to the AgentCore execution role by a `DenyInvocationSigningSecret`
statement in `infra/lib/agent-platform-stack.ts`, so code running inside the
container cannot mint identities for other owners. Developers with AWS
credentials can read it, which is how a local probe works; see the
troubleshooting section of the build-gate runbook.

Setup of the Google Chat app, Pub/Sub topic, and Workspace policies is
console-managed and recorded in [agent-platform-setup.md](../../docs/operations/agent-platform-setup.md).
Google Chat API configuration and Workspace app policy have no CLI or Terraform
resource, so do not attempt to apply them with `terraform apply`.

For the runtime architecture these gates protect, see
[Agent Platform](../agent-platform/overview.md).

## Agent workspace pause and rollback

Two scripts stop and reverse persistent-workspace work during a release. The
cutover and rollback sequences are in
[agent-platform-setup.md](../../docs/operations/agent-platform-setup.md), under
"Dev workspace-generation cutover" and "Rolling back an OpenClaw upgrade".
Session replacement and checkpoint restore behavior belong to the
[Agent Container Lifecycle](../agent-platform/agent-container-lifecycle.md) page
and are not repeated here.

A release that changes the storage broker, migration 171, or the agent image's
`workspace_sync.py` needs a paused cutover built from the same commit. Old
containers keep the image they were created with, so rotating the build tag
does not stop an old writer.

`agent-pause.sh pause <dev|prod> <state-folder>` runs in this order:

```mermaid
flowchart TD
  A["Pause with environment and state folder"] --> B["Disable router and cron event source mappings"]
  B --> C["Record enabled schedules and set them DISABLED"]
  C --> D["Wait 16 minutes then poll job cluster until no tasks run"]
  D --> E["Record schedules again and wait another 16 minutes"]
  E --> F{"Any schedule still enabled"}
  F -->|Yes| G["Exit 1 so pause can be run again"]
  F -->|No| H["Paused with nothing running"]
```

The diagram shows the pause sequence in `agent-pause.sh`. Caption: the two drain
windows mean a pause takes at least 32 minutes before it reports success.

`resume` restores the recorded state: the cron mapping first if it was enabled,
then each recorded schedule, and the router mapping last, so waiting chats do
not overtake the rest. It refuses to run without a pause record in the state
folder.

`roll-back-workspaces.ts` returns each workspace in the `psd-agent-users-<env>`
table to its last checkpoint before a UTC time. It is report-only unless
`--apply` is passed. The time must carry a zone and must not be in the future.
Output names owners only by hash, and the process exits 1 when any workspace
reports a problem. Run it only after the agents are paused and the runtime is
removed, as the setup guide's rollback sequence describes.

## Secrets and signing keys

| Secret or key | Where it lives | Runbook |
|---------------|----------------|---------|
| Google OAuth client ID | CloudFormation parameter at deploy time; never in Secrets Manager | [DEPLOYMENT_COMMANDS.md](../../infra/DEPLOYMENT_COMMANDS.md) |
| Google content OAuth secret and Picker key | Created and retained by `AuthStack` as `aistudio/{env}/google-content-oauth` | [DEPLOYMENT_SAFETY_CHECKLIST.md](../../infra/DEPLOYMENT_SAFETY_CHECKLIST.md) |
| OIDC RSA signing key set | Secrets Manager `aistudio/{env}/oauth/oidc-signing-jwks`, bootstrapped by `FrontendStack` | [oauth-signing-keys.md](../../docs/operations/oauth-signing-keys.md) |
| OIDC cookie secret | `aistudio/{env}/oauth/oidc-cookie-secret`; separate from `AUTH_SECRET` | [oauth-signing-keys.md](../../docs/operations/oauth-signing-keys.md) |
| Shared agent credentials | `psd-agent-creds/{env}/shared/{name}`, written only through the admin UI | [shared-secret-provisioning.md](../../docs/operations/shared-secret-provisioning.md) |
| Agent invocation signing key | `psd-agent/<env>/invocation-signing-key`, denied to the agent runtime | [agent-image-build-gate.md](../../docs/operations/agent-image-build-gate.md) |

Rules that cut across these:

- Do not print or log private JWK fields, client secrets, or Picker keys when
  verifying them. The runbooks verify by metadata only.
- Client IDs are public configuration and are passed as parameters; do not
  store them as secrets.
- Shared agent credentials should be created or rotated through the admin
  **Provision** flow, which writes the audit row to `psd_agent_credentials_audit`.
  That flow replaces the previous manual `aws secretsmanager put-secret-value`
  workflow.
- Do not create the Google content OAuth secret by hand. The prerequisites in
  [docs/DEPLOYMENT.md](../../docs/DEPLOYMENT.md) still list manually created
  `aistudio-<env>-google-oauth` secrets, but the safety checklist states that
  `AuthStack` creates and retains `aistudio/{env}/google-content-oauth` and
  that no manual content OAuth secret is required. Follow the checklist.

### OIDC signing keys

`AIStudio-FrontendStack-ECS-{environment}` creates the OIDC signing-key set, the
cookie secret, and a bootstrap custom resource that generates the first RSA key
only when the secret is uninitialized. The ECS service depends on that bootstrap,
so a first deployment cannot start on a placeholder. Rotation publishes the new
key as `standby` for six minutes before making it active, and keeps the retired
key for an overlap of two hours by default. Dry-run and apply use
`bun run oauth:rotate-signing-keys` (see the script entry in `package.json`).

Deployment verification checks `/api/health`: `checks.oauthSigning.status` must
be `healthy`. The health route treats a non-healthy signing check as a failing
health result. The full deploy-verify sequence, rotation steps, and incident
responses (missing configuration, suspected key compromise, refresh-token replay)
are in [oauth-signing-keys.md](../../docs/operations/oauth-signing-keys.md).

## Recovery and reliability

- **Backups.** Aurora automated backups run for 7 days in prod and 1 day in dev,
  and S3 document buckets are versioned. Restores from snapshot are described in
  [OPERATIONS.md](../../docs/operations/OPERATIONS.md) and the production checklist.
- **Emergency drift.** The repository reliability runbook documents an earlier
  emergency intervention in production (a directly applied migration, directly
  updated processor Lambdas, redriven jobs, and a DLQ purge). The safe
  reconciliation is a forward deployment from the repository, not a rollback of
  the working Lambda package. Read the runbook before touching those components.
- **Promotion gate.** Production promotion happens only after development sign-off
  and uses read-only checks afterward. If a gate fails, roll back to the previous
  tested application artifact through the pipeline; do not reverse migrations by
  hand.
- **Schedule backfill.** The agent schedule backfill migrates schedule rows and
  EventBridge targets. Deploy the Agent Platform stack before the Frontend stack,
  verify dev before prod, and never redrive the stale pre-fix invocations in the
  DLQ. Rollback is a code redeploy, not removal of the migrated fields; see
  [agent-schedule-legacy-backfill.md](../../docs/operations/agent-schedule-legacy-backfill.md).

## Scheduled and asynchronous agent work

Operators encounter two asynchronous agent paths. Their runbooks hold the
details; this page only states their shape.

- **Email triage.** A 5-minute EventBridge rule invokes a dispatcher that
  enqueues one message per enabled user on an SQS FIFO queue; a worker performs
  the per-user Gmail classification. A separate daily digest Lambda sends
  per-user digests. See [email-triage.md](../../docs/operations/email-triage.md).
- **Agent schedules.** Schedule rows and Scheduler targets are owned by the agent
  platform; the backfill runbook above governs their repair.

## Dependency automation and CI gates

Pull requests pass through three automated workflows before they reach `dev`.
Only the Dependabot path can merge without a person, and only for the update
types described below.

```mermaid
flowchart TD
  A["Pull request opened or updated"] --> B{"Author is dependabot[bot]?"}
  B -->|No| C["Normal human review"]
  B -->|Yes| D["Reusable auto-merge policy classifies the update"]
  D -->|"Dev-dependency patch, or shared-workflow patch or minor"| E["Enable squash auto-merge"]
  D -->|Any other update| F["Wait for a person"]
  E --> G["GitHub merges after required checks pass"]
```

**Dependabot auto-merge.** [dependabot-auto-merge.yml](../../.github/workflows/dependabot-auto-merge.yml)
runs on every `pull_request`, but its only job runs when the author is
`dependabot[bot]`. It calls the `PSD401/.github` reusable workflow pinned to
`498efc8` (v1.25.0) with `merge_method: squash`, and it grants `contents: write`
and `pull-requests: write` to that job. The eligibility policy is written in the
file header: a Dependabot PR is auto-merged only when every update in it is a
patch to a development dependency, or a patch or minor bump of the shared
workflows in `PSD401/.github`. GitHub then merges the PR once its required
checks pass. The update-type classification is not in this repository. The
local file gates only on the actor, so a change to the policy means changing the
reusable workflow or its pin, not the `if:` line here.

**Dependabot schedule.** [dependabot.yml](../../.github/dependabot.yml) opens
weekly update PRs on Monday at 10:00 America/Los_Angeles, targeting `dev`, for
the root and `infra/` Bun projects. Minor and patch updates are grouped. Major
updates are ignored, because they are scheduled as migration work; ignore rules
do not suppress Dependabot alerts. `infra/lambdas/agent-router` is deliberately
not listed because it ships without a committed lockfile.

**Security scan.** [security-scan.yml](../../.github/workflows/security-scan.yml)
runs on pull requests, on pushes to `dev`, on a Monday 09:00 UTC schedule, and on
manual dispatch. It calls the org reusable security scan pinned to `bf041d7`
(v1.22.4) with `contents: read` only.

**CI.** [ci.yml](../../.github/workflows/ci.yml) runs only on pull requests to
`main` and `dev`, not after merge. Its `test` job runs lint, typecheck, the
generated OpenAPI and capability-catalog sync checks, the agent-image Python
unittest suites, and the Bun and Node suites. Separate jobs replay migrations
against a PostgreSQL service (`unified-content-integration`), exercise the
production build's auth middleware in Next's Edge sandbox (`auth-edge-production`),
and run the infra Jest suites plus `cdk synth --all --no-lookups` (`cdk-validate`).
Test scope is described in [Testing](../testing/overview.md).

## OpenWiki update process

The wiki pages under `openwiki/` are refreshed by the
[OpenWiki Update workflow](../../.github/workflows/openwiki-update.yml). The
workflow runs on a weekly schedule (Monday 08:00 UTC) and on manual dispatch.
It also runs on pushes to the `dev` branch that do not touch `openwiki/**`.
It calls a reusable workflow pinned to commit `c911a6a7` (release v1.27.0) and
targets `dev` as the base branch. It needs the `BEDROCK_API_KEY` and
`PSD_AUTOMATION_APP_PRIVATE_KEY` repository secrets. [AGENTS.md](../../AGENTS.md)
describes the result as a docs PR that the run opens and auto-merges. Do not
hand-edit the generated pages under `openwiki/`; change the source code or docs
and let the next run regenerate them.

## Related pages

- [Quickstart](../quickstart.md) for local development setup.
- [Infrastructure](../infrastructure/overview.md) for the stacks these runbooks deploy.
- [Agent Platform](../agent-platform/overview.md) for the runtime behind the agent gates.
- [Agent Container Lifecycle](../agent-platform/agent-container-lifecycle.md) for session replacement, workspace restore, and checkpoint rollback.
- [Data Models](../data-models/overview.md) for the tables touched by migrations.
- [Testing](../testing/overview.md) for the test suites the CI gates run.
