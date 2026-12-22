import { describe, expect, test } from "bun:test"
import { agentRouterTestHelpers } from "./index"
import { shortcutPrompt } from "./shortcut-command"

const { expandShortcutCommand } = agentRouterTestHelpers

describe("shortcut commands", () => {
  test("a command becomes the request it stands for", () => {
    expect(
      shortcutPrompt({ text: "/schedules", slashCommand: { commandId: "5" } })
    ).toContain("list.js --card")
    expect(
      shortcutPrompt({
        text: "/wish See my sub coverage",
        argumentText: " See my sub coverage",
        slashCommand: { commandId: "6" },
      })
    ).toEndWith("My wish: See my sub coverage")
    expect(
      shortcutPrompt({ text: "/ideas for math", slashCommand: { commandId: "7" } })
    ).toEndWith("(psd-ideas skill).\n\nfor math")
  })

  test("a wish with no words asks for one", () => {
    expect(
      shortcutPrompt({ text: "/wish", slashCommand: { commandId: "6" } })
    ).toContain("Ask me")
  })

  test("a command that isn't registered works when it is typed", () => {
    expect(shortcutPrompt({ text: "/Wish More charts" })).toEndWith(
      "My wish: More charts"
    )
  })

  test("other messages are left alone", () => {
    for (const text of ["I wish it rained", "/wishes", "see /schedules", ""]) {
      expect(shortcutPrompt({ text })).toBeNull()
    }
    expect(
      shortcutPrompt({ text: "/wish x", slashCommand: { commandId: "1" } })
    ).toBeNull()
  })

  test("only a person's direct message is changed", () => {
    const event = (type: "DM" | "ROOM") => ({
      type: "MESSAGE" as const,
      eventTime: "2026-12-22T00:00:00Z",
      space: { name: "spaces/one", type },
      message: {
        name: "spaces/one/messages/one",
        text: "/ideas",
        slashCommand: { commandId: "7" },
        sender: {
          name: "users/1",
          displayName: "Person One",
          email: "person-one@example.test",
          type: "HUMAN" as const,
        },
        createTime: "2026-12-22T00:00:00Z",
      },
    })
    const { message } = expandShortcutCommand(event("DM"))
    expect(message?.text).toContain("psd-ideas")
    expect(message?.argumentText).toBe(message?.text)
    expect(message?.slashCommand).toBeUndefined()
    expect(expandShortcutCommand(event("ROOM"))).toEqual(event("ROOM"))
  })
})
