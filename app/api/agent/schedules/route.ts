/**
 * Owner-bound schedule broker.
 *
 * The model-facing AgentCore runtime has no DynamoDB schedule writes,
 * EventBridge Scheduler permissions, or iam:PassRole. It can submit only a
 * schedule specification to this endpoint. The owner comes exclusively from
 * the router-signed invocation context; destination identity comes exclusively
 * from the trusted agent users table.
 */

import { NextRequest, NextResponse } from "next/server"
import { createLogger, generateRequestId, sanitizeForLogging } from "@/lib/logger"
import { verifyAgentInvocationContext } from "@/lib/agent-workspace/invocation-context"
import {
  AgentScheduleConflictError,
  AgentScheduleNotConfiguredError,
  AgentScheduleNotFoundError,
  AgentScheduleQuotaError,
  AgentScheduleSyncError,
  AgentScheduleUserNotReadyError,
  createAgentScheduleService,
} from "@/lib/agent-schedules/service"
import { AGENT_GOALS_SETTING } from "@/lib/agent-schedules/goals"
import { AgentScheduleInputError } from "@/lib/agent-schedules/validation"
import { getSetting } from "@/lib/settings-manager"

const log = createLogger({ module: "agent-schedule-broker" })
const AUTHORITY_FIELDS = [
  "ownerEmail",
  "userEmail",
  "userId",
  "googleIdentity",
  "dmSpaceName",
  "workspacePrefix",
] as const

/**
 * The only operations a `scheduled`- or `goal`-mode turn may reach, apart from
 * `goal-check`, which only a goal check may use, and only on its own goal.
 *
 * An allowlist, not a mutation denylist: a future write operation added to
 * `executeScheduleOperation` is owner-only by default rather than silently
 * inheriting scheduled access.
 */
type ScheduledReadOperation = "list" | "runs"

const SCHEDULED_READ_OPERATIONS = new Set<ScheduledReadOperation>([
  "list",
  "runs",
])

/**
 * Typed so a typo in the set above ("lst", "run") is a compile error rather
 * than a silently broken allowlist that only shows up as a 403 in production.
 * The cast is confined to this predicate; `Set.prototype.has` is safe for any
 * runtime value.
 */
function isScheduledReadOperation(
  operation: unknown
): operation is ScheduledReadOperation {
  return SCHEDULED_READ_OPERATIONS.has(operation as ScheduledReadOperation)
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function hasAuthoritySelector(body: Record<string, unknown>): boolean {
  return AUTHORITY_FIELDS.some((field) =>
    Object.prototype.hasOwnProperty.call(body, field)
  )
}

async function executeScheduleOperation(
  ownerEmail: string,
  body: Record<string, unknown>
): Promise<NextResponse> {
  const service = createAgentScheduleService()
  switch (body.operation) {
    case "list":
      return NextResponse.json({
        schedules: await service.list(ownerEmail),
      })
    case "create":
      if (
        body.goal !== undefined &&
        (await getSetting(AGENT_GOALS_SETTING)) !== "true"
      ) {
        return NextResponse.json(
          { error: "Goals are turned off", code: "goals_off" },
          { status: 403 }
        )
      }
      return NextResponse.json(
        {
          created: await service.create(ownerEmail, {
            name: body.name,
            prompt: body.prompt,
            cron: body.cron,
            timezone: body.timezone,
            disabled: body.disabled,
            confirmNew: body.confirmNew,
            goal: body.goal,
          }),
        },
        { status: 201 }
      )
    case "update":
      return NextResponse.json({
        updated: await service.update(ownerEmail, {
          scheduleId: body.scheduleId,
          name: body.name,
          prompt: body.prompt,
          cron: body.cron,
          timezone: body.timezone,
          enabled: body.enabled,
          confirmNew: body.confirmNew,
          goal: body.goal,
        }),
      })
    case "runs":
      return NextResponse.json({
        runs: await service.runs(ownerEmail, {
          scheduleId: body.scheduleId,
          limit: body.limit,
        }),
      })
    case "delete":
      return NextResponse.json({
        deleted: await service.delete(ownerEmail, body.scheduleId),
      })
    default:
      return NextResponse.json(
        { error: "operation must be create, list, runs, update, or delete" },
        { status: 400 }
      )
  }
}

function scheduleErrorResponse(error: unknown, requestId: string): NextResponse {
  if (error instanceof AgentScheduleInputError) {
    return NextResponse.json({ error: error.message }, { status: 400 })
  }
  if (error instanceof AgentScheduleNotFoundError) {
    return NextResponse.json({ error: error.message }, { status: 404 })
  }
  if (error instanceof AgentScheduleConflictError) {
    // `details` carries the machine-readable `code` ("name_conflict",
    // "possible_duplicate") and the existing schedule's id. Without them the
    // agent could only read prose, and it retried under a new name instead of
    // updating the schedule it already had.
    // `details` first so the error message always wins the `error` key, no
    // matter what a future conflict subtype puts in its bag.
    return NextResponse.json(
      { ...error.details, error: error.message },
      { status: 409 }
    )
  }
  if (error instanceof AgentScheduleQuotaError) {
    return NextResponse.json({ error: error.message }, { status: 429 })
  }
  if (
    error instanceof AgentScheduleUserNotReadyError ||
    error instanceof AgentScheduleNotConfiguredError
  ) {
    return NextResponse.json({ error: error.message }, { status: 503 })
  }
  if (error instanceof AgentScheduleSyncError) {
    log.error("Schedule broker synchronization failure", {
      requestId,
      error: error.message,
    })
    return NextResponse.json({ error: error.message }, { status: 502 })
  }
  log.error("Schedule broker failure", {
    requestId,
    error: error instanceof Error ? error.message : String(error),
  })
  return NextResponse.json(
    { error: "Schedule operation failed" },
    { status: 502 }
  )
}

export async function POST(request: NextRequest) {
  const requestId = generateRequestId()
  const invocation = await verifyAgentInvocationContext(request, {
    // A scheduled run may AUDIT its owner's schedules but never mutate them.
    //
    // Owner-only across the board meant every scheduled job that reviewed its
    // own cadence got a flat 403: one owner's "Weekly Improvement Review" hit
    // it every Friday for a month (08-14, 08-21, 08-28, 09-04), another once on
    // 08-03. Nearly every sibling broker route already accepts both modes.
    //
    // The split, not a blanket widen: an autonomous job that can create or
    // delete schedules is a real privilege escalation, so `create`, `update`
    // and `delete` stay owner-only and are rejected below, AFTER the same
    // token, request-proof and nonce verification. `reportModeMismatch: true`
    // is what makes that ordering safe — it defers the mode decision until
    // after the cryptographic checks (see invocation-context.ts).
    allowedModes: ["owner", "scheduled", "goal"],
    reportModeMismatch: true,
  })
  if (!invocation) {
    log.warn("Schedule broker request has no owner-mode context", { requestId })
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }
  if ("reason" in invocation) {
    log.warn("Schedule broker request used a disallowed invocation mode", {
      requestId,
      mode: invocation.context.mode,
    })
    return NextResponse.json(
      {
        error: "Schedule management requires a live owner-mode turn",
        reason: invocation.reason,
        mode: invocation.context.mode,
      },
      { status: 403 }
    )
  }

  let rawBody: unknown
  try {
    rawBody = await request.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }
  if (!isObject(rawBody)) {
    return NextResponse.json(
      { error: "Request body must be an object" },
      { status: 400 }
    )
  }
  if (hasAuthoritySelector(rawBody)) {
    log.warn(
      "Rejected model-supplied schedule authority selector",
      sanitizeForLogging({
        actorEmail: invocation.actorEmail,
        ownerEmail: invocation.ownerEmail,
        requestId,
      })
    )
    return NextResponse.json(
      { error: "Identity and destination fields are not accepted" },
      { status: 400 }
    )
  }

  if (invocation.mode === "goal" && rawBody.operation === "goal-check") {
    try {
      return NextResponse.json({
        // The goal comes from the signed context, never from the body.
        recorded: await createAgentScheduleService().recordGoalCheck(
          invocation.ownerEmail,
          invocation.goalId,
          rawBody
        ),
      })
    } catch (error) {
      return scheduleErrorResponse(error, requestId)
    }
  }

  if (
    invocation.mode !== "owner" &&
    !isScheduledReadOperation(rawBody.operation)
  ) {
    log.warn("Rejected schedule mutation from a non-owner-mode turn", {
      requestId,
      mode: invocation.mode,
    })
    return NextResponse.json(
      {
        error:
          "Creating, updating, or deleting a schedule requires a live " +
          "owner-mode turn. A scheduled run may only list schedules and read " +
          "their runs.",
        mode: invocation.mode,
      },
      { status: 403 }
    )
  }

  try {
    return await executeScheduleOperation(invocation.ownerEmail, rawBody)
  } catch (error) {
    return scheduleErrorResponse(error, requestId)
  }
}
