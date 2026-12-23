/** @jest-environment node */

import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "@jest/globals"

import { buildGoogleApiRequest } from "@/lib/agent-workspace/google-api"
import methods from "@/lib/agent-workspace/google-api-methods.json"

const GOOGLE_HOSTS = new Set([
  "calendar.googleapis.com",
  "chat.googleapis.com",
  "docs.googleapis.com",
  "forms.googleapis.com",
  "gmail.googleapis.com",
  "meet.googleapis.com",
  "people.googleapis.com",
  "sheets.googleapis.com",
  "slides.googleapis.com",
  "tasks.googleapis.com",
  "www.googleapis.com",
])

function build(argv: string[]): string {
  const { method, url } = buildGoogleApiRequest(argv)
  return `${method} ${url.href}`
}

describe("the method table", () => {
  it("covers every write the policy allows", () => {
    const source = readFileSync(
      join(process.cwd(), "lib/agent-workspace/command-executor.ts"),
      "utf8"
    )
    const start = source.indexOf("const ALLOWED_WRITES = new Set([")
    const list = source.slice(start, source.indexOf("\n])", start))
    const writes = list
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith('"'))
      .map((line) => line.slice(1, line.indexOf('"', 1)))
      .filter((operation) => !operation.includes("+"))
    expect(writes.length).toBeGreaterThan(20)
    expect(writes.filter((operation) => !(operation in methods))).toEqual([])
  })

  it("only names Google's API hosts, over HTTPS", () => {
    for (const entry of Object.values(methods)) {
      const [method, address] = entry.split(" ")
      const url = new URL(address)
      expect(["GET", "POST", "PATCH", "PUT", "DELETE"]).toContain(method)
      expect(url.protocol).toBe("https:")
      expect(GOOGLE_HOSTS.has(url.host)).toBe(true)
    }
  })

  it("has no way to send mail, empty the trash or delete a file", () => {
    const deletes = Object.entries(methods)
      .filter(([, entry]) => entry.startsWith("DELETE"))
      .map(([operation]) => operation)
    expect(deletes).toEqual(["gmail users settings filters delete"])
    expect(Object.keys(methods).filter((name) => / (send|import|trash|emptytrash)$/.test(name))).toEqual([])
  })
})

describe("building a request", () => {
  it.each([
    [
      ["gmail", "users", "messages", "attachments", "get", "--params", '{"messageId":"m1","id":"a1"}'],
      "GET https://gmail.googleapis.com/gmail/v1/users/me/messages/m1/attachments/a1",
    ],
    [
      ["calendar", "events", "list", "--params", '{"calendarId":"a@psd401.net","singleEvents":true}'],
      "GET https://www.googleapis.com/calendar/v3/calendars/a%40psd401.net/events?singleEvents=true",
    ],
    [
      ["sheets", "spreadsheets", "values", "get", "--params", '{"spreadsheetId":"s1","range":"Tab 1!A1:B2"}'],
      "GET https://sheets.googleapis.com/v4/spreadsheets/s1/values/Tab%201!A1%3AB2",
    ],
    [
      ["sheets", "spreadsheets", "values", "batchGet", "--params", '{"spreadsheetId":"s1","ranges":["A1","B1"]}'],
      "GET https://sheets.googleapis.com/v4/spreadsheets/s1/values:batchGet?ranges=A1&ranges=B1",
    ],
    [
      ["chat", "spaces", "messages", "list", "--params", '{"parent":"spaces/AAA"}'],
      "GET https://chat.googleapis.com/v1/spaces/AAA/messages",
    ],
    [
      ["drive", "accessproposals", "resolve", "--params", '{"fileId":"f","proposalId":"p"}', "--json", "{}"],
      "POST https://www.googleapis.com/drive/v3/files/f/accessproposals/p:resolve",
    ],
    [
      ["tasks", "tasks", "move", "--params", '{"tasklist":"@default","task":"t1","parent":"h1"}'],
      "POST https://tasks.googleapis.com/tasks/v1/lists/%40default/tasks/t1/move?parent=h1",
    ],
  ])("%j", (argv, expected) => {
    expect(build(argv)).toBe(expected)
  })

  it("appends a row from +append", () => {
    const request = buildGoogleApiRequest([
      "sheets", "+append", "--spreadsheet", "s1", "--values", "a,b",
    ])
    expect(request.url.href).toBe(
      "https://sheets.googleapis.com/v4/spreadsheets/s1/values/A1:append?valueInputOption=USER_ENTERED"
    )
    expect(request.body).toEqual({ values: [["a", "b"]] })
  })

  it.each([
    ["a path that climbs", ["chat", "spaces", "messages", "list", "--params", '{"parent":"spaces/../users"}'], "not valid: parent"],
    ["a dot id", ["drive", "files", "get", "--params", '{"fileId":".."}'], "not valid: fileId"],
    ["a missing id", ["drive", "files", "get"], 'needs "fileId"'],
    ["another token", ["drive", "files", "list", "--params", '{"access_token":"x"}'], "not allowed: access_token"],
    ["an API key", ["drive", "files", "list", "--params", '{"key":"x"}'], "not allowed: key"],
    ["an unknown flag", ["drive", "files", "list", "--upload", "/etc/passwd"], "not supported for drive files list: --upload"],
    ["a joined flag", ["drive", "files", "list", '--params={"q":"x"}'], "not supported"],
    ["a repeated flag", ["drive", "files", "list", "--params", "{}", "--params", "{}"], "repeated: --params"],
    ["an operation Google doesn't have", ["drive", "files", "search"], "not available: drive files search"],
    ["a body on a read", ["drive", "files", "list", "--json", '{"q":"x"}'], "takes --params, not --json"],
    ["a body that isn't an object", ["tasks", "tasklists", "insert", "--json", '{"resource":"x"}'], "must hold a JSON object"],
  ])("refuses %s", (_name, argv, message) => {
    expect(() => buildGoogleApiRequest(argv)).toThrow(message)
  })

  it("escapes an id rather than letting it add a path or a query", () => {
    expect(build(["drive", "files", "get", "--params", '{"fileId":"a/b?alt=media"}'])).toBe(
      "GET https://www.googleapis.com/drive/v3/files/a%2Fb%3Falt%3Dmedia"
    )
  })
})
