import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { agentRouterTestHelpers, createLogger } from "./index"
import { withWhatsNew, WHATS_NEW_VERSION } from "./whats-new"

const OLD_USER = { createdAt: "2026-06-01T00:00:00.000Z" }

function claims(result = true) {
  const versions: string[] = []
  return {
    versions,
    claim: async (version: string) => {
      versions.push(version)
      return result
    },
  }
}

describe("the one-time note about what's new", () => {
  test("goes under the answer and is claimed for this version", async () => {
    const { versions, claim } = claims()
    const reply = await withWhatsNew("Done.\n", OLD_USER, true, claim)
    expect(reply).toStartWith("Done.\n\n**New:** ")
    expect(versions).toEqual([WHATS_NEW_VERSION])
    expect(await withWhatsNew("Done.", OLD_USER, false, claim)).toContain("\n\n*New:* ")
  })

  test("is not shown twice, also when another chat was first", async () => {
    const seen = claims()
    const reader = { ...OLD_USER, whatsNewSeen: WHATS_NEW_VERSION }
    expect(await withWhatsNew("Done.", reader, true, seen.claim)).toBe("Done.")
    expect(seen.versions).toEqual([])
    expect(await withWhatsNew("Done.", OLD_USER, true, claims(false).claim)).toBe("Done.")
  })

  test("waits for a later answer when this one is a card, empty or very long", async () => {
    const { versions, claim } = claims()
    const replies = [
      "Pick one.\n<<<PSD_AGENT_RICH_V1>>>{}<<<END_PSD_AGENT_RICH_V1>>>",
      "",
      "x".repeat(8_001),
    ]
    for (const reply of replies) {
      expect(await withWhatsNew(reply, OLD_USER, true, claim)).toBe(reply)
    }
    expect(versions).toEqual([])
  })

  test("stays in a reply that ends with sources", async () => {
    const answer = "It opens at 8.[^1]\n\n[^1]: [Hours](https://example.test/hours)"
    const reply = await withWhatsNew(answer, OLD_USER, true, claims().claim)
    const { messageBody } = agentRouterTestHelpers.prepareGoogleChatMessage(
      "spaces/dm",
      reply,
      createLogger({ requestId: "whats-new-test" }),
      true
    )
    expect(String(messageBody.text)).toContain("**New:** ")
    expect(String(messageBody.text)).not.toContain("[^1]:")
  })

  test("is not for somebody who started after the change", async () => {
    const { claim } = claims()
    const reader = { createdAt: "2027-01-05T00:00:00.000Z" }
    expect(await withWhatsNew("Hi.", reader, true, claim)).toBe("Hi.")
  })

  test("the version is the newest date in the skill's list", () => {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- a fixed path in this repository
    const skill = readFileSync(
      join(import.meta.dir, "../../agent-image/skills/psd-whats-new/SKILL.md"),
      "utf8"
    )
    const dates = [...skill.matchAll(/^## (\d{4}-\d{2}-\d{2})$/gm)].map(([, date]) => date)
    expect(dates[0]).toBe(WHATS_NEW_VERSION)
    expect(dates).toEqual([...dates].sort().reverse())
  })
})
