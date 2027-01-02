import { NextRequest, NextResponse } from "next/server"
import { createLogger, generateRequestId } from "@/lib/logger"
import { verifyAgentInvocationContext } from "@/lib/agent-workspace/invocation-context"
import {
  AgentCredentialBroker,
  AgentCredentialInputError,
  AgentCredentialNotConfiguredError,
} from "@/lib/agent-credentials/broker"
import {
  DeepResearchOperationError,
  executeDeepResearchStartOperation,
  executeDeepResearchStatusOperation,
  executeOpenAiImageOperation,
  executePlaudOperation,
  executePrrOperation,
  executePsdDataOperation,
  executeFreshserviceOperation,
} from "@/lib/agent-credentials/owner-operation-broker"
import { isGoalCredentialRead } from "@/lib/agent-credentials/goal-policy"

const log = createLogger({ module: "agent-credential-broker" })
const AUTHORITY_FIELDS = [
  "ownerEmail",
  "userEmail",
  "userId",
] as const

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

type AgentInvocation = NonNullable<
  Awaited<ReturnType<typeof verifyAgentInvocationContext>>
>

/**
 * Operations that act on an upstream integration with the caller's OWN
 * owner-scoped credential (or, for PSD Data, their own Cognito session).
 * Returns null for any other operation. Split out of
 * `executeCredentialOperation` to keep each switch readable.
 */
async function executeOwnerIntegrationOperation(
  body: Record<string, unknown>,
  invocation: AgentInvocation
): Promise<NextResponse | null> {
  switch (body.operation) {
    case "psd-data-mcp":
      return NextResponse.json(
        await executePsdDataOperation({
          ownerEmail: invocation.ownerEmail,
          sessionId: invocation.sessionId,
          method: body.method,
          params: body.params,
        })
      )
    case "plaud-mcp":
      return NextResponse.json(
        await executePlaudOperation({
          ownerEmail: invocation.ownerEmail,
          sessionId: invocation.sessionId,
          method: body.method,
          toolName: body.toolName,
          toolArgs: body.toolArgs,
        })
      )
    case "prr-mcp":
      // Like Freshservice, PRR uses the caller's OWN personal access token
      // (slot `prr_pat`), so that token is the authorization and PRR enforces
      // roles server-side. Allowed in owner and scheduled mode alike: a daily
      // PRR check is a schedule. The token never leaves the web tier.
      return NextResponse.json(
        await executePrrOperation({
          ownerEmail: invocation.ownerEmail,
          sessionId: invocation.sessionId,
          method: body.method,
          toolName: body.toolName,
          toolArgs: body.toolArgs,
        })
      )
    case "freshservice": {
      // Freshservice uses the caller's own owner-scoped key, so that
      // credential is the authorization. Unlike operations backed by a shared
      // district credential, this operation must not gain an ungrantable
      // capability gate between the signed owner context and the broker.
      return NextResponse.json(
        await executeFreshserviceOperation({
          ownerEmail: invocation.ownerEmail,
          sessionId: invocation.sessionId,
          path: body.path,
          method: body.method,
          body: body.body,
        })
      )
    }
    default:
      return null
  }
}

async function executeCredentialOperation(
  body: Record<string, unknown>,
  invocation: AgentInvocation
): Promise<NextResponse> {
  const integration = await executeOwnerIntegrationOperation(body, invocation)
  if (integration) return integration
  const broker = new AgentCredentialBroker()
  switch (body.operation) {
    case "get":
    case "list":
      return NextResponse.json(
        { error: "Plaintext credential access is not supported" },
        { status: 403 }
      )
    case "openai-image": {
      const granted = await broker.canAccessSkill(
        invocation.ownerEmail,
        "skill.image-gen",
        undefined
      )
      if (!granted) {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 })
      }
      return NextResponse.json(
        await executeOpenAiImageOperation({
          ownerEmail: invocation.ownerEmail,
          sessionId: invocation.sessionId,
          prompt: body.prompt,
          size: body.size,
          quality: body.quality,
          background: body.background,
          referenceDataUrl: body.referenceDataUrl,
          referenceDataUrls: body.referenceDataUrls,
        })
      )
    }
    case "deep-research-start":
      // Agent access is deliberately the authorization gate for Deep
      // Research. The shared district credential is protected by the signed
      // owner context and existing reservation ceilings, not canAccessSkill.
      return NextResponse.json(
        await executeDeepResearchStartOperation({
          ownerEmail: invocation.ownerEmail,
          prompt: body.prompt,
        })
      )
    case "deep-research-status":
      // Keep status checks on the same owner-context-only boundary as starts;
      // the operation itself masks missing and foreign interaction ids.
      return NextResponse.json(
        await executeDeepResearchStatusOperation({
          ownerEmail: invocation.ownerEmail,
          interactionId: body.interactionId,
        })
      )
    case "put":
      if (invocation.mode !== "owner") {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 })
      }
      return NextResponse.json({
        credential: await broker.put(
          invocation.ownerEmail,
          body.name,
          body.value
        ),
      })
    case "request":
      if (invocation.mode !== "owner") {
        return NextResponse.json({ error: "Forbidden" }, { status: 403 })
      }
      return NextResponse.json({
        requestId: await broker.request(
          invocation.ownerEmail,
          body.name,
          body.reason,
          body.skillContext
        ),
      })
    case "check-skill-access":
      return NextResponse.json({
        granted: await broker.canAccessSkill(
          invocation.ownerEmail,
          body.capability,
          body.skillId
        ),
      })
    default:
      return NextResponse.json(
        { error: "Unsupported operation" },
        { status: 400 }
      )
  }
}

/** Refuse what this caller may never ask for, before anything runs. */
function refuseRequest(
  body: Record<string, unknown>,
  invocation: AgentInvocation
): NextResponse | null {
  if (
    AUTHORITY_FIELDS.some((field) =>
      Object.prototype.hasOwnProperty.call(body, field)
    )
  ) {
    return NextResponse.json(
      { error: "Owner selectors are not accepted" },
      { status: 400 }
    )
  }
  if (invocation.mode === "goal" && !isGoalCredentialRead(body)) {
    return NextResponse.json(
      {
        error:
          "Goal checks may only read. Tell the owner what you would do and " +
          "let them ask for it.",
      },
      { status: 403 }
    )
  }
  return null
}

export async function POST(request: NextRequest) {
  const requestId = generateRequestId()
  const invocation = await verifyAgentInvocationContext(request, {
    allowedModes: ["owner", "scheduled", "goal"],
  })
  if (!invocation) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 })
  }
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 })
  }
  if (!isObject(body)) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 })
  }
  const refusal = refuseRequest(body, invocation)
  if (refusal) return refusal

  try {
    return await executeCredentialOperation(body, invocation)
  } catch (error) {
    if (error instanceof AgentCredentialInputError) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }
    if (error instanceof AgentCredentialNotConfiguredError) {
      return NextResponse.json({ error: error.message }, { status: 503 })
    }
    if (error instanceof DeepResearchOperationError) {
      return NextResponse.json(
        {
          error: error.message,
          code: error.code,
          ...(error.activeInteractionId
            ? { activeInteractionId: error.activeInteractionId }
            : {}),
        },
        { status: error.status }
      )
    }
    log.error("Agent credential broker failed", {
      requestId,
      error: error instanceof Error ? error.message : String(error),
    })
    // An upstream timeout is not a credential problem, but it used to land in
    // the generic branch below and reach the caller as "Credential operation
    // failed" — which reads as a missing or misconfigured credential and sent
    // at least one investigation down the wrong path. Report it as what it is.
    if (error instanceof Error && error.name === "TimeoutError") {
      return NextResponse.json(
        {
          error:
            "Credential operation timed out waiting for the upstream provider",
          code: "upstream_timeout",
        },
        { status: 504 }
      )
    }
    // The generic message below reads as a missing sign-in. For an image, name
    // the thing that failed. The detail stays in the log line above.
    if (body.operation === "openai-image") {
      return NextResponse.json(
        {
          error: "Image generation failed",
          code: "image_generation_failed",
        },
        { status: 502 }
      )
    }
    return NextResponse.json(
      { error: "Credential operation failed" },
      { status: 502 }
    )
  }
}
