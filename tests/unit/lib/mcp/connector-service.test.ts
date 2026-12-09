/**
 * Unit tests for lib/mcp/connector-service.ts
 *
 * Covers:
 * - REV-COR-620: getAvailableConnectors isolates a single malformed server row
 *   (unknown transport/authType) instead of failing the whole listing.
 * - REV-COR-623: rejectUnsafeMcpUrl rejects non-standard IPv4 encodings
 *   (decimal/octal/hex) of private addresses in production while allowing
 *   legitimate DNS hostnames and canonical public IPs.
 */

// ─── Mocks for the module's external dependencies ────────────────────────────
jest.mock("@/lib/logger", () => {
  const logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }
  return {
    createLogger: () => logger,
    generateRequestId: () => "req-test",
    startTimer: () => () => {},
  }
})

jest.mock("drizzle-orm", () => ({
  sql: (...args: unknown[]) => ({ _sql: args }),
  eq: (...args: unknown[]) => ({ _eq: args }),
  and: (...args: unknown[]) => ({ _and: args }),
  or: (...args: unknown[]) => ({ _or: args }),
}))

jest.mock("@/lib/db/schema", () => ({
  nexusMcpServers: { id: "id", allowedUsers: "allowed_users" },
  nexusMcpUserTokens: {},
  nexusMcpAuditLogs: {},
}))

jest.mock("@/lib/db/drizzle-client", () => ({
  executeQuery: jest.fn(),
  executeTransaction: jest.fn(),
}))

// ESM-only / heavyweight deps imported at module top but unused by these tests.
jest.mock("@ai-sdk/mcp", () => ({ createMCPClient: jest.fn() }))
jest.mock("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: jest.fn(),
  GetSecretValueCommand: jest.fn(),
}))
jest.mock("@/lib/crypto/token-encryption", () => ({
  encryptToken: jest.fn(),
  decryptToken: jest.fn(),
}))
jest.mock("@/lib/mcp/custom-tools/registry", () => ({ loadCustomTools: jest.fn() }))
jest.mock("@/lib/mcp/mcp-oauth-provider", () => ({ ServerSideOAuthProvider: jest.fn() }))
jest.mock("@/lib/oauth/issuer-config", () => ({ getIssuerUrl: jest.fn() }))

import {
  getAvailableConnectors,
  hardenMcpTransportConfig,
  rejectUnsafeMcpUrl,
} from "@/lib/mcp/connector-service"
import { executeQuery } from "@/lib/db/drizzle-client"

const executeQueryMock = executeQuery as jest.Mock

/** Minimal server row shaped like nexusMcpServers.$inferSelect for toMcpConnector. */
function serverRow(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "s-default",
    name: "Server",
    url: "https://mcp.example.com",
    transport: "http",
    authType: "oauth",
    allowedUsers: [],
    ...overrides,
  }
}

const defineGetAvailableConnectorsPerRowIsolationREVCOR620Suite1 = () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it("skips a row with an unknown transport and returns the valid connectors", async () => {
    executeQueryMock.mockResolvedValueOnce([
      serverRow({ id: "good", name: "Good", transport: "http" }),
      serverRow({ id: "bad", name: "Bad", transport: "grpc" }),
    ])

    const result = await getAvailableConnectors(1, ["administrator"])

    expect(result).toHaveLength(1)
    expect(result[0].id).toBe("good")
  })

  it("skips a row with an unknown authType (guard still enforced)", async () => {
    executeQueryMock.mockResolvedValueOnce([
      serverRow({ id: "good", authType: "oauth" }),
      serverRow({ id: "bad", authType: "saml" }),
    ])

    const result = await getAvailableConnectors(1, ["administrator"])

    expect(result.map((c) => c.id)).toEqual(["good"])
  })

  it("does not reject and returns [] when every row is malformed", async () => {
    executeQueryMock.mockResolvedValueOnce([
      serverRow({ id: "b1", transport: "grpc" }),
      serverRow({ id: "b2", authType: "saml" }),
    ])

    await expect(getAvailableConnectors(1, ["administrator"])).resolves.toEqual([])
  })

  it("returns all connectors when every row is valid", async () => {
    executeQueryMock.mockResolvedValueOnce([
      serverRow({ id: "a", authType: "oauth" }),
      serverRow({ id: "b", authType: "none" }),
      serverRow({ id: "c", authType: "cognito_passthrough" }),
    ])

    const result = await getAvailableConnectors(1, ["administrator"])

    expect(result.map((c) => c.id)).toEqual(["a", "b", "c"])
  })
};

describe("getAvailableConnectors — per-row isolation (REV-COR-620)", defineGetAvailableConnectorsPerRowIsolationREVCOR620Suite1)

const defineRejectUnsafeMcpUrlEncodedIPSSRFREVCOR623Suite2 = () => {
  const originalEnv = process.env.ENVIRONMENT

  beforeEach(() => {
    jest.clearAllMocks()
  })

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.ENVIRONMENT
    else process.env.ENVIRONMENT = originalEnv
  })

  describe("in production", () => {
    beforeEach(() => {
      process.env.ENVIRONMENT = "prod"
    })

    // These encoded forms all denote loopback/link-local. `new URL()` canonicalizes
    // them to dotted-quad, which the private-range patterns then reject in prod.
    it.each([
      ["decimal 127.0.0.1", "https://2130706433/"],
      ["hex 127.0.0.1", "https://0x7f000001/"],
      ["octal 127.0.0.1", "https://0177.0.0.1/"],
      ["decimal 169.254.169.254 (IMDS)", "https://2852039166/"],
      ["octal 192.168.0.1", "https://0300.0250.0.1/"], // docs-boundary: allow (generic private range, not district detail)
    ])("rejects %s", (_label, url) => {
      expect(() => rejectUnsafeMcpUrl(url)).toThrow()
    })

    it("rejects canonical private addresses too", () => {
      expect(() => rejectUnsafeMcpUrl("https://127.0.0.1/")).toThrow(
        /private\/internal/
      )
      expect(() => rejectUnsafeMcpUrl("https://169.254.169.254/")).toThrow(
        /private\/internal/
      )
    })

    it("allows a legitimate DNS-hostname MCP URL", () => {
      expect(() => rejectUnsafeMcpUrl("https://mcp.example.com/")).not.toThrow()
    })

    it("allows a canonical public IPv4 literal", () => {
      // 93.184.216.34 (example.com) — canonical, public → not a numeric encoding.
      expect(() => rejectUnsafeMcpUrl("https://93.184.216.34/")).not.toThrow()
    })

    // WHATWG URL brackets IPv6 hostnames (e.g. "[::1]"); the private-range patterns
    // are anchored without brackets, so the validator must strip them first or these
    // never match real IPv6 literal URLs.
    it.each([
      ["unspecified address ::", "https://[::]/"],
      ["loopback ::1", "https://[::1]/"],
      ["link-local fe80::1", "https://[fe80::1]/"], // docs-boundary: allow (generic private range, not district detail)
      ["unique-local fc00::1", "https://[fc00::1]/"], // docs-boundary: allow (generic private range, not district detail)
      ["IPv4-mapped ::ffff:127.0.0.1", "https://[::ffff:127.0.0.1]/"],
    ])("rejects bracketed IPv6 %s", (_label, url) => {
      expect(() => rejectUnsafeMcpUrl(url)).toThrow(/private\/internal/)
    })
  })

  it("rejects an invalid URL string", () => {
    expect(() => rejectUnsafeMcpUrl("not a url")).toThrow(/Invalid MCP server URL/)
  })
};

describe("rejectUnsafeMcpUrl — encoded-IP SSRF (REV-COR-623)", defineRejectUnsafeMcpUrlEncodedIPSSRFREVCOR623Suite2)

const defineMCPRuntimeTransportHardeningSuite3 = () => {
  it("pins every HTTP request and disables redirect following", () => {
    const hardened = hardenMcpTransportConfig({
      type: "http",
      url: "https://mcp.example.com",
      headers: { Authorization: "Bearer test" },
    })

    expect(hardened).toEqual(
      expect.objectContaining({
        type: "http",
        url: "https://mcp.example.com",
        redirect: "error",
        fetch: expect.any(Function),
      })
    )
  })

  it("rejects transports that cannot use the pinned HTTP boundary", () => {
    expect(() =>
      hardenMcpTransportConfig({
        type: "sse",
        url: "https://mcp.example.com",
      })
    ).toThrow(/Only HTTP/)
  })
};

describe("MCP runtime transport hardening", defineMCPRuntimeTransportHardeningSuite3)
