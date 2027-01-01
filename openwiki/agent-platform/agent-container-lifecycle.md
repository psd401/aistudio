---
type: concept
title: Agent Container Lifecycle and Chat Repair
description: How an agent's AgentCore container is replaced before its 8-hour limit, how the workspace is restored and rolled back, and how legacy OpenClaw chat databases are converted before OpenClaw starts. Covers StopRuntimeSession, the workspace lock, and the permission-boundary requirement.
tags: [agent-platform, agentcore, lifecycle, session, workspace, openclaw, rollback, permission-boundary]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-28T08:17:09.449Z
sources:
  - id: openwiki-source-ed73496a18c78dbeb22ed7da
    resource: repo://infra/agent-image/agentcore_wrapper.py
  - id: openwiki-source-d3601add321d3b9684ca4d29
    resource: repo://infra/agent-image/harness_adapter.py
  - id: openwiki-source-28fbdb8ee670a5c5c8cffe67
    resource: repo://infra/agent-image/legacy_chats.py
  - id: openwiki-source-0b1c9b1449f7a5e8bb75d6fe
    resource: repo://infra/agent-image/test_legacy_chats.py
  - id: openwiki-source-9e5f0b556e529dadce9ac5ef
    resource: repo://infra/agent-image/test_workspace_sync.py
  - id: openwiki-source-cdb7fd022cae0950833bbb41
    resource: repo://infra/agent-image/upgrade_probe/probe.py
  - id: openwiki-source-655385ddf8e97621a54c25bf
    resource: repo://infra/agent-image/workspace_sync.py
  - id: openwiki-source-a25a7844edb7706eacee6dfd
    resource: repo://infra/lambdas/agent-cron/index.ts
  - id: openwiki-source-fbac4f5e355c6bcddd2510a1
    resource: repo://infra/lambdas/agent-cron/job-lock.ts
  - id: openwiki-source-6b5fc9f833b0ea9711075b1b
    resource: repo://infra/lambdas/agent-cron/session-age.test.ts
  - id: openwiki-source-23556f1fdf026b6caf77bac4
    resource: repo://infra/lambdas/agent-cron/session-age.ts
  - id: openwiki-source-3b9a861d9309f1cb9eba9172
    resource: repo://infra/lambdas/agent-cron/workspace-identity.ts
  - id: openwiki-source-003c8a4d691b8a090a528df1
    resource: repo://infra/lib/agent-platform-stack.ts
  - id: openwiki-source-8abfedf9668075b894da70d1
    resource: repo://infra/lib/constructs/security/permission-boundaries/dev-boundary.json
  - id: openwiki-source-2d6b78133bddf91e9086e59c
    resource: repo://infra/lib/constructs/security/permission-boundaries/prod-boundary.json
  - id: openwiki-source-58df95de90075ea41fbb1ee7
    resource: repo://lib/agent-workspace/checkpoint-rollback.ts
  - id: openwiki-source-9b0326aa7cf8209e2e5f1b8e
    resource: repo://scripts/agent-workspace/roll-back-workspaces.ts
  - id: openwiki-source-ac16e7e979bf293e21fb2173
    resource: repo://tests/unit/agentcore-boundary.test.ts
generated: { by: "openwiki/0.9.0", at: "2026-12-28T08:17:09.449Z" }
---

# Agent Container Lifecycle and Chat Repair

This page describes what happens to an agent's runtime container over time: when it is replaced, how its workspace comes back after a new container starts, how a workspace is rolled back, and how chats saved by the previous OpenClaw release are made readable before OpenClaw starts. For the scheduled turns that drive most of the replacement logic, see [Agent Schedules](./agent-schedules.md). For the platform as a whole, see [Agent Platform Overview](./overview.md).

## Responsibilities

| Concern | Owner | Source |
| --- | --- | --- |
| Decide whether an aged container is replaced after a scheduled turn | agent-cron Lambda | `infra/lambdas/agent-cron/session-age.ts` |
| Stop the AgentCore session and hold the owner's workspace lock meanwhile | agent-cron Lambda | `infra/lambdas/agent-cron/index.ts`, `infra/lambdas/agent-cron/job-lock.ts` |
| Report container age and whether the workspace was saved | agent image wrapper | `infra/agent-image/agentcore_wrapper.py` |
| Restore the workspace into a new container, and fail closed when restore is incomplete | workspace sync | `infra/agent-image/workspace_sync.py` |
| Convert legacy chat databases before OpenClaw starts | legacy chat converter | `infra/agent-image/legacy_chats.py`, `infra/agent-image/agentcore_wrapper.py` |
| Roll a workspace back to an earlier checkpoint | checkpoint rollback | `lib/agent-workspace/checkpoint-rollback.ts`, `scripts/agent-workspace/roll-back-workspaces.ts` |

## Planned container replacement

AgentCore ends every session's container 8 hours after it started, even in the middle of a turn. The runtime also has an idle timeout (`microVmIdleTimeoutMinutes`, set to 60 minutes in one environment and 30 minutes in the others in `infra/lib/constructs/config/environment-config.ts`). An owner with a job every 15 minutes never leaves the container idle, so the container always reaches the 8-hour age. A turn cut off at that point can leave the workspace lock held for 30 minutes, so the scheduler replaces the container on purpose instead.

The constants in `infra/lambdas/agent-cron/session-age.ts` set the threshold:

- `MAX_SESSION_AGE_S` is 8 hours (28,800 seconds), which is also what a runtime without `maxLifetime` gets.
- `LONGEST_IDLE_S` is one hour: the time the next turn can start later, in the code's reading of prod's idle timeout.
- `LONGEST_TURN_S` is 15 minutes: one Lambda's worth of turn.
- `REPLACE_SESSION_AFTER_S` is `MAX_SESSION_AGE_S - LONGEST_IDLE_S - LONGEST_TURN_S`, which is 6.75 hours (24,300 seconds). A container at or above this age is replaced.

A session that is replaced is stopped by the last scheduled turn before that point, after the turn's result has been delivered and the workspace is saved. The scheduled turn itself is not interrupted.

### Replacement decision

```mermaid
flowchart TD
  A["Scheduled turn delivered, workspace saved"] --> B{"Workspace saved and container age reported?"}
  B -- "no" --> Z["Leave session alone"]
  B -- "yes" --> C{"Age at least REPLACE_SESSION_AFTER_S?"}
  C -- "no" --> Z
  C -- "yes" --> D{"At least 45 seconds of Lambda time left?"}
  D -- "no" --> Z
  D -- "yes" --> E["Send StopRuntimeSession with 10 second timeout"]
  E --> F{"Stop answered with 2xx?"}
  F -- "yes" --> G["Wait 20 seconds for settle, return true"]
  F -- "answered non-2xx" --> H["Log warning, return false, no wait"]
  E -- "no answer or error" --> I["Wait 20 seconds anyway, return false"]
```

The diagram shows `replaceAgedSession` in `session-age.ts`. Caption: the replacement decision after a scheduled turn; the lock is still held during every branch that sends a stop.

Key rules that the code enforces:

- **Margin.** The decision is made against `REPLACE_SESSION_AFTER_S`, so a replacement happens about 1 hour 15 minutes before AgentCore's own limit. The margin covers one idle hour and one full turn.
- **Unknown age is not replaced.** The container reports `container_age_s` only from a turn that saved the workspace and is not waiting on a pending save. An image that does not send the field gives `undefined`, and the session is left alone.
- **Unsaved workspace is not replaced.** `workspaceSaved` must be true. A stop is never sent while a save may still be pending.
- **Too little time is not replaced.** The function needs `SESSION_STOP_SETTLE_MS` (20 seconds) plus the 10-second stop timeout plus 15 seconds of margin, so 45 seconds, before it sends a stop.
- **Settle wait.** AWS says an ending container can take up to 15 seconds, and a call to the same session during that time gets a 409. After a stop that is answered with a 2xx, or that gets no answer, the caller waits 20 seconds before returning. This wait is the time the owner's workspace lock is still held.
- **Refused stop does not wait.** A non-2xx answer means the container was not stopped, so there is nothing to settle and the function returns `false` at once.
- **No answer may still mean stopped.** If the request throws or times out, the stop may have arrived, so the function waits the settle time as if it had succeeded, then returns `false`.
- **Never throws.** The function's own comment says the turn it follows has already been delivered, so a failure here must not fail the scheduled run.

### Session identity across replacement

The scheduler keeps three identities apart (see `executeLockedScheduledTurn` and the comment near it in `infra/lambdas/agent-cron/index.ts`):

- The **conversation** id is one schedule and one UTC day. It names the OpenClaw transcript.
- The **runtime** session id is owner-wide and rotates with each build tag (`ownerRuntimeSessionId` in `workspace-identity.ts`). It is the AgentCore session id.
- The **workspace lock** id is owner-wide and never rotates on deploy (`ownerWorkspaceLockId`), so an old and a new container cannot checkpoint the same workspace at once.

Stopping a session does not change the runtime session id. The next turn sends the same session id, and AgentCore starts a new container for it. Replacement therefore changes the container, not the owner's session identity.

### Lock and release

The scheduled turn runs under the job lock (`job-lock.ts`). The lock is renewed while the turn runs. Its release depends on the turn's result:

- `retainLock` is `true` unless the turn confirmed workspace finalization (`shouldRetainScheduledTurnLock` in `index.ts`). A thrown callback fails safe and keeps the lock.
- The replacement runs inside the locked execution, before the callback returns. So the stop and its settle wait happen while the lock is still held.
- After the callback returns, the lock is released only if `retainLock` is false.

## Permission boundary

The agent-cron role is granted `bedrock-agentcore:StopRuntimeSession` alongside the invoke actions in `infra/lib/agent-platform-stack.ts`, with a comment that the stop replaces a container before AgentCore's 8-hour limit ends it.

Service roles built by `ServiceRoleFactory` are also capped by a permission boundary. Both `infra/lib/constructs/security/permission-boundaries/dev-boundary.json` and `prod-boundary.json` allow `StopRuntimeSession`. The boundary is an upper limit on what a role can do, so an action that the role's own policy grants but the boundary does not allow is refused by AWS. The test `tests/unit/agentcore-boundary.test.ts` records that an earlier change gave agent-cron `StopRuntimeSession` without adding it to the boundary, and that AWS would have refused every call. The test checks, for both `dev` and `prod`, that every `Invoke` or `Stop` runtime action used in the stack is allowed by the boundary.

When adding a new AgentCore action to any agent role, the boundary files must be updated in the same change, or the call will be denied in that environment.

## Workspace restore

When a new container starts, `pull_workspace` in `workspace_sync.py` restores `/home/node/.openclaw/` from the owner-bound storage broker. It lists the complete remote snapshot first, rejects checkpoint-managed paths the broker refuses, downloads the rest in parallel, and then publishes the restored signatures.

Two rules matter for lifecycle questions:

- **Any failed download is fatal to the push.** If one or more object downloads fail, `pull_workspace` raises `WorkspaceRestoreIncomplete` and does not seed the push cache. A partial local tree never becomes a new remote generation. The caller suppresses pushes and retries on the next invocation.
- **A forced exact restore prunes local extras.** When the prefix is in `_force_exact_workspace_restores`, uncommitted local paths are removed (`_discard_uncommitted_local_state`), and only then are missing image seeds restored.

### Folders that vanish during a restore

OpenClaw may still be deleting its temporary folders while the exact restore runs. The sidecar scan `_iter_workspace_sqlite_sidecars` therefore treats a subdirectory that disappears after being listed as empty and skips it. The unit test `test_exact_restore_ignores_folders_deleted_while_it_runs` in `infra/agent-image/test_workspace_sync.py` covers this, and the code comment ties it to a lost turn.

A missing **workspace root** is different. If `WORKSPACE_DIR` itself is absent, the scan raises `FileNotFoundError`. The test `test_exact_restore_still_fails_without_a_workspace` pins this, so a restore cannot quietly succeed against nothing.

## Converting legacy chat databases

OpenClaw upgrades a saved chat database when it starts, but refuses every chat in it if one entry still holds a field only the older release wrote. The conversion runs before OpenClaw starts for a turn, not during the image build.

The flow in `agentcore_wrapper.py`:

1. `_start_gateway` waits for standby, then calls `chats_need_upgrade()` from `harness_adapter.py`. That returns true only when the agent database's `PRAGMA user_version` is above 0 and below `AGENT_SCHEMA_VERSION` (48).
2. If so, `_convert_older_chats` runs `convert_chats` on `AGENT_DATABASE`.
3. Only then does `adapter.configure` start the gateway.

`convert_chats` in `legacy_chats.py` converts every chat in one transaction. For each entry it:

- removes retired fields, such as `pendingFinalDelivery*`, `fallbackNotice*` and `memoryFlush*`, even when they are empty;
- removes a boolean `pendingFinalDelivery`;
- removes numeric bookkeeping fields (for example `createdAt`, `endedAt`, `queueCap`) that are present but are not numbers;
- renames `provider`, `lastProvider` and `room` to `channel`, `lastChannel` and `groupChannel`, but only when the new name is not already a string.

Entries that are not valid JSON are left for OpenClaw. A `provider` beside an existing `channel` is left alone. Only changed entries are rewritten, so a second run finds nothing to do. The unit tests in `test_legacy_chats.py` cover these rules and check that only the retired fields change in the database dump.

If the conversion raises a `sqlite3.Error`, the wrapper logs a warning and starts OpenClaw anyway. OpenClaw then runs its own upgrade, which may still refuse the chats. The conversion does not use `openclaw doctor --fix`, which refuses databases that contain the memory search tables.

`upgrade_probe/probe.py` checks this path in the built image. It installs the previous release's databases and sign-in files, starts the gateway, requires each database's schema version to rise, requires the agent schema to equal `AGENT_SCHEMA_VERSION`, checks that a saved reply survives, and then repeats the start on a workspace that has been copied to new inodes as a restore would do. `build-and-push.sh` runs this probe.

## Checkpoint rollback

`rollBackWorkspace` in `lib/agent-workspace/checkpoint-rollback.ts` takes one workspace back to the checkpoint it had at a given time. It does not delete any object version, so the rollback can itself be undone. The owner's next turn does the actual copying, because the storage broker restores files that differ from the manifest and delete markers for files not in it.

Outcomes:

- `unchanged`: the workspace has not been saved since the time given, or an earlier run already applied the rollback.
- `restore`: the workspace goes back to the manifest of the checkpoint that was current before the time given.
- `empty`: everything in the workspace was saved after the time given, so it starts empty.
- `blocked`: the rollback cannot be completed in full. Nothing is written. Blocking happens when a saved file version is gone or no longer matches the manifest, and when there is no earlier checkpoint and the time given is 30 days or more in the past, because S3 keeps replaced versions for that long.

The script `scripts/agent-workspace/roll-back-workspaces.ts` runs this across every workspace prefix in the users table. It requires an ISO time that carries a zone and is not in the future, reports only unless `--apply` is given, and prints owners as hashes. The script's comment says to pause every agent first, and that the procedure is used to undo an OpenClaw upgrade that the older image cannot open.

## Failure behavior

- A stop that the stop request refuses leaves the container running; the next scheduled turn will check again.
- A workspace that is not saved does not trigger a stop, so a replacement never discards unsaved work.
- A restore with failed downloads never pushes, so an incomplete local tree cannot overwrite the remote workspace.
- A chat conversion failure does not stop the gateway from starting.
- A rollback that finds a missing saved version reports `blocked` and writes nothing.

## Tests that matter

- `infra/lambdas/agent-cron/session-age.test.ts` pins the threshold (6.75 hours), the cases that leave a session alone (younger, unknown age, unsaved workspace, too little time), the no-wait path for a refused stop, and the wait for a stop with no answer.
- `tests/unit/agentcore-boundary.test.ts` checks that both boundary files allow every runtime session action the stack uses.
- `infra/agent-image/test_legacy_chats.py` covers the conversion rules and the idempotent, field-only change.
- `infra/agent-image/test_workspace_sync.py` covers the vanishing-folder and missing-root restore cases, and the rule that an incomplete restore never pushes.

## Related pages

- [Agent Schedules](./agent-schedules.md): the scheduled turns that trigger replacement.
- [Schedule Failure Notices](./schedule-failure-notices.md): what the owner is told when a scheduled turn fails.
- [Agent Platform Overview](./overview.md)
- [Infrastructure Overview](../infrastructure/overview.md)
- [Operations Overview](../operations/overview.md)
- [Testing Overview](../testing/overview.md)
