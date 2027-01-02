# Agent Platform Setup Guide

Complete deployment guide for the PSD AI Agent Platform. This enables staff to interact with a personal AI agent via Google Chat.

**Architecture:** Google Chat → GCP Pub/Sub → SQS → Router Lambda → Bedrock Guardrails → AgentCore → Google Chat API

## Prerequisites

- AWS CLI configured with admin access to the target account
- GCP Console access with Workspace admin privileges
- Docker with ARM64 build support (Docker Desktop on Apple Silicon, or `docker buildx`)
- CDK stacks for DatabaseStack, GuardrailsStack already deployed

## Deployment Sequence

### Phase 1: GCP Setup (Console)

All GCP steps are done in the web console. No `gcloud` CLI required.

#### 1.1 Create GCP Project

1. Go to [GCP Console](https://console.cloud.google.com) → **Select a project** (top bar) → **New Project**
2. Name: `psd-agent-platform` (or your district's naming convention)
3. Click **Create**
4. Once created, go to the project **Dashboard** and note the **Project Number** (numeric, not the project ID) — needed for AWS federation in Phase 3

#### 1.2 Enable APIs

1. Go to **APIs & Services** → **Library**
2. Search for and enable each of these:
   - **Google Chat API**
   - **Cloud Pub/Sub API**
   - **Identity and Access Management (IAM) API**

#### 1.3 Create Service Account

1. Go to **IAM & Admin** → **Service Accounts** → **Create Service Account**
2. Name: `psd-agent-chat`
3. Description: "PSD Agent Chat Bot — sends/receives Google Chat messages"
4. Click **Create and Continue** → skip the optional role grants → **Done**
5. Do **not** create a JSON key. The AWS side reaches this account keylessly
   through workload identity federation (#1989): the `chat-app` provider in the
   `aws-agent-broker` pool and a `roles/iam.workloadIdentityUser` grant to the
   Chat-calling AWS roles, both in `psd401/psd-gcp-infra` (`chat-app-wif.tf`).
   Add the new account's email to `GOOGLE_CHAT_SERVICE_ACCOUNTS` in
   `infra/lib/agent-platform-stack.ts`.

#### 1.4 Configure Domain-Wide Delegation

1. On the service account page, copy the **Client ID** (numeric)
2. Go to [Google Admin Console](https://admin.google.com) → **Security** → **Access and data control** → **API controls** → **Manage Domain Wide Delegation**
3. Click **Add new**
4. Client ID: paste the service account client ID
5. OAuth scopes: `https://www.googleapis.com/auth/chat.bot`
6. Click **Authorize**

#### 1.5 Create Pub/Sub Topic

1. Go to **Pub/Sub** → **Topics** → **Create Topic**
2. Topic ID: `agent-chat-messages`
3. Leave defaults, click **Create**

#### 1.6 Register Chat App

1. Go to **APIs & Services** → **Enabled APIs** → click **Google Chat API** → **Configuration** tab
2. Fill in:
   - App name and visibility:
     - **Dev — `<GCP_DEV_PROJECT_ID>`:** app name **PSD Agent Dev**; visibility
       limited to the named testers who will use the dev app.
     - **Prod — `<GCP_PROD_PROJECT_ID>`:** app name **PSD AI Agent**; visibility
       set to the intended domain audience.
   - Avatar URL: (optional, leave blank for now)
   - Description: "Personal AI agent for district staff"
   - Enable **Interactive features**
   - Functionality: **Join spaces and group conversations**
   - Connection settings: **Cloud Pub/Sub**
   - Pub/Sub topic: `projects/<your-project-id>/topics/agent-chat-messages`
   - Logs: **Log errors to Logging**
3. Click **Save**

#### 1.7 Allow the Chat app to operate in spaces

A Chat app can work in 1:1 DMs while Workspace policy still blocks every API
action in a multi-user space. There are two control planes to check:

1. In **Google Admin Console** → **Apps** → **Google Workspace** → **Google
   Chat** → **Chat apps**, select the **top-level organizational unit** and set
   **Allow users to install Chat apps** to **On**. This enables the Chat-app
   capability; access to a specific Marketplace app is still controlled
   separately by the app allowlist in step 2.
2. If the district uses a Google Workspace Marketplace allowlist, go to
   **Apps** → **Google Workspace Marketplace apps** → **Apps list** and add the
   production app by its exact name, **PSD AI Agent**. Apply explicit allow
   entries to the intended **`/Staff`** organizational unit and
   **`/Miscellaneous/Agent Account`**, where OneSync places the `agnt_...`
   identities. Do not allow the app for Students or broaden it to the top-level
   organization without an explicit district policy decision. Google documents
   that an app allowed on a child OU but not its parent can be rejected in
   shared spaces. The router records a room-post 403 and retries the completed
   response against the exact originating space and thread; it never reroutes
   a shared-space answer into a private DM. The unpublished **PSD Agent Dev**
   app does not appear in the Marketplace allowlist; Google permits an
   unpublished development app for up to five named testers while Chat apps
   are enabled.
3. Configure the two apps separately in **GCP Console** → **Google Chat API** →
   **Configuration**:
   - **Dev — `<GCP_DEV_PROJECT_ID>` / PSD Agent Dev:** enable **Interactive
     features**, select **Join spaces and group conversations**, keep the
     Cloud Pub/Sub topic `projects/<GCP_DEV_PROJECT_ID>/topics/agent-chat-messages`,
     and keep **Visibility** limited to the named testers. Add every person who
     will mention the app during the live test. Domain-wide visibility is not
     required for a development app.
   - **Prod — `<GCP_PROD_PROJECT_ID>` / PSD AI Agent:** enable **Interactive
     features**, select **Join spaces and group conversations**, keep the
     configured production Pub/Sub topic, and make the app available to the
     intended domain audience. If Marketplace access is allowlist-only, step 2
     must also be complete.
4. Allow time for Workspace policy propagation. With each app's own service
   account credential and the `chat.bot` scope, call `spaces.get` for a ROOM
   that app has joined:
   - `200` means the app may post the response in the originating room thread.
   - A `403` stating that the organization's administrator restricts the Chat
     app is expected when the app is deliberately allowed only for Staff at a
     child OU and Google rejects app-authenticated shared-space operations.
     Confirm that the router records `ChatPostPermissionDenied` and retries the
     same completed response in the same room thread. It must never look up or
     post to the sender's DM.

   Then @mention the app and confirm the response appears only in the exact
   room thread where the mention originated.

These settings are console-managed. The Google Cloud CLI has no `gcloud chat`
command, and `gcloud workspace-add-ons deployments` manages add-on deployments,
not Chat API configuration or Workspace tenant policy. The Google Terraform
provider manages the surrounding APIs, service accounts, Pub/Sub topics,
subscriptions, and IAM, but has no resource for either setting above. Record
the console state in the private `psd401/psd-gcp-infra` runbook; do not add an
unsupported Terraform workaround or run `terraform apply` for this policy
change.

There are two distinct identities that can post to Chat:

- The **Chat app service account** receives mentions and posts router replies
  with the `chat.bot` scope. Workspace app policy can restrict this identity
  in spaces even while its DMs to allowed users work. The router never changes
  the destination on delivery failure: room replies stay bound to their
  originating room and thread.
- The per-user **`agnt_...` Workspace account** is a real delegated user used
  by the `psd-workspace` skill (`--scope agent`). OneSync places these accounts
  in **`/Miscellaneous/Agent Account`**, which has its own explicit
  **PSD AI Agent → Allow app** override. The account is not used for Chat reply
  delivery, and its ability to post or manage memberships does not prove that
  the Chat app identity is allowed.

### Phase 2: AWS Infrastructure Deploy

#### 2.1 Deploy CDK Stacks

```bash
cd infra

# First deploy — creates all resources except AgentCore Runtime
# (no image exists yet) and without the GCP bridge (no role yet)
bunx cdk deploy AIStudio-AgentPlatformStack-Dev \
  --context baseDomain=yourdomain.com \
  --context alertEmail=your-team@yourdomain.com
```

Note the outputs:
- `ECRRepositoryUri` — needed for Docker push
- `RouterQueueArn` — needed for GCP bridge
- `RouterQueueUrl` — needed for GCP bridge

#### 2.2 Google Chat Credentials

Nothing to store. The router, cron, triage worker, triage digest and job-runner
authenticate to the Chat API with AWS → Google workload identity federation
(`google-chat-wif.ts` in each Lambda directory). Before the first deploy,
confirm `psd401/psd-gcp-infra` trusts this environment's role names (listed
above `GOOGLE_CHAT_WIF_AUDIENCE` in `infra/lib/agent-platform-stack.ts`).

#### 2.3 Build and Push Docker Image

```bash
cd infra/agent-image

# Build ARM64 image and push to ECR
./build-and-push.sh 2026-04-16-initial

# Or with a custom environment:
ENVIRONMENT=prod ./build-and-push.sh 2026-04-16-initial
```

`build-and-push.sh` runs a build-time eval gate (#1161) and refuses to push an
image it could not prove boots and answers a real turn. On a first deploy the
web tier and router Lambda do not exist yet, so the runtime probe cannot run —
pass `ALLOW_UNVERIFIED_IMAGE=1` for this bootstrap build only, and let the gate
run normally on every build after it. See
[Agent Image Build-Time Eval Gate](./agent-image-build-gate.md) for the checks,
how the probe's signed broker context is minted, and the bypass flags.

#### 2.4 Deploy AgentCore Runtime

Re-deploy the stack with the image tag to create the AgentCore Runtime:

```bash
cd infra
bunx cdk deploy AIStudio-AgentPlatformStack-Dev \
  --context baseDomain=yourdomain.com \
  --context alertEmail=your-team@yourdomain.com \
  --context agentImageTag=2026-04-16-initial
```

The Runtime ID is stored in SSM automatically. The Router Lambda resolves it at runtime.

### Phase 3: Cross-Cloud Bridge (GCP Pub/Sub → AWS SQS)

> **CORRECTION (Apr 2026):** The earlier Workload Identity Federation
> approach in this section was a dead-end. GCP Pub/Sub push only sends a
> Google OIDC JWT — it does not perform AWS SigV4 signing, so no IAM role
> swap can authorize it to call SQS directly. The bridge is now an HTTP API
> with a JWT authorizer (issuer = `https://accounts.google.com`) and a tiny
> Lambda forwarder that writes to SQS. If you previously created
> `gcp-pubsub-bridge-dev` IAM role and the OIDC provider for
> `accounts.google.com`, you can delete them — they are unused.

#### 3.1 First Deploy (creates the HTTP API endpoint URL)

The CDK bridge needs to know the JWT audience (which GCP will sign) up front.
The simplest correct value is the API endpoint URL itself, but we don't know
that URL until the API is deployed once. Two-pass deploy:

```bash
cd infra

# Pass 1 — deploy with a placeholder audience to allocate the API URL
bunx cdk deploy AIStudio-AgentPlatformStack-Dev \
  --context baseDomain=yourdomain.com \
  --context alertEmail=your-team@yourdomain.com \
  --context agentImageTag=<current-tag> \
  --context agentImageDigest=<current-digest> \
  --context gcpPubsubAudience=https://placeholder.invalid/chat

# Read the assigned API URL from the stack output
CHAT_BRIDGE_URL=$(aws cloudformation describe-stacks \
  --stack-name AIStudio-AgentPlatformStack-Dev \
  --region us-east-1 \
  --query "Stacks[0].Outputs[?OutputKey=='ChatBridgeEndpoint'].OutputValue" \
  --output text)
echo "Bridge URL: ${CHAT_BRIDGE_URL}"
```

#### 3.2 Second Deploy (pin audience to the real URL)

```bash
bunx cdk deploy AIStudio-AgentPlatformStack-Dev \
  --context baseDomain=yourdomain.com \
  --context alertEmail=your-team@yourdomain.com \
  --context agentImageTag=<current-tag> \
  --context agentImageDigest=<current-digest> \
  --context gcpPubsubAudience=${CHAT_BRIDGE_URL}
```

#### 3.3 Create GCP Pub/Sub Subscription

1. In GCP Console, go to **Pub/Sub** → **Subscriptions** → **Create Subscription**
2. Subscription ID: `agent-chat-to-sqs`
3. Select topic: `agent-chat-messages`
4. Delivery type: **Push**
5. Endpoint URL: the `ChatBridgeEndpoint` value from CDK output (`https://…/chat`)
6. Enable authentication: check **Enable authentication**
7. Service account: `psd-agent-chat@<project-id>.iam.gserviceaccount.com`
8. **Audience**: leave blank (defaults to the endpoint URL, which matches the
   `gcpPubsubAudience` we configured). If you set a custom audience, redeploy
   the stack with that value as `gcpPubsubAudience`.
9. Click **Create**

### Phase 4: Testing

#### 4.1 Lambda Unit Test (No GCP Required)

Test the Lambda in isolation with a synthetic event:

```bash
cd infra/agent-image
./test-lambda.sh                     # Normal message
./test-lambda.sh --guardrail-test    # Should be blocked
./test-lambda.sh --too-long          # Should be rejected (>10K chars)
```

#### 4.2 Verify Telemetry in Aurora

```bash
# Connect to the database (via bastion or local tunnel)
psql $DATABASE_URL -c "SELECT * FROM agent_messages ORDER BY created_at DESC LIMIT 5;"
psql $DATABASE_URL -c "SELECT * FROM agent_sessions ORDER BY created_at DESC LIMIT 5;"
```

#### 4.3 End-to-End Test (Requires GCP Setup Complete)

1. Open Google Chat
2. Search for "PSD Agent" (or your bot name) in the chat app list
3. Send a DM: "Hello, what can you help me with?"
4. Verify:
   - Response appears in Chat within ~10 seconds
   - CloudWatch logs show the full pipeline execution
   - `agent_messages` table has a new row
   - `agent_sessions` table has a new/updated row
5. In a multi-user test space, @mention the agent in an existing thread and
   verify:
   - The reply appears in the mention's exact thread, not as a new top-level
     message or a private DM.
   - A room-post failure queues the completed response for idempotent retry
     against that same room and thread without rerunning the agent turn.
   - A shared-space request does not volunteer private memory content.
   - Before reading or summarizing the caller's Gmail, Calendar, or Drive, the
     agent asks for confirmation that the result may be shared publicly.

#### 4.4 Guardrail Test

1. Send a message that should be blocked by K-12 content filters
2. Verify the safety message appears instead of an agent response
3. Check `agent_messages` for `guardrail_blocked = true`

## Configuration Reference

### CDK Context Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `baseDomain` | Yes | Base domain for the deployment |
| `alertEmail` | No | Email for CloudWatch alarm notifications |
| `agentImageTag` | No | Docker image tag in ECR. Omit on first deploy. |
| `agentImageDigest` | No | ECR image digest (`sha256:…`). Pin alongside `agentImageTag` so AgentCore receives an immutable identity (tag-only deploys have caused stale containers). |
| `gcpPubsubAudience` | No | The HTTPS URL the GCP Pub/Sub push subscription is configured to call (defaults to the API endpoint URL itself). Required to wire up the JWT authorizer; omit on first deploy to allocate the API URL. |

### Environment Variables (Lambda)

| Variable | Source | Description |
|----------|--------|-------------|
| `ENVIRONMENT` | CDK | dev/staging/prod |
| `USERS_TABLE` | CDK | DynamoDB table name |
| `GUARDRAIL_ID` | CDK | Bedrock Guardrail ID |
| `GUARDRAIL_VERSION` | CDK | Guardrail version (DRAFT for dev) |
| `DATABASE_HOST` | CDK | Aurora cluster endpoint |
| `DATABASE_SECRET_ARN` | CDK | Secrets Manager ARN for DB credentials |
| `DATABASE_NAME` | CDK | Database name (default: aistudio) |
| `GOOGLE_CHAT_WIF_AUDIENCE` | CDK | Google STS audience of the `chat-app` WIF provider |
| `GOOGLE_CHAT_SERVICE_ACCOUNT_EMAIL` | CDK | Chat app service account the WIF token impersonates |
| `GUARDRAIL_FAIL_OPEN` | CDK | 'true' to allow messages when guardrails fail (default: 'false') |
| `ALLOWED_DOMAINS` | CDK | Comma-separated email domains (default: psd401.net) |
| `MAX_MESSAGE_LENGTH` | CDK | Max input chars (default: 10000) |

### Updating the Agent

To update the agent (new model config, system prompt changes, etc.):

#### Dev workspace-generation cutover

Releases that change `lib/agent-workspace/storage-broker.ts`, migration 171, or
the agent image's `workspace_sync.py` require a paused, same-commit cutover.
Do **not** deploy the image or storage broker into a live mixed-version fleet.
AgentCore keeps existing sessions on the image version with which their
microVM was created, so rotating `AGENT_BUILD_TAG` prevents new calls from
reusing an old microVM but does not terminate that old writer.

This pause is also required when retiring a checkpoint path. The current
broker excludes the exact generated `exec-approvals.json` source (and an
interrupted Doctor claim) from listings and normalizes the one older v2
manifest that recorded it. The owner object itself is deliberately retained.
An old frontend task must never run checkpoint recovery after that
normalization, because its older policy would treat the retained object as an
uncommitted extra. Wait for ECS steady state before recreating AgentCore.

The hard cutover below deliberately removes and recreates only the
CloudFormation-managed AgentCore Runtime. The workspace bucket and every
object version remain in place. It also preserves the enabled/disabled state
of each user schedule and lets Chat messages wait in SQS while the Router
mapping is disabled.

Build, canary-test, and push the exact-commit image before the maintenance
window. The build gate signs its probe with an empty workspace prefix and
omits `workspace_prefix` from the canary payload; the wrapper's hydrate and
flush paths therefore remain disabled. The probe runs in a short-lived local
container and cannot read or mutate a persistent user workspace. Pushing the
immutable ECR artifact does not update AgentCore.

```bash
set -euo pipefail

git diff --quiet
git diff --cached --quiet
test -z "$(git status --porcelain --untracked-files=all)"

export AWS_REGION=us-east-1
export EXPECTED_AWS_ACCOUNT=<AWS_ACCOUNT_ID>
export ENVIRONMENT=dev
export AGENT_IMAGE_TAG="workspace-generation-$(date -u +%Y%m%dT%H%M%SZ)"
test "$(aws sts get-caller-identity \
  --query Account \
  --output text)" = "$EXPECTED_AWS_ACCOUNT"
cd infra/agent-image
./build-and-push.sh "$AGENT_IMAGE_TAG"
export AGENT_IMAGE_DIGEST="$(aws ecr describe-images \
  --region "$AWS_REGION" \
  --repository-name psd-agent-base-dev \
  --image-ids imageTag="$AGENT_IMAGE_TAG" \
  --query 'imageDetails[0].imageDigest' \
  --output text)"
test -n "$AGENT_IMAGE_DIGEST"
test "$AGENT_IMAGE_DIGEST" != "None"
cd ../..
printf 'AGENT_IMAGE_TAG=%s\nAGENT_IMAGE_DIGEST=%s\n' \
  "$AGENT_IMAGE_TAG" "$AGENT_IMAGE_DIGEST"
```

Record the printed values. Run maintenance steps 1-6 from one shell on that
same clean commit, exporting the recorded tag and digest first if it is a new
shell. `jq`, Bun, Docker, and authenticated AWS/CDK CLIs are required. Do not
run the AgentCore deployment command printed by `build-and-push.sh` until
step 5.

`scripts/agent-workspace/agent-pause.sh pause dev <state-folder>` does steps 1
and 2 up to the workspace audit, and `resume` does step 6. Both take `prod` too.
The commands they run are below.

For production, use `CUTOVER_ENV=prod`, the `-Prod` stack names,
`psd-agent-prod`, `psd-agent-jobs-prod`, `psd-agent-base-prod`, `aistudio-prod`
and `/aistudio/prod/`. Production's `BASE_DOMAIN` is the one in its usual deploy
command, which also carries context values that must stay the same.

##### 1. Pause every persistent-workspace invocation source

```bash
set -euo pipefail

export AWS_REGION=us-east-1
export EXPECTED_AWS_ACCOUNT=<AWS_ACCOUNT_ID>
export CUTOVER_ENV=dev
export BASE_DOMAIN=aistudio.psd401.ai
export AGENT_STACK=AIStudio-AgentPlatformStack-Dev
export DATABASE_STACK=AIStudio-DatabaseStack-Dev
export FRONTEND_STACK=AIStudio-FrontendStack-ECS-Dev
export SCHEDULE_GROUP=psd-agent-dev
export JOB_CLUSTER=psd-agent-jobs-dev
export ROUTER_FUNCTION=psd-agent-router-dev
export CRON_FUNCTION=psd-agent-cron-dev
export CUTOVER_DIR
CUTOVER_DIR="$(mktemp -d /tmp/psd-agent-dev-cutover.XXXXXX)"

: "${AGENT_IMAGE_TAG:?export the prebuilt candidate tag}"
: "${AGENT_IMAGE_DIGEST:?export the prebuilt candidate digest}"

git diff --quiet
git diff --cached --quiet
test -z "$(git status --porcelain --untracked-files=all)"
test "$(aws sts get-caller-identity \
  --query Account \
  --output text)" = "$EXPECTED_AWS_ACCOUNT"
test "$(aws ecr describe-images \
  --region "$AWS_REGION" \
  --repository-name psd-agent-base-dev \
  --image-ids imageTag="$AGENT_IMAGE_TAG" \
  --query 'imageDetails[0].imageDigest' \
  --output text)" = "$AGENT_IMAGE_DIGEST"

OLD_RUNTIME_ID="$(aws cloudformation describe-stacks \
  --stack-name "$AGENT_STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='AgentCoreRuntimeId'].OutputValue | [0]" \
  --output text)"
test -n "$OLD_RUNTIME_ID"
test "$OLD_RUNTIME_ID" != "None"
printf '%s\n' "$OLD_RUNTIME_ID" > "$CUTOVER_DIR/old-runtime-id"

ROUTER_ESM_UUID="$(aws lambda list-event-source-mappings \
  --function-name "$ROUTER_FUNCTION" \
  --query 'EventSourceMappings[0].UUID' \
  --output text)"
ROUTER_ESM_COUNT="$(aws lambda list-event-source-mappings \
  --function-name "$ROUTER_FUNCTION" \
  --query 'length(EventSourceMappings)' \
  --output text)"
test "$ROUTER_ESM_COUNT" = "1"
test -n "$ROUTER_ESM_UUID"
test "$ROUTER_ESM_UUID" != "None"

CRON_ESM_UUID="$(aws lambda list-event-source-mappings \
  --function-name "$CRON_FUNCTION" \
  --query 'EventSourceMappings[0].UUID' \
  --output text)"
CRON_ESM_COUNT="$(aws lambda list-event-source-mappings \
  --function-name "$CRON_FUNCTION" \
  --query 'length(EventSourceMappings)' \
  --output text)"
test "$CRON_ESM_COUNT" = "1"
test -n "$CRON_ESM_UUID"
test "$CRON_ESM_UUID" != "None"

ROUTER_ESM_WAS_ENABLED="$(aws lambda get-event-source-mapping \
  --uuid "$ROUTER_ESM_UUID" --query State --output text)"
CRON_ESM_WAS_ENABLED="$(aws lambda get-event-source-mapping \
  --uuid "$CRON_ESM_UUID" --query State --output text)"
printf '%s\n' "$ROUTER_ESM_WAS_ENABLED" > "$CUTOVER_DIR/router-esm-state"
printf '%s\n' "$CRON_ESM_WAS_ENABLED" > "$CUTOVER_DIR/cron-esm-state"

if [ "$ROUTER_ESM_WAS_ENABLED" = "Enabled" ]; then
  aws lambda update-event-source-mapping \
    --uuid "$ROUTER_ESM_UUID" --no-enabled >/dev/null
fi
if [ "$CRON_ESM_WAS_ENABLED" = "Enabled" ]; then
  aws lambda update-event-source-mapping \
    --uuid "$CRON_ESM_UUID" --no-enabled >/dev/null
fi

while [ "$(aws lambda get-event-source-mapping \
  --uuid "$ROUTER_ESM_UUID" --query State --output text)" != "Disabled" ]; do
  sleep 5
done
while [ "$(aws lambda get-event-source-mapping \
  --uuid "$CRON_ESM_UUID" --query State --output text)" != "Disabled" ]; do
  sleep 5
done
```

The Router has exactly one SQS mapping
(`psd-agent-router-dev`), and Cron has exactly one reconciliation mapping
(`psd-agent-cron-reconciliation-dev`). The count assertions intentionally
abort if that topology changes instead of pausing an arbitrary mapping.

Save and disable only schedules that were enabled when the cutover began:

```bash
: > "$CUTOVER_DIR/enabled-schedules"

list_enabled_agent_schedules() {
  aws scheduler list-schedules \
    --group-name "$SCHEDULE_GROUP" \
    --state ENABLED \
    --query 'Schedules[].Name' \
    --output text |
    tr '\t' '\n' |
    sed '/^$/d'
}

set_agent_schedule_state() {
  schedule_name="$1"
  schedule_state="$2"
  aws scheduler get-schedule \
    --group-name "$SCHEDULE_GROUP" \
    --name "$schedule_name" \
    --output json > "$CUTOVER_DIR/schedule-current.json"
  jq --arg state "$schedule_state" \
    'del(.Arn, .CreationDate, .LastModificationDate) | .State = $state' \
    "$CUTOVER_DIR/schedule-current.json" \
    > "$CUTOVER_DIR/schedule-update.json"
  aws scheduler update-schedule \
    --cli-input-json "file://$CUTOVER_DIR/schedule-update.json" >/dev/null
  test "$(aws scheduler get-schedule \
    --group-name "$SCHEDULE_GROUP" \
    --name "$schedule_name" \
    --query State \
    --output text)" = "$schedule_state"
}

disable_enabled_agent_schedules() {
  list_enabled_agent_schedules > "$CUTOVER_DIR/enabled-now"
  while IFS= read -r schedule_name; do
    [ -n "$schedule_name" ] || continue
    if ! grep -Fqx "$schedule_name" "$CUTOVER_DIR/enabled-schedules"; then
      printf '%s\n' "$schedule_name" >> "$CUTOVER_DIR/enabled-schedules"
    fi
    set_agent_schedule_state "$schedule_name" DISABLED
  done < "$CUTOVER_DIR/enabled-now"
  sort -u "$CUTOVER_DIR/enabled-schedules" \
    -o "$CUTOVER_DIR/enabled-schedules"
}

disable_enabled_agent_schedules
test -z "$(list_enabled_agent_schedules)"
```

##### 2. Drain in-flight old-image work

Disabling an event source prevents new Lambda invocations but does not cancel
one already running. Router and Cron each have a 15-minute timeout. Wait a
full 16 minutes, then wait for every on-demand two-hour job-runner task to
finish naturally. Do not use `ecs stop-task`: killing a task can interrupt its
normal turn-final workspace checkpoint.

```bash
sleep 960

while [ "$(aws ecs list-tasks \
  --cluster "$JOB_CLUSTER" \
  --desired-status RUNNING \
  --query 'length(taskArns)' \
  --output text)" != "0" ]; do
  sleep 30
done

# A turn that was already active could have created a schedule while the first
# snapshot was being disabled. Capture that state, disable it, and give any
# resulting Cron invocation one final full drain window.
disable_enabled_agent_schedules
sleep 960

while [ "$(aws ecs list-tasks \
  --cluster "$JOB_CLUSTER" \
  --desired-status RUNNING \
  --query 'length(taskArns)' \
  --output text)" != "0" ]; do
  sleep 30
done

disable_enabled_agent_schedules
test -z "$(list_enabled_agent_schedules)"
```

If the final assertion finds another enabled schedule, repeat the second
16-minute drain window before continuing. At this point there are no new
Router, scheduled, reconciliation, or promoted-job writers.

Re-run the exact workspace compatibility gate after the last writer drains.
This is a hard precondition for the v2 checkpoint namespace: any v1 control
object means an older checkpoint may still be the last committed boundary, so
the cutover must stop rather than blessing a possibly partial current state.

```bash
WORKSPACE_BUCKET="$(aws ssm get-parameter \
  --name "/aistudio/${CUTOVER_ENV}/agent-workspace-bucket-name" \
  --query 'Parameter.Value' \
  --output text \
  --region "$AWS_REGION")"
test -n "$WORKSPACE_BUCKET"
test "$WORKSPACE_BUCKET" != "None"
bun run scripts/agent-workspace/audit-live-workspace-paths.ts \
  --bucket "$WORKSPACE_BUCKET" \
  --environment "$CUTOVER_ENV" \
  --region "$AWS_REGION"
```

The audit is read-only. It scans the whole bucket, including orphaned prefixes,
and bounded-reads only the retired exec-approval source objects. It must report
zero interrupted claims and empty `retiredExecApprovalFailures`,
`legacyV1CheckpointObjectHashes`, `unknownCheckpointObjectHashes`, path,
conflict, and TypeScript/Python parity failure arrays before continuing. A
retired source is safe only when it is the exact generated socket-only shape;
any defaults, agent policy, allowlist, malformed body, or changed ETag stops the
cutover without exposing the socket token.

##### 3. Remove the old runtime before changing the broker

There is no list-all-runtime-sessions API that can prove every sticky microVM
from every prior image version is gone. Deploying the AgentPlatform template
once **without** image context removes the Runtime through CloudFormation,
which terminates all of those sessions while leaving the S3 workspace bucket
untouched. `--exclusively` is load-bearing: without it, CDK may include stack
dependencies and destroy the required deployment order.

```bash
cd infra
REMOVE_RUNTIME_ASSEMBLY="$CUTOVER_DIR/cdk-remove-runtime"
bunx cdk synth "$AGENT_STACK" \
  --exclusively \
  --quiet \
  --output "$REMOVE_RUNTIME_ASSEMBLY" \
  --context baseDomain="$BASE_DOMAIN"
test "$(jq \
  '[.Resources[] | select(.Type == "AWS::BedrockAgentCore::Runtime")] | length' \
  "$REMOVE_RUNTIME_ASSEMBLY/$AGENT_STACK.template.json")" = "0"
bunx cdk deploy "$AGENT_STACK" \
  --exclusively \
  --context baseDomain="$BASE_DOMAIN"

OLD_RUNTIME_ID="$(cat "$CUTOVER_DIR/old-runtime-id")"
test "$(aws bedrock-agentcore-control list-agent-runtimes \
  --query "length(agentRuntimes[?agentRuntimeId=='$OLD_RUNTIME_ID'])" \
  --output text)" = "0"
test "$(aws cloudformation describe-stacks \
  --stack-name "$AGENT_STACK" \
  --query "length(Stacks[0].Outputs[?OutputKey=='AgentCoreRuntimeId'])" \
  --output text)" = "0"
```

Do not proceed if either assertion fails. A failed deletion means an old image
may still write during its shutdown path.

Runtime deletion invokes the old wrapper's shutdown finalizer, so close that
last-write window by running the same read-only bucket audit one final time
after the old Runtime is confirmed absent and before deploying the broker:

```bash
bun run scripts/agent-workspace/audit-live-workspace-paths.ts \
  --bucket "$WORKSPACE_BUCKET" \
  --environment "$CUTOVER_ENV" \
  --region "$AWS_REGION"
```

Do not continue unless the final audit again reports zero interrupted claims
and no retired exec-approval, checkpoint-control, path, conflict, or parity
failures. Keep ingress and schedules paused through this check and the broker
and Runtime deployments below.

##### 4. Apply migration 171, then deploy the storage broker

Migration `171-workspace-upload-zero-byte-files.sql` changes the upload
reservation constraint from `expected_bytes > 0` to `expected_bytes >= 0`.
It must be applied from the same commit before the new broker can reserve an
empty regular file.

```bash
bunx cdk synth "$DATABASE_STACK" \
  --exclusively \
  --context baseDomain="$BASE_DOMAIN"
bunx cdk deploy "$DATABASE_STACK" \
  --exclusively \
  --context baseDomain="$BASE_DOMAIN"

DB_CLUSTER_ARN="$(aws ssm get-parameter \
  --name /aistudio/dev/db-cluster-arn \
  --query Parameter.Value \
  --output text)"
DB_SECRET_ARN="$(aws ssm get-parameter \
  --name /aistudio/dev/db-secret-arn \
  --query Parameter.Value \
  --output text)"
test "$(aws rds-data execute-statement \
  --resource-arn "$DB_CLUSTER_ARN" \
  --secret-arn "$DB_SECRET_ARN" \
  --database aistudio \
  --sql "SELECT status FROM migration_log WHERE description = '171-workspace-upload-zero-byte-files.sql' ORDER BY step_number DESC LIMIT 1" \
  --query 'records[0][0].stringValue' \
  --output text)" = "completed"

bunx cdk synth "$FRONTEND_STACK" \
  --exclusively \
  --context baseDomain="$BASE_DOMAIN"
bunx cdk deploy "$FRONTEND_STACK" \
  --exclusively \
  --context baseDomain="$BASE_DOMAIN"
aws ecs wait services-stable \
  --cluster aistudio-dev \
  --services aistudio-dev
```

The exact-commit image is already present in ECR. Do not deploy or invoke it
until the migration assertion and ECS steady-state wait both succeed.

##### 5. Verify the prebuilt image, then recreate AgentCore

```bash
cd agent-image
DISCOVERED_IMAGE_DIGEST="$(aws ecr describe-images \
  --repository-name psd-agent-base-dev \
  --image-ids imageTag="$AGENT_IMAGE_TAG" \
  --query 'imageDetails[0].imageDigest' \
  --output text)"
test -n "$DISCOVERED_IMAGE_DIGEST"
test "$DISCOVERED_IMAGE_DIGEST" != "None"
if [ -n "${AGENT_IMAGE_DIGEST:-}" ]; then
  test "$AGENT_IMAGE_DIGEST" = "$DISCOVERED_IMAGE_DIGEST"
else
  export AGENT_IMAGE_DIGEST="$DISCOVERED_IMAGE_DIGEST"
fi

SOURCE_COMMIT="$(git -C ../.. rev-parse HEAD)"
ECR_URI="$(aws cloudformation describe-stacks \
  --stack-name "$AGENT_STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='ECRRepositoryUri'].OutputValue" \
  --output text)"
if ! docker image inspect "$ECR_URI:$AGENT_IMAGE_TAG" >/dev/null 2>&1; then
  ECR_REGISTRY="${ECR_URI%%/*}"
  aws ecr get-login-password |
    docker login --username AWS --password-stdin "$ECR_REGISTRY"
  docker pull "$ECR_URI:$AGENT_IMAGE_TAG"
fi
test "$(docker image inspect "$ECR_URI:$AGENT_IMAGE_TAG" \
  --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}')" \
  = "$SOURCE_COMMIT"

cd ..
NEW_RUNTIME_ASSEMBLY="$CUTOVER_DIR/cdk-new-runtime"
bunx cdk synth "$AGENT_STACK" \
  --exclusively \
  --quiet \
  --output "$NEW_RUNTIME_ASSEMBLY" \
  --context baseDomain="$BASE_DOMAIN" \
  --context agentImageTag="$AGENT_IMAGE_TAG" \
  --context agentImageDigest="$AGENT_IMAGE_DIGEST"
test "$(jq \
  '[.Resources[] | select(.Type == "AWS::BedrockAgentCore::Runtime")] | length' \
  "$NEW_RUNTIME_ASSEMBLY/$AGENT_STACK.template.json")" = "1"
grep -Fq "$AGENT_IMAGE_DIGEST" \
  "$NEW_RUNTIME_ASSEMBLY/$AGENT_STACK.template.json"
bunx cdk deploy "$AGENT_STACK" \
  --exclusively \
  --context baseDomain="$BASE_DOMAIN" \
  --context agentImageTag="$AGENT_IMAGE_TAG" \
  --context agentImageDigest="$AGENT_IMAGE_DIGEST"

NEW_RUNTIME_ID="$(aws cloudformation describe-stacks \
  --stack-name "$AGENT_STACK" \
  --query "Stacks[0].Outputs[?OutputKey=='AgentCoreRuntimeId'].OutputValue | [0]" \
  --output text)"
test -n "$NEW_RUNTIME_ID"
test "$NEW_RUNTIME_ID" != "None"
test "$NEW_RUNTIME_ID" != "$OLD_RUNTIME_ID"
test "$(aws bedrock-agentcore-control get-agent-runtime \
  --agent-runtime-id "$NEW_RUNTIME_ID" \
  --query status \
  --output text)" = "READY"
```

The digest assertion prevents a mutable-tag deployment. Keep all sources
paused if the Runtime is not `READY`.

##### 6. Resume exactly the sources that were enabled

Rediscover event-source UUIDs after the AgentPlatform deployment instead of
assuming CloudFormation retained the old physical mappings:

```bash
ROUTER_ESM_UUID="$(aws lambda list-event-source-mappings \
  --function-name "$ROUTER_FUNCTION" \
  --query 'EventSourceMappings[0].UUID' \
  --output text)"
CRON_ESM_UUID="$(aws lambda list-event-source-mappings \
  --function-name "$CRON_FUNCTION" \
  --query 'EventSourceMappings[0].UUID' \
  --output text)"
test "$(aws lambda list-event-source-mappings \
  --function-name "$ROUTER_FUNCTION" \
  --query 'length(EventSourceMappings)' \
  --output text)" = "1"
test "$(aws lambda list-event-source-mappings \
  --function-name "$CRON_FUNCTION" \
  --query 'length(EventSourceMappings)' \
  --output text)" = "1"

if [ "$(cat "$CUTOVER_DIR/cron-esm-state")" = "Enabled" ]; then
  aws lambda update-event-source-mapping \
    --uuid "$CRON_ESM_UUID" --enabled >/dev/null
  while [ "$(aws lambda get-event-source-mapping \
    --uuid "$CRON_ESM_UUID" --query State --output text)" != "Enabled" ]; do
    sleep 5
  done
fi

while IFS= read -r schedule_name; do
  [ -n "$schedule_name" ] || continue
  set_agent_schedule_state "$schedule_name" ENABLED
done < "$CUTOVER_DIR/enabled-schedules"

if [ "$(cat "$CUTOVER_DIR/router-esm-state")" = "Enabled" ]; then
  aws lambda update-event-source-mapping \
    --uuid "$ROUTER_ESM_UUID" --enabled >/dev/null
  while [ "$(aws lambda get-event-source-mapping \
    --uuid "$ROUTER_ESM_UUID" --query State --output text)" != "Enabled" ]; do
    sleep 5
  done
fi
```

Resume Cron and user schedules before the Router so queued Chat work cannot
overtake a scheduled workspace writer. After the mappings report `Enabled`,
send one DM and one threaded-space message, then verify both exact-destination
replies and a successful `workspace_finalization_confirmed` marker before
ending the maintenance window. If any step fails, leave the sources paused;
SQS retains Router messages for four days and reconciliation messages for two.

#### Image-only update

For an image-only update that does not change the storage broker, its database
contract, or `workspace_sync.py`:

```bash
cd infra/agent-image
# Edit Dockerfile, openclaw.json, psd-system-prompt.md as needed
# The eval gate boot-verifies the image before pushing — see
# docs/operations/agent-image-build-gate.md
./build-and-push.sh 2026-04-17-update-models

# Read the immutable digest printed by the script, then redeploy.
cd ../
bunx cdk deploy AIStudio-AgentPlatformStack-Dev \
  --exclusively \
  --context agentImageTag=2026-04-17-update-models \
  --context agentImageDigest=sha256:<digest-from-build-script> \
  --context baseDomain=yourdomain.com
```

### Agent web search

`web_search` uses Amazon Bedrock AgentCore Web Search, so staff searches stay in
the district's AWS account. Our own OpenClaw plugin sends each search to the
root relay, which makes the AWS call with the agent's execution role.

- Provider: `agentcore`, from the `psd-web-search` plugin in
  `infra/agent-image/skills/_openclaw-plugins/`
- AWS call: `InvokeWebSearch` on `web-search.v1`, made by
  `/aws-skill/web-search` in `mantle_proxy.py`
- Permission: `bedrock-agentcore:InvokeWebSearch` on the agent execution role.
  Deploy the agent platform stack before an image that has the plugin, or every
  search fails with `Web search is unavailable`
- Cost: 5,000 searches a month are free across the AWS organization, then $7 per
  1,000
- Terms: anything shown to staff from a search has to keep its source link
- Live regression: `web-search-available` in
  `infra/agent-image/eval/suites/l2-live.yaml`

No other web-search plugin belongs in the image. If the selected provider isn't
loaded, OpenClaw tries any other one it finds, and that would send searches to
another company. `check_config_consistency.py` fails the build if one is added.

Run the static contract before building:

```bash
python3 infra/agent-image/check_config_consistency.py
python3 -m unittest infra/agent-image/test_check_config_consistency.py
```

The Docker build then performs fatal plugin-aware `openclaw config validate`.
After deployment, run the L2 live suite or the `web-search-available` task
against the immutable image digest to confirm live results and citations.

### Agent image supply-chain pins (SEC-009)

Every third-party artifact baked into the agent base image is pinned and
verified before use — the container holds IAM reach to `psd-agent-creds/${env}/*`
and `psd-agent/${env}/*`, so build-time substitution is a real compromise
vector. `build-and-push.sh` fails fast if any `BLOCKER(prod)` marker remains in
the Dockerfile (the enforcement gate that keeps these from regressing).

| Artifact | Pin | Verification |
|----------|-----|--------------|
| OpenClaw base | `ghcr.io/openclaw/openclaw@sha256:6a31d4…` (2026.7.1) | Immutable digest in `FROM` |
| amazon-bedrock provider plugin | `2026.7.1` | `npm pack` pin; must stay ≥ the minimum in `check_config_consistency.py` or prompt caching silently turns off |
| bun | `1.2.12` | `bun-linux-aarch64.zip` SHA256 vs `BUN_SHA256` ARG |
| uv | `0.7.9` | `uv-aarch64-unknown-linux-gnu.tar.gz` SHA256 vs `UV_SHA256` ARG |
| GitHub CLI (`gh`) | `2.92.0` | `.tar.gz` SHA256 vs `GH_SHA256` ARG |
| `bedrock-agentcore` (+ closure) | `1.15.1` | `pip install --require-hashes -r requirements-agentcore.txt` |

bun and uv install from their official GitHub release artifacts (no
`curl … | bash`). `bedrock-agentcore` is the official AWS SDK
(`github.com/aws/bedrock-agentcore-sdk-python`); its full transitive closure is
hash-pinned in `requirements-agentcore.txt`, so `--require-hashes` aborts the
build on any mismatch — the image build itself is the supply-chain test.

**Bumping a pinned artifact:**

```bash
# bun — refresh the bun-linux-aarch64.zip line from SHASUMS256.txt:
curl -fsSL "https://github.com/oven-sh/bun/releases/download/bun-v<VER>/SHASUMS256.txt" | grep bun-linux-aarch64.zip

# uv — refresh from the .sha256 sidecar:
curl -fsSL "https://github.com/astral-sh/uv/releases/download/<VER>/uv-aarch64-unknown-linux-gnu.tar.gz.sha256"

# bedrock-agentcore (+ transitive deps) — regenerate the hashed closure:
cd infra/agent-image
# edit requirements-agentcore.in (top-level pins), then:
uv pip compile --universal --generate-hashes --python-version 3.11 \
  --no-annotate --no-header requirements-agentcore.in -o requirements-agentcore.txt
```

Paste each refreshed hash into the matching `ARG` in the Dockerfile (or commit
the regenerated `requirements-agentcore.txt`). Never hand-edit a hash.

**Bumping the OpenClaw base image (the `FROM` digest):**

This is gated on a regression check, not just a digest swap — see the Dockerfile
header for the full history. The runtime has twice been broken by a new OpenClaw
release (Morning Brief "chat deadline expired"; nested
`/home/node/.openclaw/.openclaw/` ENOENT). Resolve the digest and verify the
workspace double-nesting fix is present — no Docker required, just `curl`/`jq`/`gh`:

```bash
REPO=openclaw/openclaw; TAG=2026.12.17  # exact reviewed release
TOKEN=$(curl -s "https://ghcr.io/token?scope=repository:$REPO:pull&service=ghcr.io" | jq -r .token)

# Multi-arch index digest (this is what goes in FROM):
curl -sI -H "Authorization: Bearer $TOKEN" \
  -H "Accept: application/vnd.oci.image.index.v1+json" \
  "https://ghcr.io/v2/$REPO/manifests/$TAG" | grep -i docker-content-digest

# arm64 sub-digest (record in the header for traceability):
curl -s -H "Authorization: Bearer $TOKEN" \
  -H "Accept: application/vnd.oci.image.index.v1+json" \
  "https://ghcr.io/v2/$REPO/manifests/$TAG" \
  | jq -r '.manifests[] | select(.platform.architecture=="arm64") | .digest'

# MANDATORY gate: confirm the workspace double-nesting fix (PR #93520, merge
# commit 52280351bb53) is an ancestor of the target tag. ahead_by==0 ⇒ present.
gh api "repos/$REPO/compare/v$TAG...52280351bb53" --jq '{ahead_by, fix_present: (.ahead_by==0)}'

# MANDATORY since #1469: confirm the safe settled-post-tool finalization
# (upstream PR #110565) is present. The Docker build also checks its compiled
# diagnostic and tools-disabled continuation prompt.
gh api "repos/$REPO/compare/v$TAG...8636bb6981844e4674ee2cdbc0d8d32aa2a8b816" \
  --jq '{ahead_by, settled_tool_recovery_present: (.ahead_by==0)}'
```

Then update the `FROM` digest and the header block in `infra/agent-image/Dockerfile`,
and **always** finish with the Morning Brief smoke test (below) — a trivial
"respond OK" prompt masks session-completion regressions.

Also refresh `openclaw_runtime_patch.mjs` (it fails the build on any other host
version) and the harness pins in `eval/candidates/manifests/`.

`build-and-push.sh` squashes the finished image to one layer with
`flatten_image.py`. AgentCore can't mount an image with 54 or more layers, and
the 2026.12.17 base has 47 before ours. Don't push an image built with plain
`docker build`.

### Upgrading to OpenClaw 2026.12

2026.12 upgrades a user's session databases (agent schema 16 to 48) the first
time it opens them, and the end-of-turn push saves the upgraded files to S3.
OpenClaw 2026.7.2-beta.5 can't open an upgraded database. Two things follow:

- **Don't run both images at once.** A warm microVM still on the old image would
  fail for any user whose workspace the new image has already saved. Use the
  paused cutover in "Dev workspace-generation cutover" above.
- **Redeploying the old image is not a rollback.** Every workspace used since the
  upgrade must also go back to its checkpoint from before it. See "Rolling back
  an OpenClaw upgrade" below.

The upgrade rewrites every saved message in one transaction, at about 5 ms a
message, and starts over if it is stopped. The adapter waits up to 10 minutes for
that first start (`UPGRADE_START_SECONDS`) instead of the usual 2.

OpenClaw upgrades the databases itself as it starts, but then refuses all of a
user's chats if one still holds a field that only the older release wrote (`Legacy
session entry state requires migration`). So when a restored database is on an
older schema, the wrapper converts those fields first (`legacy_chats.py`).
OpenClaw's own repair, `openclaw doctor --fix`, can't do it: it stops at a database
that has the memory search tables (`memory_index_chunks_vec*`).

The upgrade leaves a full copy of each database next to it
(`*.sqlite.pre-startup-migration-*.bak` and
`openclaw-media-persistence-recovery-*/`). `workspace-policy.json` keeps both out
of S3, so a user's workspace doesn't double in size.

`build-and-push.sh` tests this upgrade: `upgrade_probe/` holds databases with the
previous release's schema, and the build fails if the new image can't start on
them. When you move to another OpenClaw release, replace the two `.sql` files with
schemas from the release you're leaving.

The probe then gives the upgraded files new inodes, as a restore does, and starts
the gateway again. OpenClaw 2026.12 imports `identity/device.json` and
`identity/device-auth.json` into `client/credentials.sqlite`, which records the
inode of `state/openclaw.sqlite`. If the old files come back with a restored
database, the gateway exits with status 78 and the user sees "couldn't start its
runtime". `workspace_sync.py` therefore stops restoring the two files once the
workspace has a saved `client/credentials.sqlite`. The originals stay in S3.

### Rolling back an OpenClaw upgrade

`scripts/agent-workspace/roll-back-workspaces.ts` puts each workspace's
checkpoint manifest back to its last version before a time you give. On the
owner's next message, the storage broker sees that the files differ from the
manifest and restores them from the versions it names. Every version stays in S3.
It works for 30 days after the release.

People lose the chats, memories and files their agent saved after that time.
Files they sent in Chat stay, because checkpoints don't cover them.

1. Before the release, once everything is paused, write down the time in UTC. A
   time while people are working would split somebody's turn.
2. To go back, pause again with `agent-pause.sh`, and remove the runtime (step 3
   of the cutover above). A running container would save the new format again.
3. Run the script with that time and without `--apply`. Somebody who had no
   checkpoint at that time gets one made from their file versions. `blocked` and
   `failed` must be 0. Each person listed under `problems` keeps a workspace that
   the older image can't open.
4. Run it again with `--apply`. The next run should report only `unchanged`.
5. Deploy the agent platform stack from the commit that built the older image,
   with that image's tag and digest. Its router must match: an older image can't
   run chats side by side.
6. Resume, and send one message.

### Direct-AWS skill credential boundary

The pinned OpenClaw release sanitizes the environment for every model-launched
`exec` subprocess. In particular, it removes inherited `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, and the ECS/AgentCore container-
credential URI variables. This is intentional: forwarding those values would
let arbitrary model-authored commands print or reuse the execution-role
credentials.

`psd-tts` and `psd-hyperframes` therefore do not instantiate AWS SDK clients in
the model-facing subprocess. They call two fixed endpoints on the root-owned
loopback relay in `mantle_proxy.py`. The relay inherits the AgentCore execution-
role credential chain, validates bounded operation-specific payloads, and can
only call Polly `SynthesizeSpeech` or the configured HyperFrames Lambda. It
returns synthesized audio or the Lambda result, never credential values or a
caller-selected AWS target. HyperFrames also rejects a model-supplied owner:
the relay resolves `ownerEmail` through the signed
`/api/agent/invocation-identity` web boundary and injects it only after
verification. During a staggered rollout to an older web tier, it authenticates
the installed token and proof through the existing model broker's fixed
unsupported-path response before decoding the owner claim; any 403 or
unexpected response fails closed. Owner resolution has one 30-second total
budget across the dedicated and compatibility routes. The model-facing render
client then allows 825 seconds for owner resolution, Lambda connection, its
780-second response budget, and transport margin. Finalization gives active
privileged requests a matching 830-second drain ceiling while retaining a
separate 120-second workspace-flush budget, so a proxy restart cannot orphan
an accepted Lambda render. Keep future direct-AWS skills behind the same kind
of fixed-operation boundary; do not add AWS credential keys to OpenClaw's exec
allowlist.

## Rich Chat output — cards, charts, button callbacks

Phase 1 of native Chat interactivity (#TBD) added two skills and one shared
contract between the agent and the Lambdas that talk to Chat. Reference
material when wiring new skills, debugging missing cards, or extending
interactivity.

### The PSD_AGENT_RICH_V1 envelope

The agent emits a sentinel-wrapped JSON block inside its final reply. The
Router and Cron Lambdas detect it and lift the payload into the
`spaces.messages.create` request alongside the plain-text fallback:

```
<<<PSD_AGENT_RICH_V1>>>
{ "cardsV2": [...], "accessoryWidgets": [...]?, "textFallback": "..."? }
<<<END_PSD_AGENT_RICH_V1>>>
```

- The envelope shape lives in three places that must stay in lockstep:
  - `infra/agent-image/chat_format.py` (`extract_rich_envelope`)
  - `infra/lambdas/agent-router/rich-envelope.ts`
  - `infra/lambdas/agent-cron/rich-envelope.ts` (byte-identical copy)
- Sentinels are deterministic strings, not regex — `JSON.parse` validates
  the payload. Malformed envelopes fall back to plain-text send and log
  `rich_envelope_malformed` at WARNING. Look for that log line first when
  cards stop appearing.
- `text` is always sent for notification previews. When the envelope
  carries `textFallback` and the agent's prose is empty, we use the
  fallback; otherwise prose wins.

### Skills that emit the envelope

- `infra/agent-image/skills/chat-card` — high-level flags (`--title`,
  `--paragraph`, `--kv`, `--button`, `--image`, `--divider`) plus a
  `--card-json` escape hatch for widget types not exposed by flags.
- `infra/agent-image/skills/chat-chart` — chart renderer. `--engine auto`
  (the default) rasterises the PNG on-host in pure Node
  (`render_local.js`) and uploads it through the workspace broker, so
  the chart's values never leave PSD AWS. QuickChart.io is used only when
  `--engine quickchart` is named explicitly, and that combination is
  refused for `--sensitive` or PII-matching data (REV-INFRA-002). Note the
  rendered PNG itself is published to an unauthenticated workspace URL —
  Google Chat has to fetch it — so it carries the same exposure as any
  `psd-image-gen` output: unguessable, ~30-day retention, readable by
  anyone holding the link.

### Button click contract (CARD_CLICKED)

Every button emitted by `chat-card` uses:

```json
{ "onClick": { "action": { "function": "psd-agent", "parameters": [
  { "key": "intent", "value": "<freeform-intent>" },
  { "key": "<extra>", "value": "<extra-value>" }
] } } }
```

Chat delivers the click as a `CARD_CLICKED` event. The Router Lambda
normalises it into a synthesised user MESSAGE of the form
`[button] intent=<intent> key=value key=value` and routes through the
normal agent pipeline — same auth, same allowlist, same thread session
continuity. The agent decides what to do based on the intent name; we
don't dispatch on `intent` Lambda-side.

If the card has input widgets, each filled one follows on its own line as
`[input] <widget name>=<JSON value>`. Several selections become a JSON list,
and empty widgets are left out.

Google puts the parameters in a different place for Chat API apps
(`action.parameters`, `common`) and Workspace add-on apps
(`commonEventObject`). `card-click.ts` reads both. Each click gets its own
synthetic message name, so a second click on the same card is a new turn and
only a Pub/Sub redelivery counts as a duplicate.

Google also delivers the click by the action's `function`. For an add-on app
using Pub/Sub it must be the app's own topic, or Chat shows an error and sends
nothing. So the router and cron replace `psd-agent` with `CHAT_CLICK_TOPIC` as
they post (`withClickTopic` in `rich-envelope.ts`). The stack works the topic out
from `gcpPubsubSubscription`; `--context gcpPubsubTopic=…` overrides it. An add-on
app also gets registered slash commands in `chat.appCommandPayload`, which the
router turns into a message.

When testing: send any prompt that exercises the agent's use of
`chat-card --button …`, click the button in Chat, then check the next
event the Router logs — it should appear as `MESSAGE` with the bracketed
intent text.

### Troubleshooting cards

| Symptom | Likely cause | Fix |
|---------|--------------|-----|
| Card looks like plain text in Chat | Envelope reached Lambda but malformed | Search CloudWatch for `rich_envelope_malformed`; preview field shows the first 200 chars |
| Chart is the wrong type | Agent passed wrong `--type` | Re-read chat-chart SKILL.md; only bar/line/pie/scatter supported in v1 |
| QuickChart image is broken | Spec URL > ~16KB | Cut data points (≤ 50 series points is the design target) |
| `chat-chart: local renderer failed: …` | Payload the renderer can't draw (unsupported type, non-numeric values, >50 points) | Fix the `--data-json` payload; the renderer has no image-level dependency to reinstall |
| `--engine quickchart` exits 3 without a chart | Data is `--sensitive` or trips the PII regex | Intended (REV-INFRA-002). Drop `--engine quickchart` — the default engine renders the same chart on-host |
| Buttons do nothing | CARD_CLICKED event not arriving at Router | Search the Router logs for `CARD_CLICKED — synthesising user message`. If it is missing, search for `Unhandled Chat event`, which lists the key names Google sent |

## Card clicks and question cards

A click becomes the agent's next message, which takes a while to be answered. In
a direct message the router therefore edits the card first
(`infra/lambdas/agent-router/card-ack.ts`):

- **A question card** (`chat-card --question`, buttons with `intent=answer`)
  keeps the question and swaps the options for "You answered".
- **Any other card** keeps its buttons and gains a "You clicked" line
  under the section that was clicked.

In a shared space the card is left alone, because other members may still need
the buttons. If the edit fails, the router says "Got it" in the thread and the turn
runs anyway; search the Router logs for
`Card click could not be shown`.

The turn a click starts can also show a live message, placed under the card. Chat
offers Stop only to the sender of the message it sits under, which here is the
app, so expect no Stop button on those turns.

## Thumbs up and down

Every finished answer in a direct message has thumbs up and down under it
(`infra/lambdas/agent-router/feedback.ts`). Background jobs, scheduled runs and
shared spaces don't have them yet.

The router reserves the answer's `agent_messages.id` before it posts, and the
buttons carry it. A press writes `agent_feedback` and fills in the chosen thumb.
It never starts a turn, and a person can only vote on their own answers. Totals
are on `/admin/agents`.

If the database can't give an id, the answer goes out without the buttons
(`Reply posted without feedback buttons`). If Chat refuses the buttons or the
sources below, the router posts the answer without them
(`Chat refused the reply`).

## Sources under an answer

When a reply uses web pages, documents or records, the agent marks each fact with
a Markdown footnote. The router turns those into Chat's own sources
(`infra/lambdas/agent-router/sources.ts`): a hover card on the word before the
mark and links under the message. Only `https` links count.

The router asks for footnotes with `sources: true`, only when it also asks for
Markdown (`CHAT_NATIVE_MARKDOWN`). A reply that falls back to Chat's own syntax
gets a plain "Sources" list from the image (`chat_sources.py`).

## Files under an answer

In a direct message the agent can attach up to five files, each under 50 MB, to
its reply. It still delivers them to Drive first, so the link in the answer works
even if attaching fails. The agent names files in its `work/` folder
(`chat_files.py`), and the router reads them from the saved workspace and posts
each one under the answer (`infra/lambdas/agent-router/chat-files.ts`). It
attaches nothing when the answer has one file and that file's Drive link alone on
a line, because Chat already previews the link.

Google lets an app upload files only if it is private to one organization. On a
failure search the Router logs for `File could not be attached`.

## "Ask PSD Agent" on any message

A person can pick the agent from a message's menu. The answer goes to their own
direct message with the agent, never to the conversation the message came from.
The router posts the message there as a quote, which starts a new chat, and runs
the turn in it (`infra/lambdas/agent-router/message-action.ts`).

Set it up once per Chat app, after the router that handles it is deployed. In
**Google Chat API > Configuration > Commands**, add a command:

| Field | Value |
|-------|-------|
| Command ID | `4` |
| Command type | Message action |
| Message action name | Ask PSD Agent |
| Description | Get help with this message |
| Open a dialog | Off |

A person who has never opened a direct message with the agent gets no answer; the
router logs `Message action from a person with no direct message`.

In a conversation the app is not in, picking it can make Google add the app
there, and everyone in that conversation can see that. The router posts no
welcome in a direct message or group chat between people. It logs the shape of
the event as `App added to a conversation`, with no message content.

## Live progress and the Stop button

While an owner's turn runs, the router can show a live message under the
person's message: a status line ("Working in Google Workspace…"), the steps so
far, and Chat's own Stop button. When the turn ends, that message becomes the
reply. It uses `spaces.streamMessages` and lives in
`infra/lambdas/agent-router/live-progress.ts`.

**Where it is on.** `CHAT_LIVE_PROGRESS` on the router Lambda, set in
`agent-platform-stack.ts`. `/ask` turns and
background jobs still post an ordinary message. To switch it off in a hurry, set
the variable to `false` on the Lambda; no image or code change is needed.

**It is never required.** Every failure of the live message (a space that
refuses streams, a lost update, a refused finish) removes it, and the reply goes
out through the normal path with its durable retry.

**What it shows.** In a person's own DM, the title the agent gave each command
("Read tomorrow's calendar") and what it searches the web for. In a shared space
everyone can read the steps, so only fixed phrases from `live-progress.ts`
appear there. The runtime sends that title as `label`, and only for a DM.
Commands, file names and output are never sent. Work with neither a label nor a
phrase adds no step; the status line keeps showing the last one.

The reply to a stopped turn names its steps the same way.

**When Stop appears.** Google doesn't document it. In dev it was missing while
the live message was new and there once the message had been updated, so the
router adds a "Getting ready" step at the start. A message still waiting its turn
shows "Finishing your other chat first…" instead, and its turn takes that message
over. Pressing Stop there is remembered and applied once the turn starts.

**How Stop works.**

1. Chat sends a system command event naming the live message. The router saves
   `chat-stop#<stream name>` in the session-locks table, with who pressed it.
   This happens before the per-owner lock, which the running turn holds.
2. The Lambda running the turn looks for that row every 2 seconds and checks
   that the person is the one who sent the message.
3. It sends `{"control": "stop", "turn_id": …}` to the same AgentCore session.
   The wrapper answers without waiting for the turn, and the adapter aborts the
   run.
4. The turn then ends the normal way: OpenClaw stops, the workspace is saved, and
   the live message becomes "Stopped." and says whether work had already run. Saving takes
   some seconds, and the status reads "Stopping…" until then.

A stopped turn is not a failure: it writes no `agent_failures` row, and the
agent is told on the next turn that the person stopped it. Work already done,
such as a sent email, is not undone.

An agent image from before this feature never says it is `stoppable`. The router
then shows progress as a status line only, and Stop has no effect.

### Chats side by side

With `CHATS_SIDE_BY_SIDE` on (set in `agent-platform-stack.ts`), up to
three of a person's chats can run at once. Two messages in the same chat still
run one after the other. `/ask`, scheduled runs and background jobs still have
the workspace to themselves.

All of them run in the person's one container. The first chat restores the
workspace and starts OpenClaw, the others join it, and the last one to finish
saves (`infra/agent-image/turn_group.py`). In the session-locks table they hold
the workspace lock together, as `members` of one row
(`infra/lambdas/agent-router/shared-workspace.ts`).

- **A chat can join for 10 minutes** after the first one started. After that, new
  messages wait until the running chats finish and the workspace is saved.
- **An answer can arrive before it is saved.** A chat that finishes while others
  run is saved with the last one. If the container dies first, that answer stays
  in Google Chat, but the agent does not remember it. Its result carries
  `workspace_save_pending`.
- **A failed save is reported only in the last chat to finish**, although it
  covers all of them.
- **A turn that becomes a background job** stops more chats from joining, then
  waits up to two minutes for the running ones. If they take longer, the person
  is told that the turn failed.
- **Model use through the proxy is not counted** for a turn that ran beside
  another, because the proxy counts for the whole container. This affects the
  Opus part of a simulation. The harness still reports the chat model's tokens.

Deploy the router together with an agent image that has `turn_group.py`. An older
image runs the chats one after the other inside the container.

### Order of waiting messages

Messages that find the workspace busy go back to SQS and retry on their own
timers: up to 10 seconds apart at first, then every minute. `turn-line.ts`
records who is waiting in the session-locks table (`turn-line#<lock id>`), so a
message that wakes early lets an older one go first. With chats side by side, an
older message in a chat that is already running does not hold up other chats. A
message that stops retrying loses its place after 90 seconds. If the table can't
be read, messages run in whatever order they wake.

## Sessions, titles and starter prompts

With Agentic features on, every thread in a person's DM with the agent is a
session, listed under Recent with a title and an icon. See
[Google's sessions guide](https://developers.google.com/workspace/chat/sessions).

**Turn it on** in the Google Cloud console, per environment: Google Chat API,
Configuration, Interactive features, Agentic features, "Enable Agentic features",
Save. Older top-level messages then become sessions too. Google does not say
whether this can be undone, so do it in dev first.

**Titles.** On the first turn of a session the router sends
`session_title: true`. The agent ends its reply with a marker line, which
`chat_title.py` removes and returns as `metadata.session_title`, and the router
sets it (`chat-session.ts`). If the agent writes none, Chat shows the first
message. The router only asks when Chat's event says
`space.sessionState: THREAD`, so nothing changes until the setting is on.

**Scheduled posts** are titled with the schedule's name and the day, such as
"Morning brief · Dec 22". `CHAT_SESSION_TITLES` on the cron Lambda turns this on.
The Chat app needs Agentic features on first. A post delivered through the retry queue keeps Chat's
default title.

**Starter prompts** exist only in the same console page (Starter prompts, Add
default prompt or command, type Text prompt). Titles are limited to 30
characters and prompts to 60:

| Rank | Title | Prompt |
|---|---|---|
| 1 | Plan my day | What's on my calendar today, and what should I prepare? |
| 2 | Catch me up on email | Which emails from the last two days need a reply from me? |
| 3 | What can you do for me? | Look at my week and show me 3 new ways you can help me. |

The third one runs the `psd-ideas` skill: three things the agent could do for
that person this week, as clickable choices.

## Slash commands

Register these once per Chat app, in **Google Chat API > Configuration >
Commands**, type Slash command, "Open a dialog" off:

| ID | Name | Description |
|---|---|---|
| `5` | `/schedules` | See and change your schedules |
| `6` | `/wish` | Tell us what you wish the agent could do |
| `7` | `/ideas` | Find new ways the agent can help you |
| `8` | `/cleanup` | Delete old sessions |

Except for `/cleanup`, the router swaps each one for an ordinary request
(`infra/lambdas/agent-router/shortcut-command.ts`), in direct messages only. To
add another, give it an ID there and register the same ID. Typing the name works
even before it is registered.

**`/schedules`** answers with a card (`psd-schedules/list.js --card`) that has
Run now, Pause or Resume, and Change buttons. The skill saves the card to a file
and the agent prints only a `<<<CHAT_CARD>>>` line, which `chat_cards.py`
replaces with the card. Any skill can do the same.

**`/wish`** saves the wish in `agent_wishes` (`psd-wishes` skill,
`/api/agent/wishes`), with who asked and whether the agent could already do it.
Administrators read and sort them in AI Studio under Admin, Agents, Wishes.

**`/cleanup`** runs no agent turn. The router posts a card with checkboxes, asks
again, and deletes what was picked (`infra/lambdas/agent-router/chat-cleanup.ts`):

- **Permission:** Google has no "delete session" call, and an app can delete only
  its own messages. So each person approves `chat.messages` once, on
  `/agent-connect`, with the same OAuth client as the agent's Workspace access.
  Google has no narrower scope.
- **Where it is kept:** `psd-agent-creds/{env}/chat-cleanup/{email}`, outside the
  `user/` path the credential broker can read. Only `/api/agent/chat-cleanup`
  uses it, and that route accepts only the router's own `chat-cleanup:` sessions,
  never an agent turn.
- **What it leaves alone:** the session it is used in, sessions active in the last
  hour, and any that change after the list is shown. A message sent in the
  moment a session is being deleted can still go with it.
- **What stays:** the agent's own copy of the chat in its workspace. Any
  Google Vault retention rule the district has for Chat still applies.

## Telling people what's new

After an update, each person sees one "New:" line under their next answer, once,
in their own direct message (`infra/lambdas/agent-router/whats-new.ts`). It waits
for a later answer when this one is a card or very long. `whatsNewSeen` in the
users table holds the version each person has seen. Someone who starts after the
update doesn't get it. The full list is in the `psd-whats-new` skill, which
answers "what's new?" at any time.

To announce something, add a dated section at the top of that skill's list, then
change `WHATS_NEW_VERSION` and the note in `whats-new.ts`. A test keeps the two
dates the same. Leave out small fixes: every new version shows a note to
everyone. Deploy the image and the router together.

`WHATS_NEW_NOTE` on the router turns the note on.

The skill has no such switch: it is part of the image. Before an image with it
goes to production, turn on there what the list describes (`CHATS_SIDE_BY_SIDE`,
`CHAT_LIVE_PROGRESS`, `CHAT_NATIVE_MARKDOWN`), or take those lines out.

## Replacing an agent's container

A container can break long before AgentCore ends it at 8 hours. From about
4 hours on, some can no longer read their own program files, and every turn in
them fails with `EIO: i/o error, read`. Only a new container helps. So the
caller stops the session (`session-age.ts` in `agent-cron`, with a copy in
`agent-router`) in two cases, and the next turn starts a new container:

- OpenClaw could not start. The same message or job then runs again at once, if
  a full turn still fits in the Lambda's time.
- A chat, scheduled job or background job ends in a container older than
  2 h 45 min. That leaves room for an idle hour and one more turn before 4 hours.

Neither happens while another chat is using the container. Look for
`Stopped the agent session` in the logs of both. A background job that runs
past the 4-hour point can still hit the error.

## Finding past chats

"Find that chat where we..." runs the `psd-past-chats` skill, which searches
OpenClaw's transcript database for the owner's own direct messages. OpenClaw's
own `sessions_search` stays denied: it can't tell a direct message from a shared
space or a consultation, and it either sees every chat or only the current one.

- **When it works:** only while every running turn is a direct message from the
  owner. The wrapper says so in `/run/psd-agent-turns/private.json`
  (`private_turns.py`), and removes the file as soon as a shared-space or
  consultation turn runs beside it.
- **What it searches:** chats whose messages never carried the shared-space or
  consultation header, used at least once since 2026-08-15. Shared spaces had no
  header before late July 2026, so older chats can't be told apart.
- **Older chats:** by default OpenClaw moves a chat that has been idle for a month
  into compressed archives (`session.maintenance.coldStorage`). We turn that off,
  because the workspace save skips the archive folder. The skill still reads
  archives made before that.
  If an archive is gone, it searches the rest and reports `olderChatsNotReadable`.

The file keeps the skill from answering in the wrong place. It is not a wall: the
agent's shell runs as the same user as OpenClaw, which owns the database.

## Quick research

The built-in `deep_research` tool gives a cited answer inside the turn, in three
minutes at most, on the agent's own model and web search. `psd-deep-research` is
still the full Gemini report. The skill's first section says which one to use.

The tool sets no thinking level, and OpenClaw then uses high.
`openclaw_default_effort.mjs` changes that fallback to low when the image is
built, for Bedrock calls that name no level on a model that always thinks, such
as Sonnet 5.6.

Its searches use the same Amazon web search as the agent's ordinary
`web_search`. The skill tells the agent to leave out
student names and other private details.

## Plugin and skill installs are blocked

`openclaw doctor --fix`, which the wrapper runs once per workspace, updates any
official plugin recorded in that workspace to a newer version from npm.
`update.checkOnStart: false` does not stop it. `security.installPolicy` in
`openclaw.json` does: it answers every plugin or skill install and update with
"block", and doctor finishes normally. Plugins therefore change only with the
image.

## Native Markdown in replies

Google Chat can render Markdown itself, including tables and headings, when a
message sets `markupSyntax: MARKUP_SYNTAX_MARKDOWN`. Without it, a reply uses
Chat's older syntax, where a table becomes flat text with `|` between cells.

**Where it is on.** `CHAT_NATIVE_MARKDOWN` on the router Lambda, set in
`agent-platform-stack.ts`, and only for an owner's own turns.
`/ask` turns, scheduled posts and background jobs still use the older syntax. To
switch it off, set the variable to `false` on the Lambda.

**How it works.** The router asks for Markdown with `markdown: true`. The agent
image converts the reply (`to_native_markdown` in `chat_format.py`) and says in
`metadata.markdown` whether this reply really is Markdown. The router sends the
matching syntax, also when a reply is queued and retried. An older agent image
ignores the request and answers in the older syntax, which still displays
correctly.

**What stays in the older syntax.** A reply with a `<url|label>` link, a
`<users/123>` mention or a very long bare URL. Consent links must arrive exactly
as written, and that path is proven. If a live message was already open, it is
removed and the reply is posted as an ordinary message, because a live message
can't change syntax.

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| No messages arriving | Chat bridge not deployed or audience mismatch | Check `ChatBridgeEndpoint` CDK output; confirm Pub/Sub subscription points at this URL and `gcpPubsubAudience` matches the URL the JWT is signed for |
| 401 from chat bridge | JWT audience claim doesn't match `gcpPubsubAudience` | Check API Gateway JWT authorizer logs; redeploy stack with the audience the subscription actually sends |
| Bridge Lambda 5xx | SQS send failing | Check `/aws/lambda/psd-agent-chat-bridge-<env>` logs |
| Lambda timeout | AgentCore Runtime not deployed | Deploy with `--context agentImageTag=<tag>` |
| "Google credentials secret contains invalid JSON" | Secret not populated | Run `aws secretsmanager put-secret-value` from step 2.2 |
| "Database not configured, skipping telemetry" | DATABASE_HOST not set | Check Lambda env vars in CloudWatch |
| Mention in a space gets no room reply; Router logs a `403` | Google Chat rejected the app's post to the originating space/thread | Confirm `ChatPostPermissionDenied` telemetry and the exact-destination delivery retry. The router will not send the answer to a DM. |
| Guardrail blocks everything | GUARDRAIL_FAIL_OPEN=false + guardrail misconfigured | Check guardrail rules in Bedrock console |
| `web_search` reports `disabled or no provider available` | The `agentcore` provider is not selected or the `psd-web-search` plugin did not load | Run `check_config_consistency.py`, rebuild the agent image, and run the `web-search-available` L2 task |
| `web_search` reports `Web search is unavailable` | The execution role lacks `bedrock-agentcore:InvokeWebSearch`, or AWS refused the call | Deploy the agent platform stack, then look for `web_search_failed` in the runtime logs |
| DLQ alarm firing | Messages exhausted the Router retry budget | Check CloudWatch logs for Router Lambda errors and repeated workspace contention |
| Pub/Sub push fails to SQS | SQS requires signed requests | Add API Gateway → SQS proxy in front of the queue |
| Migration 065 failed | PL/pgSQL not compatible with RDS Data API | Fixed — redeploy DatabaseStack to retry |
