import { afterEach, describe, expect, test } from "bun:test"
import { agentRouterTestHelpers, createLogger } from "./index"
import {
  isRealChatMessageName,
  LiveProgress,
  progressStepTitle,
  readStopRequest,
  type StreamRequest,
} from "./live-progress"

const LOG = createLogger({ requestId: "live-progress-test" })
const STREAM = "spaces/one/streamMessages/s1"
const URL_BASE = `https://chat.googleapis.com/v1/${STREAM}`

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
  }
}

/** Google's side: hands out a new token per change and refuses a stale one. */
class FakeChat {
  readonly calls: StreamRequest[] = []
  readonly failures: Array<{ match: RegExp; error: Error }> = []
  stopPressed = false
  stopCalls = 0
  stopAnswers: boolean[] = []
  private token = 0

  request = async (input: StreamRequest): Promise<Record<string, unknown>> => {
    this.calls.push(input)
    const index = this.failures.findIndex(({ match }) =>
      match.test(`${input.method} ${input.url}`)
    )
    if (index !== -1) throw this.failures.splice(index, 1)[0].error
    if (input.method === "DELETE") return {}
    const sent = input.body?.chunkToken ?? input.body?.nextChunkToken
    if (this.token > 0 && sent !== `t${this.token}`) throw new HttpError(400)
    this.token += 1
    return { name: STREAM, nextChunkToken: `t${this.token}` }
  }

  named(part: string): StreamRequest[] {
    return this.calls.filter(({ method, url }) =>
      `${method} ${url}`.includes(part)
    )
  }
}

const open: LiveProgress[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map(live => live.discard()))
})

function start(chat: FakeChat, isPrivate = false): LiveProgress {
  const live = new LiveProgress("spaces/one", "spaces/one/messages/m1", {
    request: chat.request,
    isPrivate,
    isStopRequested: async () => chat.stopPressed,
    stopTurn: async () => {
      chat.stopCalls += 1
      return chat.stopAnswers.shift() ?? true
    },
    log: LOG,
  })
  open.push(live)
  return live
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe("live message", () => {
  test("continues the message shown while the turn waited", async () => {
    const chat = new FakeChat()
    const { nextChunkToken } = await chat.request({ method: "POST", url: "create" })
    const live = new LiveProgress("spaces/one", "spaces/one/messages/m1", {
      request: chat.request,
      isStopRequested: async () => false,
      stopTurn: async () => true,
      resume: async () => ({ streamName: STREAM, token: String(nextChunkToken) }),
      log: LOG,
    })
    open.push(live)

    expect(await live.finish("Done.")).toBe(true)
    expect(chat.named("POST https://chat.googleapis.com/v1/spaces/one/streamMessages"))
      .toHaveLength(1)
    expect(chat.named(":commit")).toHaveLength(1)
  })

  test("starts a new message when the waiting one is gone", async () => {
    const chat = new FakeChat()
    chat.failures.push({ match: /^PATCH/, error: new HttpError(404) })
    const live = new LiveProgress("spaces/one", "spaces/one/messages/m1", {
      request: chat.request,
      isStopRequested: async () => false,
      stopTurn: async () => true,
      resume: async () => ({ streamName: STREAM, token: "old" }),
      log: LOG,
    })
    open.push(live)

    expect(await live.finish("Done.")).toBe(true)
    expect(chat.named("DELETE")).toHaveLength(1)
  })

  test("starts under the person's message and becomes the reply", async () => {
    const chat = new FakeChat()
    const live = start(chat)
    const card = { cardId: "c1", card: { sections: [] } }
    live.onAgentEvent({ type: "progress", tool: "web_search" })
    expect(await live.finish("The answer", [{ card }])).toBe(true)
    expect(chat.calls[0]).toEqual({
      method: "POST",
      url: "https://chat.googleapis.com/v1/spaces/one/streamMessages",
      body: {
        referencedMessage: "spaces/one/messages/m1",
        progressText: "Getting ready…",
        markupSyntax: "MARKUP_SYNTAX_CHAT",
      },
    })
    expect(chat.calls.at(-1)).toEqual({
      method: "POST",
      url: `${URL_BASE}:commit`,
      body: {
        chunkToken: "t1",
        streamContentChunks: [
          { step: { title: "Getting ready" } },
          { step: { title: "Searching the web" } },
          { text: "The answer" },
          { card },
        ],
      },
    })
    await live.discard()
    expect(chat.named("DELETE")).toHaveLength(0)
  })

  test("groups a burst of steps into one update and passes the token on", async () => {
    const chat = new FakeChat()
    const live = start(chat)
    live.onAgentEvent({ type: "start", stoppable: true })
    live.onAgentEvent({ type: "progress", tool: "read" })
    live.onAgentEvent({ type: "progress", tool: "read" })
    live.onAgentEvent({ type: "progress", tool: "exec", skill: "psd-workspace" })
    await wait(1_300)
    const appends = chat.named(":append")
    expect(appends).toHaveLength(1)
    expect(appends[0].body).toEqual({
      chunkToken: "t1",
      progressText: "Working in Google Workspace…",
      streamContentChunks: [
        { step: { title: "Getting ready" } },
        { step: { title: "Reading a file" } },
        { step: { title: "Working in Google Workspace" } },
      ],
    })
    live.onAgentEvent({ type: "heartbeat", elapsed_s: 125 })
    await wait(1_300)
    expect(chat.named("PATCH")[0]).toEqual({
      method: "PATCH",
      url: `${URL_BASE}?updateMask=progressText`,
      body: {
        nextChunkToken: "t2",
        progressText: "Working in Google Workspace… (2 min so far)",
      },
    })
    expect(await live.finish("Done")).toBe(true)
    expect(chat.calls.at(-1)?.body?.chunkToken).toBe("t3")
  })

  test("a rate-limited update is sent again with the same token", async () => {
    const chat = new FakeChat()
    chat.failures.push({ match: /:append/, error: new HttpError(429) })
    const live = start(chat)
    live.onAgentEvent({ type: "progress", tool: "read" })
    await wait(2_600)
    const appends = chat.named(":append")
    expect(appends).toHaveLength(2)
    expect(appends[1].body).toEqual(appends[0].body)
    expect(await live.finish("Done")).toBe(true)
  })

  test("a lost update removes the live message and leaves posting to the caller", async () => {
    const chat = new FakeChat()
    chat.failures.push({ match: /:append/, error: new Error("socket hang up") })
    const live = start(chat)
    live.onAgentEvent({ type: "progress", tool: "read" })
    await wait(1_300)
    expect(await live.finish("Done")).toBe(false)
    expect(chat.named(":commit")).toHaveLength(0)
    expect(chat.named(`DELETE ${URL_BASE}`)).toHaveLength(1)
  })

  test("a space that refuses streams costs one call and nothing else", async () => {
    const chat = new FakeChat()
    chat.failures.push({ match: /streamMessages$/, error: new HttpError(400) })
    const live = start(chat)
    live.onAgentEvent({ type: "progress", tool: "read" })
    expect(await live.finish("Done")).toBe(false)
    expect(chat.calls).toHaveLength(1)
  })

  test("a refused commit is removed so the reply is not shown twice", async () => {
    const chat = new FakeChat()
    chat.failures.push({ match: /:commit/, error: new HttpError(400) })
    const live = start(chat)
    expect(await live.finish("Done")).toBe(false)
    expect(chat.named("DELETE")).toHaveLength(1)
  })
})

describe("Stop", () => {
  test("is sent once the runtime can take it, and retried until it does", async () => {
    const chat = new FakeChat()
    chat.stopPressed = true
    chat.stopAnswers = [false, true]
    const live = start(chat)
    await wait(2_200)
    expect(chat.stopCalls).toBe(0)
    live.onAgentEvent({ type: "start", stoppable: true })
    await wait(4_200)
    expect(chat.stopCalls).toBe(2)
    expect(chat.named("PATCH").at(-1)?.body?.progressText).toBe("Stopping…")
    expect(await live.finish("Stopped.")).toBe(true)
  }, 10_000)

  test("is never sent to an image that would read it as a message", async () => {
    const chat = new FakeChat()
    chat.stopPressed = true
    const live = start(chat)
    live.onAgentEvent({ type: "start" })
    await wait(2_300)
    expect(chat.stopCalls).toBe(0)
  })

  const metadata = { cancelStream: { streamMessage: STREAM } }

  test("is read from both event shapes, ahead of any lock", () => {
    const expected = { streamName: STREAM, userEmail: "user@psd401.net" }
    const user = { email: "User@psd401.net" }
    const shapes = [
      { chat: { user, systemCommandPayload: { systemCommandMetadata: metadata } } },
      { type: "SYSTEM_COMMAND", user, systemCommandMetadata: metadata },
    ]
    for (const raw of shapes) {
      expect(readStopRequest(raw)).toEqual(expected)
      expect(agentRouterTestHelpers.normalizeChatEvent(raw)).toMatchObject({
        type: "STOP_REQUESTED",
        stopRequest: expected,
      })
    }
  })

  test("ignores anything that does not name a stream and a person", () => {
    expect(readStopRequest({ type: "MESSAGE" })).toBeNull()
    expect(
      readStopRequest({ type: "SYSTEM_COMMAND", systemCommandMetadata: metadata })
    ).toBeNull()
    expect(
      readStopRequest({
        type: "SYSTEM_COMMAND",
        user: { email: "a@psd401.net" },
        systemCommandMetadata: { cancelStream: { streamMessage: "spaces/one" } },
      })
    ).toBeNull()
  })

  test("only counts when the turn's own sender pressed it", async () => {
    const previous = process.env.SESSION_LOCKS_TABLE
    process.env.SESSION_LOCKS_TABLE = "locks"
    try {
      const rows = new Map<string, Record<string, unknown>>()
      await agentRouterTestHelpers.saveStopRequest(
        { streamName: STREAM, userEmail: "user@psd401.net" },
        LOG,
        async command => {
          const item = command.input.Item ?? {}
          rows.set(String(item.sessionId), item)
        }
      )
      const asked = (stream: string, email: string) =>
        agentRouterTestHelpers.isStopRequestedBy(stream, email, async command => ({
          Item: rows.get(String(command.input.Key?.sessionId)),
        }))
      expect(await asked(STREAM, "User@psd401.net")).toBe(true)
      expect(await asked(STREAM, "other@psd401.net")).toBe(false)
      expect(await asked(`${STREAM}2`, "user@psd401.net")).toBe(false)
    } finally {
      if (previous === undefined) delete process.env.SESSION_LOCKS_TABLE
      else process.env.SESSION_LOCKS_TABLE = previous
    }
  })
})

describe("what people see", () => {
  test("steps are fixed text, whatever the runtime reports", () => {
    expect(progressStepTitle({ tool: "exec", skill: "chat-chart" })).toBe(
      "Drawing a chart"
    )
    for (const event of [
      { tool: "exec" },
      { tool: "exec", skill: "salary-review-for-pat" },
      { tool: "constructor" },
      {},
    ]) {
      expect(progressStepTitle(event)).toBeUndefined()
    }
  })

  test("the agent's own label shows in a private conversation only", () => {
    const event = { tool: "exec", label: "Read tomorrow's calendar" }
    expect(progressStepTitle(event, true)).toBe("Read tomorrow's calendar")
    expect(progressStepTitle(event)).toBeUndefined()
    expect(progressStepTitle({ tool: "read", label: " " }, true)).toBe("Reading a file")
  })

  test("work that has no words adds no step and keeps the last status", async () => {
    const chat = new FakeChat()
    const live = start(chat)
    live.onAgentEvent({ type: "progress", tool: "web_search" })
    live.onAgentEvent({ type: "progress", tool: "process" })
    await wait(1_300)
    expect(chat.named(":append")[0].body).toEqual({
      chunkToken: "t1",
      progressText: "Searching the web…",
      streamContentChunks: [
        { step: { title: "Getting ready" } },
        { step: { title: "Searching the web" } },
      ],
    })
  })

  test("the live message shows the label only when it is private", async () => {
    for (const isPrivate of [true, false]) {
      const chat = new FakeChat()
      const live = start(chat, isPrivate)
      live.onAgentEvent({ type: "progress", tool: "exec", label: "Read the list" })
      expect(await live.finish("Done", [])).toBe(true)
      const sent = JSON.stringify(chat.calls)
      expect(sent.includes("Read the list")).toBe(isPrivate)
    }
  })

  test("a step is sent before the agent has done anything", async () => {
    const chat = new FakeChat()
    start(chat)
    await wait(1_300)
    expect(chat.named(":append")[0].body).toEqual({
      chunkToken: "t1",
      progressText: "Getting ready…",
      streamContentChunks: [{ step: { title: "Getting ready" } }],
    })
  })

  test("a card click has no message to reply to", () => {
    expect(isRealChatMessageName("spaces/a/messages/b.c")).toBe(true)
    expect(isRealChatMessageName("spaces/a/messages/b/clicks/f00")).toBe(false)
    expect(isRealChatMessageName(undefined)).toBe(false)
  })

  test("a reply with buttons under it finishes the live message", async () => {
    const calls: string[] = []
    const live = {
      markdown: false,
      finish: async () => {
        calls.push("finish")
        return true
      },
      discard: async () => {
        calls.push("discard")
      },
    }
    const { finishLiveReply } = agentRouterTestHelpers
    expect(await finishLiveReply(live, "spaces/one", "Hello", LOG)).toBe(true)
    const { recomposeRichText } = await import("./rich-envelope")
    const withButtons = recomposeRichText("Hello", {
      accessoryWidgets: [{ buttonList: { buttons: [] } }],
    })
    expect(await finishLiveReply(live, "spaces/one", withButtons, LOG)).toBe(true)
    expect(calls).toEqual(["finish", "finish"])
    expect(await finishLiveReply(undefined, "spaces/one", "Hello", LOG)).toBe(false)
    // A stream's markup is fixed at the start, so the other kind can't use it.
    expect(await finishLiveReply(live, "spaces/one", "# Hi", LOG, true)).toBe(false)
    expect(calls).toEqual(["finish", "finish", "discard"])
  })

  test("the runtime's events reach the live message and the result still wins", async () => {
    const events = [
      { type: "start", stoppable: true },
      { type: "progress", tool: "read" },
      { type: "heartbeat", elapsed_s: 30 },
      { result: "Done", metadata: {} },
    ]
    async function* body() {
      for (const event of events) {
        yield new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)
      }
    }
    const seen: unknown[] = []
    const result = await agentRouterTestHelpers.consumeAgentCoreStream(
      { body: body() },
      LOG,
      event => seen.push(event.type)
    )
    expect(result?.result).toBe("Done")
    expect(seen).toEqual(["start", "progress", "heartbeat"])
  })
})
