let context:
  | {
      actorEmail: string
      ownerEmail: string
      mode: "owner" | "scheduled" | "goal"
      sessionId?: string
    }
  | null = {
  actorEmail: "owner@psd401.net",
  ownerEmail: "owner@psd401.net",
  mode: "owner",
  sessionId: "session-1",
}

const getMock = jest.fn()
const listMock = jest.fn()
const putMock = jest.fn()
const requestMock = jest.fn()
const canAccessSkillMock = jest.fn()
const brokerConstructorMock = jest.fn()
const executeOpenAiImageOperationMock = jest.fn()
const executeFreshserviceOperationMock = jest.fn()
const executePrrOperationMock = jest.fn()
const executeDeepResearchStartOperationMock = jest.fn()
const executeDeepResearchStatusOperationMock = jest.fn()

jest.mock("@/lib/agent-workspace/invocation-context", () => ({
  verifyAgentInvocationContext: jest.fn(
    async (
      _request: unknown,
      options?: { allowedModes?: readonly string[] }
    ) =>
      context &&
      (!options?.allowedModes ||
        options.allowedModes.includes(context.mode))
        ? context
        : null
  ),
}))
jest.mock("@/lib/agent-credentials/broker", () => {
  class AgentCredentialInputError extends Error {}
  class AgentCredentialNotConfiguredError extends Error {}
  class AgentCredentialBroker {
    constructor() {
      brokerConstructorMock()
      return {
        get: getMock,
        list: listMock,
        put: putMock,
        request: requestMock,
        canAccessSkill: canAccessSkillMock,
      }
    }
  }
  return {
    AgentCredentialBroker,
    AgentCredentialInputError,
    AgentCredentialNotConfiguredError,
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
}))
jest.mock("@/lib/agent-credentials/owner-operation-broker", () => {
  class DeepResearchOperationError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
      readonly activeInteractionId: string | null = null
    ) {
      super(message)
    }
  }
  return {
    DeepResearchOperationError,
    executeDeepResearchStartOperation: (...args: unknown[]) =>
      executeDeepResearchStartOperationMock(...args),
    executeDeepResearchStatusOperation: (...args: unknown[]) =>
      executeDeepResearchStatusOperationMock(...args),
    executeOpenAiImageOperation: (...args: unknown[]) =>
      executeOpenAiImageOperationMock(...args),
    executePlaudOperation: jest.fn(),
    executePsdDataOperation: jest.fn(),
    executeFreshserviceOperation: (...args: unknown[]) =>
      executeFreshserviceOperationMock(...args),
    executePrrOperation: (...args: unknown[]) =>
      executePrrOperationMock(...args),
  }
})

import type { NextRequest } from "next/server"
import { POST } from "@/app/api/agent/credentials/route"
import { AgentCredentialInputError } from "@/lib/agent-credentials/broker"
import { DeepResearchOperationError } from "@/lib/agent-credentials/owner-operation-broker"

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
    sessionId: "session-1",
  }
  brokerConstructorMock.mockClear()
  getMock.mockReset().mockResolvedValue({
    name: "github",
    value: "secret",
    scope: "user",
  })
  listMock.mockReset().mockResolvedValue([])
  putMock.mockReset().mockResolvedValue({
    name: "github",
    action: "created",
  })
  requestMock.mockReset().mockResolvedValue(42)
  canAccessSkillMock.mockReset().mockResolvedValue(true)
  executeOpenAiImageOperationMock.mockReset().mockResolvedValue({
    imageBase64: "aGVsbG8=",
  })
  executeFreshserviceOperationMock.mockReset().mockResolvedValue({
    status: 200,
    ok: true,
    data: { tickets: [] },
  })
  executePrrOperationMock.mockReset().mockResolvedValue({
    status: "ok",
    result: { tools: [] },
  })
  executeDeepResearchStartOperationMock.mockReset().mockResolvedValue({
    interactionId: "interaction-1",
    status: "in_progress",
  })
  executeDeepResearchStatusOperationMock.mockReset().mockResolvedValue({
    interactionId: "interaction-1",
    status: "in_progress",
    elapsedSec: 20,
  })
})

describe("POST /api/agent/credentials", () => {
  it("requires a signed owner or scheduled context", async () => {
    context = null
    const response = await POST(request({ operation: "list" }))
    expect(response.status).toBe(403)
    expect(brokerConstructorMock).not.toHaveBeenCalled()
  })

  it.each(["ownerEmail", "userEmail", "userId"])(
    "rejects model-supplied authority field %s",
    async (field) => {
      const response = await POST(
        request({ operation: "get", name: "github", [field]: "victim" })
      )
      expect(response.status).toBe(400)
      expect(brokerConstructorMock).not.toHaveBeenCalled()
    }
  )

  it.each(["get", "list"])(
    "denies the generic plaintext credential %s oracle",
    async (operation) => {
      const response = await POST(request({ operation, name: "github" }))
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({
        error: "Plaintext credential access is not supported",
      })
      expect(getMock).not.toHaveBeenCalled()
      expect(listMock).not.toHaveBeenCalled()
    }
  )

  it("never returns a reusable credential in a denial", async () => {
    const response = await POST(request({ operation: "get", name: "github" }))
    expect(JSON.stringify(await response.json())).not.toContain("secret")
  })

  it("allows scheduled access checks but forbids scheduled writes and requests", async () => {
    context = {
      actorEmail: "cron@internal",
      ownerEmail: "owner@psd401.net",
      mode: "scheduled",
      sessionId: "schedule-1",
    }
    expect(
      (
        await POST(
          request({
            operation: "check-skill-access",
            capability: "restricted.research",
          })
        )
      ).status
    ).toBe(200)
    expect(
      (
        await POST(
          request({ operation: "put", name: "github", value: "new-secret" })
        )
      ).status
    ).toBe(403)
    expect(
      (
        await POST(
          request({
            operation: "request",
            name: "github",
            reason: "needed",
          })
        )
      ).status
    ).toBe(403)
    expect(putMock).not.toHaveBeenCalled()
    expect(requestMock).not.toHaveBeenCalled()
  })

  it("checks skill access only for the signed owner", async () => {
    const response = await POST(
      request({
        operation: "check-skill-access",
        capability: "restricted.research",
      })
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ granted: true })
    expect(canAccessSkillMock).toHaveBeenCalledWith(
      "owner@psd401.net",
      "restricted.research",
      undefined
    )
  })

  it("denies a capability-gated operation before running it", async () => {
    canAccessSkillMock.mockResolvedValueOnce(false)
    const response = await POST(
      request({
        operation: "openai-image",
        prompt: "a barn",
        size: "auto",
        quality: "auto",
        background: "auto",
      })
    )
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: "Forbidden" })
    expect(canAccessSkillMock).toHaveBeenCalledWith(
      "owner@psd401.net",
      "skill.image-gen",
      undefined
    )
    expect(executeOpenAiImageOperationMock).not.toHaveBeenCalled()
    expect(getMock).not.toHaveBeenCalled()
  })

  it("allows a granted signed owner to run a capability-gated operation", async () => {
    const response = await POST(
      request({
        operation: "openai-image",
        prompt: "a barn",
        size: "1024x1024",
        quality: "high",
        background: "opaque",
        referenceDataUrl: null,
      })
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ imageBase64: "aGVsbG8=" })
    expect(canAccessSkillMock).toHaveBeenCalledWith(
      "owner@psd401.net",
      "skill.image-gen",
      undefined
    )
    expect(executeOpenAiImageOperationMock).toHaveBeenCalledWith({
      ownerEmail: "owner@psd401.net",
      sessionId: "session-1",
      prompt: "a barn",
      size: "1024x1024",
      quality: "high",
      background: "opaque",
      referenceDataUrl: null,
    })
  })
})

describe("POST /api/agent/credentials Deep Research", () => {
  it("runs Deep Research start and status from signed ownership without a capability check", async () => {
    const startResponse = await POST(
      request({
        operation: "deep-research-start",
        prompt: "Research later school start times",
      })
    )
    const statusResponse = await POST(
      request({
        operation: "deep-research-status",
        interactionId: "interaction-1",
      })
    )

    expect(startResponse.status).toBe(200)
    expect(statusResponse.status).toBe(200)
    expect(executeDeepResearchStartOperationMock).toHaveBeenCalledWith({
      ownerEmail: "owner@psd401.net",
      prompt: "Research later school start times",
    })
    expect(executeDeepResearchStatusOperationMock).toHaveBeenCalledWith({
      ownerEmail: "owner@psd401.net",
      interactionId: "interaction-1",
    })
    expect(canAccessSkillMock).not.toHaveBeenCalled()
  })

  it.each([
    ["user_concurrency", "A user run is already active"],
    ["deployment_concurrency", "All deployment slots are active"],
    ["user_budget", "The user hourly budget is exhausted"],
    ["deployment_budget", "The deployment hourly budget is exhausted"],
  ])(
    "surfaces the %s Deep Research denial distinctly",
    async (reason, message) => {
      executeDeepResearchStartOperationMock.mockRejectedValueOnce(
        new DeepResearchOperationError(429, reason, message)
      )

      const response = await POST(
        request({
          operation: "deep-research-start",
          prompt: "Research a district topic",
        })
      )

      expect(response.status).toBe(429)
      expect(await response.json()).toEqual({ error: message, code: reason })
      expect(canAccessSkillMock).not.toHaveBeenCalled()
    }
  )
})

describe("POST /api/agent/credentials Deep Research resume hint", () => {
  it("returns the active run id with a user_concurrency denial", async () => {
    executeDeepResearchStartOperationMock.mockRejectedValueOnce(
      new DeepResearchOperationError(
        429,
        "user_concurrency",
        "Resume it",
        "interaction-active"
      )
    )

    const response = await POST(
      request({
        operation: "deep-research-start",
        prompt: "Research a district topic",
      })
    )

    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({
      error: "Resume it",
      code: "user_concurrency",
      activeInteractionId: "interaction-active",
    })
  })
})

describe("POST /api/agent/credentials Freshservice errors", () => {
  it("returns a specific input error for a rejected Freshservice route", async () => {
    executeFreshserviceOperationMock.mockRejectedValueOnce(
      new AgentCredentialInputError(
        "Freshservice route not allowed: GET /solutions/articles"
      )
    )

    const response = await POST(
      request({
        operation: "freshservice",
        path: "/solutions/articles",
        method: "GET",
      })
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: "Freshservice route not allowed: GET /solutions/articles",
    })
  })
})

describe("POST /api/agent/credentials upstream timeouts", () => {
  // agent_failures 534: the OpenAI image fetch aborted at its 120s timeout, but
  // the route reported the generic 502 "Credential operation failed", which
  // reads as a missing/misconfigured credential and misdirected the triage.
  it("reports an upstream timeout as a timeout, not a credential failure", async () => {
    const timeout = new Error("The operation was aborted due to timeout")
    timeout.name = "TimeoutError"
    executeOpenAiImageOperationMock.mockRejectedValueOnce(timeout)

    const response = await POST(
      request({ operation: "openai-image", prompt: "a chart" })
    )

    expect(response.status).toBe(504)
    expect(await response.json()).toEqual({
      error: "Credential operation timed out waiting for the upstream provider",
      code: "upstream_timeout",
    })
  })

  it("names image generation when an image request fails for another reason", async () => {
    executeOpenAiImageOperationMock.mockRejectedValueOnce(
      new RangeError("Maximum call stack size exceeded")
    )

    const response = await POST(
      request({ operation: "openai-image", prompt: "a chart" })
    )

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({
      error: "Image generation failed",
      code: "image_generation_failed",
    })
  })

  it("keeps the general message for every other operation", async () => {
    executeFreshserviceOperationMock.mockRejectedValueOnce(new Error("boom"))

    const response = await POST(
      request({ operation: "freshservice", method: "GET", path: "/tickets" })
    )

    expect(response.status).toBe(502)
    expect(await response.json()).toMatchObject({ error: "Credential operation failed" })
  })
})

describe("POST /api/agent/credentials prr-mcp", () => {
  const prrBody = {
    operation: "prr-mcp",
    method: "tools/call",
    toolName: "psd_prr_overdue_requests_list",
    toolArgs: { limit: 10 },
  }

  it.each(["owner", "scheduled"] as const)(
    "relays a PRR tool call in %s mode with the signed owner",
    async (mode) => {
      context = { ...context!, mode }
      const response = await POST(request(prrBody))

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        status: "ok",
        result: { tools: [] },
      })
      expect(executePrrOperationMock).toHaveBeenCalledWith({
        ownerEmail: "owner@psd401.net",
        sessionId: "session-1",
        method: "tools/call",
        toolName: "psd_prr_overdue_requests_list",
        toolArgs: { limit: 10 },
      })
      // The caller's own token is the authorization; no capability gate.
      expect(canAccessSkillMock).not.toHaveBeenCalled()
    }
  )

  it("passes a missing-token result through for the skill to act on", async () => {
    executePrrOperationMock.mockResolvedValueOnce({
      status: "needs-auth",
      reason: "PRR personal access token is not stored",
      code: "prr_token_missing",
    })
    const response = await POST(request(prrBody))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      status: "needs-auth",
      code: "prr_token_missing",
    })
  })

  it("rejects an owner selector in the body", async () => {
    const response = await POST(
      request({ ...prrBody, ownerEmail: "someone-else@psd401.net" })
    )
    expect(response.status).toBe(400)
    expect(executePrrOperationMock).not.toHaveBeenCalled()
  })

  it("reports a disallowed PRR tool as a 400 input error", async () => {
    executePrrOperationMock.mockRejectedValueOnce(
      new AgentCredentialInputError("Unsupported PRR tool")
    )
    const response = await POST(
      request({ ...prrBody, toolName: "psd_prr_request_close" })
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: "Unsupported PRR tool" })
  })
})

describe("credential operations on a goal check", () => {
  beforeEach(() => {
    context = {
      actorEmail: "owner@psd401.net",
      ownerEmail: "owner@psd401.net",
      mode: "goal",
      sessionId: "session-1",
    }
  })

  it("refuses a write before it reaches the upstream service", async () => {
    executeFreshserviceOperationMock.mockClear()
    executeOpenAiImageOperationMock.mockClear()
    const ticket = { operation: "freshservice", path: "/api/v2/tickets" }
    expect(
      (await POST(request({ ...ticket, method: "POST", body: {} }))).status
    ).toBe(403)
    expect(
      (await POST(request({ operation: "openai-image", prompt: "x" }))).status
    ).toBe(403)
    expect(executeFreshserviceOperationMock).not.toHaveBeenCalled()
    expect(executeOpenAiImageOperationMock).not.toHaveBeenCalled()
    expect((await POST(request({ ...ticket, method: "GET" }))).status).toBe(200)
  })
})
