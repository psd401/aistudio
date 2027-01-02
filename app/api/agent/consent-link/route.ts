/**
 * Agent Consent Link Generator
 *
 * POST /api/agent/consent-link
 * Auth: short-lived router-signed invocation context
 *
 * Mints a signed, short-lived consent URL that the agent can give to a user
 * in Google Chat. The user clicks it to start the Google OAuth flow.
 *
 * Part of Epic #912 — Agent-Owned Google Workspace Integration
 */

import { NextRequest, NextResponse } from "next/server"
import { createLogger, generateRequestId, sanitizeForLogging } from "@/lib/logger"
import { signConsentToken } from "@/lib/agent-workspace/consent-token"
import { isCredentialName } from "@/lib/agent-credentials/name-grammar"
import { executeQuery } from "@/lib/db/drizzle-client"
import { psdAgentWorkspaceConsentNonces } from "@/lib/db/schema/tables/agent-workspace-consent-nonces"
import { sql } from "drizzle-orm"
import { getIssuerUrl } from "@/lib/oauth/issuer-config"
import { verifyAgentInvocationContext } from "@/lib/agent-workspace/invocation-context"
import { randomBytes } from "node:crypto"

const log = createLogger({ module: "agent-consent-link" })

/**
 * The credential slot a consent link is capturing.
 *
 * `agent_account` is RETIRED (#1232): Workspace operations now execute only
 * through the owner-bound operation broker. This route rejects the old slot.
 */
type Kind =
  | "user_account"
  | "cognito_data"
  | "plaud"
  | "canva"
  | "aistudio"
  | "credential_entry"
const ALLOWED_KINDS: Kind[] = [
  "user_account",
  "cognito_data",
  "plaud",
  "canva",
  "aistudio",
  "credential_entry",
]

/**
 * Map a consent kind to its public start page. cognito_data captures a
 * NextAuth session's Cognito refresh token; plaud/canva start their own
 * OAuth flow; everything else routes to the Google Workspace OAuth page.
 */
function resolveConsentPath(kind: Kind): string {
  switch (kind) {
    case "cognito_data":
      return "/agent-connect-data"
    case "plaud":
      return "/agent-connect-plaud"
    case "canva":
      return "/agent-connect-canva"
    case "aistudio":
      return "/agent-connect-aistudio"
    case "credential_entry":
      return "/agent-connect-credential"
    default:
      return "/agent-connect"
  }
}

/**
 * Rate-limit check: max 20 consent links per ownerEmail per hour.
 *
 * Sized for "user clicks broken link → asks agent for a fresh link → repeat"
 * during rollout. The original 5/hour cap punished legitimate retries when a
 * URL was mangled in Chat (see incident 2026-04-27). Keep the cap — the
 * endpoint is open with a shared secret — but make it generous enough that
 * recovery is not blocked.
 *
 * NOTE: This check is not atomic — two concurrent requests could both read
 * count=N, pass the check, and both insert. Acceptable for low traffic.
 */
async function checkRateLimit(ownerEmail: string): Promise<boolean> {
  // postgres.js doesn't auto-serialize Date inside raw sql templates (Drizzle
  // only converts when it knows the column type via the column ref). Pass an
  // ISO string and let Postgres cast to timestamp.
  const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString()

  const [result] = await executeQuery(
    (db) =>
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(psdAgentWorkspaceConsentNonces)
        .where(
          sql`${psdAgentWorkspaceConsentNonces.ownerEmail} = ${ownerEmail}
              AND ${psdAgentWorkspaceConsentNonces.createdAt} > ${oneHourAgo}::timestamptz`
        ),
    "checkConsentLinkRateLimit"
  )

  return (result?.count ?? 0) < 20
}

async function readConsentBody(
  request: NextRequest
): Promise<{ body: Record<string, unknown> } | { response: NextResponse }> {
  let value: unknown
  try {
    value = await request.json()
  } catch {
    return {
      response: NextResponse.json({ error: "Invalid JSON body" }, { status: 400 }),
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {
      response: NextResponse.json(
        { error: "Request body must be an object" },
        { status: 400 }
      ),
    }
  }
  const body = value as Record<string, unknown>
  const ownerSelector = ["ownerEmail", "userEmail", "userId"].some((field) =>
    Object.prototype.hasOwnProperty.call(body, field)
  )
  return ownerSelector
    ? {
        response: NextResponse.json(
          { error: "Owner selectors are not accepted" },
          { status: 400 }
        ),
      }
    : { body }
}

function resolveConsentKind(
  body: Record<string, unknown>
): { kind: Kind } | { response: NextResponse } {
  if (body.kind === "agent_account") {
    return {
      response: NextResponse.json(
        {
          error:
            "agent_account consent is retired. Workspace operations use the " +
            "owner-bound operation broker; no consent link is issued for this slot.",
        },
        { status: 400 }
      ),
    }
  }
  if (
    body.kind !== undefined &&
    (typeof body.kind !== "string" ||
      !(ALLOWED_KINDS as readonly string[]).includes(body.kind))
  ) {
    return {
      response: NextResponse.json(
        {
          error:
            "kind must be one of 'user_account', 'cognito_data', 'plaud', " +
            "'canva', 'aistudio', or 'credential_entry' if provided",
        },
        { status: 400 }
      ),
    }
  }
  return {
    kind: typeof body.kind === "string" ? body.kind as Kind : "user_account",
  }
}

/**
 * The credential slot a `credential_entry` link writes to. Required for that
 * kind and rejected for every other, so a caller cannot smuggle a slot name
 * into an OAuth link and have it silently ignored.
 */
function resolveCredentialName(
  body: Record<string, unknown>,
  kind: Kind
): { credentialName: string | null } | { response: NextResponse } {
  if (kind !== "credential_entry") {
    if (body.name !== undefined) {
      return {
        response: NextResponse.json(
          { error: "name is only accepted with kind 'credential_entry'" },
          { status: 400 }
        ),
      }
    }
    return { credentialName: null }
  }
  if (!isCredentialName(body.name)) {
    return {
      response: NextResponse.json(
        {
          error:
            "name is required for kind 'credential_entry' and must be 1-128 " +
            "characters of letters, digits, dot, hyphen, or underscore",
        },
        { status: 400 }
      ),
    }
  }
  return { credentialName: body.name }
}

/**
 * What the link is for, beyond its kind: the key's name, or that Google only
 * needs one more permission. agent-cron reads it to decide whether a scheduled
 * job must wait for its owner (`infra/lambdas/agent-cron/sign-in-pause.ts`).
 */
function requestDetail(
  body: Record<string, unknown>,
  kind: Kind,
  credentialName: string | null
): string | null {
  if (credentialName) return credentialName
  return kind === "user_account" && body.reason === "scope-upgrade"
    ? "scope-upgrade"
    : null
}

async function createConsentNonce(
  ownerEmail: string,
  agentEmail: string,
  kind: Kind,
  detail: string | null
): Promise<string> {
  const nonce = randomBytes(32).toString("hex")
  const needsPkce = kind === "plaud" || kind === "canva" || kind === "aistudio"
  const codeVerifier = needsPkce
    ? randomBytes(32).toString("base64url")
    : null
  await executeQuery(
    (db) =>
      db
        .insert(psdAgentWorkspaceConsentNonces)
        .values({
          nonce,
          ownerEmail,
          agentEmail,
          tokenKind: kind,
          codeVerifier,
          requestDetail: detail,
        }),
    "insertConsentNonce"
  )
  return nonce
}

export async function POST(request: NextRequest) {
  const requestId = generateRequestId()

  const invocationContext = await verifyAgentInvocationContext(request, {
    allowedModes: ["owner", "scheduled", "goal"],
  })
  if (!invocationContext) {
    log.warn("Consent-link request has no authorized owner context", { requestId })
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }

  const parsedBody = await readConsentBody(request)
  if ("response" in parsedBody) return parsedBody.response
  const ownerEmail = invocationContext.ownerEmail
  const parsedKind = resolveConsentKind(parsedBody.body)
  if ("response" in parsedKind) return parsedKind.response
  const kind = parsedKind.kind
  const parsedName = resolveCredentialName(parsedBody.body, kind)
  if ("response" in parsedName) return parsedName.response
  const credentialName = parsedName.credentialName

  // Rate limit
  const withinLimit = await checkRateLimit(ownerEmail)
  if (!withinLimit) {
    log.warn("Consent link rate limit exceeded", sanitizeForLogging({ ownerEmail, requestId, kind }))
    return NextResponse.json(
      { error: "Rate limit exceeded — max 20 links per hour per user" },
      { status: 429, headers: { "Retry-After": "3600" } }
    )
  }

  // Derive agent email from owner email: hagelk@psd401.net -> agnt_hagelk@psd401.net
  const [localPart, domain] = ownerEmail.split("@")
  const agentEmail = `agnt_${localPart}@${domain}`

  // Generate nonce and persist it. agent_email + token_kind are stored on the
  // row so the OAuth callback can recover identity AND target slot from the
  // nonce alone (the OAuth state parameter no longer carries the full JWT —
  // see migration 072).
  const nonce = await createConsentNonce(
    ownerEmail,
    agentEmail,
    kind,
    requestDetail(parsedBody.body, kind, credentialName)
  )

  // Sign the consent token. The JWT is the URL token (carried in chat) so a
  // forged URL can't redirect to Google for the wrong user. The OAuth state,
  // however, is just `nonce` — see verifyConsentAndGetOAuthUrl.
  const token = await signConsentToken({
    sub: ownerEmail,
    agent: agentEmail,
    purpose: "workspace-consent",
    nonce,
    kind,
    ...(credentialName ? { cred: credentialName } : {}),
  })

  // Build the consent URL. cognito_data has its own dedicated page that
  // captures a NextAuth session's Cognito refresh token; the other kinds
  // route to the Google Workspace OAuth start page.
  const baseUrl = getIssuerUrl()
  const url = `${baseUrl}${resolveConsentPath(kind)}?token=${encodeURIComponent(token)}`

  log.info(
    "Consent link generated",
    sanitizeForLogging({
      ownerEmail,
      agentEmail,
      kind,
      // Slot name only — the secret itself is typed into the page, never here.
      credentialName,
      requestId,
    })
  )

  return NextResponse.json({ url })
}
