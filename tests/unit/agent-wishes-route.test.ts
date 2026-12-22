/** @jest-environment node */

import { beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals"

const verifyContextMock = jest.fn<(...args: unknown[]) => Promise<unknown>>()
const valuesMock = jest.fn<(row: unknown) => unknown>()
const executeQueryMock = jest.fn<(query: (db: unknown) => unknown) => unknown>()

jest.mock("@/lib/agent-workspace/invocation-context", () => ({
  verifyAgentInvocationContext: (...args: unknown[]) => verifyContextMock(...args),
}))
jest.mock("@/lib/db/drizzle-client", () => ({
  executeQuery: (query: (db: unknown) => unknown) => executeQueryMock(query),
}))
jest.mock("@/lib/logger", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
  generateRequestId: () => "request-id",
  sanitizeForLogging: (value: unknown) => value,
}))

type Route = typeof import("@/app/api/agent/wishes/route")
let POST: Route["POST"]

const send = (body: unknown) =>
  POST({ json: async () => body } as Parameters<Route["POST"]>[0])

describe("agent wishes route", () => {
  beforeAll(async () => {
    ;({ POST } = await import("@/app/api/agent/wishes/route"))
  })

  beforeEach(() => {
    jest.clearAllMocks()
    verifyContextMock.mockResolvedValue({
      ownerEmail: "person-one@example.test",
      sessionId: "session-1",
    })
    valuesMock.mockReturnValue({ returning: async () => [{ id: 7 }] })
    executeQueryMock.mockImplementation((query) =>
      query({ insert: () => ({ values: valuesMock }) })
    )
  })

  it("saves the wish for the person in the signed invocation", async () => {
    const response = await send({ wish: " See my sub coverage ", note: "" })
    expect(await response.json()).toEqual({ saved: true, wishId: 7 })
    expect(valuesMock).toHaveBeenCalledWith({
      userId: "person-one@example.test",
      sessionId: "session-1",
      wish: "See my sub coverage",
      alreadyPossible: false,
      agentNote: null,
    })
    expect(verifyContextMock).toHaveBeenCalledWith(expect.anything(), {
      allowedModes: ["owner"],
    })
  })

  it("refuses a caller without a signed invocation", async () => {
    verifyContextMock.mockResolvedValue(null)
    expect((await send({ wish: "x" })).status).toBe(403)
    expect(executeQueryMock).not.toHaveBeenCalled()
  })

  it("refuses an empty or oversized wish, or one that names its owner", async () => {
    for (const body of [
      null,
      {},
      { wish: "  " },
      { wish: "x".repeat(4_001) },
      { wish: "x", userId: "person-two@example.test" },
    ]) {
      expect((await send(body)).status).toBe(400)
    }
    expect(executeQueryMock).not.toHaveBeenCalled()
  })

  it("does not say it was saved when the database fails", async () => {
    executeQueryMock.mockImplementation(() => {
      throw new Error("down")
    })
    const response = await send({ wish: "x" })
    expect(response.status).toBe(502)
    expect(await response.json()).not.toHaveProperty("saved")
  })
})
