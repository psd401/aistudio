import { describe, expect, test } from "bun:test"
import { withFeedbackButtons } from "./feedback"
import { agentRouterTestHelpers, createLogger } from "./index"
import { recomposeRichText } from "./rich-envelope"
import { citeSources, withoutCitationTags } from "./sources"

const LOG = createLogger({ requestId: "sources-test" })
const {
  finishLiveReply,
  prepareGoogleChatMessage,
  sendGoogleChatResponseWithDependencies,
} = agentRouterTestHelpers
const SPACE = "spaces/one"
const BELLS = '[^b]: [Bell schedule](https://example.org/bells) "Lunch 11:40"'
const cited = (n: number, word = `[${n}]`) =>
  `<chat-citation data-id="s${n}">${word}</chat-citation>`

describe("footnotes become Chat citations", () => {
  test("a marked fact gets a hover card and a link under the message", () => {
    expect(citeSources(`Lunch moves.[^b] Again.[^b]\n\n${BELLS}`)).toEqual({
      text: `Lunch ${cited(1, "moves.")} ${cited(1, "Again.")}`,
      elements: {
        citations: [
          {
            id: "s1",
            citedSources: [
              {
                title: "Bell schedule",
                uri: "https://example.org/bells",
                snippet: { text: "Lunch 11:40" },
              },
            ],
          },
        ],
        citedSources: [
          { title: "Bell schedule", uri: "https://example.org/bells" },
        ],
      },
    })
  })

  test("sources are numbered in reading order and listed once per address", () => {
    const { text, elements } = citeSources(
      [
        "Second.[^2] First.[^1] Same page.[^3]",
        "[^1]: [One](https://example.org/a_(b))",
        "[^2]: [Two](https://example.org/two)",
        "[^3]: [One, again](https://example.org/a_(b))",
        "[^4]: [Never marked](https://example.org/four)",
      ].join("\n")
    )
    expect(text).toBe(`${cited(1, "Second.")} ${cited(2, "First.")} Same ${cited(3, "page.")}`)
    expect(elements?.citations).toHaveLength(3)
    expect(elements?.citedSources.map(source => source.uri)).toEqual([
      "https://example.org/two",
      "https://example.org/a_(b)",
      "https://example.org/four",
    ])
  })

  test("a number shows only where there is no plain word to tag", () => {
    const sources = "\n[^1]: [A](https://a.example)\n[^2]: [B](https://b.example)"
    expect(citeSources(`**1,080**[^1] or **1,027**.[^2]${sources}`).text).toBe(
      `**1,080**${cited(1)} or **1,027**${cited(2, ".")}`
    )
    expect(citeSources(`Hours.[^1][^2]${sources}`).text).toBe(
      `${cited(1, "Hours.")}${cited(2)}`
    )
  })

  test("code, unknown marks and unsafe addresses are left as they are", () => {
    const code = `Use \`[^b]\`.\n\`\`\`\ngrep '[^b]'\n\`\`\`\n${BELLS}`
    expect(citeSources(code).text).toBe("Use `[^b]`.\n```\ngrep '[^b]'\n```")
    expect(citeSources(`Hm.[^x]\n${BELLS}`).text).toBe("Hm.[^x]")
    const unsafe = "Hm.[^1]\n[^1]: [Bad](javascript:alert)"
    expect(citeSources(unsafe)).toEqual({ text: unsafe })
  })
})

describe("the message that is sent", () => {
  const reply = `Lunch moves.[^b]\n\n${BELLS}`

  test("carries sources only as Markdown, and the same ones on a retry", () => {
    const first = prepareGoogleChatMessage(SPACE, reply, LOG, true)
    expect(first.messageBody.text).toBe(`Lunch ${cited(1, "moves.")}`)
    expect(first.messageBody.elements).toBeDefined()
    expect(
      prepareGoogleChatMessage(SPACE, first.deliverableText, LOG, true).messageBody
    ).toEqual(first.messageBody)
    expect(
      prepareGoogleChatMessage(SPACE, reply, LOG).messageBody
    ).not.toHaveProperty("elements")
  })

  test("sources the agent wrote into an envelope itself must be https", () => {
    const forged = recomposeRichText("Hi", {
      elements: { citedSources: [{ title: "x", uri: "http://example.org" }] },
    })
    expect(
      prepareGoogleChatMessage(SPACE, forged, LOG, true).messageBody
    ).not.toHaveProperty("elements")
  })

  test("never cuts through a tag when the reply is too long", () => {
    const long = `${"Word.[^b] ".repeat(8_000)}\n${BELLS}`
    const { messageBody, truncated } = prepareGoogleChatMessage(SPACE, long, LOG, true)
    expect(truncated).toBe(true)
    expect(messageBody.text).not.toContain("chat-citation")
    expect(messageBody.elements).toEqual({
      citedSources: [{ title: "Bell schedule", uri: "https://example.org/bells" }],
    })
  })

  test("a live message gets the sources as chunks", async () => {
    let chunks: ReadonlyArray<Record<string, unknown>> = []
    const live = {
      markdown: true,
      finish: async (_text: string, extras: ReadonlyArray<Record<string, unknown>> = []) => {
        chunks = extras
        return true
      },
      discard: async () => {},
    }
    expect(await finishLiveReply(live, SPACE, reply, LOG, true)).toBe(true)
    expect(chunks.map(chunk => Object.keys(chunk)[0])).toEqual([
      "citation",
      "citedSource",
    ])
  })

  test("posts the answer without sources or buttons when Chat refuses them", async () => {
    const bodies: Array<Record<string, unknown>> = []
    const send = (code: number) =>
      sendGoogleChatResponseWithDependencies(
        {
          spaceName: "spaces/dm",
          text: withFeedbackButtons(
            "Lunch moves.[^1]\n\n[^1]: [Bells](https://example.org/bells)",
            "42"
          ),
          deliveryContext: { markdown: true, userId: "owner@psd401.net" },
        },
        LOG,
        {
          recordFailure: async () => {},
          createMessage: async request => {
            bodies.push(request.requestBody as Record<string, unknown>)
            if (bodies.length === 1) {
              throw Object.assign(new Error("bad request"), { code })
            }
          },
        }
      )

    expect(await send(400)).toBe("delivered")
    expect(Object.keys(bodies[0])).toEqual(
      expect.arrayContaining(["elements", "accessoryWidgets"])
    )
    expect(bodies[1]).toEqual({
      text: "Lunch moves.",
      markupSyntax: "MARKUP_SYNTAX_MARKDOWN",
    })
    bodies.length = 0
    // Any other failure keeps its own handling.
    expect(await send(503)).toBe("failed")
    expect(bodies).toHaveLength(1)
  })

  test("tags can be taken out again", () => {
    expect(withoutCitationTags(`Lunch.${cited(1)}`)).toBe("Lunch.[1]")
  })
})
