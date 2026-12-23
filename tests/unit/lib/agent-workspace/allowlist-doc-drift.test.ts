import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { validateWorkspaceCommand } from "@/lib/agent-workspace/command-executor"

/**
 * Every Workspace operation shown as a worked example in psd-workspace/SKILL.md
 * must be reachable through the broker validator.
 *
 * Seven operations drifted out of the allowlist in the 2026-08-03..05 window
 * alone — `drive permissions create`, the params-only move, `gmail +draft`,
 * `drive accessproposals resolve`, `forms forms create`, `gmail users labels
 * create` and `drive comments create`. Each was documented, or API-enabled, or
 * both; each was refused with `operation_not_allowed`; and each surfaced only
 * when a real user hit it, because nothing compared the docs to the allowlist.
 *
 * This closes that loop: the SKILL.md examples ARE the contract the model is
 * taught, so a documented operation the broker refuses is a defect in one of
 * the two, and the test fails until they agree.
 */
const SKILL_DIR = join(process.cwd(), "infra/agent-image/skills/psd-workspace")
// SKILL.md sends the model to references/ for the detailed examples.
const SKILL_DOCS = [
  join(SKILL_DIR, "SKILL.md"),
  ...readdirSync(join(SKILL_DIR, "references")).map((name) =>
    join(SKILL_DIR, "references", name)
  ),
]
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed repository paths
  .map((file) => readFileSync(file, "utf8"))
  .join("\n")

/**
 * Every `gws <service> <resource> <action>` invocation the doc shows, read
 * EXACTLY as written.
 *
 * The earlier version of this scrape converted dots to spaces, which is
 * precisely what hid #1893: SKILL.md taught the dotted spelling, the broker
 * refused it, and this test rewrote the doc's form into the one the broker
 * accepted before asserting anything. Nothing is rewritten now — a dotted
 * example simply is not found, and the named-operations check below fails
 * until SKILL.md uses the canonical spaced form.
 *
 * Deliberately one flat, bounded pattern: a `{1,20}` nested inside a `{1,3}`
 * is star-height 2 and `security/detect-unsafe-regex` rejects it however tight
 * the bounds.
 */
function documentedOperations(): string[] {
  const md = SKILL_DOCS
  const found = new Set<string>()
  // One flat character run (letters and single spaces), split in JS. Anchored
  // to the start of a line so prose that happens to mention `gws` ("Never
  // invent gws subcommand syntax") is not scraped as an operation.
  for (const match of md.matchAll(/^gws ([A-Za-z][A-Za-z ]{1,60})/gm)) {
    const parts = match[1]!.split(" ").filter(Boolean)
    if (parts.length >= 2 && parts.length <= 5) {
      found.add(parts.join(" ").toLowerCase())
    }
  }
  return [...found]
}

describe("SKILL.md examples stay reachable through the broker", () => {
  // Operations the skill documents with a concrete, copyable invocation. Kept
  // explicit rather than scraped loosely: a scraper wide enough to catch every
  // shape also catches prose, and a test that cries wolf gets muted.
  const DOCUMENTED_WORKED_EXAMPLES: Array<{ argv: string[]; scope: "agent" | "user" }> = [
    { scope: "user", argv: ["gmail", "+draft", "--to", "a@psd401.net", "--subject", "x"] },
    { scope: "user", argv: ["gmail", "users", "labels", "create", "--json", '{"name":"Digested"}'] },
    { scope: "user", argv: ["drive", "files", "update", "--params", '{"fileId":"f","addParents":"p"}'] },
    { scope: "user", argv: ["drive", "files", "update", "--params", '{"fileId":"f"}', "--json", '{"name":"n"}'] },
    { scope: "agent", argv: ["docs", "documents", "create", "--json", '{"title":"t"}'] },
    { scope: "agent", argv: ["sheets", "spreadsheets", "create", "--json", "{}"] },
    { scope: "agent", argv: ["slides", "presentations", "create", "--json", "{}"] },
    { scope: "agent", argv: ["forms", "forms", "create", "--json", "{}"] },
    { scope: "agent", argv: ["drive", "comments", "create", "--json", '{"content":"c"}'] },
    {
      scope: "agent",
      argv: [
        "drive", "permissions", "create",
        "--json",
        '{"fileId":"f","type":"user","role":"reader","emailAddress":"a@psd401.net"}',
      ],
    },
    {
      scope: "agent",
      argv: [
        "drive", "accessproposals", "resolve",
        "--params", '{"fileId":"f","proposalId":"p"}',
        "--json", '{"action":"accept","role":"writer"}',
      ],
    },
    // Widened 2026-08-28 — the three operations users hit all week with
    // operation_not_allowed (agent_failures 12909/13866/14559, 14394, 14031).
    {
      scope: "user",
      argv: ["gmail", "users", "settings", "filters", "list"],
    },
    {
      scope: "user",
      argv: [
        "gmail", "users", "settings", "filters", "create",
        "--json",
        '{"criteria":{"from":"a@psd401.net"},"action":{"removeLabelIds":["INBOX"]}}',
      ],
    },
    {
      scope: "user",
      argv: [
        "gmail", "users", "settings", "filters", "delete",
        "--params", '{"id":"f1"}',
      ],
    },
    {
      scope: "user",
      argv: [
        "tasks", "tasks", "move",
        "--params", '{"tasklist":"@default","task":"t1","parent":"h1"}',
      ],
    },
    {
      scope: "agent",
      argv: [
        "chat", "spaces", "findDirectMessage",
        "--params", '{"name":"users/1"}',
      ],
    },
  ]

  it.each(DOCUMENTED_WORKED_EXAMPLES)(
    "allows the documented $scope-slot example: $argv",
    ({ argv, scope }) => {
      expect(() =>
        validateWorkspaceCommand({ scope, argv }, "a@psd401.net")
      ).not.toThrow()
    }
  )

  it("finds the documented operations it claims to cover", () => {
    // Guards the guard: if SKILL.md is restructured so the scrape returns
    // nothing, this suite would silently pass while covering zero operations.
    const ops = documentedOperations()
    // Named rather than counted: a count drifts silently as the doc is edited,
    // and these are precisely the operations that were documented-but-refused.
    for (const required of [
      "drive permissions create",
      "drive accessproposals resolve",
      "drive comments create",
      "forms forms create",
      "gmail users labels create",
      // Five tokens, and the only reason it reads as an operation at all is
      // that the four-token cutoff is gone (#1893).
      "gmail users settings filters create",
    ]) {
      expect(ops).toContain(required)
    }
  })

  it("documents the methods in the canonical spaced form", () => {
    // The dotted spelling is accepted by the broker but must not be what the
    // doc teaches: teaching it is how #1893 reached 21 users, and converting
    // dots to spaces inside this very test is how it stayed hidden.
    const md = SKILL_DOCS
    const dotted = [...md.matchAll(/^gws ([A-Za-z][A-Za-z0-9.]*)/gm)]
      .map((match) => match[1]!)
      .filter((candidate) => candidate.includes("."))
    expect(dotted).toEqual([])
  })

  it("still refuses everything the docs describe as forbidden", () => {
    for (const forbidden of [
      ["gmail", "users", "messages", "send"],
      ["gmail", "+send", "--to", "a@psd401.net"],
      ["drive", "files", "delete", "--params", '{"fileId":"f"}'],
      ["calendar", "events", "delete"],
    ]) {
      expect(() =>
        validateWorkspaceCommand({ scope: "agent", argv: forbidden }, "a@psd401.net")
      ).toThrow()
    }
  })
})
