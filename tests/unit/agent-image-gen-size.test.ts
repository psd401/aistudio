/** @jest-environment node */

/**
 * psd-image-gen used to compare `--size` with a number, so every value fell
 * back to `auto` and the flag did nothing. An unsupported size must reach the
 * check and be refused, which only happens when the value is actually read.
 */

import { spawnSync } from "node:child_process"
import { join } from "node:path"

import { describe, expect, it } from "@jest/globals"

const GENERATE = join(
  process.cwd(),
  "infra/agent-image/skills/psd-image-gen/generate.js",
)

function run(size: string) {
  const result = spawnSync(
    process.execPath,
    [
      GENERATE,
      "--user",
      "owner@psd401.net",
      "--prompt",
      "a flyer",
      "--size",
      size,
      // Refused after the size check and before any network call.
      "--image",
      "/nonexistent/logo.png",
    ],
    { encoding: "utf8" },
  )
  return `${result.stdout}${result.stderr}`
}

describe("psd-image-gen --size", () => {
  it("refuses an unsupported size", () => {
    expect(run("999x999")).toContain("Invalid --size")
  })

  it.each(["auto", "1024x1536", "square", "portrait", "landscape", "letter", "slide", "banner"])(
    "accepts %s",
    (size) => {
      const output = run(size)
      expect(output).not.toContain("Invalid --size")
      expect(output).toContain("--image file not found")
    },
  )
})
