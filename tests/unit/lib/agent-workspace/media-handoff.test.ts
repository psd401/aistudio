/** @jest-environment node */
import fs from "node:fs"
import path from "node:path"
import { googleResponse } from "./google-response"

const handOffPrivateDownload = jest.fn()

jest.mock("@/lib/agent-workspace/storage-broker", () => ({
  handOffPrivateDownload: (...a: unknown[]) => handOffPrivateDownload(...a),
}))

const { executeWorkspaceCommand } = require("@/lib/agent-workspace/command-executor")

const googleFetch = jest.spyOn(globalThis, "fetch")

/** Google answering a download with the file's bytes. */
function googleSends(body: string): void {
  googleFetch.mockImplementation(async () => googleResponse(body, "application/pdf"))
}

describe("downloaded media hand-off", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    googleSends("%PDF-1.7 fake")
    handOffPrivateDownload.mockResolvedValue({
      downloadUrl: "https://s3.example/presigned",
      contentLength: 13,
      requiredHeaders: { Range: "bytes=0-12" },
    })
  })

  afterAll(() => googleFetch.mockRestore())

  const cmd = { scope: "user" as const, argv: ["drive", "files", "get", "--params", '{"fileId":"f1","alt":"media"}'] }

  it("hands the download off through the caller's own prefix", async () => {
    const result = await executeWorkspaceCommand(cmd, "tok", "a@psd401.net", "ws/a@psd401.net")
    expect(handOffPrivateDownload).toHaveBeenCalledTimes(1)
    const args = handOffPrivateDownload.mock.calls[0][0] as {
      signedWorkspacePrefix: string
      extension: string
    }
    expect(args.signedWorkspacePrefix).toBe("ws/a@psd401.net")
    expect(args.extension).toBe("pdf")
    // Exact, not objectContaining: an earlier version of this test used
    // objectContaining and therefore never noticed that requiredHeaders was
    // being dropped, which would have made every documented fetch fail on an
    // S3 signature/range mismatch.
    expect(result.media).toEqual({
      workspacePath: "downloads/download.pdf",
      downloadUrl: "https://s3.example/presigned",
      requiredHeaders: { Range: "bytes=0-12" },
      bytes: 13,
      contentType: "application/pdf",
    })
  })

  it("carries the Range header the presigned URL was signed with", async () => {
    // The hand-off signs a bounded GET; workspace_sync.py
    // re-attaches this same header and treats a mismatch as invalid. Without
    // it on the handoff there is nothing for a caller to re-attach.
    handOffPrivateDownload.mockResolvedValue({
      downloadUrl: "https://s3.example/presigned",
      contentLength: 13,
      requiredHeaders: { Range: "bytes=0-12" },
    })
    const result = await executeWorkspaceCommand(cmd, "tok", "a@psd401.net", "ws/a@psd401.net")
    expect(result.media?.requiredHeaders).toEqual({ Range: "bytes=0-12" })
  })

  it("does nothing when no workspace prefix is supplied", async () => {
    const result = await executeWorkspaceCommand(cmd, "tok", "a@psd401.net")
    expect(handOffPrivateDownload).not.toHaveBeenCalled()
    expect(result.media).toBeUndefined()
  })

  it("keeps the command successful when the hand-off fails", async () => {
    handOffPrivateDownload.mockRejectedValue(new Error("S3 exploded"))
    const result = await executeWorkspaceCommand(cmd, "tok", "a@psd401.net", "ws/a@psd401.net")
    expect(result.stdout).toContain("saved_file")
    expect(result.media).toBeUndefined()
    expect(result.mediaError).toContain("S3 exploded")
  })

  it("skips the hand-off when the download is empty", async () => {
    // An empty answer must not be published as if it were the user's document.
    googleSends("")
    const result = await executeWorkspaceCommand(cmd, "tok", "a@psd401.net", "ws/a@psd401.net")
    expect(handOffPrivateDownload).not.toHaveBeenCalled()
    expect(result.media).toBeUndefined()
  })
})

describe("run.js forwards the hand-off to the agent", () => {
  // The broker returning `media` is useless if the CLI the agent actually
  // invokes never prints it. run.js wrote only stdout/stderr, so the whole
  // path was unreachable through the documented invocation and the unit tests
  // above — which call the executor directly — could not see that.
  const runJs = fs.readFileSync(
    path.join(process.cwd(), "infra/agent-image/skills/psd-workspace/run.js"),
    "utf8"
  )

  it("prints media and mediaError, not just stdout/stderr", () => {
    expect(runJs).toContain("result.media")
    expect(runJs).toContain("result.mediaError")
  })
})
