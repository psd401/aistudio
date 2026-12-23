/**
 * POST /api/agent/chat-cleanup — list or delete a person's old Chat sessions.
 *
 * Auth: a router-signed invocation context whose session is `chat-cleanup:…`.
 * The agent's own turns carry a signed context too, but never that session, so
 * the agent can't reach this route: only a person's own click deletes.
 *
 * Request:  { action: "list", space }
 *           { action: "delete", space, thread, unchangedSince }
 * Response: { status: "needs-consent", url }
 *           { sessions: [{ thread, lastActive, firstText }] }
 *           { status: "deleted" | "in-use" | "partial", appMessages: [] }
 */

import { randomBytes } from "node:crypto"
import { NextRequest, NextResponse } from "next/server"
import {
  chatCleanupAccessToken,
  deleteChatSession,
  isChatSpace,
  isThreadIn,
  listChatSessions,
} from "@/lib/agent-workspace/chat-cleanup"
import { signConsentToken } from "@/lib/agent-workspace/consent-token"
import { verifyAgentInvocationContext } from "@/lib/agent-workspace/invocation-context"
import { executeQuery } from "@/lib/db/drizzle-client"
import { psdAgentWorkspaceConsentNonces } from "@/lib/db/schema/tables/agent-workspace-consent-nonces"
import { createLogger, generateRequestId, sanitizeForLogging } from "@/lib/logger"
import { getIssuerUrl } from "@/lib/oauth/issuer-config"

const log = createLogger({ module: "agent-chat-cleanup" })

const CLEANUP_SESSION_PREFIX = "chat-cleanup:"

type CleanupRequest =
  | { action: "list"; space: string }
  | { action: "delete"; space: string; thread: string; unchangedSince: string }

async function readCleanupRequest(
  request: NextRequest
): Promise<CleanupRequest | null> {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return null
  }
  if (!body || typeof body !== "object") return null
  const { action, space, thread, unchangedSince } = body as Record<
    string,
    unknown
  >
  if (!isChatSpace(space)) return null
  if (action === "list") return { action, space }
  if (
    action === "delete" &&
    isThreadIn(space, thread) &&
    typeof unchangedSince === "string" &&
    !Number.isNaN(Date.parse(unchangedSince))
  ) {
    return { action, space, thread, unchangedSince }
  }
  return null
}

async function consentUrl(ownerEmail: string): Promise<string> {
  const [localPart, domain] = ownerEmail.split("@")
  const agentEmail = `agnt_${localPart}@${domain}`
  const nonce = randomBytes(32).toString("hex")
  await executeQuery(
    (db) =>
      db.insert(psdAgentWorkspaceConsentNonces).values({
        nonce,
        ownerEmail,
        agentEmail,
        tokenKind: "chat_cleanup",
      }),
    "insertChatCleanupConsentNonce"
  )
  const token = await signConsentToken({
    sub: ownerEmail,
    agent: agentEmail,
    purpose: "workspace-consent",
    nonce,
    kind: "chat_cleanup",
  })
  return `${getIssuerUrl()}/agent-connect?token=${encodeURIComponent(token)}`
}

export async function POST(request: NextRequest) {
  const requestId = generateRequestId()
  const context = await verifyAgentInvocationContext(request, {
    allowedModes: ["owner"],
  })
  if (!context?.sessionId.startsWith(CLEANUP_SESSION_PREFIX)) {
    log.warn("Chat cleanup refused without a cleanup context", { requestId })
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }
  const input = await readCleanupRequest(request)
  if (!input) {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 })
  }

  const { ownerEmail } = context
  try {
    const accessToken = await chatCleanupAccessToken(ownerEmail)
    if (!accessToken) {
      return NextResponse.json({
        status: "needs-consent",
        url: await consentUrl(ownerEmail),
      })
    }
    if (input.action === "list") {
      const sessions = await listChatSessions(accessToken, input.space)
      log.info("Chat sessions listed for cleanup", {
        requestId,
        count: sessions.length,
      })
      return NextResponse.json({ sessions })
    }
    const result = await deleteChatSession(
      accessToken,
      input.space,
      input.thread,
      input.unchangedSince
    )
    log.info(
      "Chat session cleanup",
      sanitizeForLogging({
        requestId,
        ownerEmail,
        thread: input.thread,
        status: result.status,
        appMessages: result.appMessages.length,
      })
    )
    return NextResponse.json(result)
  } catch (error) {
    log.error(
      "Chat cleanup failed",
      sanitizeForLogging({
        requestId,
        ownerEmail,
        action: input.action,
        error: error instanceof Error ? error.message : String(error),
      })
    )
    return NextResponse.json({ error: "Chat cleanup failed" }, { status: 502 })
  }
}
