/**
 * Take every agent workspace back to its last checkpoint before a time.
 *
 * For undoing a release that upgraded people's saved chats, such as an OpenClaw
 * update: the older image can't open an upgraded database. See "Rolling back an
 * OpenClaw upgrade" in docs/operations/agent-platform-setup.md for the whole
 * procedure. Pause every agent first. Without --apply this only reports.
 *
 *   bun run scripts/agent-workspace/roll-back-workspaces.ts \
 *     --environment dev --bucket <bucket> --before 2026-12-27T03:00:00Z [--apply]
 *
 * Output names people by hash only.
 */
import { createHash } from "node:crypto"
import { DynamoDBClient, paginateScan } from "@aws-sdk/client-dynamodb"
import { S3Client } from "@aws-sdk/client-s3"
import {
  rollBackWorkspace,
  type RollbackResult,
} from "@/lib/agent-workspace/checkpoint-rollback"

const USAGE =
  "Usage: roll-back-workspaces.ts --environment <name> --bucket <name> --before <time with zone> [--region <region>] [--apply]"
const CONCURRENCY = 8

function parseArgs(argv: readonly string[]) {
  const values = new Map<string, string>()
  let apply = false
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]!
    if (flag === "--apply") {
      apply = true
      continue
    }
    const value = argv[++index]
    if (
      !["--environment", "--bucket", "--before", "--region"].includes(flag) ||
      !value ||
      value.startsWith("--")
    ) {
      throw new Error(USAGE)
    }
    values.set(flag, value)
  }
  const environment = values.get("--environment")
  const bucket = values.get("--bucket")
  const time = values.get("--before") ?? ""
  const before = new Date(time)
  if (
    !environment ||
    !bucket ||
    // Without a zone the time would be read in this computer's own.
    !/T.*(Z|[+-]\d\d:\d\d)$/.test(time) ||
    Number.isNaN(before.getTime()) ||
    before.getTime() > Date.now()
  ) {
    throw new Error(USAGE)
  }
  const region = values.get("--region") ?? process.env.AWS_REGION ?? "us-east-1"
  return { environment, bucket, before, region, apply }
}

async function workspacePrefixes(
  environment: string,
  region: string,
): Promise<string[]> {
  const prefixes = new Set<string>()
  for await (const page of paginateScan(
    { client: new DynamoDBClient({ region }) },
    {
      TableName: `psd-agent-users-${environment}`,
      ProjectionExpression: "workspacePrefix",
    },
  )) {
    for (const item of page.Items ?? []) {
      if (item.workspacePrefix?.S) prefixes.add(item.workspacePrefix.S)
    }
  }
  if (prefixes.size === 0) throw new Error("No workspaces found")
  return [...prefixes].sort()
}

async function main(): Promise<void> {
  const { environment, bucket, before, region, apply } = parseArgs(
    process.argv.slice(2),
  )
  const client = new S3Client({ region, maxAttempts: 5 })
  const pending = await workspacePrefixes(environment, region)
  const counts: Record<RollbackResult["outcome"] | "failed", number> = {
    unchanged: 0,
    restore: 0,
    empty: 0,
    blocked: 0,
    failed: 0,
  }
  const problems: Array<{ owner: string; problem: string }> = []
  const workspaces = pending.length
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (let prefix = pending.pop(); prefix; prefix = pending.pop()) {
        const owner = createHash("sha256").update(prefix).digest("hex").slice(0, 16)
        try {
          const result = await rollBackWorkspace({
            client,
            bucket,
            workspacePrefix: prefix,
            before,
            apply,
          })
          counts[result.outcome] += 1
          if (result.problem) problems.push({ owner, problem: result.problem })
        } catch (error) {
          counts.failed += 1
          problems.push({
            owner,
            problem: error instanceof Error ? error.name : "unknown error",
          })
        }
      }
    }),
  )
  process.stdout.write(
    `${JSON.stringify(
      { applied: apply, before: before.toISOString(), workspaces, ...counts, problems },
      null,
      2,
    )}\n`,
  )
  if (problems.length > 0) process.exitCode = 1
}

main().catch((error: unknown) => {
  process.stderr.write(
    `Rollback stopped: ${error instanceof Error ? error.message : String(error)}\n`,
  )
  process.exitCode = 1
})
