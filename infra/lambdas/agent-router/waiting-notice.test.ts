import { describe, expect, test } from "bun:test"
import { createLogger } from "./index"
import type { StreamRequest } from "./live-progress"
import {
  showWaitingNotice,
  takeWaitingNotice,
  type WaitingNoticeDependencies,
} from "./waiting-notice"

const MESSAGE = {
  spaceName: "spaces/dm",
  messageName: "spaces/dm/messages/m1",
  markdown: true,
}
const STREAM = "spaces/dm/streamMessages/s1"

function harness() {
  const rows = new Map<string, Record<string, unknown>>()
  const calls: StreamRequest[] = []
  const state = { now: 1000, fail: false }
  const send = async (command: {
    constructor: { name: string }
    input: { Key?: { sessionId: string }; Item?: Record<string, unknown> }
  }) => {
    const { Key, Item } = command.input
    if (Item) {
      rows.set(String(Item.sessionId), Item)
      return {}
    }
    const row = rows.get(Key?.sessionId ?? "")
    if (command.constructor.name === "DeleteCommand") {
      rows.delete(Key?.sessionId ?? "")
      return { Attributes: row }
    }
    return { Item: row }
  }
  const dependencies: WaitingNoticeDependencies = {
    tableName: "locks",
    client: { send } as unknown as WaitingNoticeDependencies["client"],
    request: async input => {
      calls.push(input)
      if (state.fail) throw new Error("HTTP 500")
      return { name: STREAM, nextChunkToken: `t${calls.length}` }
    },
    log: createLogger({ requestId: "waiting-notice-test" }),
    nowSeconds: () => state.now,
  }
  return { rows, calls, state, dependencies }
}

describe("waiting notice", () => {
  test("is shown once and then handed to the turn", async () => {
    const { calls, rows, dependencies } = harness()
    await showWaitingNotice(MESSAGE, dependencies)
    await showWaitingNotice(MESSAGE, dependencies)

    expect(calls).toHaveLength(1)
    expect(calls[0].body).toEqual({
      referencedMessage: MESSAGE.messageName,
      progressText: "Finishing your other chat first…",
      markupSyntax: "MARKUP_SYNTAX_MARKDOWN",
    })
    expect(await takeWaitingNotice(MESSAGE.messageName, dependencies)).toEqual({
      streamName: STREAM,
      token: "t1",
    })
    expect(rows.size).toBe(0)
  })

  test("is refreshed before Chat ends an idle stream", async () => {
    const { calls, state, dependencies } = harness()
    await showWaitingNotice(MESSAGE, dependencies)
    state.now += 5 * 60
    await showWaitingNotice(MESSAGE, dependencies)

    expect(calls[1]).toMatchObject({
      method: "PATCH",
      body: { nextChunkToken: "t1" },
    })
    expect(
      (await takeWaitingNotice(MESSAGE.messageName, dependencies))?.token
    ).toBe("t2")
  })

  test("is not reused once Chat has ended it", async () => {
    const { state, dependencies } = harness()
    await showWaitingNotice(MESSAGE, dependencies)
    state.now += 10 * 60
    expect(
      await takeWaitingNotice(MESSAGE.messageName, dependencies)
    ).toBeUndefined()
  })

  test("a failure never reaches the turn", async () => {
    const { rows, state, dependencies } = harness()
    state.fail = true
    await showWaitingNotice(MESSAGE, dependencies)
    expect(rows.size).toBe(0)
  })
})
