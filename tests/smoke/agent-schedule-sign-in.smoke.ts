/**
 * Real-PostgreSQL smoke for the two queries that pause and resume a schedule
 * around an expired sign-in (`infra/lambdas/agent-cron/sign-in-pause.ts`).
 *
 * The Lambda's tests fake the database, so only this can show that the exported
 * statements parse, bind as the RDS Data API binds them, and pick the right
 * rows. It also applies migration 198 to the table it reads.
 *
 * It owns one temp table and leaves the target database unchanged.
 *
 * Run:
 *   DATABASE_URL='postgresql://postgres:postgres@localhost:5432/aistudio' \
 *     DB_SSL=false bun run test:smoke:schedule-sign-in
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";
import {
  SIGN_IN_COMPLETED_SQL,
  SIGN_IN_NEEDS_SQL,
} from "../../infra/lambdas/agent-cron/sign-in-pause";
import { scriptLogger as log } from "../../scripts/db/script-logger";

const databaseUrl =
  process.env.DATABASE_URL ??
  "postgresql://postgres:postgres@localhost:5432/aistudio";
const OWNER = "owner@psd401.net";
const SINCE = "2026-12-23T14:00:00.000Z";
const BEFORE = "2026-12-23T13:00:00.000Z";
const AFTER = "2026-12-23T14:05:00.000Z";

const needsQuery = SIGN_IN_NEEDS_SQL.replaceAll(":owner_email", "$1").replaceAll(
  ":since",
  "$2",
);
const completedQuery = SIGN_IN_COMPLETED_SQL.replaceAll(":owner_email", "$1")
  .replaceAll(":token_kind", "$2")
  .replaceAll(":since", "$3")
  .replaceAll(":request_detail", "$4");

/** The migration's own statements, without its bookkeeping UPDATE. */
const migration = readFileSync(
  join(
    process.cwd(),
    "infra/database/schema/198-agent-consent-request-detail.sql",
  ),
  "utf8",
).split("UPDATE migration_log")[0];

async function main(): Promise<void> {
  const sql = postgres(databaseUrl, {
    max: 1,
    ssl: process.env.DB_SSL === "false" ? false : "require",
    onnotice: () => {},
  });
  try {
    await sql.unsafe(`CREATE TEMP TABLE psd_agent_workspace_consent_nonces (
      nonce varchar(64) PRIMARY KEY,
      owner_email varchar(255) NOT NULL,
      token_kind varchar(16) NOT NULL,
      created_at timestamptz NOT NULL,
      consumed_at timestamptz
    )`);
    await sql.unsafe(migration);
    await sql.unsafe(migration);
    log.info("migration 198 applies, and applies twice");

    let id = 0;
    const link = async (
      kind: string,
      createdAt: string,
      extra: { owner?: string; detail?: string; usedAt?: string } = {},
    ) => {
      id += 1;
      await sql`INSERT INTO psd_agent_workspace_consent_nonces
        (nonce, owner_email, token_kind, request_detail, created_at, consumed_at)
        VALUES (${`n${id}`}, ${extra.owner ?? OWNER}, ${kind},
                ${extra.detail ?? null}, ${createdAt}, ${extra.usedAt ?? null})`;
    };
    const completed = async (kind: string, detail = "") =>
      (await sql.unsafe(completedQuery, [OWNER, kind, SINCE, detail])).length > 0;

    await link("canva", BEFORE);
    await link("plaud", AFTER);
    await link("plaud", AFTER);
    await link("credential_entry", AFTER, { detail: "prr_pat" });
    await link("chat_cleanup", AFTER);
    await link("aistudio", AFTER, { owner: "someone-else@psd401.net" });
    const needs = await sql.unsafe(needsQuery, [OWNER, SINCE]);
    assert.deepEqual(
      needs.map((row) => [row.token_kind, row.request_detail]),
      [
        ["credential_entry", "prr_pat"],
        ["plaud", null],
      ],
    );
    log.info("a run's needs: this owner, this turn, once each, no /cleanup");

    assert.equal(await completed("plaud"), false, "asked for is not signed in");
    await link("plaud", BEFORE, { usedAt: AFTER });
    assert.equal(await completed("plaud"), true, "an older link used since counts");
    await link("canva", BEFORE, { usedAt: BEFORE });
    assert.equal(await completed("canva"), false, "a sign-in before the pause does not");
    await link("credential_entry", BEFORE, {
      detail: "freshservice_api_key",
      usedAt: AFTER,
    });
    assert.equal(await completed("credential_entry", "prr_pat"), false);
    assert.equal(
      await completed("credential_entry", "freshservice_api_key"),
      true,
      "one key does not stand for another",
    );
    log.info("a sign-in resumes only the job that waits for it");
  } finally {
    await sql.end();
  }
}

main().catch((error: unknown) => {
  log.error("Schedule sign-in smoke failed", {
    error: error instanceof Error ? error.message : String(error),
  });
  process.exit(1);
});
