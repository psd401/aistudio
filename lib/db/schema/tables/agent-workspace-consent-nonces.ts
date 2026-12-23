/**
 * Agent Workspace Consent Nonces Table Schema
 * One-time-use nonces for Google Workspace consent links (migration 071)
 *
 * Each nonce is consumed when the OAuth callback completes, preventing replay
 * attacks on consent URLs. Old nonces can be cleaned up via a scheduled job
 * (created_at index supports efficient range deletes).
 *
 * Part of Epic #912 — Agent-Owned Google Workspace Integration
 */

import {
  index,
  pgTable,
  timestamp,
  varchar,
} from "drizzle-orm/pg-core";

export const psdAgentWorkspaceConsentNonces = pgTable("psd_agent_workspace_consent_nonces", {
  nonce: varchar("nonce", { length: 64 }).primaryKey(),
  ownerEmail: varchar("owner_email", { length: 255 }).notNull(),
  // Stored alongside the nonce so the OAuth callback can recover both
  // identities from just the nonce (the OAuth `state` parameter no longer
  // carries the full consent JWT — the nonce alone is sufficient).
  agentEmail: varchar("agent_email", { length: 255 }).notNull(),
  // Which credential slot is being consented.
  //  - 'agent_account' = Google OAuth for agnt_<uniqname> (#912 Phase 1)
  //  - 'user_account'  = Google OAuth for the user themself
  //  - 'cognito_data'  = Cognito refresh-token capture for the agent's
  //                      data-MCP integration. Reuses this table because
  //                      the per-owner rate-limit + nonce-replay protection
  //                      are exactly what we need; the consume step writes
  //                      to a different secret path.
  //  - 'plaud'         = Plaud OAuth refresh-token capture (public client, PKCE).
  //  - 'canva'         = Canva Connect OAuth refresh-token capture (confidential
  //                      client, PKCE). Migration 101 widens the CHECK constraint.
  //  - 'credential_entry' = a user-typed secret captured by
  //                      /agent-connect-credential and written through the
  //                      credential broker's owner-scoped put path, instead of
  //                      the user pasting the value into chat (#1887,
  //                      migration 187). The target credential NAME rides in
  //                      the signed consent JWT, not on this row.
  //  - 'chat_cleanup'  = Google OAuth for the user's own Chat messages, for
  //                      deleting old sessions with /cleanup (migration 197).
  tokenKind: varchar("token_kind", { length: 16 })
    .$type<
      | "agent_account"
      | "user_account"
      | "cognito_data"
      | "plaud"
      | "canva"
      | "aistudio"
      | "credential_entry"
      | "chat_cleanup"
    >()
    .notNull()
    .default("agent_account"),
  // PKCE (S256) code_verifier for the PKCE kinds ('plaud', 'canva', 'aistudio') — generated
  // at mint time, read back at the callback to exchange the auth code. Never
  // placed in a URL (only the S256 challenge is). Null for the non-PKCE kinds.
  codeVerifier: varchar("code_verifier", { length: 128 }),
  // What the link is for, beyond its kind (migration 198): the saved key's NAME
  // for 'credential_entry', or 'scope-upgrade' for a Google link that only adds
  // a permission. Never a secret. Lets a paused schedule find its own sign-in.
  requestDetail: varchar("request_detail", { length: 128 }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  consumedAt: timestamp("consumed_at", { withTimezone: true }),
}, (table) => [
  index("idx_agent_workspace_nonces_cleanup").on(table.createdAt),
  index("idx_agent_workspace_nonces_owner").on(table.ownerEmail, table.createdAt),
]);
