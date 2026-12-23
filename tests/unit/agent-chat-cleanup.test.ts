/**
 * /cleanup in the web app: who may call it, and what it deletes from Google Chat.
 */

const context: { value: { ownerEmail: string; sessionId: string } | null } = { value: null }
jest.mock("@/lib/agent-workspace/invocation-context", () => ({
  verifyAgentInvocationContext: jest.fn(async () => context.value),
}))
jest.mock("@/lib/logger", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }),
  sanitizeForLogging: (value: unknown) => value,
  generateRequestId: () => "rid-test",
}))
const storedToken: { value: { refresh_token: string } | null } = { value: null }
const secretId = jest.fn((email: string, kind: string) => `${kind}/${email}`)
jest.mock("@/lib/agent-workspace/secrets-manager", () => ({
  getSecretJson: jest.fn(async () => storedToken.value),
  workspaceSecretId: (email: string, kind: string) => secretId(email, kind),
}))
const refresh = jest.fn(async (..._args: unknown[]) => ({ access_token: "access" }))
jest.mock("@/lib/agent/workspace-token", () => ({
  getOAuthClient: jest.fn(async () => ({ client_id: "id", client_secret: "secret" })),
  refreshAccessToken: (...args: unknown[]) => refresh(...args),
}))
const inserted: Array<Record<string, unknown>> = []
jest.mock("@/lib/db/drizzle-client", () => ({
  executeQuery: jest.fn(async (build: (db: unknown) => unknown) =>
    build({ insert: () => ({ values: (row: Record<string, unknown>) => inserted.push(row) }) })
  ),
}))
jest.mock("@/lib/db/schema/tables/agent-workspace-consent-nonces", () => ({
  psdAgentWorkspaceConsentNonces: {},
}))
const signed = jest.fn(async (..._args: unknown[]) => "signed token")
jest.mock("@/lib/agent-workspace/consent-token", () => ({
  signConsentToken: (...args: unknown[]) => signed(...args),
}))
jest.mock("@/lib/oauth/issuer-config", () => ({ getIssuerUrl: () => "https://app.example" }))

import type { NextRequest } from "next/server"
import { POST } from "@/app/api/agent/chat-cleanup/route"

const SPACE = "spaces/dm"
const THREAD = `${SPACE}/threads/t1`
const AS_OF = "2026-12-23T12:00:00Z"

type Message = { id: string; thread: string; at: string; type?: "BOT"; locked?: boolean; text?: string }

/** A small Google Chat: deleting with force removes a thread's replies too. */
function chat(messages: Message[], options: { failFirst?: number } = {}) {
  let failures = options.failFirst ?? 0
  const deletes: string[] = []
  global.fetch = jest.fn(async (input: string, init: { method: string }) => {
    const url = new URL(input)
    const reply = (status: number, body: unknown = {}) => ({
      ok: status < 300,
      status,
      json: async () => body,
    })
    if (init.method === "DELETE") {
      if (failures-- > 0) return reply(429)
      const id = url.pathname.split("/").pop() as string
      const index = messages.findIndex((message) => message.id === id)
      if (index < 0) return reply(404)
      const target = messages[index]
      if (target.locked) return reply(403)
      deletes.push(id)
      const isFirst = messages.find(({ thread }) => thread === target.thread) === target
      messages.splice(0, messages.length, ...messages.filter((message) =>
        isFirst ? message.thread !== target.thread : message !== target
      ))
      return reply(200)
    }
    const filter = url.searchParams.get("filter")
    return reply(200, {
      messages: messages
        .filter(({ thread }) => !filter || filter === `thread.name = ${thread}`)
        .map(({ id, thread, at, type, text }) => ({
          name: `${SPACE}/messages/${id}`,
          thread: { name: thread },
          createTime: at,
          sender: { type: type ?? "HUMAN" },
          text,
        })),
    })
  }) as unknown as typeof fetch
  return deletes
}

async function call(body: unknown) {
  const response = await POST({ json: async () => body } as unknown as NextRequest)
  return { status: response.status, body: await response.json() }
}

const remove = { action: "delete", space: SPACE, thread: THREAD, unchangedSince: AS_OF }

beforeEach(() => {
  context.value = { ownerEmail: "examplea@psd401.net", sessionId: "chat-cleanup:users/1" }
  storedToken.value = { refresh_token: "refresh" }
  inserted.length = 0
  refresh.mockClear()
  secretId.mockClear()
})

describe("who may call it", () => {
  it("refuses the agent's own signed turns", async () => {
    const deletes = chat([{ id: "a", thread: THREAD, at: "2026-12-01T00:00:00Z" }])
    context.value = { ownerEmail: "examplea@psd401.net", sessionId: "dm-session-1" }
    expect((await call(remove)).status).toBe(403)
    context.value = null
    expect((await call(remove)).status).toBe(403)
    expect(deletes).toEqual([])
  })

  it.each([
    [{ ...remove, thread: "spaces/other/threads/t1" }],
    [{ ...remove, thread: `${THREAD}/../x` }],
    [{ ...remove, unchangedSince: "" }],
    [{ action: "list", space: "spaces/dm?x" }],
    [{ action: "purge", space: SPACE }],
    [null],
  ])("rejects %j", async (body) => {
    expect((await call(body)).status).toBe(400)
  })
})

describe("permission", () => {
  it("offers a link for its own permission, apart from the agent's", async () => {
    storedToken.value = null
    const { body } = await call({ action: "list", space: SPACE })
    expect(body).toEqual({
      status: "needs-consent",
      url: "https://app.example/agent-connect?token=signed%20token",
    })
    expect(inserted[0]).toMatchObject({ tokenKind: "chat_cleanup", ownerEmail: "examplea@psd401.net" })
    expect(signed.mock.calls[0][0]).toMatchObject({ kind: "chat_cleanup" })
    expect(secretId).toHaveBeenCalledWith("examplea@psd401.net", "chat_cleanup")
  })

  it("asks again when the person took the permission back", async () => {
    refresh.mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "invalid_grant" }))
    expect((await call({ action: "list", space: SPACE })).body.status).toBe("needs-consent")
  })
})

describe("sessions", () => {
  it("lists each once, the longest untouched first", async () => {
    chat([
      { id: "a", thread: THREAD, at: "2026-12-01T00:00:00Z", text: "Hello" },
      { id: "b", thread: `${SPACE}/threads/t2`, at: "2026-12-02T00:00:00Z", text: "Second" },
      { id: "c", thread: THREAD, at: "2026-12-05T00:00:00Z", text: "Reply" },
    ])
    expect((await call({ action: "list", space: SPACE })).body.sessions).toEqual([
      { thread: `${SPACE}/threads/t2`, lastActive: "2026-12-02T00:00:00Z", firstText: "Second" },
      { thread: THREAD, lastActive: "2026-12-05T00:00:00Z", firstText: "Hello" },
    ])
  })

  it("clears one the person started with a single delete, and no other", async () => {
    const other = { id: "z", thread: `${SPACE}/threads/t2`, at: "2026-12-01T00:00:00Z" }
    const messages: Message[] = [
      { id: "a", thread: THREAD, at: "2026-12-01T00:00:00Z" },
      { id: "b", thread: THREAD, at: "2026-12-01T00:01:00Z", type: "BOT" },
      other,
    ]
    const deletes = chat(messages)
    expect((await call(remove)).body).toEqual({ status: "deleted", appMessages: [] })
    expect(deletes).toEqual(["a"])
    expect(messages).toEqual([other])
  })

  it("hands back the app's messages when the agent started it", async () => {
    const deletes = chat([
      { id: "a", thread: THREAD, at: "2026-12-01T00:00:00Z", type: "BOT", locked: true },
      { id: "b", thread: THREAD, at: "2026-12-01T00:01:00Z" },
      { id: "c", thread: THREAD, at: "2026-12-01T00:02:00Z", type: "BOT" },
    ])
    // Replies before the first message, which Chat won't delete while it has any.
    expect((await call(remove)).body).toEqual({
      status: "deleted",
      appMessages: [`${SPACE}/messages/c`, `${SPACE}/messages/a`],
    })
    expect(deletes).toEqual(["b"])
  })

  it("keeps one that was used after the person opened the list", async () => {
    const deletes = chat([
      { id: "a", thread: THREAD, at: "2026-12-01T00:00:00Z" },
      { id: "b", thread: THREAD, at: "2026-12-23T12:00:05Z" },
    ])
    expect((await call(remove)).body.status).toBe("in-use")
    expect(deletes).toEqual([])
  })

  it.each([
    { firstMessage: "can't be deleted", locked: true, status: "in-use", deleted: [] },
    { firstMessage: "is already gone", locked: false, status: "partial", deleted: ["a"] },
  ])("stops when somebody writes meanwhile and the first message $firstMessage", async ({ locked, status, deleted }) => {
    const messages: Message[] = [
      { id: "a", thread: THREAD, at: "2026-12-01T00:00:00Z", locked },
      { id: "b", thread: THREAD, at: "2026-12-01T00:01:00Z" },
    ]
    const deletes = chat(messages)
    const answer = global.fetch
    global.fetch = jest.fn(async (url: string, init: { method: string }) => {
      const response = await answer(url, init)
      if (init.method === "DELETE") {
        messages.push({ id: "c", thread: THREAD, at: "2026-12-23T12:00:05Z" })
      }
      return response
    }) as unknown as typeof fetch
    expect((await call(remove)).body).toEqual({ status, appMessages: [] })
    expect(deletes).toEqual(deleted)
  })

  it("deletes nothing when it can't read the whole session", async () => {
    const methods: string[] = []
    global.fetch = jest.fn(async (_url: string, init: { method: string }) => {
      methods.push(init.method)
      return {
        ok: true,
        status: 200,
        json: async () => ({
          nextPageToken: "more",
          messages: [
            { name: `${SPACE}/messages/a`, thread: { name: THREAD }, createTime: "2026-12-01T00:00:00Z" },
          ],
        }),
      }
    }) as unknown as typeof fetch
    expect((await call(remove)).status).toBe(502)
    expect(methods).not.toContain("DELETE")
  })

  it("says so when a message of the person's own can't be deleted", async () => {
    chat([{ id: "a", thread: THREAD, at: "2026-12-01T00:00:00Z", locked: true }])
    expect((await call(remove)).body.status).toBe("partial")
  })

  it("waits when Google says slow down", async () => {
    jest.useFakeTimers()
    try {
      const deletes = chat([{ id: "a", thread: THREAD, at: "2026-12-01T00:00:00Z" }], { failFirst: 1 })
      const result = call(remove)
      await jest.advanceTimersByTimeAsync(2_000)
      expect((await result).body.status).toBe("deleted")
      expect(deletes).toEqual(["a"])
    } finally {
      jest.useRealTimers()
    }
  })
})
