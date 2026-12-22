/**
 * Agent Wishes Table Schema
 *
 * What staff wish the agent could do, saved by `/wish` in Google Chat and
 * sorted by administrators on /admin/agents. Migration 195.
 */

import { desc } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  pgTable,
  text,
  timestamp,
  varchar,
} from "drizzle-orm/pg-core";

export const AGENT_WISH_STATUSES = ["new", "planned", "done", "declined"] as const;
export type AgentWishStatus = (typeof AGENT_WISH_STATUSES)[number];

export const agentWishes = pgTable(
  "agent_wishes",
  {
    id: bigint("id", { mode: "number" })
      .generatedAlwaysAsIdentity()
      .primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    userId: varchar("user_id", { length: 255 }).notNull(),
    sessionId: varchar("session_id", { length: 512 }),
    wish: text("wish").notNull(),
    /** The agent found that it can already do this. */
    alreadyPossible: boolean("already_possible").notNull().default(false),
    agentNote: text("agent_note"),
    status: varchar("status", { length: 16 })
      .$type<AgentWishStatus>()
      .notNull()
      .default("new"),
    adminNotes: text("admin_notes"),
    updatedBy: varchar("updated_by", { length: 255 }),
  },
  (table) => [
    index("idx_agent_wishes_status").on(table.status, desc(table.createdAt)),
  ],
);
