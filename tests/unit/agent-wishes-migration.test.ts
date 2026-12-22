import fs from "node:fs"
import path from "node:path"

import { AGENT_WISH_STATUSES } from "@/lib/db/schema"

const read = (file: string) =>
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed names below
  fs.readFileSync(path.join(process.cwd(), "infra/database", file), "utf8")

const FILE = "195-agent-wishes.sql"

describe("agent wishes migration", () => {
  it("is registered, so the migration Lambda runs it", () => {
    const { migrationFiles } = JSON.parse(read("migrations.json")) as {
      migrationFiles: string[]
    }
    expect(migrationFiles).toContain(FILE)
  })

  it("allows the statuses the app writes", () => {
    const allowed = AGENT_WISH_STATUSES.map((status) => `'${status}'`).join(", ")
    expect(read(`schema/${FILE}`)).toContain(`CHECK (status IN (${allowed}))`)
  })
})
