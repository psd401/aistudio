"use server"

import { desc, eq } from "drizzle-orm"
import { z } from "zod"
import { requireRole } from "@/lib/auth/role-helpers"
import { executeQuery } from "@/lib/db/drizzle-client"
import {
  AGENT_WISH_STATUSES,
  agentWishes,
  type AgentWishStatus,
} from "@/lib/db/schema/tables/agent-wishes"
import { createSuccess, ErrorFactories, handleError } from "@/lib/error-utils"
import { createLogger, generateRequestId, startTimer } from "@/lib/logger"
import type { ActionState } from "@/types"

const MAX_WISHES = 500

export interface AgentWishRow {
  id: number
  createdAt: string
  userId: string
  wish: string
  alreadyPossible: boolean
  agentNote: string | null
  status: AgentWishStatus
  adminNotes: string | null
}

const statusSchema = z.enum(AGENT_WISH_STATUSES)
const updateSchema = z.object({
  id: z.number().int().positive(),
  status: statusSchema,
  adminNotes: z.string().trim().max(4_000),
})

/** Wishes, newest first. Leave `status` out for all of them. */
export async function getAgentWishes(
  status?: AgentWishStatus
): Promise<ActionState<AgentWishRow[]>> {
  const requestId = generateRequestId()
  const timer = startTimer("getAgentWishes")
  const log = createLogger({ requestId, action: "getAgentWishes" })

  try {
    await requireRole("administrator")
    const filter = statusSchema.optional().safeParse(status)
    if (!filter.success) {
      throw ErrorFactories.validationFailed([
        { field: "status", message: "Unknown status" },
      ])
    }

    const rows = await executeQuery(
      (db) =>
        db
          .select({
            id: agentWishes.id,
            createdAt: agentWishes.createdAt,
            userId: agentWishes.userId,
            wish: agentWishes.wish,
            alreadyPossible: agentWishes.alreadyPossible,
            agentNote: agentWishes.agentNote,
            status: agentWishes.status,
            adminNotes: agentWishes.adminNotes,
          })
          .from(agentWishes)
          .where(filter.data ? eq(agentWishes.status, filter.data) : undefined)
          .orderBy(desc(agentWishes.createdAt))
          .limit(MAX_WISHES),
      "agentWishes.list"
    )

    timer({ status: "success" })
    log.info("Agent wishes loaded", { count: rows.length })
    return createSuccess(
      rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }))
    )
  } catch (error) {
    timer({ status: "error" })
    return handleError(error, "Failed to load wishes", {
      context: "getAgentWishes",
      requestId,
      operation: "getAgentWishes",
    })
  }
}

export async function updateAgentWish(input: {
  id: number
  status: AgentWishStatus
  adminNotes: string
}): Promise<ActionState<{ id: number }>> {
  const requestId = generateRequestId()
  const timer = startTimer("updateAgentWish")
  const log = createLogger({ requestId, action: "updateAgentWish" })

  try {
    const currentUser = await requireRole("administrator")
    const parsed = updateSchema.safeParse(input)
    if (!parsed.success) {
      throw ErrorFactories.validationFailed([
        { field: "status or notes", message: "Invalid value" },
      ])
    }
    const { id, status, adminNotes } = parsed.data

    const [updated] = await executeQuery(
      (db) =>
        db
          .update(agentWishes)
          .set({
            status,
            adminNotes: adminNotes || null,
            updatedBy: currentUser.user.email ?? null,
          })
          .where(eq(agentWishes.id, id))
          .returning({ id: agentWishes.id }),
      "agentWishes.update"
    )
    if (!updated) throw ErrorFactories.dbRecordNotFound("agent_wishes", id)

    timer({ status: "success" })
    log.info("Agent wish updated", { wishId: id, status })
    return createSuccess({ id }, "Wish updated")
  } catch (error) {
    timer({ status: "error" })
    return handleError(error, "Failed to update the wish", {
      context: "updateAgentWish",
      requestId,
      operation: "updateAgentWish",
    })
  }
}
