/** @jest-environment node */

import { describe, expect, it } from "@jest/globals"
import { chunkText } from "@/lib/document-processing"

describe("chunkText", () => {
  it("stays fast on long text with no punctuation", () => {
    // Before the fix, the time grew with the square of the length: 100,000
    // characters took over 5 seconds, and this is 500,000.
    const started = Date.now()
    const chunks = chunkText("word ".repeat(100_000))

    expect(Date.now() - started).toBeLessThan(2_000)
    expect(chunks.every((chunk) => chunk.length > 0 && chunk.length <= 1_000)).toBe(true)
  })

  it("keeps text after the last full stop of a long paragraph", () => {
    const text = `${"A sentence here. ".repeat(80)}The ending has no full stop`

    expect(chunkText(text).at(-1)).toContain("The ending has no full stop")
  })

  it("makes no empty chunk before a very long word", () => {
    // Not a size contract: one unbroken word stays whole, over the usual limit.
    expect(chunkText("x".repeat(5_000))).toEqual(["x".repeat(5_000)])
  })
})
