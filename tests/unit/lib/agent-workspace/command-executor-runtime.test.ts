/** @jest-environment node */

import { afterAll, beforeEach, describe, expect, it, jest } from "@jest/globals"

import { executeWorkspaceCommand } from "@/lib/agent-workspace/command-executor"
import { googleResponse } from "./google-response"

const googleFetch = jest.spyOn(globalThis, "fetch")

interface SentRequest {
  url: URL
  method: string
  headers: Record<string, string>
  body: unknown
  redirect?: string
}

function sent(index = 0): SentRequest {
  const [url, init] = googleFetch.mock.calls[index]
  return {
    url: new URL(String(url)),
    method: init?.method ?? "GET",
    headers: init?.headers as Record<string, string>,
    body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    redirect: init?.redirect,
  }
}

function answer(body: unknown, status = 200): Response {
  return googleResponse(JSON.stringify(body), "application/json; charset=UTF-8", status)
}

function run(scope: "agent" | "user", argv: string[]) {
  return executeWorkspaceCommand({ scope, argv }, "owner-token", "caller@psd401.net")
}

beforeEach(() => {
  googleFetch.mockReset()
  googleFetch.mockImplementation(async () => answer({ ok: true }))
})
afterAll(() => googleFetch.mockRestore())

describe("Workspace commands sent to Google's APIs", () => {
  it("sends an agent's Chat message with the token for that account", async () => {
    await run("agent", ["chat", "+send", "--space", "spaces/AAQA13FQZFA", "--text", "Test summary"])

    expect(sent()).toEqual({
      url: new URL("https://chat.googleapis.com/v1/spaces/AAQA13FQZFA/messages"),
      method: "POST",
      headers: { Authorization: "Bearer owner-token", "Content-Type": "application/json" },
      body: { text: "Test summary" },
      redirect: "error",
    })
  })

  it("never calls Google for a command the policy refuses", async () => {
    for (const argv of [
      ["gmail", "users", "messages", "send", "--json", "{}"],
      ["gmail", "+send", "--to", "a@psd401.net"],
      ["drive", "files", "delete", "--params", '{"fileId":"f1"}'],
      ["drive", "+upload", "/etc/passwd"],
    ]) {
      await expect(run("agent", argv)).rejects.toThrow()
    }
    expect(googleFetch).not.toHaveBeenCalled()
  })

  it.each([
    '{"addLabelIds":["TRASH"]}',
    '{"resource":{"addLabelIds":["TRASH"]}}',
    '{"requestBody":{"addLabelIds":["spam"]}}',
    '{"add_label_ids":["TRASH"]}',
  ])("never trashes a message through its labels: %s", async (body) => {
    await expect(
      run("user", ["gmail", "users", "messages", "modify", "--params", '{"id":"m1"}', "--json", body])
    ).rejects.toThrow()
    expect(googleFetch).not.toHaveBeenCalled()
  })

  it("won't check ownership of one file and share another", async () => {
    await expect(
      run("agent", [
        "drive", "permissions", "create",
        "--params", '{"fileId":"someone-elses","sendNotificationEmail":false}',
        "--json", '{"fileId":"mine","type":"user","role":"reader","emailAddress":"other@psd401.net"}',
      ])
    ).rejects.toThrow("two different values for fileId")
    expect(googleFetch).not.toHaveBeenCalled()
  })

  it("takes a share's fileId from the body and keeps it out of what Google receives", async () => {
    await run("agent", [
      "drive", "permissions", "create", "--json",
      '{"fileId":"f1","type":"user","role":"reader","emailAddress":"caller@psd401.net"}',
    ])
    expect(sent().url.pathname).toBe("/drive/v3/files/f1/permissions")
    expect(sent().body).toEqual({
      type: "user",
      role: "reader",
      emailAddress: "caller@psd401.net",
    })
  })

  it("asks Drive for shared-drive files too", async () => {
    await run("user", ["drive", "files", "list", "--params", '{"q":"name contains \'budget\'"}'])
    const { searchParams } = sent().url
    expect(searchParams.get("q")).toBe("name contains 'budget'")
    expect(searchParams.get("supportsAllDrives")).toBe("true")
    expect(searchParams.get("includeItemsFromAllDrives")).toBe("true")
  })

  it("creates a Gmail draft from the +draft helper", async () => {
    await run("user", ["gmail", "+draft", "--to", "a@psd401.net", "--subject", "Hi", "--body", "Hello"])
    expect(sent().url.href).toBe("https://gmail.googleapis.com/gmail/v1/users/me/drafts")
    expect(sent().body).toEqual({ message: { raw: expect.any(String) } })
  })

  it("passes on Google's reason in the wording the skill reads", async () => {
    googleFetch.mockImplementation(async () =>
      answer(
        { error: { code: 404, message: "File not found: f1.", errors: [{ reason: "notFound" }] } },
        404
      )
    )
    await expect(
      run("user", ["drive", "files", "get", "--params", '{"fileId":"f1"}'])
    ).rejects.toThrow(
      "Workspace request failed: error[api]: File not found: f1. (HTTP 404, notFound)"
    )
    expect(googleFetch).toHaveBeenCalledTimes(1)
  })

  it("repeats a busy read, and never repeats a write", async () => {
    googleFetch.mockImplementationOnce(async () => answer({ error: { message: "Busy" } }, 503))
    const read = await run("user", ["gmail", "users", "messages", "list"])
    expect(JSON.parse(read.stdout)).toEqual({ ok: true })
    expect(googleFetch).toHaveBeenCalledTimes(2)

    googleFetch.mockReset()
    googleFetch.mockImplementation(async () => answer({ error: { message: "Busy" } }, 503))
    await expect(
      run("user", ["tasks", "tasks", "insert", "--params", '{"tasklist":"@default"}', "--json", '{"title":"t"}'])
    ).rejects.toThrow("Busy (HTTP 503)")
    expect(googleFetch).toHaveBeenCalledTimes(1)
  })

  it("keeps the token out of a network failure's message", async () => {
    googleFetch.mockRejectedValue(new Error("connect failed for owner-token"))
    await expect(run("user", ["gmail", "users", "getProfile"])).rejects.toThrow()
    await expect(run("user", ["gmail", "users", "messages", "list"])).rejects.toThrow(
      /^Workspace request failed: Google could not be reached$/
    )
  })

  it("follows pages until the last, one page per line", async () => {
    googleFetch
      .mockImplementationOnce(async () => answer({ files: [1], nextPageToken: "two" }))
      .mockImplementationOnce(async () => answer({ files: [2] }))
    const { stdout } = await run("user", ["drive", "files", "list", "--page-all"])
    expect(stdout.split("\n").map((line) => JSON.parse(line).files)).toEqual([[1], [2]])
    expect(sent(1).url.searchParams.get("pageToken")).toBe("two")
  })

  it("refuses an answer over 2 MB and says how to ask for less", async () => {
    googleFetch.mockImplementation(async () => answer({ text: "x".repeat(2 * 1024 * 1024) }))
    await expect(
      run("user", ["docs", "documents", "get", "--params", '{"documentId":"d1"}'])
    ).rejects.toThrow('Workspace answer is over 2 MB. Ask for less with "fields"')
  })
})
