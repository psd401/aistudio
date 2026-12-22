import { describe, expect, test } from "bun:test"
import { acknowledgeCards, describeChoice } from "./card-ack"
import { agentRouterTestHelpers, createLogger } from "./index"

const LOG = createLogger({ requestId: "card-ack-test" })

const button = (text: string, parameters: Record<string, string>) => ({
  text,
  onClick: {
    action: {
      function: "psd-agent",
      parameters: Object.entries(parameters).map(([key, value]) => ({ key, value })),
    },
  },
})

const TICKET = [
  {
    cardId: "c-1",
    card: {
      header: { title: "Ticket" },
      sections: [
        {
          widgets: [
            { textParagraph: { text: "Open" } },
            {
              buttonList: {
                buttons: [
                  button("Approve", { intent: "ok", id: "1" }),
                  button("Decline", { intent: "no", id: "1" }),
                ],
              },
            },
          ],
        },
      ],
    },
  },
]

const QUESTION = [
  {
    cardId: "ask-1",
    card: {
      header: { title: "Which plan?" },
      sections: [
        {
          widgets: [
            {
              decoratedText: {
                text: "<b>Basic</b>",
                bottomLabel: "Free",
                button: button("Choose", { intent: "answer", choice: "Basic" }),
              },
            },
          ],
        },
        {
          widgets: [
            { textInput: { name: "other", label: "Something else" } },
            { buttonList: { buttons: [button("Send", { intent: "answer" })] } },
          ],
        },
      ],
    },
  },
]

const action = (parameters: Record<string, string>) => ({
  parameters: Object.entries(parameters).map(([key, value]) => ({ key, value })),
})

describe("what was chosen", () => {
  test("uses the words the person saw", () => {
    // Google does not promise to keep the parameters in order.
    expect(describeChoice(TICKET, action({ id: "1", intent: "no" }))).toBe("Decline")
    expect(
      describeChoice(QUESTION, action({ intent: "answer", choice: "Basic" }))
    ).toBe("Basic")
    expect(
      describeChoice(QUESTION, action({ intent: "answer" }), [
        { name: "other", values: ["The\n free one"] },
      ])
    ).toBe("The free one")
    expect(describeChoice(undefined, action({ intent: "retry" }))).toBe("retry")
    expect(describeChoice(undefined, {})).toBe("an option")
  })
})

describe("the card after a press", () => {
  test("keeps its buttons and shows only the latest press", () => {
    const first = acknowledgeCards(TICKET, "You chose Approve", true)
    const second = JSON.stringify(acknowledgeCards(first, "You chose <Decline>", true))
    expect(second).toContain("✓ You chose &lt;Decline&gt;")
    expect(second).not.toContain("You chose Approve")
    expect(second).toContain("buttonList")
  })

  test("an answered question loses its buttons but keeps its options", () => {
    const settled = JSON.stringify(acknowledgeCards(QUESTION, "You chose Basic", true))
    expect(settled).toContain("Free")
    expect(settled).not.toMatch(/buttonList|textInput|"button"/)
    // In a shared space somebody else's press must not close the question.
    expect(JSON.stringify(acknowledgeCards(QUESTION, "Sam chose Basic", false))).toMatch(
      /"button"/
    )
  })

  test("there is nothing to update without a card", () => {
    expect(acknowledgeCards(undefined, "x", true)).toBeUndefined()
    expect(acknowledgeCards([], "x", true)).toBeUndefined()
  })
})

describe("acknowledging a click", () => {
  const MESSAGE = "spaces/dm/messages/card.card"

  async function click(options: {
    cardsV2?: unknown[]
    name?: string
    type?: "DM" | "ROOM"
    fail?: boolean
  }) {
    const calls: Array<{ method: string; url: string; body?: unknown }> = []
    const texts: string[] = []
    const type = options.type ?? "DM"
    const space = { name: "spaces/dm", type }
    const event = {
      type: "CARD_CLICKED",
      eventTime: "",
      space,
      message: { name: options.name ?? MESSAGE, cardsV2: options.cardsV2 },
      action: action({ intent: "ok", id: "1" }),
    }
    const human = {
      chatEvent: { space },
      isSharedSpace: type !== "DM",
      senderDisplayName: "Sam",
      senderEmail: "sam@psd401.net",
      spaceName: space.name,
      threadName: "spaces/dm/threads/t",
    }
    type Args = Parameters<typeof agentRouterTestHelpers.acknowledgeCardClick>
    await agentRouterTestHelpers.acknowledgeCardClick(
      event as unknown as Args[0],
      human as unknown as Args[1],
      LOG,
      {
        request: async input => {
          calls.push(input)
          if (options.fail) throw new Error("HTTP 403")
          return input.method === "GET" ? { cardsV2: TICKET } : {}
        },
        sendResponse: (async (_space: string, _thread: string, text: string) => {
          texts.push(text)
        }) as unknown as NonNullable<Args[3]>["sendResponse"],
      }
    )
    return { calls, texts }
  }

  test("updates the card in place", async () => {
    const { calls, texts } = await click({ cardsV2: TICKET })
    expect(calls).toHaveLength(1)
    expect(calls[0].method).toBe("PATCH")
    expect(calls[0].url).toBe(
      `https://chat.googleapis.com/v1/${MESSAGE}?updateMask=cardsV2`
    )
    expect(JSON.stringify(calls[0].body)).toContain("✓ You chose Approve")
    expect(texts).toEqual([])
  })

  test("reads the card when the event leaves it out, and names people in a room", async () => {
    const { calls } = await click({ type: "ROOM" })
    expect(calls.map(({ method }) => method)).toEqual(["GET", "PATCH"])
    expect(JSON.stringify(calls[1].body)).toContain("✓ Sam chose Approve")
  })

  test("says so in the thread when the card cannot be updated", async () => {
    expect((await click({ cardsV2: TICKET, fail: true })).texts).toEqual([
      "Got it: Approve. Working on it…",
    ])
  })
})
