/** @jest-environment node */
/**
 * The boundary caps every ServiceRoleFactory role, whatever its own policy says.
 * PR 2165 gave agent-cron StopRuntimeSession without adding it to the boundary,
 * so AWS would have refused every call.
 *
 * Under tests/unit because root jest ignores any path containing /infra/.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"

const INFRA = join(__dirname, "..", "..", "infra", "lib")
const BOUNDARIES = join(INFRA, "constructs", "security", "permission-boundaries")

describe("permissions boundary and AgentCore", () => {
  it.each(["dev", "prod"])("%s allows every session call the agent's roles make", (env) => {
    // Fixed repository files, never input.
    /* eslint-disable security/detect-non-literal-fs-filename */
    const stack = readFileSync(join(INFRA, "agent-platform-stack.ts"), "utf8")
    const boundary = JSON.parse(
      readFileSync(join(BOUNDARIES, `${env}-boundary.json`), "utf8")
    ) as { Statement: { Effect: string; Action?: string | string[] }[] }
    /* eslint-enable security/detect-non-literal-fs-filename */
    const used = new Set(
      stack.match(/bedrock-agentcore:(?:Invoke|Stop)\w*Runtime\w*/g)
    )
    const allowed = boundary.Statement.filter((s) => s.Effect === "Allow").flatMap(
      (s) => s.Action ?? []
    )

    expect(used).toContain("bedrock-agentcore:StopRuntimeSession")
    expect(allowed).toEqual(expect.arrayContaining([...used]))
  })
})
