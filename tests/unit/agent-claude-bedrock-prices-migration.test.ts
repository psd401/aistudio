import fs from "node:fs"
import path from "node:path"

const read = (file: string) =>
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed names below
  fs.readFileSync(path.join(process.cwd(), "infra", file), "utf8")

const FILE = "196-agent-claude-bedrock-us-prices.sql"

describe("Claude Bedrock price migration", () => {
  const sql = read(`database/schema/${FILE}`)

  it("is registered, so the migration Lambda runs it", () => {
    const { migrationFiles } = JSON.parse(read("database/migrations.json")) as {
      migrationFiles: string[]
    }
    expect(migrationFiles).toContain(FILE)
  })

  it("prices the agent's model as its image config does", () => {
    const { models } = JSON.parse(read("agent-image/openclaw.json")) as {
      models: {
        providers: Record<
          string,
          { models: { id: string; cost: Record<string, number> }[] }
        >
      }
    }
    const [model] = models.providers["amazon-bedrock"].models
    const [sonnet] = sql.split("UPDATE ai_models SET").slice(1)
    expect(sonnet).toContain(`'${model.id}'`)
    const columns = {
      input: "input_cost_per_1k_tokens",
      output: "output_cost_per_1k_tokens",
      cacheRead: "cached_input_cost_per_1k_tokens",
      cacheWrite: "cache_write_cost_per_1k_tokens",
    }
    for (const [name, column] of Object.entries(columns)) {
      const price = (model.cost[name] / 1000).toFixed(6)
      expect(sonnet).toContain(`  ${column} = ${price},`)
    }
  })

  it("leaves a price an admin set alone", () => {
    for (const update of sql.split("UPDATE ai_models SET").slice(1)) {
      const [, where] = update.split("WHERE model_id IN")
      expect(where.match(/AND \w+_per_1k_tokens = /g)).toHaveLength(4)
    }
  })
})
