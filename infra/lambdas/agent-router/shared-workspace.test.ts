import { beforeEach, describe, expect, test } from "bun:test"
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb"
import { agentRouterTestHelpers, createLogger } from "./index"
import {
  closeWorkspaceToJoins,
  conversationKey,
  isSharedLockToken,
  JOIN_WINDOW_SECONDS,
  joinWorkspace,
  keepWorkspaceToSelf,
  leaveWorkspace,
  MAX_CHATS_SIDE_BY_SIDE,
  renewWorkspace,
  runningConversations,
  type SharedWorkspaceOptions,
} from "./shared-workspace"
import { olderTurnIsWaiting, waitInLine } from "./turn-line"

const { acquireWorkspaceForJob, acquireWorkspaceInTurn, tryAcquireSessionLock } =
  agentRouterTestHelpers
const LOG = createLogger({ requestId: "shared-workspace-test" })
const LOCK_ID = "agent-workspace-test"
const LEASE_SECONDS = 1_800

type Row = Record<string, unknown>
interface Expression {
  ExpressionAttributeNames?: Record<string, string>
  ExpressionAttributeValues?: Record<string, unknown>
}

/** One DynamoDB table that evaluates the expressions this code sends. */
class FakeTable {
  readonly rows = new Map<string, Row>()
  now = 100_000

  private parts(path: string, input: Expression): string[] {
    return path
      .split(".")
      .map(part => (part.startsWith("#") ? input.ExpressionAttributeNames![part] : part))
  }

  private read(row: Row | undefined, path: string, input: Expression): unknown {
    if (path.startsWith(":")) return input.ExpressionAttributeValues![path]
    return this.parts(path, input).reduce<unknown>(
      (value, part) => (value as Row | undefined)?.[part],
      row
    )
  }

  private holds(row: Row | undefined, condition: string, input: Expression): boolean {
    return condition.split(" OR ").some(any =>
      any.split(" AND ").every(term => {
        const exists = /^attribute_(not_)?exists\((.+)\)$/.exec(term.trim())
        if (exists) {
          const present = this.read(row, exists[2], input) !== undefined
          return exists[1] ? !present : present
        }
        const [left, operator, right] = term.trim().split(" ")
        const [a, b] = [this.read(row, left, input), this.read(row, right, input)]
        if (a === undefined) return false
        if (operator === "=") return a === b
        return operator === "<" ? Number(a) < Number(b) : Number(a) > Number(b)
      })
    )
  }

  private update(row: Row, expression: string, input: Expression): void {
    const clauses = expression.split(/\b(SET|REMOVE|ADD)\b/).slice(1)
    for (let index = 0; index < clauses.length; index += 2) {
      for (const item of clauses[index + 1].split(",").map(each => each.trim())) {
        const [path, ...rest] = item.split(" ")
        const parts = this.parts(path, input)
        const last = parts.pop()!
        const parent = parts.reduce<Row>((value, part) => value[part] as Row, row)
        const value = this.read(row, rest.at(-1) ?? path, input)
        if (clauses[index] === "REMOVE") delete parent[last]
        else if (clauses[index] === "ADD") parent[last] = Number(parent[last]) + Number(value)
        else parent[last] = value
      }
    }
  }

  readonly client = {
    send: async (command: unknown): Promise<Row> => {
      if (command instanceof GetCommand) {
        return { Item: structuredClone(this.rows.get(String(command.input.Key?.sessionId))) }
      }
      const { input } = command as PutCommand | UpdateCommand | DeleteCommand
      const key = String(
        "Item" in input ? input.Item?.sessionId : "Key" in input && input.Key?.sessionId
      )
      const row = this.rows.get(key)
      if (input.ConditionExpression && !this.holds(row, input.ConditionExpression, input)) {
        throw Object.assign(new Error("condition"), {
          name: "ConditionalCheckFailedException",
        })
      }
      if (command instanceof PutCommand) this.rows.set(key, structuredClone(command.input.Item!))
      if (command instanceof DeleteCommand) this.rows.delete(key)
      if (command instanceof UpdateCommand) {
        const next = row ?? { sessionId: key }
        this.update(next, command.input.UpdateExpression!, command.input)
        this.rows.set(key, next)
      }
      return {}
    },
  } as unknown as SharedWorkspaceOptions["client"]

  options(): SharedWorkspaceOptions {
    return {
      tableName: "locks",
      client: this.client,
      log: LOG,
      leaseSeconds: LEASE_SECONDS,
      nowSeconds: () => this.now,
    }
  }
}

let table: FakeTable
beforeEach(() => {
  table = new FakeTable()
})

const join = (conversationId: string, runtimeSessionId = "runtime-1") =>
  joinWorkspace(LOCK_ID, { conversationId, runtimeSessionId }, table.options())
const leave = (token: string | null) =>
  leaveWorkspace(LOCK_ID, token ?? "", table.options())

describe("chats side by side", () => {
  test("three chats share, and a fourth waits for one to finish", async () => {
    const tokens = [await join("a"), await join("b"), await join("c")]
    expect(tokens.every(token => token && isSharedLockToken(token))).toBe(true)
    expect(tokens).toHaveLength(MAX_CHATS_SIDE_BY_SIDE)
    expect(await join("d")).toBeNull()

    await leave(tokens[0])
    expect(await join("d")).not.toBeNull()
  })

  test("two messages in one chat run one after the other", async () => {
    const first = await join("a")
    await join("b")
    expect(await join("a")).toBeNull()
    await leave(first)
    expect(await join("a")).not.toBeNull()
  })

  test("the last chat out frees the workspace", async () => {
    const [first, second] = [await join("a"), await join("b")]
    await leave(first)
    expect(table.rows.has(LOCK_ID)).toBe(true)
    await leave(first)
    expect(table.rows.get(LOCK_ID)?.memberCount).toBe(1)
    await leave(second)
    expect(table.rows.has(LOCK_ID)).toBe(false)
  })

  test("nobody joins after the window, so the workspace gets saved", async () => {
    await join("a")
    table.now += JOIN_WINDOW_SECONDS
    expect(await join("b")).toBeNull()
  })

  test("a chat never joins a container from before a deploy", async () => {
    await join("a", "runtime-1")
    expect(await join("b", "runtime-2")).toBeNull()
  })

  test("a chat that stops renewing loses its place in the end", async () => {
    const lost = await join("a")
    table.now += LEASE_SECONDS - 1
    expect(await renewWorkspace(LOCK_ID, lost!, table.options())).toBe(true)
    table.now += LEASE_SECONDS + 1
    const next = await join("b")
    expect(next).not.toBeNull()
    expect(await renewWorkspace(LOCK_ID, lost!, table.options())).toBe(false)
    await leave(lost)
    expect(await runningConversations(LOCK_ID, table.options())).toEqual(
      new Set([conversationKey("b")])
    )
  })

  test("only a chat that is alone can keep the workspace to itself", async () => {
    const [first, second] = [await join("a"), await join("b")]
    expect(await keepWorkspaceToSelf(LOCK_ID, first!, table.options())).toBe(false)
    await leave(second)
    expect(await keepWorkspaceToSelf(LOCK_ID, first!, table.options())).toBe(true)
    expect(await join("b")).toBeNull()
    await leave(first)
    expect(await join("b")).not.toBeNull()
  })

  test("everything else that takes the lock waits for all of them", async () => {
    const exclusive = (kind: "turn" | "job") =>
      tryAcquireSessionLock(LOCK_ID, LOG, kind, {
        tableName: "locks",
        // The lock itself uses the wall clock.
        send: command => table.client.send(command),
      })
    table.now = Math.floor(Date.now() / 1000)
    const [first, second] = [await join("a"), await join("b")]
    expect(await exclusive("job")).toBeNull()
    await leave(first)
    expect(await exclusive("turn")).toBeNull()
    await leave(second)
    expect(await exclusive("job")).not.toBeNull()
    expect(await join("c")).toBeNull()
  })

  test("an unreachable table lets nobody in", async () => {
    const options = {
      ...table.options(),
      client: {
        send: async () => {
          throw new Error("down")
        },
      } as unknown as SharedWorkspaceOptions["client"],
    }
    expect(
      await joinWorkspace(
        LOCK_ID,
        { conversationId: "a", runtimeSessionId: "runtime-1" },
        options
      )
    ).toBeNull()
  })
})

describe("the line, with chats side by side", () => {
  const acquire = (name: string, second: number, conversationId: string) =>
    acquireWorkspaceInTurn(
      LOCK_ID,
      {
        name: `spaces/one/messages/${name}`,
        createTime: new Date(Date.UTC(2026, 0, 5, 9, 0, second)).toISOString(),
      },
      LOG,
      {
        turnLine: {
          olderTurnIsWaiting: (id, turn, _log, running) =>
            olderTurnIsWaiting(id, turn, table.options(), running),
          waitInLine: (id, turn) => waitInLine(id, turn, table.options()),
          leaveLine: async () => {},
        },
        tryAcquireSessionLock: async () => {
          throw new Error("this chat may share")
        },
        releaseSessionLock: async (_id, token) => leave(token),
        sharedWorkspace: {
          running: id => runningConversations(id, table.options()),
          join: (id, chat) => joinWorkspace(id, chat, table.options()),
        },
      },
      { conversationId, runtimeSessionId: "runtime-1" }
    )

  test("a second message in a busy chat does not hold up another chat", async () => {
    const first = await acquire("a1", 1, "a")
    await expect(acquire("a2", 2, "a")).rejects.toThrow("another turn")
    expect(isSharedLockToken(await acquire("b1", 3, "b"))).toBe(true)

    // Once chat a is free, its waiting message is the oldest again.
    await leave(first)
    await expect(acquire("c1", 4, "c")).rejects.toThrow("another turn")
  })
})

describe("a background job behind running chats", () => {
  test("stops new chats from joining and starts when they are done", async () => {
    const chat = await join("a")
    const waits: number[] = []
    const token = await acquireWorkspaceForJob(
      async () => (table.rows.has(LOCK_ID) ? null : "job"),
      () => closeWorkspaceToJoins(LOCK_ID, table.options()),
      async ms => {
        waits.push(ms)
        expect(await join("b")).toBeNull()
        if (waits.length === 3) await leave(chat)
      }
    )
    expect(token).toBe("job")
    expect(waits).toHaveLength(3)
  })

  test("gives up in time to tell the person", async () => {
    await join("a")
    let waited = 0
    const token = await acquireWorkspaceForJob(
      async () => null,
      () => closeWorkspaceToJoins(LOCK_ID, table.options()),
      async ms => {
        waited += ms
      }
    )
    expect(token).toBeNull()
    expect(waited).toBe(120_000)
  })

  test("does not wait for anything that is not a chat", async () => {
    table.rows.set(LOCK_ID, { sessionId: LOCK_ID, kind: "job", expiresAt: table.now + 60 })
    let waited = false
    const token = await acquireWorkspaceForJob(
      async () => null,
      () => closeWorkspaceToJoins(LOCK_ID, table.options()),
      async () => {
        waited = true
      }
    )
    expect(token).toBeNull()
    expect(waited).toBe(false)
  })
})
