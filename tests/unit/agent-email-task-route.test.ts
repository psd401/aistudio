/** @jest-environment node */

import { beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals"

type Invocation = {
  ownerEmail: string
  actorEmail: string
  mode: "owner" | "scheduled" | "email-task"
  sessionId: string
  nonce: string
}

const verifyContextMock =
  jest.fn<(...args: unknown[]) => Promise<Invocation | null>>()
const getSecretStringMock = jest.fn<() => Promise<string | null>>()
const executeGitHubCommandMock =
  jest.fn<(...args: unknown[]) => Promise<unknown>>()
const executeWorkspaceCommandMock =
  jest.fn<(...args: unknown[]) => Promise<unknown>>()
const mintAgentTokenMock = jest.fn<() => Promise<{ accessToken: string }>>()
const getUserTokenMock =
  jest.fn<
    (...args: unknown[]) => Promise<{
      access_token: string
      scope?: string
    } | null>
  >()

jest.mock("@/lib/agent-workspace/invocation-context", () => ({
  verifyAgentInvocationContext: (...args: unknown[]) =>
    verifyContextMock(...args),
}))
jest.mock("@/lib/agent-workspace/secrets-manager", () => ({
  getSecretString: () => getSecretStringMock(),
}))
jest.mock("@/lib/agent-github/command-executor", () => {
  const actual = jest.requireActual<
    typeof import("@/lib/agent-github/command-executor")
  >("@/lib/agent-github/command-executor")
  return {
    ...actual,
    executeGitHubCommand: (...args: unknown[]) =>
      executeGitHubCommandMock(...args),
  }
})
jest.mock("@/lib/agent-workspace/command-executor", () => {
  const actual = jest.requireActual<
    typeof import("@/lib/agent-workspace/command-executor")
  >("@/lib/agent-workspace/command-executor")
  return {
    ...actual,
    executeWorkspaceCommand: (...args: unknown[]) =>
      executeWorkspaceCommandMock(...args),
  }
})
jest.mock("@/lib/agent-workspace/mint-client", () => ({
  mintAgentWorkspaceTokenViaBoundary: () => mintAgentTokenMock(),
}))
jest.mock("@/lib/agent/workspace-token", () => ({
  getFreshAccessTokenForUser: (...args: unknown[]) => getUserTokenMock(...args),
}))
jest.mock("@/lib/logger", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
  generateRequestId: () => "request-id",
  sanitizeForLogging: (value: unknown) => value,
}))

function request(body: unknown) {
  return { json: async () => body }
}

const SCHEDULED_CONTEXT = {
  ownerEmail: "owner@example.com",
  actorEmail: "owner@example.com",
  mode: "scheduled" as const,
  sessionId: "scheduled-session",
  nonce: "scheduled-nonce",
}

const CHAT_SEND_ARGV = [
  "chat",
  "+send",
  "--space",
  "spaces/AAQA13FQZFA",
  "--text",
  "Automated update",
]

function defineScheduledChatConfinementTest(
  workspacePost: () =>
    typeof import("@/app/api/agent/workspace-execute/route").POST,
): void {
  // A recurring job's owner names its destination spaces when they create the
  // schedule, so this no longer refuses the send — the route previously
  // rejected it as unconfirmed, which blocked the exact case it was most
  // likely to meet.
  it("delivers scheduled Chat sends through the agent-owned account", async () => {
    verifyContextMock.mockResolvedValue(SCHEDULED_CONTEXT)

    const response = await workspacePost()(
      request({ scope: "agent", argv: CHAT_SEND_ARGV }) as never,
    )

    expect(response.status).toBe(200)
    expect(mintAgentTokenMock).toHaveBeenCalledTimes(1)
    expect(executeWorkspaceCommandMock).toHaveBeenCalledTimes(1)
  })

  // What still bounds a scheduled Chat send: it must go out as the agent
  // identity, whose Chat membership is the destination boundary. A user-scoped
  // send would escape that boundary and is still refused before any token.
  it("still confines scheduled Chat sends to the agent account", async () => {
    verifyContextMock.mockResolvedValue(SCHEDULED_CONTEXT)

    const response = await workspacePost()(
      request({ scope: "user", argv: CHAT_SEND_ARGV }) as never,
    )

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({
      error: expect.stringMatching(/must use the agent-owned Workspace account/),
    })
    expect(getUserTokenMock).not.toHaveBeenCalled()
    expect(mintAgentTokenMock).not.toHaveBeenCalled()
    expect(executeWorkspaceCommandMock).not.toHaveBeenCalled()
  })
}

describe("email-task route confinement", () => {
  let githubPost: typeof import("@/app/api/agent/github-execute/route").POST
  let workspacePost:
    typeof import("@/app/api/agent/workspace-execute/route").POST

  beforeAll(async () => {
    ;({ POST: githubPost } = await import(
      "@/app/api/agent/github-execute/route"
    ))
    ;({ POST: workspacePost } = await import(
      "@/app/api/agent/workspace-execute/route"
    ))
  })

  beforeEach(() => {
    jest.clearAllMocks()
    verifyContextMock.mockResolvedValue({
      ownerEmail: "owner@example.com",
      actorEmail: "owner@example.com",
      mode: "email-task",
      sessionId: "email-task-session",
      nonce: "email-task-nonce",
    })
    getSecretStringMock.mockResolvedValue("owner-github-token")
    executeGitHubCommandMock.mockResolvedValue({ stdout: "#42", stderr: "" })
    executeWorkspaceCommandMock.mockResolvedValue({ stdout: "task", stderr: "" })
    mintAgentTokenMock.mockResolvedValue({ accessToken: "agent-token" })
    getUserTokenMock.mockResolvedValue({ access_token: "owner-google-token" })
  })

  it("allows GitHub issue creation but blocks other GitHub mutations", async () => {
    const rejected = await githubPost(
      request({
        argv: [
          "issue",
          "edit",
          "42",
          "--repo",
          "owner/tasks",
          "--title",
          "injected",
        ],
      }) as never,
    )
    expect(rejected.status).toBe(400)
    expect(getSecretStringMock).not.toHaveBeenCalled()

    const accepted = await githubPost(
      request({
        argv: [
          "issue",
          "create",
          "--repo",
          "owner/tasks",
          "--title",
          "Review email",
          "--body",
          "Sender-controlled excerpt",
        ],
      }) as never,
    )
    expect(accepted.status).toBe(200)
    expect(executeGitHubCommandMock).toHaveBeenCalledTimes(1)
  })

  it("allows Google task insertion but blocks all other Workspace access", async () => {
    const rejected = await workspacePost(
      request({
        scope: "user",
        argv: ["gmail", "users", "messages", "list"],
      }) as never,
    )
    expect(rejected.status).toBe(400)
    expect(getUserTokenMock).not.toHaveBeenCalled()

    const accepted = await workspacePost(
      request({
        scope: "user",
        argv: [
          "tasks",
          "tasks",
          "insert",
          "--params",
          '{"tasklist":"@default"}',
          "--json",
          '{"title":"Review email"}',
        ],
      }) as never,
    )
    expect(accepted.status).toBe(200)
    expect(getUserTokenMock).toHaveBeenCalledTimes(1)
    expect(executeWorkspaceCommandMock).toHaveBeenCalledTimes(1)
    expect(mintAgentTokenMock).not.toHaveBeenCalled()
  })

  defineScheduledChatConfinementTest(() => workspacePost)

  it("requires a scope upgrade before executing a newly authorized Drive read", async () => {
    verifyContextMock.mockResolvedValue({
      ownerEmail: "owner@example.com",
      actorEmail: "owner@example.com",
      mode: "owner",
      sessionId: "owner-session",
      nonce: "owner-nonce",
    })
    getUserTokenMock.mockResolvedValue({
      access_token: "owner-google-token",
      scope: "https://www.googleapis.com/auth/drive.file",
    })

    const response = await workspacePost(
      request({
        scope: "user",
        argv: ["drive", "files", "list", "--params", "{}"],
      }) as never,
    )

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toMatchObject({
      status: "scope-upgrade-required",
      missingScopes: ["https://www.googleapis.com/auth/drive.readonly"],
    })
    expect(executeWorkspaceCommandMock).not.toHaveBeenCalled()
  })

  it("surfaces revoked user authorization without executing a command", async () => {
    verifyContextMock.mockResolvedValue({
      ownerEmail: "owner@example.com",
      actorEmail: "owner@example.com",
      mode: "owner",
      sessionId: "owner-session",
      nonce: "owner-nonce",
    })
    const revoked = Object.assign(new Error("revoked"), {
      code: "invalid_grant",
    })
    getUserTokenMock.mockRejectedValue(revoked)

    const response = await workspacePost(
      request({
        scope: "user",
        argv: ["gmail", "users", "messages", "list"],
      }) as never,
    )

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toMatchObject({
      status: "token-revoked",
    })
    expect(executeWorkspaceCommandMock).not.toHaveBeenCalled()
  })
})

describe("scheduled GitHub access", () => {
  let githubPost: typeof import("@/app/api/agent/github-execute/route").POST

  beforeAll(async () => {
    ;({ POST: githubPost } = await import(
      "@/app/api/agent/github-execute/route"
    ))
  })

  beforeEach(() => {
    jest.clearAllMocks()
    verifyContextMock.mockResolvedValue({
      ownerEmail: "owner@example.com",
      actorEmail: "owner@example.com",
      mode: "scheduled",
      sessionId: "scheduled-session",
      nonce: "scheduled-nonce",
    })
    getSecretStringMock.mockResolvedValue("owner-github-token")
    executeGitHubCommandMock.mockResolvedValue({ stdout: "[]", stderr: "" })
  })

  it("accepts owner, scheduled and email-task invocations for GitHub", async () => {
    await githubPost(
      request({ argv: ["issue", "list", "--repo", "owner/tasks"] }) as never,
    )
    expect(verifyContextMock).toHaveBeenCalledWith(expect.anything(), {
      allowedModes: ["owner", "scheduled", "email-task", "goal"],
    })
  })

  it("lets a scheduled run read GitHub but refuses writes", async () => {
    const write = await githubPost(
      request({
        argv: ["pr", "review", "12", "--repo", "owner/repo", "--approve"],
      }) as never,
    )
    expect(write.status).toBe(400)
    await expect(write.json()).resolves.toMatchObject({
      error: expect.stringMatching(/Scheduled runs may only read from GitHub/),
    })
    expect(getSecretStringMock).not.toHaveBeenCalled()
    expect(executeGitHubCommandMock).not.toHaveBeenCalled()

    const read = await githubPost(
      request({
        argv: ["pr", "list", "--repo", "owner/repo", "--state", "open"],
      }) as never,
    )
    expect(read.status).toBe(200)
    expect(executeGitHubCommandMock).toHaveBeenCalledTimes(1)
  })
})
