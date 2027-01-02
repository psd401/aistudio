import { isGoalCredentialRead } from "@/lib/agent-credentials/goal-policy"
import {
  assertGoalCadence,
  createGoal,
  recordGoalCheck,
  updateGoal,
} from "@/lib/agent-schedules/goals"
import { toSchedulerExpression } from "@/lib/agent-schedules/validation"
import { validateGoalWorkspaceCommand } from "@/lib/agent-workspace/command-executor"

const NOW = Date.parse("2027-01-04T16:00:00Z")
const DAY = 86_400_000
const goal = createGoal({ outcome: "All replied", doneWhen: "5 replies" }, NOW)

describe("goal limits", () => {
  it("ends after 30 days at most", () => {
    expect(Date.parse(goal.endsAt)).toBe(NOW + 30 * DAY)
    for (const days of [0, 31, 1.5, "7"]) {
      expect(() =>
        createGoal({ outcome: "a", doneWhen: "b", days }, NOW)
      ).toThrow("1 to 30")
    }
  })

  it("needs an outcome and a way to tell that it is done", () => {
    expect(() => createGoal({ outcome: "a" }, NOW)).toThrow("doneWhen")
    expect(() => createGoal({ outcome: " ", doneWhen: "b" }, NOW)).toThrow(
      "outcome"
    )
  })

  it("allows one check an hour and no more", () => {
    for (const cron of ["0 8-16 * * MON-FRI", "15 9 * * *", "rate(1 hour)"]) {
      expect(() => assertGoalCadence(toSchedulerExpression(cron))).not.toThrow()
    }
    for (const cron of [
      "*/5 * * * *",
      "0,30 9 * * *",
      "0-10 9 * * *",
      "rate(30 minutes)",
      "at(2027-01-05T09:00:00)",
    ]) {
      expect(() => assertGoalCadence(toSchedulerExpression(cron))).toThrow(
        "one check an hour"
      )
    }
  })

  // The fire after the end date tells the owner that the goal has ended.
  it("needs at least one check a week", () => {
    for (const cron of ["0 9 * * FRI", "0 9 * * MON,THU", "rate(7 days)"]) {
      expect(() => assertGoalCadence(toSchedulerExpression(cron))).not.toThrow()
    }
    for (const cron of [
      "0 9 1 * *",
      "0 9 * 6 *",
      "cron(0 9 ? * FRIL *)",
      "cron(0 9 * * ? 2028)",
      "rate(8 days)",
      "rate(200 hours)",
    ]) {
      expect(() => assertGoalCadence(toSchedulerExpression(cron))).toThrow(
        "one a week"
      )
    }
  })
})

describe("recording a check", () => {
  const check = { progress: "3 of 5", nextStep: "Look again" }

  it("keeps the next check inside the goal's own end date", () => {
    const far = new Date(NOW + 90 * DAY).toISOString()
    expect(recordGoalCheck(goal, { ...check, nextCheckAt: far }, NOW)).toEqual({
      ...goal,
      ...check,
      nextCheckAt: goal.endsAt,
    })
  })

  it.each(["2027-01-05T09:00:00", "tomorrow", "2027-01-04T07:00:00-08:00"])(
    "refuses %s as the next check",
    (nextCheckAt) => {
      expect(() => recordGoalCheck(goal, { ...check, nextCheckAt }, NOW)).toThrow(
        "nextCheckAt"
      )
    }
  )

  it("does not wait for the old next check after its owner edits it", () => {
    const waiting = { ...goal, nextCheckAt: new Date(NOW + DAY).toISOString() }
    const edited = updateGoal(waiting, { doneWhen: "4 replies" }, false, NOW)
    expect(edited.doneWhen).toBe("4 replies")
    expect(edited).not.toHaveProperty("nextCheckAt")
    // A pause leaves everything as it was.
    expect(updateGoal(waiting, undefined, false, NOW)).toEqual(waiting)
  })
})

describe("what a goal check may do", () => {
  const run = (argv: string[], scope: "agent" | "user" = "agent") =>
    validateGoalWorkspaceCommand({ argv, scope }, "owner@psd401.net")

  it("reads from Workspace", () => {
    for (const argv of [
      ["gmail", "users", "messages", "list"],
      ["calendar", "events", "list"],
      ["sheets", "spreadsheets", "values", "get"],
      ["calendar", "freebusy", "query"],
    ]) {
      expect(() => run(argv)).not.toThrow()
    }
  })

  it.each([
    [["chat", "+send", "--space", "spaces/AAA", "--text", "hi"]],
    [["chat", "spaces", "messages", "create"]],
    [["calendar", "events", "insert"]],
    [["docs", "documents", "create"]],
    [["sheets", "spreadsheets", "values", "append"]],
  ])("refuses %j", (argv) => {
    expect(() => run(argv)).toThrow("Goal checks may only read")
  })

  it("reads data, records and tickets, and changes none of them", () => {
    const data = (name: string) => ({
      operation: "psd-data-mcp",
      method: "tools/call",
      params: { name },
    })
    expect(isGoalCredentialRead(data("query_data"))).toBe(true)
    expect(isGoalCredentialRead(data("save_lesson"))).toBe(false)
    expect(isGoalCredentialRead(data("a_tool_added_later"))).toBe(false)
    const prr = (toolName: string) => ({
      operation: "prr-mcp",
      method: "tools/call",
      toolName,
    })
    expect(isGoalCredentialRead(prr("psd_prr_request_get"))).toBe(true)
    expect(
      isGoalCredentialRead(prr("psd_prr_collection_task_notes_propose"))
    ).toBe(false)
    expect(isGoalCredentialRead({ operation: "freshservice" })).toBe(true)
    expect(
      isGoalCredentialRead({ operation: "freshservice", method: "PUT" })
    ).toBe(false)
    expect(isGoalCredentialRead({ operation: "deep-research-start" })).toBe(
      false
    )
  })
})
