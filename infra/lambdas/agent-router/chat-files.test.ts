import { describe, expect, test } from "bun:test"
import { Readable } from "node:stream"
import {
  isShownByDriveLink,
  readChatFiles,
  sendChatFiles,
  type ChatFileDependencies,
} from "./chat-files"
import { agentRouterTestHelpers, createLogger } from "./index"

const TARGET = {
  spaceName: "spaces/dm",
  threadName: "spaces/dm/threads/t",
  workspacePrefix: "owner",
}

function dependencies(overrides: Partial<ChatFileDependencies> = {}) {
  const opened: string[] = []
  const posts: Array<Record<string, unknown>> = []
  const warnings: Array<Record<string, unknown> | undefined> = []
  const all: ChatFileDependencies = {
    open: async key => {
      opened.push(key)
      return { body: Readable.from(["x"]), bytes: 1 }
    },
    upload: async (_space, file) => ({
      attachmentDataRef: { attachmentUploadToken: `token-${file.name}` },
    }),
    post: async (_space, body) => {
      posts.push(body)
    },
    log: { info: () => {}, warn: (_message, meta) => warnings.push(meta) },
    ...overrides,
  }
  return { all, opened, posts, warnings }
}

describe("files under an answer", () => {
  test("a single file that the answer links to in Drive is already shown", () => {
    const link = (id: string) => `https://drive.google.com/file/d/${id}/view?usp=drivesdk`
    const one = readChatFiles(["work/a.pdf"])
    const two = readChatFiles(["work/a.pdf", "work/b.pdf"])
    expect(isShownByDriveLink(one, `It's ready:\n\n${link("a-1")}\n\nEnjoy.`)).toBe(true)
    expect(
      isShownByDriveLink(one, "Here:\nhttps://docs.google.com/document/d/a-1/edit?rtpof=true")
    ).toBe(true)
    expect(isShownByDriveLink(one, "Done.")).toBe(false)
    expect(isShownByDriveLink(one, `${link("a-1")}\n${link("b-2")}`)).toBe(false)
    expect(isShownByDriveLink(two, link("a-1"))).toBe(false)
  })

  test("a link to something else does not keep the file from being attached", () => {
    const one = readChatFiles(["work/a.pdf"])
    const source = "https://drive.google.com/file/d/source/view"
    expect(isShownByDriveLink(one, `I used [the plan](${source}).`)).toBe(false)
    expect(isShownByDriveLink(one, `I used ${source} for this.`)).toBe(false)
    expect(isShownByDriveLink(one, `Done.\n\n[^1]: [Plan](${source})`)).toBe(false)
  })

  test("a link that was cut off a long reply does not count", () => {
    const link = "https://drive.google.com/file/d/a-1/view"
    const posted = (text: string) =>
      String(
        agentRouterTestHelpers.prepareGoogleChatMessage(
          "spaces/dm",
          text,
          createLogger({ requestId: "chat-files-test" }),
          true
        ).messageBody.text
      )
    const one = readChatFiles(["work/a.pdf"])
    expect(isShownByDriveLink(one, posted(`Done.\n\n${link}`))).toBe(true)
    expect(isShownByDriveLink(one, posted(`${"x".repeat(32_000)}\n\n${link}`))).toBe(false)
  })

  test("only deliverable files inside work/ are read", () => {
    expect(
      readChatFiles([
        "work/report.PDF",
        "work/a/b.png",
        "work/../MEMORY.md",
        "MEMORY.md",
        "work/run.sh",
        "work//x.pdf",
        42,
      ]).map(file => [file.path, file.contentType])
    ).toEqual([
      ["work/report.PDF", "application/pdf"],
      ["work/a/b.png", "image/png"],
    ])
    expect(readChatFiles(undefined)).toEqual([])
    expect(readChatFiles(Array(9).fill("work/a.pdf"))).toHaveLength(5)
  })

  test("each file is posted in the answer's thread, from the owner's workspace", async () => {
    const { all, opened, posts } = dependencies()
    await sendChatFiles(TARGET, readChatFiles(["work/a.pdf", "work/b.png"]), all)
    expect(opened).toEqual(["owner/work/a.pdf", "owner/work/b.png"])
    expect(posts).toEqual(
      ["a.pdf", "b.png"].map(name => ({
        text: name,
        attachment: [{ attachmentDataRef: { attachmentUploadToken: `token-${name}` } }],
        thread: { name: "spaces/dm/threads/t" },
      }))
    )
  })

  test("a file that fails or is too large doesn't stop the others", async () => {
    const sizes = [60 * 1024 * 1024, 1, 1]
    const { all, posts, warnings } = dependencies({
      open: async key => {
        if (key.endsWith("missing.pdf")) throw new Error("NoSuchKey: missing.pdf")
        return { body: Readable.from(["x"]), bytes: sizes.shift() ?? 1 }
      },
    })
    await sendChatFiles(
      TARGET,
      readChatFiles(["work/big.pdf", "work/missing.pdf", "work/ok.pdf"]),
      all
    )
    expect(posts.map(post => post.text)).toEqual(["ok.pdf"])
    expect(warnings).toHaveLength(2)
    expect(JSON.stringify(warnings)).not.toContain("missing.pdf")
  })
})
