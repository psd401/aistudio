import { describe, expect, test } from "bun:test"
import { Readable } from "node:stream"
import { readChatFiles, sendChatFiles, type ChatFileDependencies } from "./chat-files"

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
