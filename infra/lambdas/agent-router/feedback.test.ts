import { describe, expect, test } from "bun:test"
import { readFeedbackVote, withFeedbackButtons } from "./feedback"
import { agentRouterTestHelpers, createLogger } from "./index"
import { extractRichEnvelope, recomposeRichText } from "./rich-envelope"

const LOG = createLogger({ requestId: "feedback-test" })
const { handleFeedbackVote, reserveTelemetryMessageId, normalizeChatEvent } =
  agentRouterTestHelpers

type Button = {
  icon: { materialIcon: { name: string; fill: boolean } }
  onClick: { action: { parameters: Array<{ key: string; value: string }> } }
}
type Widgets = Array<{ buttonList: { buttons: Button[] } }>

function buttons(reply: string): Button[] {
  const widgets = extractRichEnvelope(reply).envelope?.accessoryWidgets as Widgets
  return widgets[0].buttonList.buttons
}

const filled = (widgets: unknown) =>
  (widgets as Widgets)[0].buttonList.buttons.map(
    button => button.icon.materialIcon.fill
  )

function click(parameters: Array<{ key: string; value: string }>) {
  return normalizeChatEvent({
    type: "CARD_CLICKED",
    eventTime: "2026-12-22T12:00:00Z",
    space: { name: "spaces/dm", type: "DM" },
    message: { name: "spaces/dm/messages/answer" },
    user: { name: "users/one", email: "user@example.test" },
    action: { parameters },
  })
}

/** Stands in for postgres.js: records each statement and its values. */
function database(results: unknown[][]) {
  const calls: Array<{ text: string; values: unknown[] }> = []
  const sql = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ text: strings.join("?"), values })
    return results.shift() ?? []
  }
  return { calls, getDbClient: async () => sql as never }
}

describe("feedback buttons", () => {
  test("sit under the answer and carry its id", () => {
    const reply = withFeedbackButtons("The answer.", "42")
    expect(extractRichEnvelope(reply).remaining).toBe("The answer.")
    expect(
      buttons(reply).map(button =>
        readFeedbackVote({ parameters: button.onClick.action.parameters })
      )
    ).toEqual([
      { messageId: "42", thumbsUp: true },
      { messageId: "42", thumbsUp: false },
    ])
  })

  test("keep the reply's own card and leave its own buttons alone", () => {
    const card = recomposeRichText("Chart", { cardsV2: [{ cardId: "c" }] })
    expect(
      extractRichEnvelope(withFeedbackButtons(card, "42")).envelope?.cardsV2
    ).toEqual([{ cardId: "c" }])
    const own = recomposeRichText("Pick", { accessoryWidgets: [{}] })
    expect(withFeedbackButtons(own, "42")).toBe(own)
    const broken = "Text <<<PSD_AGENT_RICH_V1>>>{"
    expect(withFeedbackButtons(broken, "42")).toBe(broken)
  })

  test("other buttons are not votes", () => {
    expect(readFeedbackVote(undefined)).toBeUndefined()
    expect(
      readFeedbackVote({ parameters: [{ key: "intent", value: "answer" }] })
    ).toBeUndefined()
    expect(
      readFeedbackVote({
        parameters: [
          { key: "intent", value: "answer-feedback" },
          { key: "message", value: "1; DROP" },
          { key: "vote", value: "up" },
        ],
      })
    ).toBeUndefined()
  })
})

describe("a vote", () => {
  const thumbsDown = click(
    buttons(withFeedbackButtons("Answer", "42"))[1].onClick.action.parameters
  )

  test("is saved for the person's own answer and shown on the message", async () => {
    // The first look finds no row: it is written just after the answer.
    const db = database([[], [{ id: 1 }]])
    const requests: Array<{ url: string; body?: Record<string, unknown> }> = []
    const handled = await handleFeedbackVote(thumbsDown, LOG, {
      getDbClient: db.getDbClient,
      request: async input => {
        requests.push(input)
        return {}
      },
      retryDelayMs: 0,
    })

    expect(handled).toBe(true)
    expect(db.calls).toHaveLength(2)
    expect(db.calls[1].values).toEqual([false, "42", "user@example.test"])
    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe(
      "https://chat.googleapis.com/v1/spaces/dm/messages/answer?updateMask=accessoryWidgets"
    )
    expect(filled(requests[0].body?.accessoryWidgets)).toEqual([false, true])
  })

  test("never starts a turn, even when it can't be saved", async () => {
    let requests = 0
    const request = async () => {
      requests += 1
      return {}
    }
    const unmatched = database([[], []])
    expect(
      await handleFeedbackVote(thumbsDown, LOG, {
        getDbClient: unmatched.getDbClient,
        request,
        retryDelayMs: 0,
      })
    ).toBe(true)
    expect(
      await handleFeedbackVote(thumbsDown, LOG, {
        getDbClient: async () => {
          throw new Error("database down")
        },
        request,
        retryDelayMs: 0,
      })
    ).toBe(true)
    expect(requests).toBe(0)
  })

  test("leaves every other click to the agent", async () => {
    expect(
      await handleFeedbackVote(click([{ key: "intent", value: "answer" }]), LOG)
    ).toBe(false)
  })

  test("needs a database for its id, and the reply goes out without one", async () => {
    expect(await reserveTelemetryMessageId(LOG)).toBeUndefined()
  })
})
