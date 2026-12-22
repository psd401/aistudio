import { describe, expect, test } from "bun:test"
import {
  TURN_LINE_ENTRY_SECONDS,
  checkTurnLine,
  leaveTurnLine,
  waitInTurnLine,
  type TurnLineClient,
  type TurnLineTarget,
} from "./turn-line"

const LOG = { info: () => {}, warn: () => {} }
const NOW = Date.parse("2026-12-22T18:10:00Z")

/** One DynamoDB row per key, with the two update expressions the line uses. */
function memoryClient() {
  const rows = new Map<string, Record<string, unknown>>()
  const client: TurnLineClient = {
    get: async input => ({ Item: rows.get(input.Key.sessionId ?? "") }),
    update: async input => {
      const id = input.Key.sessionId ?? ""
      const row = { ...rows.get(id) }
      const entry = input.ExpressionAttributeNames["#entry"] ?? ""
      if (input.UpdateExpression.startsWith("SET")) {
        row[entry] = input.ExpressionAttributeValues?.[":entry"]
        row.expiresAt = input.ExpressionAttributeValues?.[":ttl"]
      } else {
        delete row[entry]
      }
      rows.set(id, row)
    },
  }
  return { client, rows }
}

function message(name: string, sentAt?: string): TurnLineTarget {
  return {
    tableName: "locks",
    workspaceLockId: "agent-workspace-owner",
    messageName: `spaces/dm/messages/${name}`,
    sentAt,
  }
}

async function join(client: TurnLineClient, target: TurnLineTarget, at = NOW) {
  await waitInTurnLine(
    client,
    target,
    await checkTurnLine(client, target, LOG, at),
    LOG,
    at
  )
}

describe("turn line", () => {
  test("runs waiting messages oldest first, whatever order they retry in", async () => {
    const { client } = memoryClient()
    const targets = {
      one: message("one", "2026-12-22T18:01:00Z"),
      two: message("two", "2026-12-22T18:02:00Z"),
      three: message("three", "2026-12-22T18:03:00Z"),
    }
    for (const target of [targets.three, targets.one, targets.two]) {
      await join(client, target)
    }
    const ran: string[] = []
    while (ran.length < 3) {
      for (const [name, target] of Object.entries(targets).reverse()) {
        if (ran.includes(name)) continue
        const place = await checkTurnLine(client, target, LOG, NOW)
        if (!place.first) continue
        await leaveTurnLine(client, target, place, LOG)
        ran.push(name)
      }
    }
    expect(ran).toEqual(["one", "two", "three"])
  })

  test("a new message steps aside for one already waiting", async () => {
    const { client } = memoryClient()
    await join(client, message("one", "2026-12-22T18:01:00Z"))
    const place = await checkTurnLine(
      client,
      message("two", "2026-12-22T18:02:00Z"),
      LOG,
      NOW
    )
    expect(place).toMatchObject({ first: false, waiting: false })
  })

  test("an entry that stops retrying no longer holds up the rest", async () => {
    const { client } = memoryClient()
    await join(client, message("lost", "2026-12-22T18:01:00Z"))
    const later = NOW + (TURN_LINE_ENTRY_SECONDS + 1) * 1000
    const next = message("two", "2026-12-22T18:02:00Z")
    expect((await checkTurnLine(client, next, LOG, later)).first).toBe(true)
  })

  test("a message without a timestamp keeps its first place", async () => {
    const { client } = memoryClient()
    const untimed = message("untimed")
    await join(client, untimed)
    const place = await checkTurnLine(client, untimed, LOG, NOW + 30_000)
    expect(place).toEqual({ first: true, waiting: true, sentAtMs: NOW })
  })

  test("messages sent at the same instant never block each other", async () => {
    const { client } = memoryClient()
    const pair = ["one", "two"].map(name =>
      message(name, "2026-12-22T18:01:00Z")
    )
    for (const target of pair) await join(client, target)
    const places = await Promise.all(
      pair.map(target => checkTurnLine(client, target, LOG, NOW))
    )
    expect(places.filter(place => place.first)).toHaveLength(1)
  })

  test("uses its own row, apart from the workspace lock", async () => {
    const { client, rows } = memoryClient()
    await join(client, message("one", "2026-12-22T18:01:00Z"))
    expect([...rows.keys()]).toEqual(["agent-workspace-owner#line"])
  })

  test("a DynamoDB failure lets the message go ahead", async () => {
    const fail = async () => {
      throw new Error("throttled")
    }
    const client: TurnLineClient = { get: fail, update: fail }
    const target = message("one", "2026-12-22T18:01:00Z")
    const place = await checkTurnLine(client, target, LOG, NOW)
    expect(place.first).toBe(true)
    await waitInTurnLine(client, target, place, LOG, NOW)
    await leaveTurnLine(client, target, { ...place, waiting: true }, LOG)
  })
})
