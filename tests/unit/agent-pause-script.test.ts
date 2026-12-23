/** @jest-environment node */

import { afterEach, beforeEach, describe, expect, it } from "@jest/globals"
import { spawnSync } from "node:child_process"
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

const SCRIPT = path.join(
  process.cwd(),
  "scripts/agent-workspace/agent-pause.sh",
)

// Stands in for the AWS CLI: event sources and schedules live in one JSON file.
const FAKE_AWS = `#!/usr/bin/env node
const fs = require("node:fs")
const file = process.env.FAKE_AWS_STATE
const state = JSON.parse(fs.readFileSync(file, "utf8"))
const args = process.argv.slice(2)
const value = (flag) => args[args.indexOf(flag) + 1]
const call = args[1]
state.calls.push(args.join(" "))
let out = ""
if (call === "list-event-source-mappings") {
  out = value("--function-name").includes("router") ? "router-id" : "cron-id"
} else if (call === "get-event-source-mapping") {
  out = state.sources[value("--uuid")]
} else if (call === "update-event-source-mapping") {
  state.sources[value("--uuid")] = args.includes("--enabled") ? "Enabled" : "Disabled"
} else if (call === "list-schedules") {
  out = Object.keys(state.schedules).filter((name) => state.schedules[name] === "ENABLED").join("\\t")
} else if (call === "get-schedule") {
  const name = value("--name")
  if (!(name in state.schedules)) process.exit(254)
  out = JSON.stringify({ Arn: "x", Name: name, State: state.schedules[name] })
} else if (call === "update-schedule") {
  const input = JSON.parse(fs.readFileSync(value("--cli-input-json").slice(7), "utf8"))
  state.schedules[input.Name] = input.State
} else if (call === "list-tasks") {
  out = "0"
  // A chat that was still running makes a schedule during the first wait.
  if (state.late) { state.schedules[state.late] = "ENABLED"; state.late = null }
}
fs.writeFileSync(file, JSON.stringify(state))
console.log(out)
`

type FakeState = {
  calls: string[]
  sources: Record<string, string>
  schedules: Record<string, string>
  late: string | null
}

let folder: string
let stateFile: string

// Paths are inside the temporary folder made for each test.
/* eslint-disable security/detect-non-literal-fs-filename */
const read = () => JSON.parse(readFileSync(stateFile, "utf8")) as FakeState
const write = (state: FakeState) =>
  writeFileSync(stateFile, JSON.stringify(state))
const run = (action: string) =>
  spawnSync("bash", [SCRIPT, action, "prod", path.join(folder, "pause")], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${folder}:${process.env.PATH}`,
      FAKE_AWS_STATE: stateFile,
      DRAIN_SECONDS: "0",
      POLL_SECONDS: "0",
    },
  })

beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), "agent-pause-"))
  stateFile = path.join(folder, "aws.json")
  writeFileSync(path.join(folder, "aws"), FAKE_AWS, { mode: 0o755 })
  write({
    calls: [],
    sources: { "router-id": "Enabled", "cron-id": "Enabled" },
    schedules: { brief: "ENABLED", "off already": "DISABLED" },
    late: "made late",
  })
})
afterEach(() => rmSync(folder, { recursive: true, force: true }))

describe("agent-pause.sh", () => {
  it("turns everything off, then back on only what was on", () => {
    expect(run("pause").status).toBe(0)
    expect(read().sources).toEqual({
      "router-id": "Disabled",
      "cron-id": "Disabled",
    })
    expect(new Set(Object.values(read().schedules))).toEqual(
      new Set(["DISABLED"]),
    )

    // Running it again must not forget what was on.
    expect(run("pause").status).toBe(0)
    expect(run("resume").status).toBe(0)
    expect(read().sources).toEqual({
      "router-id": "Enabled",
      "cron-id": "Enabled",
    })
    expect(read().schedules).toEqual({
      brief: "ENABLED",
      "off already": "DISABLED",
      "made late": "ENABLED",
    })
  })

  it("brings chats back even if a schedule was deleted meanwhile", () => {
    run("pause")
    const state = read()
    delete state.schedules.brief
    write(state)

    const resumed = run("resume")
    expect(resumed.status).toBe(0)
    expect(resumed.stdout).toContain("Could not turn on schedule brief")
    expect(read().sources["router-id"]).toBe("Enabled")
  })

  it("refuses to resume without a record, or to act on another environment", () => {
    expect(run("resume").status).toBe(1)
    expect(
      spawnSync("bash", [SCRIPT, "pause", "staging", folder]).status,
    ).toBe(2)
    expect(read().calls).toEqual([])
  })
})
