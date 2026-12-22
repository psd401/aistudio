import { DrizzleQueryError } from "drizzle-orm"

import { redactQueryValues, withRedactedErrors } from "@/lib/db/redact-query-values"

const SQL = 'insert into "agent_wishes" ("wish") values ($1)'

describe("redactQueryValues", () => {
  it("removes bound values and keeps the SQL and the database error", async () => {
    const cause = new Error("connection refused")
    const failure = new DrizzleQueryError(SQL, ["Private wish text"], cause)
    expect(failure.message).toContain("Private wish text")

    const caught = await withRedactedErrors(Promise.reject(failure)).catch(
      (error: unknown) => error as DrizzleQueryError
    )
    expect(caught).toBe(failure)
    expect(failure.message).toContain(SQL)
    expect(failure.stack).toContain(SQL)
    expect(failure.cause).toBe(cause)
    expect(
      [failure.message, failure.stack, JSON.stringify(failure)].join()
    ).not.toContain("Private wish text")
  })

  it("leaves other errors and results alone", async () => {
    const other = new Error("params: kept")
    expect(redactQueryValues(other)).toBe(other)
    expect(other.message).toBe("params: kept")
    await expect(withRedactedErrors(Promise.resolve(1))).resolves.toBe(1)
  })
})
