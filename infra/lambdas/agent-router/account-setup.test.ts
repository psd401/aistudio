import { describe, expect, test } from "bun:test"
import { ACCOUNT_SETUP_NOTICE, saveAccountStatus, type AccountStatus } from "./account-setup"

async function check(
  previous: AccountStatus | undefined,
  status: "active" | "requested",
  saved = true
) {
  const calls: string[] = []
  await saveAccountStatus(
    previous,
    status,
    async (value) => {
      calls.push(`save ${value}`)
      return saved
    },
    async () => {
      calls.push("notice")
    }
  )
  return calls
}

describe("the account setup notice", () => {
  test("says how long the first setup can take", () => {
    expect(ACCOUNT_SETUP_NOTICE).toContain("30 to 60 minutes")
  })

  test("goes to a person whose account was just requested", async () => {
    expect(await check("none", "requested")).toEqual(["save requested", "notice"])
    expect(await check(undefined, "requested")).toEqual(["save requested", "notice"])
  })

  test("is not repeated, and not sent when the account already exists", async () => {
    expect(await check("requested", "requested")).toEqual(["save requested"])
    expect(await check("requested", "active")).toEqual(["save active"])
    expect(await check("none", "active")).toEqual(["save active"])
  })

  test("is not sent when the status was not saved, or it would repeat", async () => {
    expect(await check("none", "requested", false)).toEqual(["save requested"])
  })
})
