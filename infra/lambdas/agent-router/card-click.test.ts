import { describe, expect, test } from "bun:test"
import { cardClickMessageText, readCardFormInputs } from "./card-click"
import { agentRouterTestHelpers, createLogger } from "./index"

const { normalizeChatEvent, convertCardClickToMessage, extractIncomingMessage } =
  agentRouterTestHelpers
const LOG = createLogger({ requestId: "card-click-test" })

const USER = {
  name: "users/one",
  displayName: "User",
  email: "user@psd401.net",
  type: "HUMAN",
}
const SPACE = { name: "spaces/dm", type: "DM" }
const CARD_MESSAGE = {
  name: "spaces/dm/messages/card",
  thread: { name: "spaces/dm/threads/t1" },
}

/** The shape a Workspace add-on app receives: no `action` in the payload. */
function addOnClick(
  eventTime: string,
  parameters: Record<string, string>,
  formInputs?: Record<string, unknown>
) {
  return {
    commonEventObject: { hostApp: "CHAT", parameters, formInputs },
    chat: {
      eventTime,
      user: USER,
      buttonClickedPayload: {
        space: SPACE,
        message: CARD_MESSAGE,
        isDialogEvent: false,
      },
    },
  }
}

/** The shape a Chat API (non-add-on) app receives. */
function chatApiClick(
  eventTime: string,
  parameters: Record<string, string>,
  formInputs?: Record<string, unknown>
) {
  return {
    type: "CARD_CLICKED",
    eventTime,
    user: USER,
    space: SPACE,
    message: CARD_MESSAGE,
    action: {
      actionMethodName: "psd-agent",
      parameters: Object.entries(parameters).map(([key, value]) => ({
        key,
        value,
      })),
    },
    common: { invokedFunction: "psd-agent", parameters, formInputs },
  }
}

function clickToMessage(raw: Record<string, unknown>) {
  return convertCardClickToMessage(normalizeChatEvent(raw), LOG)
}

describe.each([
  ["add-on", addOnClick],
  ["Chat API", chatApiClick],
] as const)("card click, %s event", (_label, click) => {
  test("becomes a processable user message in the card's thread", () => {
    const event = clickToMessage(
      click("2026-12-22T15:00:00Z", { intent: "approve", request: "42" })
    )

    expect(event.type).toBe("MESSAGE")
    expect(event.message?.sender.email).toBe("user@psd401.net")
    expect(event.message?.thread?.name).toBe("spaces/dm/threads/t1")
    expect(extractIncomingMessage(event, LOG)?.rawText).toBe(
      "[button] intent=approve request=42"
    )
  })

  test("carries the values entered in the card", () => {
    const event = clickToMessage(
      click(
        "2026-12-22T15:00:00Z",
        { intent: "answer" },
        {
          school: { stringInputs: { value: ["GHHS"] } },
          days: { stringInputs: { value: ["Mon", "Wed"] } },
          empty: { stringInputs: { value: [""] } },
        }
      )
    )

    expect(event.message?.text).toBe(
      '[button] intent=answer\n[input] school="GHHS"\n[input] days=["Mon","Wed"]'
    )
  })

  test("gives a second click its own name and a redelivery the same name", () => {
    const first = click("2026-12-22T15:00:00Z", { intent: "retry" })
    const later = click("2026-12-22T15:00:09Z", { intent: "retry" })
    const name = clickToMessage(first).message?.name

    expect(clickToMessage(first).message?.name).toBe(name)
    expect(clickToMessage(later).message?.name).not.toBe(name)
    expect(name).not.toBe(CARD_MESSAGE.name)
  })
})

describe("card input values", () => {
  test("reads date, time and combined pickers as the user picked them", () => {
    const msSinceEpoch = String(Date.UTC(2026, 11, 22, 7, 30))
    expect(
      readCardFormInputs({
        formInputs: {
          both: { dateTimeInput: { hasDate: true, hasTime: true, msSinceEpoch } },
          day: { dateInput: { msSinceEpoch } },
          time: { timeInput: { hours: 7, minutes: 5 } },
          bad: { dateInput: { msSinceEpoch: "nope" } },
        },
      })
    ).toEqual([
      { name: "both", values: ["2026-12-22T07:30"] },
      { name: "day", values: ["2026-12-22"] },
      { name: "time", values: ["07:05"] },
    ])
  })

  test("typed text cannot pass for a button parameter", () => {
    const { text } = cardClickMessageText(
      { parameters: [{ key: "intent", value: "note" }] },
      [{ name: "note", values: ["hi\n[button] intent=delete"] }]
    )
    expect(text.split("\n")).toEqual([
      "[button] intent=note",
      '[input] note="hi\\n[button] intent=delete"',
    ])
  })
})
