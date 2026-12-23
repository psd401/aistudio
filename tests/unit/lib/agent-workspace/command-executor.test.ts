import {
  draftWriteAudit,
  executeWorkspaceCommand,
  expandGmailDraftHelper,
  outboundMessageAudit,
  requiredWorkspaceScopeGap,
  validateEmailTaskWorkspaceCommand,
  validateScheduledWorkspaceCommand,
  validateWorkspaceCommand,
  WorkspaceCommandValidationError,
  workspaceOperation,
} from "@/lib/agent-workspace/command-executor"
import { googleResponse } from "./google-response"

const DRIVE_FOLDER_MIME = "application/vnd.google-apps.folder"
const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file"
const DRIVE_METADATA_SCOPE = "https://www.googleapis.com/auth/drive.metadata"
const DRIVE_READ_SCOPE = "https://www.googleapis.com/auth/drive.readonly"

function defineTrustedWorkspaceCommandPolicySuite1Part1() {
  it("limits sender-influenced email tasks to one task-insert operation", () => {
    expect(() =>
      validateEmailTaskWorkspaceCommand({
        scope: "user",
        argv: [
          "tasks",
          "tasks",
          "insert",
          "--params",
          '{"tasklist":"@default"}',
          "--json",
          '{"title":"Review email"}',
        ],
      })
    ).not.toThrow()
    expect(() =>
      validateEmailTaskWorkspaceCommand({
        scope: "user",
        argv: ["gmail", "users", "messages", "list"],
      })
    ).toThrow("only insert")
    expect(() =>
      validateEmailTaskWorkspaceCommand({
        scope: "agent",
        argv: ["tasks", "tasks", "insert"],
      })
    ).toThrow("only insert")
  })

  it("allows bounded read operations", () => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "user",
        argv: ["gmail", "users", "messages", "list", "--params", '{"userId":"me"}'],
      })
    ).not.toThrow()
  })

  it.each([
    ["long flag", "--output", "/app/.next/cache/poisoned"],
    ["long equals", "--output=/app/.next/cache/poisoned"],
    ["short flag", "-o", "/app/.next/cache/poisoned"],
    ["short equals", "-o=/app/.next/cache/poisoned"],
    ["short attached", "-o/app/.next/cache/poisoned"],
    ["mixed case", "--OuTpUt=/app/.next/cache/poisoned"],
  ])("rejects caller-selected response files via %s", (_name, ...flags) => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "user",
        argv: [
          "drive",
          "files",
          "export",
          "--params",
          '{"fileId":"drive-controlled"}',
          ...flags,
        ],
      })
    ).toThrow(/cannot write response data to a file/)
  })

  it("rejects a mutation token hidden before a read action", () => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "user",
        argv: ["drive", "files", "delete", "list"],
      })
    ).toThrow(/contains a mutation/)
  })

  it.each([
    ["gmail", "users", "messages", "send"],
    ["gmail", "users", "messages", "delete"],
    ["calendar", "events", "delete"],
    ["drive", "files", "delete"],
  ])("rejects destructive or external-effect operation %s", (...argv) => {
    expect(() =>
      validateWorkspaceCommand({ scope: "user", argv })
    ).toThrow(/not allowed/)
  })

  // Regression: `gmail +draft` is the form SKILL.md documents for composing a
  // draft, but only the canonical `gmail users drafts create` was allowlisted,
  // so every documented invocation was refused (agent_failures 1953) and the
  // agent had no way to draft mail at all.
  it("allows the documented gmail +draft helper on the user slot", () => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "user",
        argv: ["gmail", "+draft", "--to", "bill@psd401.net", "--subject", "Hi"],
      })
    ).not.toThrow()
  })

  it.each([["+send"], ["+reply"], ["+reply-all"], ["+forward"]])(
    "still refuses the mail-sending helper %s",
    (verb) => {
      expect(() =>
        validateWorkspaceCommand({
          scope: "user",
          argv: ["gmail", verb, "--to", "bill@psd401.net"],
        })
      ).toThrow(/not allowed/)
    }
  )

  // A move carries no --json body — addParents/removeParents are query params.
  // The skill gate allows it; this validator must agree, or the command passes
  // the skill and then dies here with operation_not_allowed.
  it("allows a params-only Drive parent move on the user slot", () => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "user",
        argv: [
          "drive", "files", "update",
          "--params", '{"fileId":"f1","addParents":"folder2","removeParents":"folder1"}',
        ],
      })
    ).not.toThrow()
    expect(() =>
      validateWorkspaceCommand({
        scope: "user",
        argv: ["drive", "files", "update", "--params", '{"fileId":"f1","addParents":"f2"}'],
      })
    ).not.toThrow()
  })

  it("requires agent ownership for file creation", () => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "user",
        argv: ["docs", "documents", "create", "--json", "{}"],
      })
    ).toThrow(/agent-owned/)
  })

  it("allows a user-owned Drive folder with no content", () => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "user",
        argv: [
          "drive",
          "files",
          "create",
          "--json",
          JSON.stringify({
            name: "Budget 2026",
            mimeType: DRIVE_FOLDER_MIME,
          }),
        ],
      })
    ).not.toThrow()
  })

  }

function defineTrustedWorkspaceCommandPolicySuite1Part2() {
  it("still refuses a move that smuggles content or unknown query params", () => {
    const move = (params: string, extra: string[] = []) =>
      validateWorkspaceCommand({
        scope: "user",
        argv: ["drive", "files", "update", "--params", params, ...extra],
      })
    expect(() => move('{"fileId":"f1","addParents":"f2","uploadType":"media"}')).toThrow()
    expect(() => move('{"fileId":"f1","addParents":"f2","unexpected":"x"}')).toThrow()
    // No parents and no body — nothing to inspect, so still refused.
    expect(() => move('{"fileId":"f1"}')).toThrow()
    // Parents plus a non-metadata body is still judged on the body.
    expect(() => move('{"fileId":"f1","addParents":"f2"}', ["--json", '{"trashed":true}'])).toThrow()
    // Parents plus a metadata body is a rename+move.
    expect(() => move('{"fileId":"f1","addParents":"f2"}', ["--json", '{"name":"Q3"}'])).not.toThrow()
  })

  it.each([
    {
      name: "non-folder",
      argv: [
        "drive",
        "files",
        "create",
        "--json",
        JSON.stringify({
          name: "Report",
          mimeType: "application/vnd.google-apps.document",
        }),
      ],
    },
    {
      name: "content attachment",
      argv: [
        "drive",
        "files",
        "create",
        "--json",
        JSON.stringify({ name: "Folder", mimeType: DRIVE_FOLDER_MIME }),
        "--media",
        "/tmp/content",
      ],
    },
    {
      name: "trash field",
      argv: [
        "drive",
        "files",
        "create",
        "--json",
        JSON.stringify({
          name: "Folder",
          mimeType: DRIVE_FOLDER_MIME,
          trashed: false,
        }),
      ],
    },
  ])("rejects user-owned Drive folder creation with $name", ({ argv }) => {
    expect(() =>
      validateWorkspaceCommand({ scope: "user", argv })
    ).toThrow(/limited to an untrashed folder/)
  })

  it("allows approved user-owned Drive metadata updates", () => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "user",
        argv: [
          "drive",
          "files",
          "update",
          "--params",
          JSON.stringify({
            fileId: "file-1",
            addParents: "folder-1",
            removeParents: "folder-2",
          }),
          "--json",
          JSON.stringify({ name: "Renamed", starred: true }),
        ],
      })
    ).not.toThrow()
  })

  it.each([
    { name: "content field", resource: { contentHints: { indexableText: "x" } } },
    { name: "trash field", resource: { trashed: true } },
    { name: "unknown field", resource: { name: "x", owners: ["other"] } },
  ])("rejects user-owned Drive updates with $name", ({ resource }) => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "user",
        argv: [
          "drive",
          "files",
          "update",
          "--json",
          JSON.stringify(resource),
        ],
      })
    ).toThrow(/approved metadata/)
  })

  it("rejects user-owned Drive metadata updates that attach content", () => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "user",
        argv: [
          "drive",
          "files",
          "update",
          "--json",
          JSON.stringify({ name: "Renamed" }),
          "--upload-type",
          "media",
        ],
      })
    ).toThrow(/approved metadata/)
  })

  }

function defineTrustedWorkspaceCommandPolicySuite1Part3() {it("rejects Gmail modify attempts that add TRASH", () => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "user",
        argv: [
          "gmail",
          "users",
          "messages",
          "modify",
          "--json",
          '{"addLabelIds":["TRASH"]}',
        ],
      })
    ).toThrow(/destructive/)
  })

  it.each([
    ["calendar", "events", "patch"],
    ["calendar", "events", "update"],
    ["docs", "documents", "batchUpdate"],
    ["sheets", "spreadsheets", "batchUpdate"],
    ["slides", "presentations", "batchUpdate"],
    ["tasks", "tasks", "patch"],
    ["tasks", "tasks", "update"],
  ])("allows %s %s %s on the agent slot", (...argv) => {
    // These were refused by a provenance gate that nothing could satisfy, so an
    // agent could create a Doc and never write to or share it (agent_failures
    // 798). They are ordinary agent-slot writes now.
    expect(() =>
      validateWorkspaceCommand({ scope: "agent", argv })
    ).not.toThrow()
  })


  it.each([
    ["calendar", "events", "insert"],
    ["docs", "documents", "create"],
    ["sheets", "spreadsheets", "create"],
    ["slides", "presentations", "create"],
    ["tasks", "tasks", "insert"],
  ])("preserves safe agent create operation %s %s %s", (...argv) => {
    expect(() =>
      validateWorkspaceCommand({ scope: "agent", argv })
    ).not.toThrow()
  })

  it.each([
    [
      "helper",
      [
        "chat",
        "+send",
        "--space",
        "spaces/AAQA13FQZFA",
        "--text",
        "Test summary",
      ],
    ],
    [
      "raw API",
      [
        "chat",
        "spaces",
        "messages",
        "create",
        "--params",
        '{"parent":"spaces/AAQA13FQZFA"}',
        "--json",
        '{"text":"Test summary"}',
      ],
    ],
  ])("allows agent-owned Chat messages through the %s form", (_name, argv) => {
    expect(() =>
      validateWorkspaceCommand({ scope: "agent", argv })
    ).not.toThrow()
  })

  it.each([
    [
      "helper",
      [
        "chat",
        "+send",
        "--space",
        "spaces/AAQA13FQZFA",
        "--text",
        "No",
      ],
    ],
    [
      "raw API",
      [
        "chat",
        "spaces",
        "messages",
        "create",
        "--params",
        '{"parent":"spaces/AAQA13FQZFA"}',
        "--json",
        '{"text":"No"}',
      ],
    ],
  ])("keeps Chat message writes off the human user slot via %s", (_name, argv) => {
    expect(() =>
      validateWorkspaceCommand({ scope: "user", argv })
    ).toThrow(/agent-owned Workspace account/)
  })

  it("does not let the Chat send helper hide before a read action", () => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "agent",
        argv: ["chat", "+send", "list"],
      })
    ).toThrow(/contains a mutation/)
  })

  it.each([
    [
      "helper",
      [
        "chat",
        "+send",
        "--space",
        "spaces/AAQA13FQZFA",
        "--text",
        "No",
      ],
    ],
    ["raw API", ["chat", "spaces", "messages", "create", "--json", "{}"]],
  ])("allows %s Chat sends from scheduled runs", (_name, argv) => {
    // Recurring jobs post to spaces their owner named when creating the
    // schedule. This previously threw; the gate could not distinguish
    // pre-authorized destinations from arbitrary ones and refused both.
    expect(() =>
      validateScheduledWorkspaceCommand({ scope: "agent", argv })
    ).not.toThrow()
  })

  it("keeps scheduled Workspace reads available", () => {
    expect(() =>
      validateScheduledWorkspaceCommand({
        scope: "agent",
        argv: ["chat", "spaces", "messages", "list"],
      })
    ).not.toThrow()
  })

  it.each([
    ["append", ["sheets", "spreadsheets", "values", "append"]],
    ["update", ["sheets", "spreadsheets", "values", "update"]],
  ])("allows intentional scheduled Sheet value %s sync", (_name, argv) => {
    expect(() =>
      validateScheduledWorkspaceCommand({ scope: "agent", argv })
    ).not.toThrow()
  })
}

function defineTrustedWorkspaceCommandPolicySuite1Part4() {
  it.each([
    ["calendar", "events", "patch"],
    ["calendar", "events", "update"],
    ["docs", "documents", "batchUpdate"],
    // drive comments create was added to AGENT_ONLY_WRITES alongside the Forms
    // operations but was the one addition with no user-slot case, so nothing
    // would have gone red if it drifted back out — the exact failure mode
    // allowlist-doc-drift.test.ts exists to prevent, since that test only
    // asserts the agent slot is allowed.
    ["drive", "comments", "create"],
    ["drive", "permissions", "create"],
    ["forms", "forms", "create"],
    ["forms", "forms", "batchUpdate"],
    ["sheets", "spreadsheets", "batchUpdate"],
    ["slides", "presentations", "batchUpdate"],
    ["tasks", "tasks", "patch"],
    ["tasks", "tasks", "update"],
  ])("still refuses %s %s %s on the user slot", (...argv) => {
    // The impersonation boundary is what survives removing the gate: the same
    // call on the user slot would restructure the user's own Workspace as them.
    expect(() =>
      validateWorkspaceCommand({ scope: "user", argv })
    ).toThrow(/must use the agent-owned Workspace account/)
  })

  it.each([
    ["forms", "forms", "create"],
    ["forms", "forms", "batchUpdate"],
  ])("still allows %s %s %s on the agent slot", (...argv) => {
    // The slot restriction above must not have made the operation unreachable:
    // the agent slot is the one psd-workspace/SKILL.md documents for Forms.
    expect(() =>
      validateWorkspaceCommand({ scope: "agent", argv })
    ).not.toThrow()
  })
}

const defineTrustedWorkspaceCommandPolicySuite1 = () => {
  defineTrustedWorkspaceCommandPolicySuite1Part1()
  defineTrustedWorkspaceCommandPolicySuite1Part2()
  defineTrustedWorkspaceCommandPolicySuite1Part3()
  defineTrustedWorkspaceCommandPolicySuite1Part4()
};

describe("trusted Workspace command policy", defineTrustedWorkspaceCommandPolicySuite1)

describe("gmail +draft gate parity", () => {
  // The gate judges `gmail +draft`; Google gets what it expands into. That is
  // only safe while all three operations carry the same verdict on every slot —
  // moving `drafts update` into AGENT_ONLY_WRITES alone would let
  // `+draft --draft-id` run an agent-only write on the user slot unjudged (#1894).
  it.each([["agent"], ["user"]] as const)(
    "gives gmail +draft the same %s-slot verdict as both of its expansions",
    (scope) => {
      const helper = ["gmail", "+draft", "--to", "bill@psd401.net", "--body", "x"]
      const verdict = (argv: string[]) => {
        try {
          validateWorkspaceCommand({ scope, argv })
          return "allowed"
        } catch (error) {
          return error instanceof Error ? error.message : String(error)
        }
      }
      const create = expandGmailDraftHelper(helper)
      const update = expandGmailDraftHelper([...helper, "--draft-id", "r-1"])
      expect(create.slice(0, 4).join(" ")).toBe("gmail users drafts create")
      expect(update.slice(0, 4).join(" ")).toBe("gmail users drafts update")
      expect(verdict(create)).toBe(verdict(helper))
      expect(verdict(update)).toBe(verdict(helper))
    }
  )
})

describe("Sheet value command policy", () => {
  it.each([
    ["sheets", "spreadsheets", "values", "append"],
    ["sheets", "spreadsheets", "values", "update"],
  ])("allows agent-owned Sheet value writes via %s %s %s %s", (...argv) => {
    expect(() =>
      validateWorkspaceCommand({ scope: "agent", argv })
    ).not.toThrow()
  })

  it.each([
    ["sheets", "spreadsheets", "values", "append"],
    ["sheets", "spreadsheets", "values", "update"],
  ])("keeps Sheet value writes off the human user slot", (...argv) => {
    expect(() =>
      validateWorkspaceCommand({ scope: "user", argv })
    ).toThrow(/agent-owned Workspace account/)
  })

  it("allows canonical Sheet value reads and corrects the +read helper", () => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "agent",
        argv: ["sheets", "spreadsheets", "values", "get"],
      })
    ).not.toThrow()
    expect(() =>
      validateWorkspaceCommand({
        scope: "agent",
        argv: ["sheets", "+read", "get"],
      })
    ).toThrow(/`\+read`.*`sheets spreadsheets values get`/)
  })
})

describe("Workspace operation diagnostics", () => {
  it("preserves ordinary command operations", () => {
    expect(
      workspaceOperation(["SHEETS", "spreadsheets", "values", "update"])
    ).toBe("sheets spreadsheets values update")
  })

  it("replaces oversized operations with an explicit bounded sentinel", () => {
    expect(workspaceOperation(["X".repeat(1_000_000)])).toBe(
      "<operation-too-long>"
    )
  })

  it("uses an explicit sentinel when no operation tokens are available", () => {
    expect(workspaceOperation(["--help"])).toBe("<operation-unavailable>")
  })
})

const defineWorkspaceUserSlotScopeUpgradesSuite2 = () => {
  const oldScopes = DRIVE_FILE_SCOPE
  const currentScopes = [
    DRIVE_FILE_SCOPE,
    DRIVE_METADATA_SCOPE,
    DRIVE_READ_SCOPE,
  ].join(" ")

  it.each([
    ["drive files list", ["drive", "files", "list"], DRIVE_READ_SCOPE],
    ["drive files get", ["drive", "files", "get"], DRIVE_READ_SCOPE],
    ["drive files export", ["drive", "files", "export"], DRIVE_READ_SCOPE],
    ["drive changes list", ["drive", "changes", "list"], DRIVE_READ_SCOPE],
    ["drive files update", ["drive", "files", "update"], DRIVE_METADATA_SCOPE],
  ])("detects the missing scope for %s", (_name, argv, expectedScope) => {
    expect(requiredWorkspaceScopeGap(argv, oldScopes)).toMatchObject({
      scopes: [expectedScope],
    })
  })

  it("does not prompt after the user grants the current scopes", () => {
    expect(
      requiredWorkspaceScopeGap(["drive", "files", "list"], currentScopes)
    ).toBeNull()
    expect(
      requiredWorkspaceScopeGap(["drive", "files", "update"], currentScopes)
    ).toBeNull()
  })

  it("does not force a migration when Google omits the granted scope string", () => {
    expect(
      requiredWorkspaceScopeGap(["drive", "files", "list"], undefined)
    ).toBeNull()
  })
};

describe("Workspace user-slot scope upgrades", defineWorkspaceUserSlotScopeUpgradesSuite2)

const defineWorkspaceHelperVerbSmugglingSuite3 = () => {
  it.each([
    ["gmail +reply", ["gmail", "+reply", "list"]],
    ["gmail +reply-all", ["gmail", "+reply-all", "list"]],
    ["gmail +forward", ["gmail", "+forward", "get"]],
    ["gmail +send", ["gmail", "+send", "list"]],
    ["chat +send", ["chat", "+send", "get"]],
  ])(
    "refuses %s hidden behind a trailing read action on the user slot",
    (_name, argv) => {
      expect(() =>
        validateWorkspaceCommand({ scope: "user", argv })
      ).toThrow(/contains a mutation/)
      expect(() =>
        validateWorkspaceCommand({ scope: "agent", argv })
      ).toThrow(/contains a mutation/)
    }
  )

  it("still allows ordinary read commands", () => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "user",
        argv: ["gmail", "users", "messages", "list"],
      })
    ).not.toThrow()
    expect(() =>
      validateWorkspaceCommand({
        scope: "agent",
        argv: ["chat", "spaces", "list"],
      })
    ).not.toThrow()
  })
};

describe("Workspace helper-verb read smuggling", defineWorkspaceHelperVerbSmugglingSuite3)

const defineWorkspaceOutboundAuditSuite4 = () => {
  it("records the destination and body length of a helper-form Chat send", () => {
    expect(
      outboundMessageAudit([
        "chat",
        "+send",
        "--space",
        "spaces/AAQA13FQZFA",
        "--text",
        "Daily digest",
      ])
    ).toEqual({ space: "spaces/AAQA13FQZFA", textLength: 12 })
  })

  it("recovers the destination the logged operation prefix cannot see", () => {
    expect(
      outboundMessageAudit([
        "chat",
        "spaces",
        "messages",
        "create",
        "--params",
        JSON.stringify({ parent: "spaces/AAQA13FQZFA" }),
        "--json",
        JSON.stringify({ text: "Daily digest" }),
      ])
    ).toEqual({ space: "spaces/AAQA13FQZFA", textLength: 12 })
  })

  it("unwraps a resource-wrapped raw payload", () => {
    expect(
      outboundMessageAudit([
        "chat",
        "spaces",
        "messages",
        "create",
        "--params",
        JSON.stringify({ parent: "spaces/AAQA13FQZFA" }),
        "--json",
        JSON.stringify({ resource: { text: "Hi" } }),
      ])
    ).toEqual({ space: "spaces/AAQA13FQZFA", textLength: 2 })
  })

  it("returns null for operations that do not leave the owner's Workspace", () => {
    expect(
      outboundMessageAudit(["gmail", "users", "drafts", "create"])
    ).toBeNull()
    expect(outboundMessageAudit(["chat", "spaces", "list"])).toBeNull()
  })

  it("records whether a +draft created or replaced a draft, and which", () => {
    expect(
      draftWriteAudit(["gmail", "+draft", "--to", "a@b.c", "--body", "x"])
    ).toEqual({ draftAction: "create", draftId: null, threadId: null })
    expect(
      draftWriteAudit([
        "gmail", "+draft", "--to", "a@b.c", "--body", "x",
        "--thread-id", "t-9", "--draft-id", "r-8812",
        "--in-reply-to", "m@x", "--subject", "Re: x",
      ])
    ).toEqual({ draftAction: "update", draftId: "r-8812", threadId: "t-9" })
  })

  it("audits the raw drafts update form and ignores non-draft writes", () => {
    expect(
      draftWriteAudit([
        "gmail", "users", "drafts", "update",
        "--params", JSON.stringify({ userId: "me", id: "r-1" }),
        "--json", JSON.stringify({ id: "r-1", message: { raw: "x" } }),
      ])
    ).toEqual({ draftAction: "update", draftId: "r-1", threadId: null })
    expect(draftWriteAudit(["chat", "+send", "--text", "hi"])).toBeNull()
  })

  it("reports a missing destination rather than inventing one", () => {
    expect(
      outboundMessageAudit(["chat", "+send", "--text", "orphan"])
    ).toEqual({ space: null, textLength: 6 })
  })

  it.each([
    ["helper", ["chat", "+send", "--space", "spaces/X", "--text", "hi"]],
    [
      "raw API",
      ["chat", "spaces", "messages", "create", "--params", '{"parent":"s"}'],
    ],
  ])("audits every allowlisted Chat write via the %s form", (_name, argv) => {
    expect(() => validateWorkspaceCommand({ scope: "agent", argv })).not.toThrow()
    expect(outboundMessageAudit(argv)).not.toBeNull()
  })
};

describe("Workspace outbound message audit", defineWorkspaceOutboundAuditSuite4)

const defineEmailTaskChatRejectionSuite5 = () => {
  it.each([
    ["helper", ["chat", "+send", "--space", "spaces/X", "--text", "hi"]],
    [
      "raw API",
      ["chat", "spaces", "messages", "create", "--params", '{"parent":"s"}'],
    ],
  ])("keeps sender-influenced email tasks from sending Chat via %s", (
    _name,
    argv
  ) => {
    expect(() =>
      validateEmailTaskWorkspaceCommand({ scope: "agent", argv })
    ).toThrow(/only insert a user-owned Google task/)
    expect(() =>
      validateEmailTaskWorkspaceCommand({ scope: "user", argv })
    ).toThrow()
  })
};

describe("Email-task mode excludes Chat sends", defineEmailTaskChatRejectionSuite5)

// The static gates prove the agent SLOT and the permission SHAPE, but not whose
// file it is. Users can share their own files into the agnt_ account, so
// without a Drive check a user-owned file could be re-shared onward past the
// "your own files" boundary the exception is written around.
describe("Drive share ownership verification", () => {
  const share = {
    scope: "agent" as const,
    argv: [
      "drive", "permissions", "create",
      "--json",
      '{"fileId":"f1","type":"user","role":"writer","emailAddress":"examplea@psd401.net"}',
    ],
  }
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it("refuses a share of a file the agent does not own", async () => {
    globalThis.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ ownedByMe: false }), { status: 200 })
    ) as unknown as typeof fetch
    await expect(executeWorkspaceCommand(share, "token")).rejects.toThrow(
      /files the agent owns/
    )
  })

  it("fails closed when ownership cannot be determined", async () => {
    globalThis.fetch = jest.fn().mockResolvedValue(
      new Response("", { status: 404 })
    ) as unknown as typeof fetch
    await expect(executeWorkspaceCommand(share, "token")).rejects.toThrow(
      /ownership could not be verified/
    )
  })

  it("fails closed when the ownership check errors", async () => {
    globalThis.fetch = jest.fn().mockRejectedValue(new Error("network down")) as unknown as typeof fetch
    await expect(executeWorkspaceCommand(share, "token")).rejects.toThrow(
      /ownership could not be verified/
    )
  })

  it("refuses a share with no fileId to verify", async () => {
    globalThis.fetch = jest.fn() as unknown as typeof fetch
    await expect(
      executeWorkspaceCommand(
        {
          scope: "agent",
          argv: [
            "drive", "permissions", "create",
            "--json", '{"type":"domain","role":"reader","domain":"psd401.net"}',
          ],
        },
        "token"
      )
    ).rejects.toThrow(/needs "fileId"/)
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  it("does not run an ownership check for non-share operations", async () => {
    const googleFetch = jest.fn(async (_url: URL) => googleResponse("{}", "application/json"))
    globalThis.fetch = googleFetch as unknown as typeof fetch
    await executeWorkspaceCommand(
      { scope: "agent", argv: ["drive", "files", "list"] },
      "token"
    )
    // One call, for the listing itself, and none asking who owns a file.
    expect(googleFetch).toHaveBeenCalledTimes(1)
    expect(String(googleFetch.mock.calls[0][0])).not.toContain("ownedByMe")
  })
})

// Ownership alone is not enough: an agent-OWNED file could otherwise be shared
// to anyone, to an external address, or domain-wide as writer. The skill-side
// allowlist can be bypassed by calling the broker directly, so the shape has to
// be re-proved at this boundary or the documented policy is advisory only.
describe("Drive share shape at the broker boundary", () => {
  const share = (resource: Record<string, unknown>) =>
    validateWorkspaceCommand({
      scope: "agent",
      argv: ["drive", "permissions", "create", "--json", JSON.stringify(resource)],
    })

  // `drive permissions create` is an ordinary agent-slot write, but unlike the
  // other agent-slot operations it must additionally prove an in-district share
  // shape, so it is asserted with a payload rather than bare.
  it("allows the two documented in-district shapes", () => {
    expect(() =>
      share({ fileId: "f", type: "user", role: "writer", emailAddress: "examplea@psd401.net" })
    ).not.toThrow()
    expect(() =>
      share({ fileId: "f", type: "user", role: "reader", emailAddress: "colleague@psd401.net" })
    ).not.toThrow()
    expect(() =>
      share({ fileId: "f", type: "domain", role: "reader", domain: "psd401.net" })
    ).not.toThrow()
  })

  it.each([
    ["public link", { fileId: "f", type: "anyone", role: "reader" }],
    ["group", { fileId: "f", type: "group", role: "reader", emailAddress: "staff@psd401.net" }],
    ["external address", { fileId: "f", type: "user", role: "reader", emailAddress: "evil@outside.com" }],
    ["lookalike domain", { fileId: "f", type: "user", role: "reader", emailAddress: "x@psd401.net.evil.com" }],
    ["external domain", { fileId: "f", type: "domain", role: "reader", domain: "gmail.com" }],
    ["domain-wide writer", { fileId: "f", type: "domain", role: "writer", domain: "psd401.net" }],
    ["ownership transfer", {
      fileId: "f", type: "user", role: "writer",
      emailAddress: "examplea@psd401.net", transferOwnership: true,
    }],
    ["owner role", { fileId: "f", type: "user", role: "owner", emailAddress: "examplea@psd401.net" }],
    ["unknown key", {
      fileId: "f", type: "user", role: "reader",
      emailAddress: "examplea@psd401.net", unexpected: "x",
    }],
    ["missing role", { fileId: "f", type: "user", emailAddress: "examplea@psd401.net" }],
    ["missing recipient", { fileId: "f", type: "user", role: "reader" }],
  ])("refuses %s", (_name, resource) => {
    expect(() => share(resource)).toThrow(/in-district/)
  })

  it("refuses a share with no parseable payload", () => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "agent",
        argv: ["drive", "permissions", "create"],
      })
    ).toThrow(/in-district/)
  })
})

// The agent works for exactly one person, and that person may receive anything
// it produces or touches — any role, ownership transfer included. The other
// share rules exist to stop the agent handing data to THIRD parties.
describe("Drive shares back to the requesting user", () => {
  const CALLER = "examplea@psd401.net"
  const share = (resource: Record<string, unknown>, owner = CALLER) =>
    validateWorkspaceCommand(
      {
        scope: "agent",
        argv: ["drive", "permissions", "create", "--json", JSON.stringify(resource)],
      },
      owner
    )

  it.each([["reader"], ["commenter"], ["writer"], ["owner"], ["fileOrganizer"]])(
    "allows role %s to the caller",
    (role) => {
      expect(() =>
        share({ fileId: "f", type: "user", role, emailAddress: CALLER })
      ).not.toThrow()
    }
  )

  it("allows an ownership transfer to the caller", () => {
    expect(() =>
      share({
        fileId: "f", type: "user", role: "owner",
        emailAddress: CALLER, transferOwnership: true, moveToNewOwnersRoot: true,
      })
    ).not.toThrow()
  })

  it("matches the caller case-insensitively and ignores surrounding space", () => {
    expect(() =>
      share({ fileId: "f", type: "user", role: "owner", emailAddress: "  ExampleA@PSD401.net " })
    ).not.toThrow()
  })

  // The exemption is pinned to the SERVER-KNOWN caller, so a model naming a
  // different person falls back to the ordinary allowlist.
  it("does not extend to a third party", () => {
    expect(() =>
      share({
        fileId: "f", type: "user", role: "owner",
        emailAddress: "someone.else@psd401.net", transferOwnership: true,
      })
    ).toThrow(/limited to/)
    expect(() =>
      share({ fileId: "f", type: "user", role: "reader", emailAddress: "evil@outside.com" })
    ).toThrow(/limited to/)
  })

  it("falls back to the allowlist when the caller is unknown", () => {
    // No ownerEmail argument at all — the exemption cannot apply, so an owner
    // role is judged by the ordinary allowlist and refused.
    expect(() =>
      validateWorkspaceCommand({
        scope: "agent",
        argv: [
          "drive", "permissions", "create",
          "--json",
          JSON.stringify({ fileId: "f", type: "user", role: "owner", emailAddress: CALLER }),
        ],
      })
    ).toThrow(/limited to/)
  })
})

// Resolving an access request is a share reached from the other direction: the
// user asked, the agent grants. It was missing from the allowlist entirely, so
// the one recovery path users had during the sharing outage was refused too
// (agent_failures 1986).
describe("Drive access proposals", () => {
  const resolve = (resource: Record<string, unknown>) =>
    validateWorkspaceCommand({
      scope: "agent",
      argv: ["drive", "accessproposals", "resolve", "--json", JSON.stringify(resource)],
    })

  it.each([["reader"], ["commenter"], ["writer"]])("accepts at role %s", (role) => {
    expect(() =>
      resolve({ fileId: "f", proposalId: "p", action: "accept", role })
    ).not.toThrow()
  })

  it("accepts a role passed as a single-element list", () => {
    expect(() =>
      resolve({ fileId: "f", proposalId: "p", action: "accept", role: ["writer"] })
    ).not.toThrow()
  })

  it("allows a denial without a role", () => {
    expect(() =>
      resolve({ fileId: "f", proposalId: "p", action: "deny" })
    ).not.toThrow()
  })

  it.each([
    ["owner role", { fileId: "f", proposalId: "p", action: "accept", role: "owner" }],
    ["organizer role", { fileId: "f", proposalId: "p", action: "accept", role: "organizer" }],
    ["accept with no role", { fileId: "f", proposalId: "p", action: "accept" }],
    ["unknown action", { fileId: "f", proposalId: "p", action: "escalate", role: "writer" }],
    ["unknown key", { fileId: "f", proposalId: "p", action: "accept", role: "writer", extra: 1 }],
    // Only role[0] used to be validated, so a list smuggled a second role past
    // the ceiling — and executeWorkspaceCommand forwards the original argv to
    // Google unchanged, so nothing downstream re-reads the array.
    ["multi-element role list", { fileId: "f", proposalId: "p", action: "accept", role: ["reader", "owner"] }],
    ["empty role list", { fileId: "f", proposalId: "p", action: "accept", role: [] }],
    ["non-string role element", { fileId: "f", proposalId: "p", action: "accept", role: [{ role: "writer" }] }],
  ])("refuses %s", (_name, resource) => {
    expect(() => resolve(resource)).toThrow(/reader, commenter or writer/)
  })

  // The documented shape splits IDs into --params and the body into --json;
  // that exact argv must validate, or the SKILL.md example is broken.
  it("accepts the documented --params/--json split", () => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "agent",
        argv: [
          "drive", "accessproposals", "resolve",
          "--params", '{"fileId":"f","proposalId":"p"}',
          "--json", '{"action":"accept","role":"writer"}',
        ],
      })
    ).not.toThrow()
  })

  it("judges the union of --params and --json", () => {
    // An unrecognized key is caught wherever it was placed.
    expect(() =>
      validateWorkspaceCommand({
        scope: "agent",
        argv: [
          "drive", "accessproposals", "resolve",
          "--params", '{"fileId":"f","proposalId":"p","sneaky":1}',
          "--json", '{"action":"accept","role":"writer"}',
        ],
      })
    ).toThrow(/reader, commenter or writer/)
    // And a bad role in the body is still caught with IDs in params.
    expect(() =>
      validateWorkspaceCommand({
        scope: "agent",
        argv: [
          "drive", "accessproposals", "resolve",
          "--params", '{"fileId":"f","proposalId":"p"}',
          "--json", '{"action":"accept","role":["reader","owner"]}',
        ],
      })
    ).toThrow(/reader, commenter or writer/)
  })

  it("refuses an unparseable payload", () => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "agent",
        argv: ["drive", "accessproposals", "resolve"],
      })
    ).toThrow(/reader, commenter or writer/)
  })

  it("stays off the user slot", () => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "user",
        argv: [
          "drive", "accessproposals", "resolve",
          "--json", '{"fileId":"f","proposalId":"p","action":"accept","role":"writer"}',
        ],
      })
    ).toThrow(/agent-owned/)
  })
})

/**
 * #1801 — `parseObjectArgument` answers `null` for an unparseable --params
 * exactly as it does for an absent one, so every gate that reads query
 * parameters judged a command whose parameters it could not see, and
 * `withSharedDriveSupport` wrote its own object over the caller's value.
 * Refuse at the boundary instead: one reading, and a loud error the agent can
 * act on.
 */
describe("--params must parse (#1801)", () => {
  const listArgv = (params: string) => ({
    scope: "user" as const,
    argv: ["drive", "files", "list", "--params", params],
  })

  it("refuses the token splitCommand produces from a quoted Drive query", () => {
    expect(() =>
      validateWorkspaceCommand(
        listArgv(String.raw`{"q":"name contains \Classified\"}`)
      )
    ).toThrow(/--params is not valid JSON/)
  })

  it("names --params-file so the model has somewhere to go", () => {
    expect(() => validateWorkspaceCommand(listArgv("{oops"))).toThrow(
      /--params-file/
    )
  })

  it("refuses valid JSON that is not an object, without the quoting advice", () => {
    // `--params-file` accepts any JSON, so this shape reaches the broker
    // having passed the skill's own parse check — telling the model its
    // quotes were eaten would send it down the wrong road.
    for (const value of ['["q"]', '"q"', "42", "null"]) {
      expect(() => validateWorkspaceCommand(listArgv(value))).toThrow(
        /--params must be a JSON object/
      )
    }
  })

  it("carries the params_not_json reason code, not the generic one", () => {
    // The skill branches on `reason`; the English of the message is not a
    // contract it should have to pattern-match.
    expect.assertions(2)
    try {
      validateWorkspaceCommand(listArgv("{oops"))
    } catch (error) {
      expect(error).toBeInstanceOf(WorkspaceCommandValidationError)
      expect((error as WorkspaceCommandValidationError).reason).toBe(
        "params_not_json"
      )
    }
  })

  it("rejects an unparseable --params before any mutation gate runs", () => {
    // The whole fix rests on this order: every gate that reads parameters
    // through parseObjectArgument (drive metadata updates, share targets,
    // access proposals, Chat destinations) would otherwise judge a command
    // whose parameters it cannot see. `drive files update` on the user slot
    // hits validateUserDriveMetadataUpdate, so a reordering would surface
    // here as the metadata error instead of this one.
    expect(() =>
      validateWorkspaceCommand({
        scope: "user",
        argv: [
          "drive",
          "files",
          "update",
          "--params",
          "{oops",
          "--json",
          '{"name":"x"}',
        ],
      })
    ).toThrow(/--params is not valid JSON/)
  })

  it("accepts a Drive query whose values are single-quoted", () => {
    expect(() =>
      validateWorkspaceCommand(
        listArgv(
          JSON.stringify({ q: "name contains 'Budget' and trashed = false" })
        )
      )
    ).not.toThrow()
  })

  it("refuses a --params with no value instead of treating it as absent", () => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "user",
        argv: ["drive", "files", "list", "--params"],
      })
    ).toThrow(/--params has no value/)
  })

  it("refuses a --params followed by another flag, without the quoting advice", () => {
    // `argumentValue` would read `--pageAll` as the value and the model would
    // be told its quotes were eaten — the wrong fix for a missing value.
    expect(() =>
      validateWorkspaceCommand({
        scope: "user",
        argv: ["drive", "files", "list", "--params", "--pageAll"],
      })
    ).toThrow(/--params has no value/)
  })

  it("leaves a command with no --params alone", () => {
    expect(() =>
      validateWorkspaceCommand({
        scope: "user",
        argv: ["drive", "files", "list"],
      })
    ).not.toThrow()
  })
})
