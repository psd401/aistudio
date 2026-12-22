import { describe, expect, test } from "bun:test"
import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb"
import { agentRouterTestHelpers, createLogger } from "./index"
import {
  leaveLine,
  olderTurnIsWaiting,
  TURN_LINE_PLACE_SECONDS,
  type TurnLineOptions,
  waitInLine,
  type WaitingTurn,
} from "./turn-line"

const {
  acquireWorkspaceInTurn,
  invokeOwnerAgentWithDependencies,
  workspaceRetryDelaySeconds,
} = agentRouterTestHelpers
const LOG = createLogger({ requestId: "turn-line-test" })
const LOCK_ID = "agent-workspace-test"

function turn(name: string, second: number): WaitingTurn {
  return {
    messageName: `spaces/one/messages/${name}`,
    sentAt: new Date(Date.UTC(2026, 0, 5, 9, 0, second)).toISOString(),
  }
}

/** One DynamoDB table, with only the expressions turn-line.ts uses. */
class FakeTable {
  readonly rows = new Map<string, Record<string, unknown>>()
  now = 1_000
  failure?: Error

  readonly client = {
    send: async (command: unknown): Promise<Record<string, unknown>> => {
      if (this.failure) throw this.failure
      if (command instanceof GetCommand) {
        return { Item: this.rows.get(String(command.input.Key?.sessionId)) }
      }
      if (!(command instanceof UpdateCommand)) throw new Error("unexpected")
      const { input } = command
      const key = String(input.Key?.sessionId)
      const place = String(input.ExpressionAttributeNames?.["#place"])
      const row = this.rows.get(key)
      if (input.UpdateExpression?.startsWith("REMOVE")) {
        if (!row || !(place in row)) {
          throw Object.assign(new Error("condition"), {
            name: "ConditionalCheckFailedException",
          })
        }
        const { [place]: _removed, ...rest } = row
        this.rows.set(key, rest)
        return {}
      }
      this.rows.set(key, {
        ...row,
        [place]: input.ExpressionAttributeValues?.[":place"],
        expiresAt: input.ExpressionAttributeValues?.[":rowExpiry"],
      })
      return {}
    },
  } as unknown as TurnLineOptions["client"]

  options(): TurnLineOptions {
    return {
      tableName: "locks",
      client: this.client,
      log: LOG,
      nowSeconds: () => this.now,
    }
  }
}

describe("turn line", () => {
  test("only an older waiting turn goes first", async () => {
    const table = new FakeTable()
    const [first, second, third] = [turn("a", 1), turn("b", 2), turn("c", 3)]
    await waitInLine(LOCK_ID, second, table.options())

    expect(await olderTurnIsWaiting(LOCK_ID, first, table.options())).toBe(false)
    expect(await olderTurnIsWaiting(LOCK_ID, second, table.options())).toBe(false)
    expect(await olderTurnIsWaiting(LOCK_ID, third, table.options())).toBe(true)
    expect(
      await olderTurnIsWaiting("agent-workspace-other", third, table.options())
    ).toBe(false)
  })

  test("a turn that starts gives up its place", async () => {
    const table = new FakeTable()
    await waitInLine(LOCK_ID, turn("a", 1), table.options())
    await leaveLine(LOCK_ID, turn("a", 1), table.options())
    expect(
      await olderTurnIsWaiting(LOCK_ID, turn("b", 2), table.options())
    ).toBe(false)
  })

  test("a turn that never waited leaves no row behind", async () => {
    const table = new FakeTable()
    await leaveLine(LOCK_ID, turn("a", 1), table.options())
    expect(table.rows.size).toBe(0)
  })

  test("a turn that stops retrying loses its place", async () => {
    const table = new FakeTable()
    await waitInLine(LOCK_ID, turn("a", 1), table.options())
    table.now += TURN_LINE_PLACE_SECONDS - 1
    expect(
      await olderTurnIsWaiting(LOCK_ID, turn("b", 2), table.options())
    ).toBe(true)
    table.now += 1
    expect(
      await olderTurnIsWaiting(LOCK_ID, turn("b", 2), table.options())
    ).toBe(false)
  })

  test("a place outlasts the longest retry delay", () => {
    const longest = Math.max(
      ...Array.from({ length: 180 }, (_, attempt) =>
        workspaceRetryDelaySeconds(
          { firstDeferredAt: 0, attempt: attempt + 1 },
          "spaces/one/messages/a"
        )
      )
    )
    expect(TURN_LINE_PLACE_SECONDS).toBeGreaterThan(longest)
  })

  test("messages sent at the same moment still have one order", async () => {
    const table = new FakeTable()
    const [a, b] = [turn("a", 1), turn("b", 1)]
    await waitInLine(LOCK_ID, a, table.options())
    await waitInLine(LOCK_ID, b, table.options())
    const waits = await Promise.all(
      [a, b].map(each => olderTurnIsWaiting(LOCK_ID, each, table.options()))
    )
    expect(waits.filter(Boolean)).toHaveLength(1)
  })

  test("a table error or an unusable time never blocks a turn", async () => {
    const table = new FakeTable()
    await waitInLine(LOCK_ID, turn("a", 1), table.options())
    expect(
      await olderTurnIsWaiting(
        LOCK_ID,
        { messageName: "spaces/one/messages/b", sentAt: "" },
        table.options()
      )
    ).toBe(false)
    table.failure = new Error("table unavailable")
    expect(
      await olderTurnIsWaiting(LOCK_ID, turn("b", 2), table.options())
    ).toBe(false)
    await waitInLine(LOCK_ID, turn("b", 2), table.options())
    await leaveLine(LOCK_ID, turn("b", 2), table.options())
  })
})

describe("taking the workspace", () => {
  test("gives the lock back when an older turn joins meanwhile", async () => {
    const table = new FakeTable()
    const [older, newer] = [turn("a", 1), turn("b", 2)]
    const released: string[] = []
    const acquire = acquireWorkspaceInTurn(
      LOCK_ID,
      { name: newer.messageName, createTime: newer.sentAt },
      LOG,
      {
        turnLine: {
          olderTurnIsWaiting: (id, each) =>
            olderTurnIsWaiting(id, each, table.options()),
          waitInLine: (id, each) => waitInLine(id, each, table.options()),
          leaveLine: (id, each) => leaveLine(id, each, table.options()),
        },
        tryAcquireSessionLock: async () => {
          await waitInLine(LOCK_ID, older, table.options())
          return "newer-lock"
        },
        releaseSessionLock: async (_id, token) => {
          released.push(token)
        },
      }
    )
    await expect(acquire).rejects.toThrow("another turn")
    expect(released).toEqual(["newer-lock"])
    // It kept its own place, so a still newer turn waits behind both.
    await leaveLine(LOCK_ID, older, table.options())
    expect(
      await olderTurnIsWaiting(LOCK_ID, turn("c", 3), table.options())
    ).toBe(true)
  })
})

type OwnerArguments = Parameters<typeof invokeOwnerAgentWithDependencies>

describe("owner turns that arrive while the agent is busy", () => {
  test("run in the order they were sent, whichever retries first", async () => {
    const table = new FakeTable()
    let busy = true
    const ran: string[] = []

    const attempt = async (waiting: WaitingTurn): Promise<void> => {
      const human = {
        chatEvent: { space: { name: "spaces/one", type: "DM" } },
        message: {
          name: waiting.messageName,
          createTime: waiting.sentAt,
          sender: { name: "users/1", email: "owner@example.test" },
        },
        attachments: [],
        isSharedSpace: false,
        senderName: "users/1",
        senderEmail: "owner@example.test",
        senderDisplayName: "Owner",
        messageText: waiting.messageName,
        spaceName: "spaces/one",
        threadName: `spaces/one/threads/${waiting.messageName.slice(-1)}`,
      } as unknown as OwnerArguments[0]
      const user = {
        email: "owner@example.test",
        workspacePrefix: "owner",
      } as unknown as OwnerArguments[1]
      const dependencies = {
        turnLine: {
          olderTurnIsWaiting: (id: string, each: WaitingTurn) =>
            olderTurnIsWaiting(id, each, table.options()),
          waitInLine: (id: string, each: WaitingTurn) =>
            waitInLine(id, each, table.options()),
          leaveLine: (id: string, each: WaitingTurn) =>
            leaveLine(id, each, table.options()),
        },
        fetchChatUploads: async () => {},
        activeJobLockIdentity: async () => null,
        isDuplicateMessage: async () => false,
        releaseMessageClaimForRetry: async () => true,
        tryAcquireSessionLock: async () => (busy ? null : "lock"),
        renewSessionLock: async () => true,
        releaseSessionLock: async () => {},
        renewalScheduler: { start: () => ({}), stop: () => {} },
        invokeAgentCore: async (prompt: string) => {
          ran.push(prompt.slice(-1))
          return { text: "done" }
        },
        sendGoogleChatResponse: async () => {},
      } as unknown as OwnerArguments[4]
      await invokeOwnerAgentWithDependencies(
        human,
        user,
        waiting.messageName,
        LOG,
        dependencies
      ).catch((error: Error) => {
        if (!error.message.includes("another turn")) throw error
      })
    }

    const [b, c, d] = [turn("b", 2), turn("c", 3), turn("d", 4)]
    await attempt(b)
    await attempt(c)
    busy = false
    // The newest arrives just as the agent frees up, then c wakes before b.
    await attempt(d)
    await attempt(c)
    expect(ran).toEqual([])
    await attempt(b)
    await attempt(d)
    await attempt(c)
    await attempt(d)
    expect(ran).toEqual(["b", "c", "d"])
  })
})
