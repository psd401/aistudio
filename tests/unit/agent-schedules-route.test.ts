let context:
  | {
      actorEmail: string
      ownerEmail: string
      mode: "owner" | "scheduled" | "consultation" | "email-task" | "goal"
      goalId?: string
    }
  | null = {
  actorEmail: "owner@psd401.net",
  ownerEmail: "owner@psd401.net",
  mode: "owner",
}

const listMock = jest.fn()
const createMock = jest.fn()
const updateMock = jest.fn()
const deleteMock = jest.fn()
const runsMock = jest.fn()
const recordGoalCheckMock = jest.fn()
const getSettingMock = jest.fn()
const serviceFactoryMock = jest.fn(() => ({
  list: listMock,
  create: createMock,
  update: updateMock,
  delete: deleteMock,
  runs: runsMock,
  recordGoalCheck: recordGoalCheckMock,
}))

jest.mock("@/lib/settings-manager", () => ({
  getSetting: (key: string) => getSettingMock(key),
}))

jest.mock("@/lib/agent-workspace/invocation-context", () => ({
  verifyAgentInvocationContext: jest.fn(
    async (
      _request: unknown,
      options?: {
        allowedModes?: readonly string[]
        reportModeMismatch?: boolean
      }
    ) => {
      if (!context) return null
      if (
        !options?.allowedModes ||
        options.allowedModes.includes(context.mode)
      ) {
        return context
      }
      return options.reportModeMismatch
        ? { reason: "mode_not_allowed", context }
        : null
    }
  ),
}))
jest.mock("@/lib/agent-schedules/service", () => {
  class AgentScheduleConflictError extends Error {}
  class AgentScheduleNotConfiguredError extends Error {}
  class AgentScheduleNotFoundError extends Error {}
  class AgentScheduleQuotaError extends Error {}
  class AgentScheduleSyncError extends Error {}
  class AgentScheduleUserNotReadyError extends Error {}
  return {
    AgentScheduleConflictError,
    AgentScheduleNotConfiguredError,
    AgentScheduleNotFoundError,
    AgentScheduleQuotaError,
    AgentScheduleSyncError,
    AgentScheduleUserNotReadyError,
    createAgentScheduleService: () => serviceFactoryMock(),
  }
})
jest.mock("@/lib/logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
  generateRequestId: () => "request-test",
  sanitizeForLogging: (value: unknown) => value,
}))

import type { NextRequest } from "next/server"
import { AgentScheduleConflictError } from "@/lib/agent-schedules/service"
import { POST } from "@/app/api/agent/schedules/route"

function request(body: unknown): NextRequest {
  return {
    headers: { get: () => null },
    json: async () => body,
  } as unknown as NextRequest
}

beforeEach(() => {
  context = {
    actorEmail: "owner@psd401.net",
    ownerEmail: "owner@psd401.net",
    mode: "owner",
  }
  serviceFactoryMock.mockClear()
  listMock.mockReset().mockResolvedValue([])
  createMock.mockReset().mockResolvedValue({ scheduleId: "schedule-1" })
  updateMock.mockReset().mockResolvedValue({ scheduleId: "schedule-1" })
  deleteMock.mockReset().mockResolvedValue("schedule-1")
  runsMock.mockReset().mockResolvedValue([])
  recordGoalCheckMock.mockReset().mockResolvedValue({ scheduleId: "goal-1" })
  getSettingMock.mockReset().mockResolvedValue("true")
})

describe("POST /api/agent/schedules", () => {
  it("keeps failed invocation verification opaque", async () => {
    context = null
    const response = await POST(request({ operation: "create" }))

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: "Forbidden" })
    expect(serviceFactoryMock).not.toHaveBeenCalled()
  })

  it.each(["create", "update", "delete"])(
    "refuses %s from a scheduled run without weakening the crypto ordering",
    async (operation) => {
      context = {
        actorEmail: "owner@psd401.net",
        ownerEmail: "owner@psd401.net",
        mode: "scheduled",
      }
      const response = await POST(request({ operation }))

      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toEqual({
        error:
          "Creating, updating, or deleting a schedule requires a live " +
          "owner-mode turn. A scheduled run may only list schedules and read " +
          "their runs.",
        mode: "scheduled",
      })
      expect(serviceFactoryMock).not.toHaveBeenCalled()
    }
  )

  it.each(["list", "runs"])(
    "lets a scheduled run audit its own schedules via %s",
    async (operation) => {
      context = {
        actorEmail: "owner@psd401.net",
        ownerEmail: "owner@psd401.net",
        mode: "scheduled",
      }
      const response = await POST(request({ operation }))

      expect(response.status).toBe(200)
      expect(serviceFactoryMock).toHaveBeenCalled()
    }
  )

  it.each(["consultation", "email-task"])(
    "still reports a plain mode mismatch for %s",
    async (mode) => {
      context = {
        actorEmail: "owner@psd401.net",
        ownerEmail: "owner@psd401.net",
        mode: mode as "consultation" | "email-task",
      }
      const response = await POST(request({ operation: "list" }))

      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toEqual({
        error: "Schedule management requires a live owner-mode turn",
        reason: "mode_not_allowed",
        mode,
      })
      expect(serviceFactoryMock).not.toHaveBeenCalled()
    }
  )

  it("rejects a scheduled mutation before any authority selector is read", async () => {
    context = {
      actorEmail: "owner@psd401.net",
      ownerEmail: "owner@psd401.net",
      mode: "scheduled",
    }
    // The authority-selector guard runs first and is unchanged: a scheduled
    // turn cannot use a rejected mutation to probe for it either way.
    const response = await POST(
      request({ operation: "delete", ownerEmail: "victim@psd401.net" })
    )

    expect(response.status).toBe(400)
    expect(deleteMock).not.toHaveBeenCalled()
  })

  it.each([
    "ownerEmail",
    "userEmail",
    "userId",
    "googleIdentity",
    "dmSpaceName",
    "workspacePrefix",
  ])("rejects model-supplied authority field %s", async (field) => {
    const response = await POST(
      request({ operation: "create", [field]: "attacker-selected" })
    )
    expect(response.status).toBe(400)
    expect(serviceFactoryMock).not.toHaveBeenCalled()
  })

  it("passes only the signed owner to list", async () => {
    const response = await POST(request({ operation: "list" }))
    expect(response.status).toBe(200)
    expect(listMock).toHaveBeenCalledWith("owner@psd401.net")
  })

  it("passes schedule spec with the signed owner to create", async () => {
    const spec = {
      operation: "create",
      name: "Morning brief",
      prompt: "Summarize my day",
      cron: "0 8 * * *",
      timezone: "America/Los_Angeles",
      disabled: false,
    }
    const response = await POST(request(spec))
    expect(response.status).toBe(201)
    expect(createMock).toHaveBeenCalledWith("owner@psd401.net", {
      name: spec.name,
      prompt: spec.prompt,
      cron: spec.cron,
      timezone: spec.timezone,
      disabled: false,
      confirmNew: undefined,
    })
  })

})

describe("POST /api/agent/schedules duplicate refusals", () => {
  it("forwards confirmNew so a deliberate second copy can be created", async () => {
    const response = await POST(
      request({
        operation: "create",
        name: "Morning brief",
        prompt: "Summarize my day",
        cron: "0 8 * * *",
        confirmNew: true,
      })
    )
    expect(response.status).toBe(201)
    expect(createMock).toHaveBeenCalledWith(
      "owner@psd401.net",
      expect.objectContaining({ confirmNew: true })
    )
  })

  it("forwards confirmNew on update, which is refused the same way", async () => {
    const response = await POST(
      request({
        operation: "update",
        scheduleId: "schedule-1",
        enabled: true,
        confirmNew: true,
      })
    )
    expect(response.status).toBe(200)
    expect(updateMock).toHaveBeenCalledWith(
      "owner@psd401.net",
      expect.objectContaining({ confirmNew: true })
    )
  })

  it("returns conflict details so the agent can update instead of renaming", async () => {
    // The whole point of #1889: a prose-only 409 is what let the agent retry
    // under a new name. The code and the existing id must reach the caller.
    const conflict = Object.assign(
      new AgentScheduleConflictError("A schedule named \"Morning brief\" already exists"),
      {
        details: {
          code: "name_conflict",
          existingScheduleId: "schedule-1",
        },
      }
    )
    createMock.mockRejectedValue(conflict)

    const response = await POST(
      request({
        operation: "create",
        name: "Morning brief",
        prompt: "Summarize my day",
        cron: "0 8 * * *",
      })
    )

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({
      error: 'A schedule named "Morning brief" already exists',
      code: "name_conflict",
      existingScheduleId: "schedule-1",
    })
  })

  it("still answers 409 for a conflict that carries no details", async () => {
    createMock.mockRejectedValue(
      new AgentScheduleConflictError("Legacy schedules contain duplicate names")
    )

    const response = await POST(
      request({
        operation: "create",
        name: "Morning brief",
        prompt: "Summarize my day",
        cron: "0 8 * * *",
      })
    )

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({
      error: "Legacy schedules contain duplicate names",
    })
  })
})

describe("goals on POST /api/agent/schedules", () => {
  const goal = { outcome: "Everyone replied", doneWhen: "Five replies" }

  it("creates a goal only while an administrator has goals turned on", async () => {
    const create = { operation: "create", name: "Replies", cron: "0 9 * * *", goal }
    expect((await POST(request(create))).status).toBe(201)
    expect(getSettingMock).toHaveBeenCalledWith("AGENT_GOALS_ENABLED")
    expect(createMock).toHaveBeenCalledWith(
      "owner@psd401.net",
      expect.objectContaining({ goal })
    )

    createMock.mockClear()
    getSettingMock.mockResolvedValue(null)
    const off = await POST(request(create))
    expect(off.status).toBe(403)
    await expect(off.json()).resolves.toMatchObject({ code: "goals_off" })
    expect(createMock).not.toHaveBeenCalled()
  })

  it("lets a goal check record on its own signed goal and nothing else", async () => {
    context = { ...context!, mode: "goal", goalId: "goal-1" }
    const response = await POST(
      request({ operation: "goal-check", scheduleId: "goal-2", progress: "3 of 5" })
    )
    expect(response.status).toBe(200)
    expect(recordGoalCheckMock).toHaveBeenCalledWith(
      "owner@psd401.net",
      "goal-1",
      expect.objectContaining({ progress: "3 of 5" })
    )
    for (const operation of ["create", "update", "delete"]) {
      expect((await POST(request({ operation }))).status).toBe(403)
    }
  })

  it.each([
    ["owner", 400],
    ["scheduled", 403],
  ] as const)(
    "refuses goal-check in %s mode",
    async (mode, status) => {
      context = { ...context!, mode }
      const response = await POST(request({ operation: "goal-check" }))
      expect(response.status).toBe(status)
      expect(recordGoalCheckMock).not.toHaveBeenCalled()
    }
  )
})
