import { describe, expect, test } from "bun:test"
import {
  readChatSessionTitle,
  sessionTitleUpdate,
  startsThread,
} from "./chat-session"

describe("chat session titles", () => {
  test("keeps a known icon and replaces an unknown one", () => {
    expect(readChatSessionTitle({ title: " Bus  routes ", icon: "search" }))
      .toEqual({ title: "Bus routes", icon: "search" })
    expect(readChatSessionTitle({ title: "Bus routes", icon: "rocket" })?.icon)
      .toBe("notes")
  })

  test("ignores a missing or empty title", () => {
    for (const value of [null, undefined, "x", {}, { title: " " }, { title: 1 }]) {
      expect(readChatSessionTitle(value)).toBeUndefined()
    }
  })

  test("only a thread's first message starts it", () => {
    const thread = "spaces/dm/threads/T1"
    expect(startsThread("spaces/dm/messages/T1.T1", thread)).toBe(true)
    expect(startsThread("spaces/dm/messages/T1.M2", thread)).toBe(false)
    expect(startsThread("spaces/dm/messages/T1.T1", undefined)).toBe(false)
  })

  test("sends the title and the icon together", () => {
    expect(
      sessionTitleUpdate("spaces/dm/threads/T1", { title: "Bus routes", icon: "search" })
    ).toEqual({
      method: "PATCH",
      url: "https://chat.googleapis.com/v1/spaces/dm/threads/T1?updateMask=thread_metadata",
      body: {
        threadMetadata: {
          title: "Bus routes",
          icon: { materialIcon: { name: "search" } },
        },
      },
    })
  })
})
