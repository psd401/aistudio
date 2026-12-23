import { describe, expect, test } from "bun:test"
import { acknowledgeCardClick, acknowledgedCards, type CardAckRequest } from "./card-ack"
import { cardClickMessageName, clickedCardMessageName } from "./card-click"
import { agentRouterTestHelpers, createLogger } from "./index"

const LOG = createLogger({ requestId: "card-ack-test" })
const NAME = "spaces/dm/messages/card"
const URL = `https://chat.googleapis.com/v1/${NAME}`

function button(text: string, parameters: Record<string, string>) {
  return {
    text,
    onClick: {
      action: {
        function: "psd-agent",
        parameters: Object.entries(parameters).map(([key, value]) => ({ key, value })),
      },
    },
  }
}

const params = (values: Record<string, string>) => ({
  parameters: Object.entries(values).map(([key, value]) => ({ key, value })),
})

const QUESTION = { textParagraph: { text: "<b>Which draft?</b>" } }
const questionCards = [
  {
    cardId: "q",
    card: {
      sections: [
        { widgets: [QUESTION] },
        {
          widgets: ["Short", "Full"].map(label => ({
            decoratedText: {
              text: label,
              button: button("Choose", { intent: "answer", answer: label }),
            },
          })),
        },
        {
          widgets: [
            { textInput: { name: "typed_answer" } },
            { buttonList: { buttons: [button("Send", { intent: "answer" })] } },
          ],
        },
      ],
    },
  },
]
const actionCards = [
  { cardId: "other", card: { header: { title: "Untouched" } } },
  {
    cardId: "a",
    card: {
      sections: [
        {
          widgets: [
            {
              buttonList: {
                buttons: [
                  button("View", { intent: "view", id: "1" }),
                  button("View next", { intent: "view", id: "2" }),
                ],
              },
            },
          ],
        },
      ],
    },
  },
]

const status = (topLabel: string, text: string) => ({
  decoratedText: {
    startIcon: { materialIcon: { name: "check_circle" } },
    topLabel,
    text,
    wrapText: true,
  },
})

describe("a clicked card", () => {
  test("a question keeps its text and swaps the options for the answer", () => {
    expect(
      acknowledgedCards(questionCards, params({ intent: "answer", answer: "Full" }))
    ).toEqual([
      {
        cardId: "q",
        card: { sections: [{ widgets: [QUESTION, status("You answered", "Full")] }] },
      },
    ])
  })

  test("a typed answer is shown as plain text", () => {
    const cards = acknowledgedCards(questionCards, params({ intent: "answer" }), [
      { name: "typed_answer", values: ["<b>Both</b> & more"] },
    ])
    expect(JSON.stringify(cards)).toContain("&lt;b&gt;Both&lt;/b&gt; &amp; more")
  })

  test("Send with nothing filled in leaves the question open", () => {
    expect(acknowledgedCards(questionCards, params({ intent: "answer" }))).toBeNull()
  })

  test("another card keeps its buttons and shows only the latest click", () => {
    const first = acknowledgedCards(actionCards, params({ id: "1", intent: "view" }))
    const second = acknowledgedCards(first, params({ intent: "view", id: "2" }))
    expect(second).toEqual([
      actionCards[0],
      {
        cardId: "a",
        card: {
          sections: [
            ...(actionCards[1].card.sections ?? []),
            { widgets: [status("You clicked", "View next")] },
          ],
        },
      },
    ])
  })

  test("the click is shown under the section it was in", () => {
    const section = (id: string) => ({
      widgets: [{ buttonList: { buttons: [button("Pause", { intent: "pause", id })] } }],
    })
    const card = { sections: [section("1"), section("2")] }
    const first = acknowledgedCards([{ card }], params({ intent: "pause", id: "1" }))
    expect(first).toEqual([
      {
        card: {
          sections: [section("1"), { widgets: [status("You clicked", "Pause")] }, section("2")],
        },
      },
    ])
    expect(acknowledgedCards(first, params({ intent: "pause", id: "2" }))).toEqual([
      {
        card: {
          sections: [section("1"), section("2"), { widgets: [status("You clicked", "Pause")] }],
        },
      },
    ])
  })

  test("a button that is not on the card changes nothing", () => {
    expect(acknowledgedCards(actionCards, params({ intent: "gone" }))).toBeNull()
    expect(acknowledgedCards(undefined, params({ intent: "gone" }))).toBeNull()
  })

  test("the message is read first when the event left its cards out", async () => {
    const calls: Parameters<CardAckRequest>[0][] = []
    const changed = await acknowledgeCardClick(
      { messageName: NAME, action: params({ intent: "answer", answer: "Short" }) },
      async input => {
        calls.push(input)
        return input.method === "GET" ? { cardsV2: questionCards } : {}
      }
    )
    expect(changed).toBe(true)
    expect(calls.map(({ method, url }) => `${method} ${url}`)).toEqual([
      `GET ${URL}`,
      `PATCH ${URL}?updateMask=cardsV2`,
    ])
  })

  test("reads the card again when the click carries an empty card list", async () => {
    const methods: string[] = []
    const changed = await acknowledgeCardClick(
      { messageName: NAME, cardsV2: [], action: params({ intent: "answer", answer: "Short" }) },
      async input => {
        methods.push(input.method)
        return input.method === "GET" ? { cardsV2: questionCards } : {}
      }
    )
    expect(changed).toBe(true)
    expect(methods).toEqual(["GET", "PATCH"])
  })
})

describe("showing a click", () => {
  const click = (type: string) =>
    agentRouterTestHelpers.normalizeChatEvent({
      type: "CARD_CLICKED",
      eventTime: "2026-12-22T19:09:47Z",
      user: { name: "users/1", email: "user@psd401.net", type: "HUMAN" },
      space: { name: "spaces/dm", type },
      message: { name: NAME, cardsV2: questionCards },
      action: params({ intent: "answer", answer: "Short" }),
    })

  test("happens in a direct message and never in a shared space", async () => {
    const methods: string[] = []
    const request: CardAckRequest = async ({ method }) => {
      methods.push(method)
      return {}
    }
    await agentRouterTestHelpers.showCardClick(click("ROOM"), LOG, request)
    expect(methods).toEqual([])
    await agentRouterTestHelpers.showCardClick(click("DM"), LOG, request)
    expect(methods).toEqual(["PATCH"])
  })

  test("cannot fail the turn", async () => {
    await agentRouterTestHelpers.showCardClick(click("DM"), LOG, async () => {
      throw new Error("HTTP 403")
    })
  })

  test("says so in the thread when the card cannot be changed", async () => {
    const methods: string[] = []
    await agentRouterTestHelpers.showCardClick(click("DM"), LOG, async ({ method }) => {
      methods.push(method)
      if (method === "PATCH") throw new Error("HTTP 403")
      return {}
    })
    expect(methods).toEqual(["PATCH", "POST"])
  })

  test("the live message goes under the card", () => {
    const name = cardClickMessageName(NAME, "t", "users/1", "[button]")
    expect(clickedCardMessageName(name)).toBe(NAME)
    expect(clickedCardMessageName(NAME)).toBe(NAME)
  })
})
