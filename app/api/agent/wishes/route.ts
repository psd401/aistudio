import { NextRequest, NextResponse } from "next/server"
import { z } from "zod"
import { verifyAgentInvocationContext } from "@/lib/agent-workspace/invocation-context"
import { executeQuery } from "@/lib/db/drizzle-client"
import { agentWishes } from "@/lib/db/schema"
import { createLogger, generateRequestId, sanitizeForLogging } from "@/lib/logger"

const log = createLogger({ module: "agent-wish-broker" })

// Strict, so a caller can't name whose wish it is: that comes from the signed
// invocation.
const wishSchema = z.strictObject({
  wish: z.string().trim().min(1).max(4_000),
  alreadyPossible: z.boolean().default(false),
  note: z.string().trim().max(1_000).optional(),
})

export async function POST(request: NextRequest) {
  const requestId = generateRequestId()
  const invocation = await verifyAgentInvocationContext(request, {
    allowedModes: ["owner"],
  })
  if (!invocation) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }
  let raw: unknown
  try {
    raw = await request.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }
  const parsed = wishSchema.safeParse(raw)
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid wish" }, { status: 400 })
  }
  const { wish, alreadyPossible, note } = parsed.data

  try {
    const [created] = await executeQuery(
      (db) =>
        db
          .insert(agentWishes)
          .values({
            userId: invocation.ownerEmail,
            sessionId: invocation.sessionId,
            wish,
            alreadyPossible,
            agentNote: note || null,
          })
          .returning({ id: agentWishes.id }),
      "agentWishBrokerInsert"
    )
    log.info("Agent wish saved", { requestId, wishId: created.id, alreadyPossible })
    return NextResponse.json({ saved: true, wishId: created.id })
  } catch (error) {
    log.error(
      "Agent wish could not be saved",
      sanitizeForLogging({
        requestId,
        error: error instanceof Error ? error.message : String(error),
      })
    )
    return NextResponse.json({ error: "The wish could not be saved" }, { status: 502 })
  }
}
