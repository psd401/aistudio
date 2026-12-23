import { describe, expect, test } from "bun:test"
import {
  isCleanupCommand,
  readCleanupClick,
  runCleanupStep,
  type CleanupDependencies,
  type CleanupStep,
} from "./chat-cleanup"
import { agentRouterTestHelpers, createLogger } from "./index"

const LOG = createLogger({ requestId: "cleanup-test" })
const { handleSessionCleanup, normalizeChatEvent } = agentRouterTestHelpers

const NOW = Date.parse("2026-12-23T12:00:00Z")
const SPACE = "spaces/dm"
const CARD = { space: SPACE, thread: `${SPACE}/threads/here`, cardMessage: `${SPACE}/messages/card` }

type Json = Record<string, unknown>
type ChatCall = Parameters<CleanupDependencies["request"]>[0]

function session(id: string, daysAgo: number, firstText = `first words ${id}`) {
  return {
    thread: `${SPACE}/threads/${id}`,
    lastActive: new Date(NOW - daysAgo * 86_400_000).toISOString(),
    firstText,
  }
}

function setup(
  answer: (body: Json) => Json | Promise<Json>,
  chat: (call: ChatCall) => Json = () => ({})
) {
  const appCalls: Json[] = []
  const chatCalls: ChatCall[] = []
  const waits: number[] = []
  const dependencies: CleanupDependencies = {
    callApp: async body => {
      appCalls.push(body)
      return answer(body)
    },
    request: async call => {
      chatCalls.push(call)
      return chat(call)
    },
    now: () => NOW,
    sleep: async ms => void waits.push(ms),
    warn: () => undefined,
  }
  const shown = () =>
    JSON.stringify(chatCalls.findLast(({ body }) => body)?.body)
  return { appCalls, chatCalls, waits, dependencies, shown }
}

/** The parameters of the button with this text, in the last card shown. */
function buttonParameters(chatCalls: ChatCall[], text: RegExp) {
  const widgets = (chatCalls.findLast(({ body }) => body)?.body as {
    cardsV2: Array<{ card: { sections: Array<{ widgets: Json[] }> } }>
  }).cardsV2[0].card.sections[0].widgets
  const all = widgets.flatMap(
    widget =>
      (widget.buttonList as { buttons: Array<{ text: string; onClick: { action: { parameters: Array<{ key: string; value: string }> } } }> })
        ?.buttons ?? []
  )
  return all.find(button => text.test(button.text))!.onClick.action.parameters
}

function checkboxes(chatCalls: ChatCall[]) {
  const { cardsV2 } = chatCalls.at(-1)?.body as {
    cardsV2: Array<{ card: { sections: Array<{ widgets: Json[] }> } }>
  }
  const picker = cardsV2[0].card.sections[0].widgets.find(widget => widget.selectionInput)
  return (picker!.selectionInput as {
    items: Array<{ text: string; value: string; selected: boolean }>
  }).items
}

describe("what counts as /cleanup", () => {
  test("the registered command, or the word on its own", () => {
    expect(isCleanupCommand({ slashCommand: { commandId: "8" } })).toBe(true)
    expect(isCleanupCommand({ text: " /Cleanup " })).toBe(true)
    expect(isCleanupCommand({ slashCommand: { commandId: "5" }, text: "/cleanup" })).toBe(false)
    expect(isCleanupCommand({ text: "/cleanup my inbox" })).toBe(false)
  })

  test("another card's button is not a cleanup step", () => {
    expect(readCleanupClick({ parameters: [{ key: "intent", value: "answer" }] })).toBeUndefined()
  })
})

describe("listing", () => {
  test("offers old sessions by title, and leaves out this one and recent ones", async () => {
    const { chatCalls, dependencies } = setup(
      () => ({
        sessions: [session("old", 20), session("week", 3), session("here", 9), session("busy", 0.01)],
      }),
      ({ method }) =>
        method === "GET"
          ? { threads: [{ name: `${SPACE}/threads/old`, threadMetadata: { title: "Bus routes" } }] }
          : {}
    )
    await runCleanupStep({ space: SPACE, thread: CARD.thread }, { step: "list" }, dependencies)

    expect(chatCalls.at(-1)?.method).toBe("POST")
    expect(checkboxes(chatCalls)).toEqual([
      { text: "Bus routes (Dec 3)", value: "old Bus routes (Dec 3)", selected: true },
      { text: "first words week (Dec 20)", value: "week first words week (Dec 20)", selected: false },
    ])
  })

  test("a full list of long, emoji titles fits in one message", async () => {
    const sessions = Array.from({ length: 60 }, (_, index) =>
      session(`s${index}`, 20, "👩‍🏫 ".repeat(40))
    )
    const { chatCalls, dependencies } = setup(() => ({ sessions }))
    await runCleanupStep(CARD, { step: "list" }, dependencies)
    expect(checkboxes(chatCalls)).toHaveLength(50)
    expect(checkboxes(chatCalls)[0].text.isWellFormed()).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(chatCalls.at(-1)?.body))).toBeLessThan(30_000)
  })

  test("still lists when Chat can't give titles", async () => {
    const { chatCalls, dependencies } = setup(
      () => ({ sessions: [session("old", 20)] }),
      ({ method }) => {
        if (method === "GET") throw new Error("no titles")
        return {}
      }
    )
    await runCleanupStep(CARD, { step: "list" }, dependencies)
    expect(checkboxes(chatCalls)[0].text).toBe("first words old (Dec 3)")
  })

  test("asks for permission first", async () => {
    const { shown, dependencies } = setup(() => ({ status: "needs-consent", url: "https://app.example/allow" }))
    await runCleanupStep(CARD, { step: "list" }, dependencies)
    expect(shown()).toContain('"openLink":{"url":"https://app.example/allow"}')
  })
})

describe("deleting", () => {
  test("asks again, names what was picked, and only then deletes it", async () => {
    const { appCalls, chatCalls, shown, dependencies } = setup(() => ({ status: "deleted", appMessages: [] }))
    const asOf = "2026-12-23T12:00:00.000Z"
    const confirm = readCleanupClick(
      {
        parameters: [
          { key: "intent", value: "session-cleanup" },
          { key: "step", value: "confirm" },
          { key: "asOf", value: asOf },
        ],
      },
      [{ name: "sessions", values: ["one Bus <b>routes</b> (Dec 3)", "two Lunch (Dec 4)"] }]
    ) as CleanupStep
    await runCleanupStep(CARD, confirm, dependencies)
    expect(appCalls).toEqual([])
    expect(shown()).toContain("Bus &lt;b&gt;routes&lt;/b&gt; (Dec 3)")

    const confirmed = readCleanupClick({
      parameters: buttonParameters(chatCalls, /^Delete 2 sessions$/),
    }) as CleanupStep
    await runCleanupStep(CARD, confirmed, dependencies)
    expect(appCalls).toEqual(
      ["one", "two"].map(id => ({
        action: "delete",
        space: SPACE,
        thread: `${SPACE}/threads/${id}`,
        unchangedSince: asOf,
      }))
    )
    expect(shown()).toContain("Deleted 2 sessions.")
  })

  test("deletes nothing when nothing is checked", async () => {
    const { appCalls, shown, dependencies } = setup(() => ({}))
    await runCleanupStep(CARD, { step: "confirm", asOf: "", picked: [] }, dependencies)
    expect(appCalls).toEqual([])
    expect(shown()).toContain("nothing was deleted")
  })

  test("removes the app's own leftovers, and waits when Google says slow down", async () => {
    let busy = true
    const { chatCalls, waits, dependencies } = setup(
      () => ({ status: "deleted", appMessages: [`${SPACE}/messages/a`, `${SPACE}/messages/gone`] }),
      ({ method, url }) => {
        if (method !== "DELETE") return {}
        if (url.endsWith("/gone")) throw { response: { status: 404 } }
        if (busy) {
          busy = false
          throw { response: { status: 429 } }
        }
        return {}
      }
    )
    await runCleanupStep(CARD, { step: "delete", asOf: "x", threadIds: ["one"] }, dependencies)
    expect(waits).toEqual([2_000])
    expect(JSON.stringify(chatCalls.at(-1)?.body)).toContain("Deleted 1 session.")
  })

  test("counts what it kept and what failed, and never touches the card's session", async () => {
    const { appCalls, shown, dependencies } = setup(({ thread }) => {
      if (String(thread).endsWith("broken")) throw new Error("no")
      return { status: String(thread).endsWith("used") ? "in-use" : "deleted", appMessages: [] }
    })
    await runCleanupStep(
      CARD,
      { step: "delete", asOf: "x", threadIds: ["used", "broken", "fine", "here"] },
      dependencies
    )
    expect(appCalls.map(({ thread }) => thread)).not.toContain(CARD.thread)
    expect(shown()).toContain("Deleted 1 session.")
    expect(shown()).toContain("Kept 2 sessions")
    expect(shown()).toContain("1 session could not")
  })
})

describe("in the router", () => {
  const person = { name: "users/one", displayName: "One", email: "One@psd401.net", type: "HUMAN" }

  function handle(event: Json) {
    const calls: Json[] = []
    const promise = handleSessionCleanup(normalizeChatEvent(event), LOG, {
      isDuplicateMessage: async () => false,
      getOrCreateUser: async () =>
        ({ googleIdentity: "users/one", workspacePrefix: "one-1" }) as never,
      callChatCleanup: async (_user, email, input) => {
        calls.push({ email, ...input })
        return { sessions: [] }
      },
      request: async () => ({}),
    })
    return promise.then(handled => ({ handled, calls }))
  }

  const command = (space: Json, sender: Json = person) => ({
    type: "MESSAGE",
    eventTime: "2026-12-23T12:00:00Z",
    space,
    message: {
      name: `${SPACE}/messages/m`,
      text: "/cleanup",
      sender,
      thread: { name: `${SPACE}/threads/here` },
    },
  })

  test("runs for the person who sent it, in their direct message", async () => {
    expect(await handle(command({ name: SPACE, type: "DM" }))).toEqual({
      handled: true,
      calls: [{ email: "one@psd401.net", action: "list", space: SPACE }],
    })
  })

  test("does nothing in a shared space, or for someone outside the district", async () => {
    expect(await handle(command({ name: "spaces/room", type: "ROOM" }))).toEqual({
      handled: false,
      calls: [],
    })
    expect(
      await handle(command({ name: SPACE, type: "DM" }, { ...person, email: "x@example.test" }))
    ).toEqual({ handled: true, calls: [] })
  })
})
