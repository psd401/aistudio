import type { NextRequest } from "next/server"
import { createHmac, randomUUID } from "node:crypto"
import {
  AGENT_INVOCATION_CONTEXT_HEADER,
  AGENT_REQUEST_PROOF_BODY_SHA256_HEADER,
  AGENT_REQUEST_PROOF_NONCE_HEADER,
  AGENT_REQUEST_PROOF_SIGNATURE_HEADER,
  AGENT_REQUEST_PROOF_TIMESTAMP_HEADER,
  AGENT_REQUEST_PROOF_VERSION_HEADER,
  MAX_AGENT_INVOCATION_CONTEXT_TTL_SECONDS,
  verifyAgentInvocationContext,
} from "@/lib/agent-workspace/invocation-context"
import {
  createAgentRequestProof,
  deriveInvocationRequestProofKey,
} from "@/infra/lambdas/agent-router/invocation-context"
import { createScheduledInvocationContextToken } from "@/infra/lambdas/agent-cron/invocation-context"

const SECRET = "0123456789abcdef0123456789abcdef"
const ROUTE = "/api/agent/credentials"
const BODY = JSON.stringify({ operation: "check-skill-access", capability: "x" })

function token(
  overrides: Partial<{
    actorEmail: string
    ownerEmail: string
    mode: "owner" | "consultation" | "scheduled" | "email-task" | "goal"
    goalId: string
    issuedAt: number
    expiresAt: number
    nonce: string
  }> = {}
): string {
  const claims = {
    version: 1,
    audience: "psd-agent-internal",
    actorEmail: "owner@psd401.net",
    ownerEmail: "owner@psd401.net",
    mode: "owner",
    sessionId: "session-1",
    workspacePrefix: "users/owner/",
    issuedAt: 100,
    expiresAt: 160,
    nonce: "invocation-nonce-1",
    ...overrides,
  }
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url")
  const signature = createHmac("sha256", SECRET)
    .update(`v1.${payload}`)
    .digest("base64url")
  return `v1.${payload}.${signature}`
}

function request(options: {
  context?: string
  body?: string
  route?: string
  method?: string
  timestamp?: number
  proofNonce?: string
  signRoute?: string
  signMethod?: string
  signBody?: string
  signature?: string
} = {}): NextRequest {
  const body = options.body ?? BODY
  const route = options.route ?? ROUTE
  const method = options.method ?? "POST"
  const timestamp = String(options.timestamp ?? 120)
  const nonce = options.proofNonce ?? randomUUID()
  const context = options.context ?? token()
  const proof = createAgentRequestProof(
    deriveInvocationRequestProofKey(SECRET, context),
    {
      method: options.signMethod ?? method,
      route: options.signRoute ?? route,
      body: options.signBody ?? body,
    },
    { timestamp: Number(timestamp), nonce }
  )
  const signature = options.signature ?? proof["X-Agent-Request-Proof-Signature"]
  const headers = new Map<string, string>([
    ["content-type", "application/json"],
    [AGENT_INVOCATION_CONTEXT_HEADER, context],
    [AGENT_REQUEST_PROOF_VERSION_HEADER, "v1"],
    [AGENT_REQUEST_PROOF_TIMESTAMP_HEADER, timestamp],
    [AGENT_REQUEST_PROOF_NONCE_HEADER, nonce],
    [
      AGENT_REQUEST_PROOF_BODY_SHA256_HEADER,
      proof["X-Agent-Request-Proof-Body-Sha256"],
    ],
    [AGENT_REQUEST_PROOF_SIGNATURE_HEADER, signature],
  ])
  const encodedBody = new TextEncoder().encode(body)
  return {
    headers,
    method,
    nextUrl: { pathname: route },
    clone: () => ({
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encodedBody)
          controller.close()
        },
      }),
    }),
  } as unknown as NextRequest
}

describe("verifyAgentInvocationContext request authority", () => {
  type NonceInput = {
    nonce: string
    invocationNonce: string
    ownerEmail: string
    method: string
    route: string
    expiresAt: number
  }
  const consumed = jest.fn(async (_input: NonceInput) => true)

  beforeEach(() => {
    process.env.AGENT_INVOCATION_SIGNING_SECRET = SECRET
    consumed.mockClear()
  })

  afterEach(() => {
    delete process.env.AGENT_INVOCATION_SIGNING_SECRET
  })

  it("accepts a fresh proof bound to owner, method, route, and body", async () => {
    const signedRequest = request()
    const result = await verifyAgentInvocationContext(signedRequest, {
      nowSeconds: 120,
      allowedModes: ["owner"],
      consumeNonce: consumed,
    })
    expect(result).toMatchObject({
      ownerEmail: "owner@psd401.net",
      mode: "owner",
    })
    expect(consumed).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerEmail: "owner@psd401.net",
        method: "POST",
        route: ROUTE,
      })
    )
  })

  it("accepts fresh broker proofs through bounded job finalization", async () => {
    const jobContext = token({
      issuedAt: 100,
      expiresAt: 100 + MAX_AGENT_INVOCATION_CONTEXT_TTL_SECONDS,
      nonce: "job-invocation-nonce",
    })
    const result = await verifyAgentInvocationContext(
      request({
        context: jobContext,
        timestamp: 9000,
      }),
      {
        nowSeconds: 9000,
        allowedModes: ["owner"],
        consumeNonce: consumed,
      }
    )

    expect(result).toMatchObject({
      ownerEmail: "owner@psd401.net",
      issuedAt: 100,
      expiresAt: 100 + MAX_AGENT_INVOCATION_CONTEXT_TTL_SECONDS,
    })
  })

  it("rejects invocation contexts beyond the job authority ceiling", async () => {
    const overlongContext = token({
      issuedAt: 100,
      expiresAt:
        101 + MAX_AGENT_INVOCATION_CONTEXT_TTL_SECONDS,
      nonce: "overlong-invocation-nonce",
    })

    await expect(
      verifyAgentInvocationContext(
        request({
          context: overlongContext,
          timestamp: 120,
        }),
        {
          nowSeconds: 120,
          consumeNonce: consumed,
        }
      )
    ).resolves.toBeNull()
  })

  it.each([
    ["changed body", { body: "{}", signBody: BODY }],
    ["cross-route replay", { route: "/api/agent/canva", signRoute: ROUTE }],
    ["cross-method replay", { method: "PUT", signMethod: "POST" }],
    ["expired proof", { timestamp: 80 }],
    ["future proof", { timestamp: 160 }],
    ["invalid signature", { signature: "A".repeat(43) }],
  ])("rejects %s", async (_name, overrides) => {
    await expect(
      verifyAgentInvocationContext(request(overrides), {
        nowSeconds: 120,
        allowedModes: ["owner"],
        consumeNonce: consumed,
      })
    ).resolves.toBeNull()
    expect(consumed).not.toHaveBeenCalled()
  })

  it("rejects duplicate nonces atomically", async () => {
    const seen = new Set<string>()
    const atomicConsumer = jest.fn(async ({ nonce }: NonceInput) => {
      if (seen.has(nonce)) return false
      seen.add(nonce)
      return true
    })
    const proofNonce = randomUUID()
    const first = await verifyAgentInvocationContext(request({ proofNonce }), {
      nowSeconds: 120,
      consumeNonce: atomicConsumer,
    })
    const replay = await verifyAgentInvocationContext(request({ proofNonce }), {
      nowSeconds: 120,
      consumeNonce: atomicConsumer,
    })
    expect(first).not.toBeNull()
    expect(replay).toBeNull()
  })

  it("rejects a stolen context without the derived proof", async () => {
    const stolen = request()
    stolen.headers.delete(AGENT_REQUEST_PROOF_SIGNATURE_HEADER)
    await expect(
      verifyAgentInvocationContext(stolen, {
        nowSeconds: 120,
        consumeNonce: consumed,
      })
    ).resolves.toBeNull()
  })

  it("keeps concurrent owners bound to their own proof keys", async () => {
    const ownerOne = request()
    const ownerTwoContext = token({
      actorEmail: "other@psd401.net",
      ownerEmail: "other@psd401.net",
      nonce: "invocation-nonce-2",
    })
    const ownerTwo = request({
      context: ownerTwoContext,
    })
    const [one, two] = await Promise.all([
      verifyAgentInvocationContext(ownerOne, {
        nowSeconds: 120,
        consumeNonce: consumed,
      }),
      verifyAgentInvocationContext(ownerTwo, {
        nowSeconds: 120,
        consumeNonce: consumed,
      }),
    ])
    expect(one?.ownerEmail).toBe("owner@psd401.net")
    expect(two?.ownerEmail).toBe("other@psd401.net")
  })
})

describe("verifyAgentInvocationContext mode mismatch reporting", () => {
  const consumed = jest.fn(async () => true)

  beforeEach(() => {
    process.env.AGENT_INVOCATION_SIGNING_SECRET = SECRET
    consumed.mockClear()
  })

  afterEach(() => {
    delete process.env.AGENT_INVOCATION_SIGNING_SECRET
  })

  it("optionally distinguishes a verified context with a disallowed mode", async () => {
    const scheduledContext = token({ mode: "scheduled" })
    const defaultResult = await verifyAgentInvocationContext(
      request({ context: scheduledContext }),
      {
        nowSeconds: 120,
        allowedModes: ["owner"],
        consumeNonce: consumed,
      }
    )
    const detailedResult = await verifyAgentInvocationContext(
      request({ context: scheduledContext }),
      {
        nowSeconds: 120,
        allowedModes: ["owner"],
        consumeNonce: consumed,
        reportModeMismatch: true,
      }
    )

    expect(defaultResult).toBeNull()
    expect(detailedResult).toMatchObject({
      reason: "mode_not_allowed",
      context: {
        ownerEmail: "owner@psd401.net",
        mode: "scheduled",
      },
    })
    expect(consumed).toHaveBeenCalledTimes(1)
  })

  it("does not report mode details when request verification fails", async () => {
    const scheduledContext = token({ mode: "scheduled" })
    const result = await verifyAgentInvocationContext(
      request({
        context: scheduledContext,
        signature: "A".repeat(43),
      }),
      {
        nowSeconds: 120,
        allowedModes: ["owner"],
        consumeNonce: consumed,
        reportModeMismatch: true,
      }
    )

    expect(result).toBeNull()
    expect(consumed).not.toHaveBeenCalled()
  })
})

describe("goal check authority", () => {
  const goalId = "36bb0456-1c51-4fb8-97d1-4e87d02765ce"
  const verify = (context: string, allowedModes?: readonly ("owner" | "goal")[]) =>
    verifyAgentInvocationContext(request({ context }), {
      nowSeconds: 120,
      allowedModes,
      consumeNonce: async () => true,
    })

  beforeEach(() => {
    process.env.AGENT_INVOCATION_SIGNING_SECRET = SECRET
  })

  it("accepts a goal check that names its goal, only where goals are allowed", async () => {
    const context = token({ mode: "goal", goalId })
    await expect(verify(context, ["owner", "goal"])).resolves.toMatchObject({
      mode: "goal",
      goalId,
    })
    await expect(verify(context, ["owner"])).resolves.toBeNull()
  })

  it("refuses a goal check with no goal, and a goal id in any other mode", async () => {
    await expect(verify(token({ mode: "goal" }))).resolves.toBeNull()
    await expect(
      verify(token({ mode: "goal", goalId: "__quota__" }))
    ).resolves.toBeNull()
    await expect(verify(token({ goalId }))).resolves.toBeNull()
  })

  it("accepts the token that agent-cron signs for a goal", async () => {
    const context = createScheduledInvocationContextToken(
      SECRET,
      {
        ownerEmail: "owner@psd401.net",
        sessionId: "session-1",
        workspacePrefix: "owner",
        goalId,
      },
      { nowSeconds: 110 }
    )
    await expect(verify(context)).resolves.toMatchObject({ mode: "goal", goalId })
  })
})
