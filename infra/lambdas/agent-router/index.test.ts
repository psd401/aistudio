import { describe, expect, spyOn, test } from "bun:test"
import { agentRouterTestHelpers, createLogger } from "./index"
import type { LiveProgress } from "./live-progress"
import {
  JOB_DEADLINE_S,
  JOB_INVOCATION_CONTEXT_TTL_S,
  shouldPromoteToJob,
} from "./job-promotion"

const {
  normalizeChatEvent,
  parseAgentCoreResult,
  alertableAgentTokens,
  tryAcquireSessionLock,
  invokeWithSessionLockLease,
  jobPromotionIdentity,
  promotedJobRunTaskCommand,
  runTaskFailureCertainty,
  promoteToJobWithDependencies,
  parseAsideInvocation,
  ownerSessionId,
  ownerConversationSessionId,
  ownerWorkspaceLockId,
  asideSessionId,
  invokeOwnerAgentWithDependencies,
  buildOwnerResponse,
  buildOwnerJobPromotionInput,
  handleNonMessageEvent,
  extractIncomingMessage,
  addOptionalAgentContext,
  invocationTtlOptions,
  buildAgentInvocationContext,
  sendGoogleChatResponseWithDependencies,
  deferWorkspaceTurn,
  workspaceRetryDelaySeconds,
  workspaceDeferredRecordNeedsRetry,
  WorkspaceTurnDeferredError,
  isDuplicateMessage,
  backgroundJobAckClaimName,
  backgroundJobDeferralNotice,
  parseDeferredChatDelivery,
  parseDeferredChatDeliveryRecord,
  parseDeferredScheduledRun,
  isFinalDeliveryAttempt,
  processDeferredChatDelivery,
  parseScheduledRunSettlementRecord,
  processScheduledRunSettlement,
  resolveDeferredScheduledRun,
  markPromotedTurnRecoveredWithDependencies,
  btwSlashCommandId,
  recordIfHeadedForDlq,
  agentCoreHttpFailure,
} = agentRouterTestHelpers

type OwnerHuman = Parameters<typeof invokeOwnerAgentWithDependencies>[0]
type OwnerUser = Parameters<typeof invokeOwnerAgentWithDependencies>[1]
type OwnerDependencies = Parameters<
  typeof invokeOwnerAgentWithDependencies
>[4]
type OwnerTurn = NonNullable<
  Awaited<ReturnType<typeof invokeOwnerAgentWithDependencies>>
>
type ChatResponseDependencies = Parameters<
  typeof sendGoogleChatResponseWithDependencies
>[2]
type JobPromotionInput = Parameters<
  typeof promoteToJobWithDependencies
>[0]
type JobPromotionDependencies = Parameters<
  typeof promoteToJobWithDependencies
>[2]

const TEST_LOG = createLogger({ requestId: "agent-router-index-test" })

function ownerHuman(options: {
  spaceType?: "DM" | "ROOM" | "TYPE_UNSPECIFIED"
  spaceName?: string
  threadName?: string
  messageText?: string
  slashCommandId?: string
  argumentText?: string
} = {}): OwnerHuman {
  const {
    spaceType = "DM",
    spaceName = "spaces/owner-dm",
    threadName = `${spaceName}/threads/one`,
    messageText = "What is the status?",
    slashCommandId,
    argumentText,
  } = options
  return {
    chatEvent: {
      type: "MESSAGE",
      eventTime: "2026-07-27T12:00:00Z",
      space: { name: spaceName, type: spaceType },
      message: {
        name: `${spaceName}/messages/one`,
        text: messageText,
        ...(argumentText !== undefined
          ? { argumentText }
          : {}),
        sender: {
          name: "users/owner",
          displayName: "Owner",
          email: "owner@psd401.net",
          type: "HUMAN",
        },
        ...(slashCommandId
          ? { slashCommand: { commandId: slashCommandId } }
          : {}),
        createTime: "2026-07-27T12:00:00Z",
      },
    },
    message: {
      name: `${spaceName}/messages/one`,
      text: messageText,
      ...(argumentText !== undefined
        ? { argumentText }
        : {}),
      sender: {
        name: "users/owner",
        displayName: "Owner",
        email: "owner@psd401.net",
        type: "HUMAN",
      },
      ...(slashCommandId
        ? { slashCommand: { commandId: slashCommandId } }
        : {}),
      createTime: "2026-07-27T12:00:00Z",
    },
    attachments: [],
    isSharedSpace: spaceType !== "DM",
    senderName: "users/owner",
    senderEmail: "owner@psd401.net",
    senderDisplayName: "Owner",
    messageText,
    spaceName,
    threadName,
  }
}

const OWNER_USER: OwnerUser = {
  googleIdentity: "users/owner",
  email: "owner@psd401.net",
  displayName: "Owner",
  department: "Technology",
  workspacePrefix: "owner-a1b2c3d4",
  createdAt: "2026-07-01T00:00:00Z",
  lastActiveAt: "2026-07-27T12:00:00Z",
  sessionCount: 1,
  agentAccountStatus: "active",
}

const AGENT_RESULT: OwnerTurn["result"] = {
  response: "Here is the answer.",
  inputTokens: 10,
  outputTokens: 5,
  cacheReadInputTokens: 0,
  cacheWriteInputTokens: 0,
  model: "us.anthropic.claude-sonnet-5",
  latencyMs: 50,
  modelCallCount: 1,
  durationMs: 50,
  nudged: false,
  messages: [],
  toolCalls: [],
  workspaceFinalizationConfirmed: true,
}

const JOB_PROMOTION_INPUT: JobPromotionInput = {
  promotionId: "spaces/owner-dm/messages/one",
  reason: "deadline",
  sessionId: "agent-runtime-owner-build",
  workspaceLockId: "agent-workspace-owner",
  conversationSessionId: "agent-chat-thread-one",
  userEmail: "owner@psd401.net",
  googleIdentity: "users/owner",
  displayName: "Owner",
  workspacePrefix: "owner-a1b2c3d4",
  spaceName: "spaces/owner-dm",
  threadName: "spaces/owner-dm/threads/one",
  isDM: true,
  originalPrompt: "Complete the long-running task",
}

function chatResponseDependencies(
  overrides: Partial<ChatResponseDependencies> = {}
): ChatResponseDependencies {
  return {
    createMessage: async () => {},
    recordFailure: async () => {},
    ...overrides,
  }
}

function ownerDependencies(
  overrides: Partial<OwnerDependencies> = {}
): OwnerDependencies {
  return {
    turnLine: {
      olderTurnIsWaiting: async () => false,
      waitInLine: async () => {},
      leaveLine: async () => {},
    },
    fetchChatUploads: async () => {},
    activeJobLockIdentity: async () => null,
    isDuplicateMessage: async () => false,
    releaseMessageClaimForRetry: async () => true,
    tryAcquireSessionLock: async () => "aside-lock",
    renewSessionLock: async () => true,
    releaseSessionLock: async () => {},
    renewalScheduler: {
      start: () => ({}),
      stop: () => {},
    },
    invokeAgentCore: async () => AGENT_RESULT,
    sendGoogleChatResponse: async () => {},
    ...overrides,
  }
}

function promotionDependencies(
  overrides: Partial<JobPromotionDependencies> = {}
): JobPromotionDependencies {
  return {
    getConfig: () => ({
      clusterArn: "arn:aws:ecs:us-east-1:123456789012:cluster/dev",
      taskDefArn: "arn:aws:ecs:us-east-1:123456789012:task-definition/job:1",
      subnets: ["subnet-123"],
      securityGroup: "sg-123",
      containerName: "job-runner",
    }),
    getRuntimeId: () => "agent-runtime-dev",
    acquireLock: async (_workspaceLockId, requestedLockToken) =>
      requestedLockToken,
    releaseLock: async () => {},
    runJob: async () =>
      "arn:aws:ecs:us-east-1:123456789012:task/task-123",
    sendResponse: async () => "delivered",
    ...overrides,
  }
}

describe("add-on slash commands", () => {
  test.each([5, "5"])(
    "reads an add-on slash command as a message (id %p)",
    appCommandId => {
      const user = {
        name: "users/one",
        displayName: "User",
        email: "user@psd401.net",
        type: "HUMAN",
      }
      const event = normalizeChatEvent({
        commonEventObject: { hostApp: "CHAT" },
        chat: {
          eventTime: "2026-07-26T12:00:00Z",
          user,
          appCommandPayload: {
            appCommandMetadata: { appCommandId, appCommandType: "SLASH_COMMAND" },
            space: { name: "spaces/one", type: "DM" },
            thread: { name: "spaces/one/threads/one" },
            message: { name: "spaces/one/messages/one", text: "/schedules" },
          },
        },
      })

      expect(event.type).toBe("MESSAGE")
      expect(event.space.type).toBe("DM")
      expect(event.message).toMatchObject({
        text: "/schedules",
        sender: user,
        thread: { name: "spaces/one/threads/one" },
        slashCommand: { commandId: "5" },
      })
    }
  )
})

describe("agent router event normalization", () => {
  test("normalizes Workspace common message events", () => {
    const event = normalizeChatEvent({
      chat: {
        eventTime: "2026-07-26T12:00:00Z",
        messagePayload: {
          space: { name: "spaces/one", type: "ROOM" },
          message: {
            name: "spaces/one/messages/one",
            text: "hello",
            sender: {
              name: "users/one",
              displayName: "User",
              email: "user@psd401.net",
              type: "HUMAN",
            },
            createTime: "2026-07-26T12:00:00Z",
          },
        },
      },
    })

    expect(event.type).toBe("MESSAGE")
    expect(event.space.name).toBe("spaces/one")
    expect(event.message?.text).toBe("hello")
  })

  test("synthesizes the sender envelope for added-to-space events", () => {
    const event = normalizeChatEvent({
      chat: {
        eventTime: "2026-07-26T12:00:00Z",
        user: {
          name: "users/one",
          displayName: "User",
          email: "user@psd401.net",
          type: "HUMAN",
        },
        addedToSpacePayload: {
          space: { name: "spaces/one", type: "ROOM" },
        },
      },
    })

    expect(event.type).toBe("ADDED_TO_SPACE")
    expect(event.message?.sender.email).toBe("user@psd401.net")
    expect(event.message?.text).toBe("")
  })

  test("keeps an added-to-space welcome failure in the originating room", async () => {
    const event = normalizeChatEvent({
      chat: {
        eventTime: "2026-07-26T12:00:00Z",
        user: {
          name: "users/one",
          displayName: "User",
          email: "user@psd401.net",
          type: "HUMAN",
        },
        addedToSpacePayload: {
          space: { name: "spaces/room", type: "ROOM" },
        },
      },
    })
    let deliveryContext: Record<string, unknown> | undefined

    const handled = await handleNonMessageEvent(
      event,
      TEST_LOG,
      async (_space, _thread, _text, _log, context) => {
        deliveryContext = context
        return "failed"
      }
    )

    expect(handled).toBe(true)
    expect(deliveryContext).toMatchObject({
      isSharedSpace: true,
      userId: "user@psd401.net",
    })
  })

  test("sends the account setup notice to a direct message, never a shared space", async () => {
    const sentTo: string[] = []
    const send = async (space: string) => {
      sentTo.push(space)
      return "delivered" as const
    }
    const human = {
      spaceName: "spaces/dm",
      threadName: "spaces/dm/threads/one",
      senderEmail: "user@psd401.net",
      isSharedSpace: false,
    } as Parameters<typeof agentRouterTestHelpers.sendAccountSetupNotice>[0]

    await agentRouterTestHelpers.sendAccountSetupNotice(human, TEST_LOG, send)
    await agentRouterTestHelpers.sendAccountSetupNotice(
      { ...human, spaceName: "spaces/room", isSharedSpace: true },
      TEST_LOG,
      send
    )

    expect(sentTo).toEqual(["spaces/dm"])
  })

  test("welcomes the person who added the app, in Chat's own event format", async () => {
    const welcomed: unknown[] = []
    const added = (email: string) =>
      handleNonMessageEvent(
        normalizeChatEvent({
          type: "ADDED_TO_SPACE",
          eventTime: "2026-07-26T12:00:00Z",
          space: { name: "spaces/dm", type: "DM" },
          user: { name: "users/one", displayName: "User", email, type: "HUMAN" },
        }),
        TEST_LOG,
        async (space, _thread, _text, _log, context) => {
          welcomed.push([space, context?.userId])
          return "delivered"
        }
      )

    expect(await added("user@psd401.net")).toBe(true)
    expect(await added("user@elsewhere.example")).toBe(true)
    expect(welcomed).toEqual([["spaces/dm", "user@psd401.net"]])
  })

  test("says nothing in a conversation between people", async () => {
    const welcomed: string[] = []
    const added = (space: Record<string, unknown>) =>
      handleNonMessageEvent(
        normalizeChatEvent({
          type: "ADDED_TO_SPACE",
          eventTime: "2026-07-26T12:00:00Z",
          space,
          user: {
            name: "users/one",
            displayName: "User",
            email: "user@psd401.net",
            type: "HUMAN",
          },
        }),
        TEST_LOG,
        async space => {
          welcomed.push(space)
          return "delivered"
        }
      )

    await added({ name: "spaces/two-people", type: "ROOM", spaceType: "DIRECT_MESSAGE" })
    await added({ name: "spaces/two-people-dm", type: "DM", spaceType: "DIRECT_MESSAGE" })
    await added({ name: "spaces/group", type: "ROOM", spaceType: "GROUP_CHAT" })
    await added({ name: "spaces/named", type: "ROOM", spaceType: "SPACE" })
    await added({
      name: "spaces/own",
      type: "DM",
      spaceType: "DIRECT_MESSAGE",
      singleUserBotDm: true,
    })

    expect(welcomed).toEqual(["spaces/named", "spaces/own"])
  })
})

describe("agent router result coercion", () => {
  test("coerces harness metadata and retains only non-empty messages", () => {
    const result = parseAgentCoreResult({
      result: "done",
      metadata: {
        input_tokens: 10,
        output_tokens: 4,
        cache_read_input_tokens: 20,
        cache_write_input_tokens: 3,
        model: "zai.glm-5",
        failed: true,
        error_class: "OpenClawChatError",
        workspace_finalization_confirmed: true,
        messages: [
          { role: "user", content: "question" },
          { role: "assistant", content: "" },
        ],
        tool_calls: [
          {
            name: "lookup",
            status: "timeout",
            duration_ms: 8,
            started_at: "2026-07-26T12:00:00Z",
            finished_at: "2026-07-26T12:00:01Z",
          },
          { name: "fallback", status: "unexpected" },
        ],
      },
    })

    expect(result.messages).toEqual([{ role: "user", content: "question" }])
    expect(result.toolCalls.map(toolCall => toolCall.status)).toEqual([
      "timeout",
      "success",
    ])
    expect(result.errorSource).toBe("harness")
    expect(result.workspaceFinalizationConfirmed).toBe(true)
    // 37 with cache reads included, 17 without. The alert deliberately
    // excludes them: they are large by design and bill at ~a tenth of input,
    // and including them made the 100k threshold fire on most prod turns
    // (30-day p50 was 153,409 against a 100,000 limit).
    expect(alertableAgentTokens(result)).toBe(17)
  })

  test("uses compatibility defaults for older harness responses", () => {
    const result = parseAgentCoreResult({})

    expect(result.response).toBe("No response from agent.")
    expect(result.model).toBe("unknown")
    expect(result.messages).toEqual([])
    expect(result.toolCalls).toEqual([])
    expect(result.failed).toBe(false)
    expect(result.workspaceFinalizationConfirmed).toBe(false)
  })

  test("does not treat a legacy result string as workspace finalization proof", () => {
    const result = parseAgentCoreResult({ result: "legacy answer" })

    expect(result.response).toBe("legacy answer")
    expect(result.workspaceFinalizationConfirmed).toBe(false)
  })
})

describe("Google Chat response delivery", () => {
  test("requires delivery to the exact source thread", async () => {
    const requests: Array<
      Parameters<ChatResponseDependencies["createMessage"]>[0]
    > = []

    const outcome = await sendGoogleChatResponseWithDependencies(
      {
        spaceName: "spaces/room",
        threadName: "spaces/room/threads/thread-1",
        text: "Threaded response",
        deliveryContext: {
          deliveryRequestId:
            "11111111-2222-4333-8444-555555555555",
        },
      },
      TEST_LOG,
      chatResponseDependencies({
        createMessage: async request => {
          requests.push(request)
        },
      })
    )

    expect(requests).toHaveLength(1)
    expect(outcome).toBe("delivered")
    expect(requests[0]).toEqual({
      parent: "spaces/room",
      requestBody: {
        text: "Threaded response",
        thread: { name: "spaces/room/threads/thread-1" },
      },
      requestId: "11111111-2222-4333-8444-555555555555",
      messageReplyOption: "REPLY_MESSAGE_OR_FAIL",
    })
  })

  test("records a completed room-post 403 for exact-destination retry", async () => {
    const requests: Array<
      Parameters<ChatResponseDependencies["createMessage"]>[0]
    > = []
    const failures: Array<
      Parameters<ChatResponseDependencies["recordFailure"]>[0]
    > = []
    const outcome = await sendGoogleChatResponseWithDependencies(
      {
        spaceName: "spaces/room",
        threadName: "spaces/room/threads/thread-1",
        text: "Completed answer",
        deliveryContext: {
          isSharedSpace: true,
          deliveryRequestId:
            "11111111-2222-4333-8444-555555555555",
          userId: "owner@psd401.net",
          sessionId: "session-1",
        },
      },
      TEST_LOG,
      chatResponseDependencies({
        createMessage: async request => {
          requests.push(request)
          throw Object.assign(new Error("room post denied"), {
            code: 403,
          })
        },
        recordFailure: async params => {
          failures.push(params)
        },
      })
    )

    expect(outcome).toBe("failed")
    expect(requests).toEqual([
      {
        parent: "spaces/room",
        requestBody: {
          text: "Completed answer",
          thread: { name: "spaces/room/threads/thread-1" },
        },
        requestId: "11111111-2222-4333-8444-555555555555",
        messageReplyOption: "REPLY_MESSAGE_OR_FAIL",
      },
    ])
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({
      severity: "error",
      errorClass: "ChatPostPermissionDenied",
      context: {
        phase: "google_chat_response",
        spaceName: "spaces/room",
        threadName: "spaces/room/threads/thread-1",
        retryInPlace: true,
        channelRebound: false,
      },
    })
  })

  test("keeps lifecycle-notice failures in the source channel", async () => {
    const requests: Array<
      Parameters<ChatResponseDependencies["createMessage"]>[0]
    > = []
    const failures: Array<
      Parameters<ChatResponseDependencies["recordFailure"]>[0]
    > = []
    const outcome = await sendGoogleChatResponseWithDependencies(
      {
        spaceName: "spaces/room",
        threadName: "spaces/room/threads/thread-1",
        text: "Welcome",
        deliveryContext: {
          isSharedSpace: true,
          userId: "owner@psd401.net",
        },
      },
      TEST_LOG,
      chatResponseDependencies({
        createMessage: async request => {
          requests.push(request)
          throw Object.assign(new Error("permission denied"), { code: 403 })
        },
        recordFailure: async params => {
          failures.push(params)
        },
      })
    )

    expect(outcome).toBe("failed")
    expect(requests).toHaveLength(1)
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({
      severity: "warn",
      alert: false,
      errorClass: "ChatPostPermissionDenied",
      context: {
        phase: "google_chat_lifecycle_notice",
        spaceName: "spaces/room",
        threadName: "spaces/room/threads/thread-1",
        retryInPlace: false,
        channelRebound: false,
      },
    })
  })
})

describe("Google Chat delivery thread rebinding", () => {
  // A dead thread used to fail permanently and be redelivered: one thread
  // produced 8 identical ChatResponseDeliveryFailed rows in 4 minutes and the
  // user never got the reply. The space is still fine, so rebind to it.
  test("rebinds to the space when the thread no longer resolves", async () => {
    const requests: Array<
      Parameters<ChatResponseDependencies["createMessage"]>[0]
    > = []
    const failures: Array<
      Parameters<ChatResponseDependencies["recordFailure"]>[0]
    > = []
    const outcome = await sendGoogleChatResponseWithDependencies(
      {
        spaceName: "spaces/room",
        threadName: "spaces/room/threads/gone",
        text: "Completed answer",
        deliveryContext: {
          isSharedSpace: true,
          userId: "owner@psd401.net",
          deliveryRequestId: "11111111-2222-4333-8444-555555555555",
        },
      },
      TEST_LOG,
      chatResponseDependencies({
        createMessage: async request => {
          requests.push(request)
          if (request.requestBody.thread) {
            throw Object.assign(new Error("Requested entity was not found."), {
              code: 404,
            })
          }
        },
        recordFailure: async params => {
          failures.push(params)
        },
      })
    )

    expect(outcome).toBe("delivered")
    expect(requests).toHaveLength(2)
    // The retry drops the thread binding AND REPLY_MESSAGE_OR_FAIL, so it
    // lands in the space as a new thread instead of failing the same way.
    expect(requests[1]).toEqual({
      parent: "spaces/room",
      requestBody: { text: "Completed answer" },
      requestId: "11111111-2222-4333-8444-555555555555",
    })
    // Delivered, so nothing goes in the operator failure feed.
    expect(failures).toHaveLength(0)
  })

  test("records the failure when the rebind also fails", async () => {
    const failures: Array<
      Parameters<ChatResponseDependencies["recordFailure"]>[0]
    > = []
    const outcome = await sendGoogleChatResponseWithDependencies(
      {
        spaceName: "spaces/room",
        threadName: "spaces/room/threads/gone",
        text: "Completed answer",
        deliveryContext: {
          isSharedSpace: true,
          userId: "owner@psd401.net",
          deliveryRequestId: "11111111-2222-4333-8444-555555555555",
        },
      },
      TEST_LOG,
      chatResponseDependencies({
        createMessage: async () => {
          throw Object.assign(new Error("Requested entity was not found."), {
            code: 404,
          })
        },
        recordFailure: async params => {
          failures.push(params)
        },
      })
    )

    expect(outcome).toBe("failed")
    expect(failures).toHaveLength(1)
    // channelRebound now reports what actually happened.
    expect(failures[0]).toMatchObject({
      context: { channelRebound: true },
    })
  })

  test("does not rebind a 403 — reposting cannot fix a permission problem", async () => {
    const requests: Array<
      Parameters<ChatResponseDependencies["createMessage"]>[0]
    > = []
    const outcome = await sendGoogleChatResponseWithDependencies(
      {
        spaceName: "spaces/room",
        threadName: "spaces/room/threads/thread-1",
        text: "Completed answer",
        deliveryContext: {
          isSharedSpace: true,
          userId: "owner@psd401.net",
          deliveryRequestId: "11111111-2222-4333-8444-555555555555",
        },
      },
      TEST_LOG,
      chatResponseDependencies({
        createMessage: async request => {
          requests.push(request)
          throw Object.assign(new Error("denied"), { code: 403 })
        },
        recordFailure: async () => {},
      })
    )

    expect(outcome).toBe("failed")
    expect(requests).toHaveLength(1)
  })
})

describe("durable Chat delivery envelope parsing", () => {
  test("strictly parses a bounded Chat delivery outbox envelope", () => {
    const valid = JSON.stringify({
      kind: "agent-chat-delivery-v1",
      spaceName: "spaces/room",
      threadName: "spaces/room/threads/one",
      text: "Completed answer",
      deliveryContext: {
        isSharedSpace: true,
        durableDelivery: false,
        deliveryRequestId:
          "11111111-2222-4333-8444-555555555555",
        userId: "owner@psd401.net",
        sessionId: "agent-chat-thread-one",
      },
    })

    expect(parseDeferredChatDelivery(valid)).toEqual(
      JSON.parse(valid)
    )
    expect(
      parseDeferredChatDelivery(
        JSON.stringify({
          ...JSON.parse(valid),
          unexpected: true,
        })
      )
    ).toBeNull()
    expect(
      parseDeferredChatDelivery(
        JSON.stringify({
          ...JSON.parse(valid),
          deliveryContext: {
            ...JSON.parse(valid).deliveryContext,
            durableDelivery: true,
          },
        })
      )
    ).toBeNull()
    expect(
      parseDeferredChatDelivery("x".repeat(33 * 1024))
    ).toBeNull()

    const legacy = JSON.parse(valid) as Record<string, unknown>
    const legacyContext = legacy.deliveryContext as Record<string, unknown>
    legacyContext.allowDmFallback = true
    legacyContext.senderGoogleIdentity = "users/owner"
    expect(parseDeferredChatDelivery(JSON.stringify(legacy))).toEqual(
      JSON.parse(valid)
    )
  })

})

// #1890: the cron records a queued post as `deferred` rather than success, and
// this is the side that stops the row lying once the queue drains.
describe("deferred scheduled-run resolution", () => {
  test("carries the scheduled fire key a deferred run row is resolved by", () => {
    // #1890: without this reference the cron's `deferred` run row has nothing
    // to settle it, and the owner's brief is reported as never arriving even
    // after the queued post lands.
    const withRun = {
      kind: "agent-chat-delivery-v1",
      spaceName: "spaces/owner-dm",
      text: "📋 Morning brief",
      deliveryContext: {
        isSharedSpace: false,
        durableDelivery: false,
        deliveryRequestId: "11111111-2222-4333-8444-555555555555",
      },
      scheduledRun: { fireKey: "sched-morning#2026-10-14T13:30:00Z" },
    }

    expect(parseDeferredChatDelivery(JSON.stringify(withRun))).toEqual(
      withRun
    )
  })

  test("drops an unusable run reference instead of the whole reply", () => {
    // A reply the owner is waiting for must not be lost to a bad reference.
    // The row then simply stays `deferred` — never a false success.
    expect(parseDeferredScheduledRun(undefined)).toBeNull()
    expect(parseDeferredScheduledRun({})).toBeNull()
    expect(parseDeferredScheduledRun({ fireKey: "" })).toBeNull()
    expect(parseDeferredScheduledRun({ fireKey: 7 })).toBeNull()
    expect(
      parseDeferredScheduledRun({ fireKey: "k".repeat(193) })
    ).toBeNull()
    expect(
      parseDeferredScheduledRun({ fireKey: "ok", extra: true })
    ).toBeNull()
    expect(parseDeferredScheduledRun({ fireKey: "ok" })).toEqual({
      fireKey: "ok",
    })

    const base = {
      kind: "agent-chat-delivery-v1",
      spaceName: "spaces/owner-dm",
      text: "📋 Morning brief",
      deliveryContext: {
        isSharedSpace: false,
        durableDelivery: false,
        deliveryRequestId: "11111111-2222-4333-8444-555555555555",
      },
    }
    expect(
      parseDeferredChatDelivery(
        JSON.stringify({ ...base, scheduledRun: { fireKey: 7 } })
      )
    ).toEqual(base)
  })

  test("the final receive is the attempt that settles the row as error", () => {
    // Mirrors recordIfHeadedForDlq: an unreadable count counts as final,
    // because a row left `deferred` forever is the failure #1890 ends.
    const record = (count?: string) =>
      ({ attributes: count === undefined ? {} : { ApproximateReceiveCount: count } }) as never

    expect(isFinalDeliveryAttempt(record("1"))).toBe(false)
    expect(isFinalDeliveryAttempt(record("2"))).toBe(false)
    expect(isFinalDeliveryAttempt(record("3"))).toBe(true)
    expect(isFinalDeliveryAttempt(record("4"))).toBe(true)
    expect(isFinalDeliveryAttempt(record())).toBe(true)
    expect(isFinalDeliveryAttempt(record("not-a-number"))).toBe(true)
  })

  test("settles the deferred run row on both delivery outcomes", async () => {
    // #1890 asks for exactly this: the direct path leaves the row `deferred`,
    // and whichever way the queued post ends, the row stops lying.
    const calls: Array<{ strings: string[]; values: unknown[] }> = []
    const sql = (async (strings: string[], ...values: unknown[]) => {
      calls.push({ strings, values })
      return [{ id: "4242" }]
    }) as never
    const log = TEST_LOG
    const reference = { fireKey: "sched-morning#2026-10-14T13:30:00Z" }

    await resolveDeferredScheduledRun(reference, "success", null, log, {
      databaseConfigured: true,
      getDbClient: (async () => sql) as never,
    })
    await resolveDeferredScheduledRun(
      reference,
      "error",
      "Queued Chat delivery never succeeded: 503",
      log,
      {
        databaseConfigured: true,
        getDbClient: (async () => sql) as never,
      }
    )

    expect(calls).toHaveLength(2)
    // Scoped to the deferred row by fire key: a redelivery, or a row the ECS
    // supervisor already repaired, must not be rewritten.
    expect(calls[0].strings.join("?")).toContain("UPDATE agent_scheduled_runs")
    expect(calls[0].strings.join("?")).toContain("status = 'deferred'")
    expect(calls[0].values).toEqual(["success", null, reference.fireKey])
    expect(calls[1].values).toEqual([
      "error",
      "Queued Chat delivery never succeeded: 503",
      reference.fireKey,
    ])
  })

  test("never throws and never queries without a reference or a database", async () => {
    // Called immediately after a Chat post has landed: a telemetry error
    // re-raised here would retry and post the same message to the owner twice.
    const log = TEST_LOG
    const exploding = (async () => {
      throw new Error("pool exhausted")
    }) as never

    await expect(
      resolveDeferredScheduledRun(undefined, "success", null, log, {
        databaseConfigured: true,
        getDbClient: exploding,
      })
    ).resolves.toBe(true)

    let opened = 0
    await resolveDeferredScheduledRun(
      { fireKey: "k" },
      "success",
      null,
      log,
      {
        databaseConfigured: false,
        getDbClient: (async () => {
          opened += 1
          return (() => []) as never
        }) as never,
      }
    )
    expect(opened).toBe(0)

    // `false` is the signal the caller hands the settlement to a durable
    // retry on — it must still be a resolve, never a throw.
    await expect(
      resolveDeferredScheduledRun({ fireKey: "k" }, "success", null, log, {
        databaseConfigured: true,
        getDbClient: exploding,
      })
    ).resolves.toBe(false)
  })
})

// Codex P2 on PR #1925: a delivered post whose row cannot be settled must not
// be left `deferred` — counted as a failure — with nothing to repair it.
const queuedPost = {
  kind: "agent-chat-delivery-v1" as const,
  spaceName: "spaces/owner-dm",
  text: "📋 Morning brief",
  deliveryContext: {
    isSharedSpace: false,
    durableDelivery: false as const,
    deliveryRequestId: "11111111-2222-4333-8444-555555555555",
  },
  scheduledRun: { fireKey: "sched-morning#2026-10-14T13:30:00Z" },
}
const firstReceive = {
  attributes: { ApproximateReceiveCount: "1" },
} as never

describe("deferred scheduled-run settlement durability", () => {
  test("a delivered post whose settle fails is re-queued settle-only, not re-posted", async () => {
    // Codex P2 on PR #1925: the settle used to log and return, the record was
    // acknowledged, and the delivered run stayed `deferred` — counted as a
    // failure by both streak readers — with nothing left to repair it.
    let posts = 0
    const requeued: unknown[] = []
    await expect(
      processDeferredChatDelivery(queuedPost as never, firstReceive, TEST_LOG, {
        send: (async () => {
          posts += 1
          return "delivered"
        }) as never,
        resolve: (async () => false) as never,
        requeueSettlement: (async (delivery: unknown) => {
          requeued.push(delivery)
        }) as never,
      })
    ).resolves.toBeUndefined()

    expect(posts).toBe(1)
    expect(requeued).toEqual([queuedPost])
  })

  test("a final failed delivery whose error settle fails is re-queued as an error", async () => {
    // Codex P2 on PR #1925: this record dead-letters after the throw, so an
    // ignored resolve() here left the row `deferred` forever.
    const requeued: unknown[][] = []
    const failingSend = (async () => {
      throw new Error("503 from Chat")
    }) as never
    const finalReceive = {
      attributes: { ApproximateReceiveCount: "3" },
    } as never

    await expect(
      processDeferredChatDelivery(queuedPost as never, finalReceive, TEST_LOG, {
        send: failingSend,
        resolve: (async () => false) as never,
        requeueSettlement: (async (...args: unknown[]) => {
          requeued.push(args)
        }) as never,
      })
    ).rejects.toThrow("503 from Chat")
    expect(requeued).toHaveLength(1)
    expect(requeued[0][0]).toEqual(queuedPost)
    expect(requeued[0][2]).toEqual({
      status: "error",
      errorMessage: "Queued Chat delivery never succeeded: 503 from Chat",
    })

    // An earlier attempt settles nothing and queues nothing: SQS retries it.
    requeued.length = 0
    await expect(
      processDeferredChatDelivery(queuedPost as never, firstReceive, TEST_LOG, {
        send: failingSend,
        resolve: (async () => false) as never,
        requeueSettlement: (async (...args: unknown[]) => {
          requeued.push(args)
        }) as never,
      })
    ).rejects.toThrow("503 from Chat")
    expect(requeued).toHaveLength(0)
  })

  test("a settled post queues nothing", async () => {
    let requeues = 0
    await processDeferredChatDelivery(queuedPost as never, firstReceive, TEST_LOG, {
      send: (async () => "delivered") as never,
      resolve: (async () => true) as never,
      requeueSettlement: (async () => {
        requeues += 1
      }) as never,
    })
    expect(requeues).toBe(0)
  })

})

describe("scheduled-run settlement record", () => {
  test("the settlement record carries no text and retries until it settles", async () => {
    // A separate kind with nothing to post: a router predating it would drop
    // a "settle only" flag on the delivery envelope and post the brief again.
    const body = JSON.stringify({
      kind: "agent-scheduled-run-settlement-v1",
      scheduledRun: { fireKey: queuedPost.scheduledRun.fireKey },
      status: "success",
    })
    const settlement = parseScheduledRunSettlementRecord(body)
    expect(settlement).toEqual(JSON.parse(body))
    // ...and it is not mistaken for a delivery envelope, which would post.
    expect(parseDeferredChatDelivery(body)).toBeNull()

    const settled: unknown[] = []
    await processScheduledRunSettlement(
      settlement as never,
      TEST_LOG,
      (async (...args: unknown[]) => {
        settled.push(args.slice(0, 3))
      }) as never
    )
    expect(settled).toEqual([
      [{ fireKey: queuedPost.scheduledRun.fireKey }, "success", null],
    ])

    // Strict: a failed settle fails the record, so SQS retries it and
    // dead-letters it if it never lands.
    await expect(
      processScheduledRunSettlement(
        settlement as never,
        TEST_LOG,
        (async () => {
          throw new Error("pool exhausted")
        }) as never
      )
    ).rejects.toThrow("Deferred scheduled-run settlement failed: pool exhausted")

    // An error settlement records its outcome and message, not success.
    const errorSettlement = parseScheduledRunSettlementRecord(
      JSON.stringify({
        kind: "agent-scheduled-run-settlement-v1",
        scheduledRun: { fireKey: "k" },
        status: "error",
        errorMessage: "Queued Chat delivery never succeeded: 503",
      })
    )
    settled.length = 0
    await processScheduledRunSettlement(
      errorSettlement as never,
      TEST_LOG,
      (async (...args: unknown[]) => {
        settled.push(args.slice(0, 3))
      }) as never
    )
    expect(settled).toEqual([
      [{ fireKey: "k" }, "error", "Queued Chat delivery never succeeded: 503"],
    ])
  })

  test("only the settlement kind parses, and a malformed one is redriven", () => {
    expect(parseScheduledRunSettlementRecord("not json")).toBeNull()
    expect(
      parseScheduledRunSettlementRecord(JSON.stringify(queuedPost))
    ).toBeNull()
    const kind = "agent-scheduled-run-settlement-v1"
    const ref = { fireKey: "ok" }
    for (const malformed of [
      { kind, status: "success" },
      { kind, scheduledRun: { fireKey: "" }, status: "success" },
      { kind, scheduledRun: ref, status: "success", text: "post me" },
      // The outcome must be explicit and coherent.
      { kind, scheduledRun: ref },
      { kind, scheduledRun: ref, status: "deferred" },
      { kind, scheduledRun: ref, status: "error" },
      { kind, scheduledRun: ref, status: "success", errorMessage: "x" },
      { kind, scheduledRun: ref, status: "error", errorMessage: "x".repeat(4001) },
    ]) {
      expect(() =>
        parseScheduledRunSettlementRecord(JSON.stringify(malformed))
      ).toThrow("Malformed scheduled-run settlement envelope")
    }
  })
})

describe("durable Chat delivery envelope redrive", () => {
  test("recognizes a malformed reserved delivery envelope for SQS redrive", () => {
    const malformedEnvelope = JSON.stringify({
      kind: "agent-chat-delivery-v1",
      spaceName: "spaces/room",
      text: "Completed answer",
      deliveryContext: {
        durableDelivery: true,
        deliveryRequestId:
          "11111111-2222-4333-8444-555555555555",
      },
    })

    expect(parseDeferredChatDelivery(malformedEnvelope)).toBeNull()
    expect(
      () => parseDeferredChatDeliveryRecord(malformedEnvelope)
    ).toThrow("Malformed durable Chat delivery envelope")
    expect(
      parseDeferredChatDeliveryRecord(
        JSON.stringify({
          message: {
            name: "spaces/room/messages/one",
            text: "ordinary Chat event",
          },
        })
      )
    ).toBeNull()
  })
})

describe("workspace turn durable deferral", () => {
  test("reclaims an expired dedup row without waiting for Dynamo TTL deletion", async () => {
    let commandInput: Record<string, unknown> | undefined
    const duplicate = await isDuplicateMessage(
      "spaces/room/messages/expired",
      TEST_LOG,
      {
        tableName: "message-dedup-test",
        send: async command => {
          commandInput = command.input as Record<string, unknown>
        },
      }
    )

    expect(duplicate).toBe(false)
    expect(commandInput).toMatchObject({
      TableName: "message-dedup-test",
      ConditionExpression:
        "attribute_not_exists(messageName) OR expiresAt < :now",
    })
    const values = commandInput?.ExpressionAttributeValues as Record<
      string,
      unknown
    >
    expect(values[":now"]).toBeNumber()
  })

  test("releases the dedup claim and requeues the first copy within five seconds", async () => {
    const previousQueueUrl = process.env.ROUTER_QUEUE_URL
    process.env.ROUTER_QUEUE_URL =
      "https://sqs.us-east-1.amazonaws.com/123456789012/router"
    const releasedClaims: Array<string | undefined> = []
    const enqueued: Array<Record<string, unknown>> = []
    try {
      const requeued = await deferWorkspaceTurn(
        {
          body: "{\"message\":{\"data\":\"original\"}}",
          receiptHandle: "receipt-1",
          attributes: { ApproximateReceiveCount: "2" },
          messageAttributes: {
            TraceId: {
              dataType: "String",
              stringValue: "trace-123",
            },
          },
        } as Parameters<typeof deferWorkspaceTurn>[0],
        new WorkspaceTurnDeferredError(
          "spaces/room/messages/two",
          "workspace-contended"
        ),
        TEST_LOG,
        {
          releaseClaim: async messageName => {
            releasedClaims.push(messageName)
            return true
          },
          enqueue: async input => {
            enqueued.push(input)
          },
          nowSeconds: () => 1_700_000_000,
        }
      )
      expect(requeued).toBe(true)
    } finally {
      if (previousQueueUrl === undefined) {
        delete process.env.ROUTER_QUEUE_URL
      } else {
        process.env.ROUTER_QUEUE_URL = previousQueueUrl
      }
    }

    expect(releasedClaims).toEqual(["spaces/room/messages/two"])
    const retryAfterSeconds = workspaceRetryDelaySeconds(
      { firstDeferredAt: 1_700_000_000, attempt: 1 },
      "spaces/room/messages/two"
    )
    expect(retryAfterSeconds).toBeGreaterThanOrEqual(1)
    expect(retryAfterSeconds).toBeLessThanOrEqual(5)
    expect(enqueued).toEqual([
      {
        QueueUrl:
          "https://sqs.us-east-1.amazonaws.com/123456789012/router",
        MessageBody: "{\"message\":{\"data\":\"original\"}}",
        DelaySeconds: retryAfterSeconds,
        MessageAttributes: {
          TraceId: {
            DataType: "String",
            StringValue: "trace-123",
          },
          PsdWorkspaceDeferV1: {
            DataType: "String",
            StringValue:
              "{\"firstDeferredAt\":1700000000,\"attempt\":1}",
          },
        },
      },
    ])
  })

  test("keeps default visibility when the dedup claim cannot be released", async () => {
    const previousQueueUrl = process.env.ROUTER_QUEUE_URL
    process.env.ROUTER_QUEUE_URL =
      "https://sqs.us-east-1.amazonaws.com/123456789012/router"
    const enqueued: Array<Record<string, unknown>> = []
    let requeued: boolean
    try {
      requeued = await deferWorkspaceTurn(
        { body: "original", receiptHandle: "receipt-2" } as Parameters<
          typeof deferWorkspaceTurn
        >[0],
        new WorkspaceTurnDeferredError(
          "spaces/room/messages/three",
          "background-job-active"
        ),
        TEST_LOG,
        {
          releaseClaim: async () => false,
          enqueue: async input => {
            enqueued.push(input)
          },
          nowSeconds: () => 1_700_000_000,
        }
      )
    } finally {
      if (previousQueueUrl === undefined) {
        delete process.env.ROUTER_QUEUE_URL
      } else {
        process.env.ROUTER_QUEUE_URL = previousQueueUrl
      }
    }

    expect(requeued).toBe(false)
    expect(enqueued).toHaveLength(0)
  })
})

describe("workspace turn retry backoff", () => {
  test("retries within 10 seconds for the first minutes, then every minute", () => {
    const firstDeferredAt = 1_700_000_000
    const messageIdentity = "spaces/room/messages/backoff"
    const delays = Array.from({ length: 32 }, (_, index) =>
      workspaceRetryDelaySeconds(
        { firstDeferredAt, attempt: index + 1 },
        messageIdentity
      )
    )

    expect(delays[0]).toBeGreaterThanOrEqual(1)
    expect(delays[0]).toBeLessThanOrEqual(5)
    expect(Math.min(...delays.slice(1, 30))).toBeGreaterThanOrEqual(6)
    expect(Math.max(...delays.slice(1, 30))).toBeLessThanOrEqual(10)
    expect(delays.slice(30)).toEqual([60, 60])
    expect(
      workspaceRetryDelaySeconds(
        { firstDeferredAt, attempt: 4 },
        messageIdentity
      )
    ).toBe(delays[3])

    const identityDelays = new Set(
      Array.from({ length: 12 }, (_, index) =>
        workspaceRetryDelaySeconds(
          { firstDeferredAt, attempt: 4 },
          `spaces/room/messages/backoff-${index}`
        )
      )
    )
    expect(identityDelays.size).toBeGreaterThan(1)
  })

  test("advances the persisted attempt when requeueing a copied record", async () => {
    const previousQueueUrl = process.env.ROUTER_QUEUE_URL
    process.env.ROUTER_QUEUE_URL =
      "https://sqs.us-east-1.amazonaws.com/123456789012/router"
    const messageIdentity = "spaces/room/messages/persisted-backoff"
    const firstDeferredAt = 1_700_000_000
    const enqueued: Array<Record<string, unknown>> = []
    try {
      const requeued = await deferWorkspaceTurn(
        {
          body: "original",
          messageAttributes: {
            PsdWorkspaceDeferV1: {
              dataType: "String",
              stringValue: JSON.stringify({ firstDeferredAt, attempt: 1 }),
            },
          },
        } as Parameters<typeof deferWorkspaceTurn>[0],
        new WorkspaceTurnDeferredError(
          messageIdentity,
          "workspace-contended"
        ),
        TEST_LOG,
        {
          releaseClaim: async () => true,
          enqueue: async input => {
            enqueued.push(input)
          },
          nowSeconds: () => firstDeferredAt + 4,
        }
      )
      expect(requeued).toBe(true)
    } finally {
      if (previousQueueUrl === undefined) {
        delete process.env.ROUTER_QUEUE_URL
      } else {
        process.env.ROUTER_QUEUE_URL = previousQueueUrl
      }
    }

    const retryAfterSeconds = workspaceRetryDelaySeconds(
      { firstDeferredAt, attempt: 2 },
      messageIdentity
    )
    expect(retryAfterSeconds).toBeGreaterThanOrEqual(6)
    expect(retryAfterSeconds).toBeLessThanOrEqual(10)
    expect(enqueued).toEqual([
      expect.objectContaining({
        DelaySeconds: retryAfterSeconds,
        MessageAttributes: {
          PsdWorkspaceDeferV1: {
            DataType: "String",
            StringValue: JSON.stringify({ firstDeferredAt, attempt: 2 }),
          },
        },
      }),
    ])
  })
})

describe("workspace turn bounded deferral settlement", () => {
  test("stops requeueing at the three-hour bound so SQS can DLQ the record", async () => {
    const previousQueueUrl = process.env.ROUTER_QUEUE_URL
    process.env.ROUTER_QUEUE_URL =
      "https://sqs.us-east-1.amazonaws.com/123456789012/router"
    const releasedClaims: Array<string | undefined> = []
    const enqueued: Array<Record<string, unknown>> = []
    const nowSeconds = 1_700_010_800
    let requeued: boolean
    try {
      requeued = await deferWorkspaceTurn(
        {
          body: "original",
          messageAttributes: {
            PsdWorkspaceDeferV1: {
              dataType: "String",
              stringValue: JSON.stringify({
                firstDeferredAt: nowSeconds - 10_800,
                attempt: 179,
              }),
            },
          },
        } as Parameters<typeof deferWorkspaceTurn>[0],
        new WorkspaceTurnDeferredError(
          "spaces/room/messages/bounded",
          "background-job-active"
        ),
        TEST_LOG,
        {
          releaseClaim: async messageName => {
            releasedClaims.push(messageName)
            return true
          },
          enqueue: async input => {
            enqueued.push(input)
          },
          nowSeconds: () => nowSeconds,
        }
      )
    } finally {
      if (previousQueueUrl === undefined) {
        delete process.env.ROUTER_QUEUE_URL
      } else {
        process.env.ROUTER_QUEUE_URL = previousQueueUrl
      }
    }

    expect(requeued).toBe(false)
    expect(releasedClaims).toHaveLength(0)
    expect(enqueued).toHaveLength(0)
  })

  test("acks the original only after a workspace retry copy is confirmed", async () => {
    const record = {
      messageId: "source-message",
      body: "original",
    } as Parameters<typeof workspaceDeferredRecordNeedsRetry>[0]
    const error = new WorkspaceTurnDeferredError(
      "spaces/room/messages/ack",
      "workspace-contended"
    )

    await expect(
      workspaceDeferredRecordNeedsRetry(
        record,
        error,
        TEST_LOG,
        async () => true
      )
    ).resolves.toBe(false)
    await expect(
      workspaceDeferredRecordNeedsRetry(
        record,
        error,
        TEST_LOG,
        async () => false
      )
    ).resolves.toBe(true)
  })

  test("keeps the original failed when the delayed send is uncertain", async () => {
    const retryOriginal = await workspaceDeferredRecordNeedsRetry(
      {
        messageId: "source-message",
        body: "original",
      } as Parameters<typeof workspaceDeferredRecordNeedsRetry>[0],
      new WorkspaceTurnDeferredError(
        "spaces/room/messages/uncertain",
        "workspace-contended"
      ),
      TEST_LOG,
      async () => {
        throw new Error("send response lost")
      }
    )

    expect(retryOriginal).toBe(true)
  })
})

describe("AgentCore audience context", () => {
  test("treats TYPE_UNSPECIFIED as shared at ingress", () => {
    const incoming = extractIncomingMessage(
      ownerHuman({ spaceType: "TYPE_UNSPECIFIED" }).chatEvent,
      TEST_LOG
    )

    expect(incoming?.isSharedSpace).toBe(true)
  })

  test("uses the current sender name for owner turns and the target name for cross-user turns", () => {
    const human = ownerHuman()
    human.senderDisplayName = "Current Owner Name"
    const staleOwner = {
      ...OWNER_USER,
      displayName: "Persisted Owner Name",
    }

    const ownerContext = buildAgentInvocationContext(human, staleOwner)
    const crossUserContext = buildAgentInvocationContext(
      human,
      staleOwner,
      {
        email: "caller@psd401.net",
        displayName: "Caller",
      }
    )

    expect(ownerContext.displayName).toBe("Current Owner Name")
    expect(crossUserContext.displayName).toBe("Persisted Owner Name")
  })

  test("adds shared-space audience to owner and cross-user payloads", () => {
    const roomHuman = ownerHuman({ spaceType: "ROOM" })
    const ownerContext = buildAgentInvocationContext(roomHuman, OWNER_USER)
    const crossUserContext = buildAgentInvocationContext(
      roomHuman,
      OWNER_USER,
      {
        email: "caller@psd401.net",
        displayName: "Caller",
      }
    )
    const ownerPayload: Record<string, unknown> = {}
    const crossUserPayload: Record<string, unknown> = {}

    addOptionalAgentContext(ownerPayload, ownerContext)
    addOptionalAgentContext(crossUserPayload, crossUserContext)

    expect(ownerPayload.audience).toBe("shared-space")
    expect(crossUserPayload.audience).toBe("shared-space")
    expect(crossUserPayload.invoked_by_email).toBe("caller@psd401.net")
  })

  test("omits audience from DM payloads", () => {
    const dmContext = buildAgentInvocationContext(ownerHuman(), OWNER_USER)
    const payload: Record<string, unknown> = {}

    addOptionalAgentContext(payload, dmContext)

    expect(dmContext.audience).toBeUndefined()
    expect(payload.audience).toBeUndefined()
  })

  test("forwards the logical conversation id independently of workspace affinity", () => {
    const human = ownerHuman()
    const conversationSessionId = ownerConversationSessionId(
      human,
      OWNER_USER
    )
    const context = buildAgentInvocationContext(
      human,
      OWNER_USER,
      undefined,
      conversationSessionId
    )
    const payload: Record<string, unknown> = {}

    addOptionalAgentContext(payload, context)

    expect(payload.conversation_session_id).toBe(conversationSessionId)
    expect(conversationSessionId).not.toBe(
      ownerSessionId(human, OWNER_USER)
    )
  })
})

describe("Google Chat workspace and conversation identity", () => {
  test("keeps one owner workspace lock across spaces and deployments", () => {
    const previousBuildTag = process.env.AGENT_BUILD_TAG
    const firstHuman = ownerHuman({
      spaceName: "spaces/one",
      threadName: "spaces/one/threads/one",
    })
    const secondHuman = ownerHuman({
      spaceType: "ROOM",
      spaceName: "spaces/two",
      threadName: "spaces/two/threads/two",
    })
    try {
      process.env.AGENT_BUILD_TAG = "first-deploy"
      const firstLockId = ownerWorkspaceLockId(OWNER_USER)
      expect(ownerWorkspaceLockId(OWNER_USER)).toBe(firstLockId)
      expect(ownerSessionId(firstHuman, OWNER_USER)).toBe(
        ownerSessionId(secondHuman, OWNER_USER)
      )

      process.env.AGENT_BUILD_TAG = "second-deploy"
      expect(ownerWorkspaceLockId(OWNER_USER)).toBe(firstLockId)
      expect(ownerWorkspaceLockId({
        ...OWNER_USER,
        workspacePrefix: "another-owner-deadbeef",
      })).not.toBe(firstLockId)
    } finally {
      if (previousBuildTag === undefined) {
        delete process.env.AGENT_BUILD_TAG
      } else {
        process.env.AGENT_BUILD_TAG = previousBuildTag
      }
    }
  })

  test("uses one owner runtime across spaces and threads", () => {
    const dmThreadOne = ownerHuman({
      spaceName: "spaces/dm",
      threadName: "spaces/dm/threads/one",
    })
    const dmThreadTwo = ownerHuman({
      spaceName: "spaces/dm",
      threadName: "spaces/dm/threads/two",
    })
    const roomThread = ownerHuman({
      spaceType: "ROOM",
      spaceName: "spaces/room",
      threadName: "spaces/room/threads/one",
    })

    const runtimeId = ownerSessionId(dmThreadOne, OWNER_USER)
    expect(ownerSessionId(dmThreadTwo, OWNER_USER)).toBe(runtimeId)
    expect(ownerSessionId(roomThread, OWNER_USER)).toBe(runtimeId)
  })

  test("isolates each space/thread while preserving same-thread continuity", () => {
    const first = ownerHuman({
      spaceName: "spaces/dm",
      threadName: "spaces/dm/threads/one",
    })
    const sameThread = ownerHuman({
      spaceName: "spaces/dm",
      threadName: "spaces/dm/threads/one",
      messageText: "Follow up",
    })
    const otherThread = ownerHuman({
      spaceName: "spaces/dm",
      threadName: "spaces/dm/threads/two",
    })
    const otherSpace = ownerHuman({
      spaceType: "ROOM",
      spaceName: "spaces/room",
      threadName: "spaces/room/threads/one",
    })

    const firstId = ownerConversationSessionId(first, OWNER_USER)
    expect(ownerConversationSessionId(sameThread, OWNER_USER)).toBe(firstId)
    expect(ownerConversationSessionId(otherThread, OWNER_USER)).not.toBe(
      firstId
    )
    expect(ownerConversationSessionId(otherSpace, OWNER_USER)).not.toBe(
      firstId
    )
  })

  test("rotates runtime affinity on deploy without abandoning thread history", () => {
    const previousBuildTag = process.env.AGENT_BUILD_TAG
    const human = ownerHuman()
    try {
      process.env.AGENT_BUILD_TAG = "image-one-config"
      const firstRuntimeId = ownerSessionId(human, OWNER_USER)
      const firstConversationId = ownerConversationSessionId(
        human,
        OWNER_USER
      )

      process.env.AGENT_BUILD_TAG = "image-two-config"
      expect(ownerSessionId(human, OWNER_USER)).not.toBe(firstRuntimeId)
      expect(ownerConversationSessionId(human, OWNER_USER)).toBe(
        firstConversationId
      )
    } finally {
      if (previousBuildTag === undefined) {
        delete process.env.AGENT_BUILD_TAG
      } else {
        process.env.AGENT_BUILD_TAG = previousBuildTag
      }
    }
  })

  test("keeps owner runtime ids inside AgentCore's session-id contract", () => {
    const previousBuildTag = process.env.AGENT_BUILD_TAG
    process.env.AGENT_BUILD_TAG = `tag:/invalid-${"x".repeat(500)}`
    try {
      const runtimeId = ownerSessionId(
        ownerHuman(),
        { ...OWNER_USER, workspacePrefix: "w".repeat(500) }
      )
      expect(runtimeId.length).toBeGreaterThanOrEqual(33)
      expect(runtimeId.length).toBeLessThanOrEqual(100)
      expect(runtimeId).toHaveLength(98)
      expect(runtimeId).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/)
    } finally {
      if (previousBuildTag === undefined) {
        delete process.env.AGENT_BUILD_TAG
      } else {
        process.env.AGENT_BUILD_TAG = previousBuildTag
      }
    }
  })

  test("keeps job broker authority alive after the two-hour work deadline", () => {
    expect(invocationTtlOptions(JOB_DEADLINE_S)).toEqual({
      ttlSeconds: JOB_INVOCATION_CONTEXT_TTL_S,
    })
    expect(invocationTtlOptions(550)).toEqual({ ttlSeconds: 550 })
    expect(invocationTtlOptions(undefined)).toEqual({})
  })
})

describe("Google Chat invocation identity wiring", () => {
  test("locks and invokes the owner runtime but passes the thread transcript id", async () => {
    const human = ownerHuman({
      spaceType: "ROOM",
      spaceName: "spaces/room",
      threadName: "spaces/room/threads/thread-1",
    })
    const expectedRuntimeId = ownerSessionId(human, OWNER_USER)
    const expectedWorkspaceLockId = ownerWorkspaceLockId(OWNER_USER)
    const expectedConversationId = ownerConversationSessionId(
      human,
      OWNER_USER
    )
    let lockedSessionId = ""
    let invokedSessionId = ""
    let invokedConversationId = ""

    const turn = await invokeOwnerAgentWithDependencies(
      human,
      OWNER_USER,
      human.messageText,
      TEST_LOG,
      ownerDependencies({
        tryAcquireSessionLock: async sessionId => {
          lockedSessionId = sessionId
          return "owner-lock"
        },
        invokeAgentCore: async (
          _message,
          _userId,
          sessionId,
          _log,
          context
        ) => {
          invokedSessionId = sessionId
          invokedConversationId = context?.conversationSessionId ?? ""
          return AGENT_RESULT
        },
      })
    )

    expect(lockedSessionId).toBe(expectedWorkspaceLockId)
    expect(invokedSessionId).toBe(expectedRuntimeId)
    expect(invokedConversationId).toBe(expectedConversationId)
    expect(turn?.sessionId).toBe(expectedRuntimeId)
    expect(turn?.workspaceLockId).toBe(expectedWorkspaceLockId)
    expect(turn?.conversationSessionId).toBe(expectedConversationId)
  })
})

describe("a container that cannot start the agent", () => {
  test("is stopped, and the same message runs in a new one", async () => {
    // The wait for the old container to end.
    const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
      done: () => void
    ) => {
      done()
      return 0
    }) as unknown as typeof setTimeout)
    try {
      const human = ownerHuman()
      const order: string[] = []
      const turn = await invokeOwnerAgentWithDependencies(
        human,
        OWNER_USER,
        human.messageText,
        TEST_LOG,
        ownerDependencies({
          invokeAgentCore: async message => {
            order.push(`run ${message}`)
            return order.length > 1
              ? AGENT_RESULT
              : // The shape test_agentcore_wrapper.py pins for a failed start.
                parseAgentCoreResult({
                  result: "couldn't start",
                  metadata: {
                    failed: true,
                    error_class: "OpenClawStartupFailed",
                    workspace_finalization_confirmed: true,
                    container_age_s: 60,
                  },
                })
          },
          stopAgentCoreSession: async sessionId => {
            order.push(`stop ${sessionId}`)
            return 200
          },
          releaseSessionLock: async () => {
            order.push("release")
          },
        })
      )

      expect(order.slice(0, 3)).toEqual([
        `run ${human.messageText}`,
        `stop ${ownerSessionId(human, OWNER_USER)}`,
        `run ${human.messageText}`,
      ])
      expect(turn?.result).toBe(AGENT_RESULT)
    } finally {
      timer.mockRestore()
    }
  })
})

describe("/btw parsing and aside session identity", () => {
  test("parses the registered command id and extracts argumentText", () => {
    const human = ownerHuman({
      messageText: "/btw ignored fallback",
      argumentText: "What changed in the budget?",
      slashCommandId: btwSlashCommandId,
    })

    expect(parseAsideInvocation(human.message)).toEqual({
      messageText: "What changed in the budget?",
      source: "slash-command",
    })
  })

  test("parses the /btw text-prefix fallback without matching lookalikes", () => {
    expect(
      parseAsideInvocation(
        ownerHuman({ messageText: "  /btw   Check the calendar  " }).message
      )
    ).toEqual({
      messageText: "Check the calendar",
      source: "text-prefix",
    })
    expect(
      parseAsideInvocation(
        ownerHuman({ messageText: "/btwlater not a command" }).message
      )
    ).toBeNull()
  })

  test("derives a stable, distinct, AgentCore-valid sidecar id", () => {
    const previousBuildTag = process.env.AGENT_BUILD_TAG
    process.env.AGENT_BUILD_TAG = "0123456789ab-c0ffee00"
    try {
      const human = ownerHuman()
      const mainId = ownerSessionId(human, OWNER_USER)
      const firstAsideId = asideSessionId(human, OWNER_USER)
      const secondAsideId = asideSessionId(human, OWNER_USER)

      expect(firstAsideId).toBe(secondAsideId)
      expect(firstAsideId).not.toBe(mainId)
      expect(firstAsideId).toContain("-aside-")
      expect(firstAsideId.length).toBeGreaterThanOrEqual(33)
      expect(firstAsideId.length).toBeLessThanOrEqual(256)
      expect(firstAsideId).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/)
    } finally {
      if (previousBuildTag === undefined) {
        delete process.env.AGENT_BUILD_TAG
      } else {
        process.env.AGENT_BUILD_TAG = previousBuildTag
      }
    }
  })

  test("accepts command ID 3 in DMs and drops it at shared-space ingress", () => {
    const dm = ownerHuman({
      argumentText: "DM side question",
      slashCommandId: btwSlashCommandId,
    })
    const room = ownerHuman({
      spaceType: "ROOM",
      argumentText: "Shared-space side question",
      slashCommandId: btwSlashCommandId,
    })

    expect(extractIncomingMessage(dm.chatEvent, TEST_LOG)?.rawText).toBe(
      "DM side question"
    )
    expect(extractIncomingMessage(room.chatEvent, TEST_LOG)).toBeNull()
  })
})

describe("workspace lock lease lifecycle", () => {
  test("acquires a workspace lease with at least thirty minutes of headroom", async () => {
    const nowSeconds = Math.floor(Date.now() / 1000)
    let expiresAt = 0

    const acquired = await tryAcquireSessionLock(
      ownerWorkspaceLockId(OWNER_USER),
      TEST_LOG,
      "turn",
      {
        tableName: "agent-session-locks-dev",
        send: async command => {
          const item = command.input.Item as
            | Record<string, unknown>
            | undefined
          expiresAt =
            typeof item?.expiresAt === "number" ? item.expiresAt : 0
        },
      }
    )

    expect(acquired).not.toBeNull()
    expect(expiresAt - nowSeconds).toBeGreaterThanOrEqual(30 * 60)
  })

  test("renews every five minutes and releases after a confirmed final push", async () => {
    const intervals: number[] = []
    const stoppedTimers: unknown[] = []
    const renewed: string[] = []
    const released: string[] = []

    const result = await invokeWithSessionLockLease(
      { sessionId: "workspace-lock" },
      "lock-token",
      TEST_LOG,
      async () => AGENT_RESULT,
      {
        renewSessionLock: async sessionId => {
          renewed.push(sessionId)
          return true
        },
        releaseSessionLock: async sessionId => {
          released.push(sessionId)
        },
        scheduler: {
          start: (callback, intervalMs) => {
            intervals.push(intervalMs)
            callback()
            return "renewal-timer"
          },
          stop: timer => {
            stoppedTimers.push(timer)
          },
        },
      }
    )

    expect(result).toBe(AGENT_RESULT)
    expect(intervals).toEqual([5 * 60 * 1000])
    expect(renewed).toEqual(["workspace-lock"])
    expect(stoppedTimers).toEqual(["renewal-timer"])
    expect(released).toEqual(["workspace-lock"])
  })

  test("retains the workspace lease when the terminal result is missing", async () => {
    const released: string[] = []

    await invokeWithSessionLockLease(
      { sessionId: "workspace-lock" },
      "lock-token",
      TEST_LOG,
      async () => ({
        ...AGENT_RESULT,
        workspaceFinalizationConfirmed: false,
      }),
      {
        renewSessionLock: async () => true,
        releaseSessionLock: async sessionId => {
          released.push(sessionId)
        },
        scheduler: {
          start: () => "renewal-timer",
          stop: () => {},
        },
      }
    )

    expect(released).toEqual([])
  })

  test("retains the workspace lease when the transport disconnects", async () => {
    const released: string[] = []

    await expect(
      invokeWithSessionLockLease(
        { sessionId: "workspace-lock" },
        "lock-token",
        TEST_LOG,
        async () => {
          throw new Error("socket disconnected")
        },
        {
          renewSessionLock: async () => true,
          releaseSessionLock: async sessionId => {
            released.push(sessionId)
          },
          scheduler: {
            start: () => "renewal-timer",
            stop: () => {},
          },
        }
      )
    ).rejects.toThrow("socket disconnected")

    expect(released).toEqual([])
  })
})

describe("owner-DM aside routing and locks", () => {
  test("fails closed when a configured lock table is unavailable", async () => {
    const acquired = await tryAcquireSessionLock(
      ownerWorkspaceLockId(OWNER_USER),
      TEST_LOG,
      "turn",
      {
        tableName: "agent-session-locks-dev",
        send: async () => {
          throw new Error("DynamoDB unavailable")
        },
      }
    )

    expect(acquired).toBeNull()
  })

  test("/btw keeps a separate transcript under the owner workspace lock", async () => {
    const human = ownerHuman({
      messageText: "/btw What is next?",
      argumentText: "What is next?",
      slashCommandId: btwSlashCommandId,
    })
    const acquired: string[] = []
    const invoked: string[] = []
    const released: string[] = []
    const turn = await invokeOwnerAgentWithDependencies(
      human,
      OWNER_USER,
      human.messageText,
      TEST_LOG,
      ownerDependencies({
        activeJobLockIdentity: async () => null,
        tryAcquireSessionLock: async sessionId => {
          acquired.push(sessionId)
          return "aside-lock"
        },
        invokeAgentCore: async (_message, _userId, sessionId) => {
          invoked.push(sessionId)
          return AGENT_RESULT
        },
        releaseSessionLock: async sessionId => {
          released.push(sessionId)
        },
      })
    )

    const expectedAsideId = asideSessionId(human, OWNER_USER)
    const expectedRuntimeId = ownerSessionId(human, OWNER_USER)
    const expectedWorkspaceLockId = ownerWorkspaceLockId(OWNER_USER)
    expect(turn?.prompt).toBe("What is next?")
    expect(turn?.sessionId).toBe(expectedRuntimeId)
    expect(turn?.conversationSessionId).toBe(expectedAsideId)
    expect(turn?.workspaceLockId).toBe(expectedWorkspaceLockId)
    expect(turn?.isAside).toBe(true)
    expect(acquired).toEqual([expectedWorkspaceLockId])
    expect(invoked).toEqual([expectedRuntimeId])
    expect(released).toEqual([expectedWorkspaceLockId])
  })

  test("defers a turn durably while a background job owns the workspace", async () => {
    const human = ownerHuman({ messageText: "What time is the meeting?" })
    const responses: string[] = []
    let lockAttempted = false
    await expect(
      invokeOwnerAgentWithDependencies(
        human,
        OWNER_USER,
        human.messageText,
        TEST_LOG,
        ownerDependencies({
          activeJobLockIdentity: async sessionId => {
            expect(sessionId).toBe(ownerWorkspaceLockId(OWNER_USER))
            return "job-lock-token"
          },
          tryAcquireSessionLock: async () => {
            lockAttempted = true
            return "unexpected"
          },
          sendGoogleChatResponse: async (_space, _thread, text) => {
            responses.push(text)
          },
        })
      )
    ).rejects.toThrow("background job")
    expect(lockAttempted).toBe(false)
    expect(responses).toEqual([backgroundJobDeferralNotice])
    expect(responses[0]).toContain("finishing another task")
  })

  test("plain messages acquire the stable workspace lock without waiting", async () => {
    const human = ownerHuman({ messageText: "Continue the main conversation" })
    let acquiredSessionId = ""
    const turn = await invokeOwnerAgentWithDependencies(
      human,
      OWNER_USER,
      human.messageText,
      TEST_LOG,
      ownerDependencies({
        activeJobLockIdentity: async () => null,
        tryAcquireSessionLock: async sessionId => {
          acquiredSessionId = sessionId
          return "main-lock"
        },
      })
    )

    const mainId = ownerSessionId(human, OWNER_USER)
    expect(acquiredSessionId).toBe(ownerWorkspaceLockId(OWNER_USER))
    expect(turn?.sessionId).toBe(mainId)
    expect(turn?.conversationSessionId).toBe(
      ownerConversationSessionId(human, OWNER_USER)
    )
    expect(turn?.isAside).toBe(false)
  })
})

describe("background-job deferral acknowledgement", () => {
  test("acknowledges a background job once per thread, not per message", async () => {
    // Stands in for the dedup table's conditional PutItem: the first caller
    // claims the name, every later caller is told it is a duplicate.
    const claimed = new Set<string>()
    const claimNames: string[] = []
    const responses: { thread: string | undefined; text: string }[] = []
    const dependencies = ownerDependencies({
      activeJobLockIdentity: async () => "job-lock-token",
      isDuplicateMessage: async (claimName, _log, _override, ttlSeconds) => {
        claimNames.push(claimName)
        // The claim has to outlive the three-hour deferral window.
        expect(ttlSeconds).toBe(3 * 60 * 60)
        if (claimed.has(claimName)) return true
        claimed.add(claimName)
        return false
      },
      sendGoogleChatResponse: async (_space, thread, text) => {
        responses.push({ thread, text })
      },
    })

    for (const messageText of ["are you done?", "hello?"]) {
      await expect(
        invokeOwnerAgentWithDependencies(
          ownerHuman({ messageText }),
          OWNER_USER,
          messageText,
          TEST_LOG,
          dependencies
        )
      ).rejects.toThrow("background job")
    }

    const expectedClaimName = backgroundJobAckClaimName(
      "job-lock-token",
      "spaces/owner-dm",
      "spaces/owner-dm/threads/one"
    )
    expect(responses).toEqual([
      {
        thread: "spaces/owner-dm/threads/one",
        text: backgroundJobDeferralNotice,
      },
    ])
    expect(claimNames).toEqual([expectedClaimName, expectedClaimName])
  })

  test("acknowledges each thread, and each new job, separately", async () => {
    const claimed = new Set<string>()
    const responses: (string | undefined)[] = []
    let jobIdentity = "job-one"
    const dependencies = ownerDependencies({
      activeJobLockIdentity: async () => jobIdentity,
      isDuplicateMessage: async claimName => {
        if (claimed.has(claimName)) return true
        claimed.add(claimName)
        return false
      },
      sendGoogleChatResponse: async (_space, thread) => {
        responses.push(thread)
      },
    })

    const deferIn = async (threadName: string) => {
      await expect(
        invokeOwnerAgentWithDependencies(
          ownerHuman({ threadName }),
          OWNER_USER,
          "status?",
          TEST_LOG,
          dependencies
        )
      ).rejects.toThrow("background job")
    }

    await deferIn("spaces/owner-dm/threads/one")
    await deferIn("spaces/owner-dm/threads/two")
    await deferIn("spaces/owner-dm/threads/one")
    jobIdentity = "job-two"
    await deferIn("spaces/owner-dm/threads/one")

    expect(responses).toEqual([
      "spaces/owner-dm/threads/one",
      "spaces/owner-dm/threads/two",
      "spaces/owner-dm/threads/one",
    ])
  })

  test("a failed acknowledgement still defers the turn", async () => {
    let lockAttempted = false
    await expect(
      invokeOwnerAgentWithDependencies(
        ownerHuman({ messageText: "where is it?" }),
        OWNER_USER,
        "where is it?",
        TEST_LOG,
        ownerDependencies({
          activeJobLockIdentity: async () => "job-lock-token",
          sendGoogleChatResponse: async () => {
            throw new Error("Chat is down")
          },
          tryAcquireSessionLock: async () => {
            lockAttempted = true
            return "unexpected"
          },
        })
      )
    ).rejects.toThrow("background job")
    expect(lockAttempted).toBe(false)
  })

})

describe("background-job acknowledgement claim release", () => {
  test.each([
    ["is refused by Chat", async () => "failed" as const],
    [
      "throws",
      async (): Promise<never> => {
        throw new Error("Chat is down")
      },
    ],
  ])(
    "releases the claim when the acknowledgement %s, so the next redelivery retries it",
    async (_label, failingSend) => {
      const claimed = new Set<string>()
      const released: string[] = []
      const responses: string[] = []
      let send: () => Promise<"delivered" | "failed"> = failingSend
      const dependencies = ownerDependencies({
        activeJobLockIdentity: async () => "job-lock-token",
        isDuplicateMessage: async claimName => {
          if (claimed.has(claimName)) return true
          claimed.add(claimName)
          return false
        },
        releaseMessageClaimForRetry: async claimName => {
          if (claimName) {
            released.push(claimName)
            claimed.delete(claimName)
          }
          return true
        },
        sendGoogleChatResponse: async (_space, _thread, text) => {
          const outcome = await send()
          if (outcome === "delivered") responses.push(text)
          return outcome
        },
      })

      const defer = () =>
        expect(
          invokeOwnerAgentWithDependencies(
            ownerHuman({ messageText: "status?" }),
            OWNER_USER,
            "status?",
            TEST_LOG,
            dependencies
          )
        ).rejects.toThrow("background job")

      await defer()
      expect(released).toEqual([
        backgroundJobAckClaimName(
          "job-lock-token",
          "spaces/owner-dm",
          "spaces/owner-dm/threads/one"
        ),
      ])
      expect(responses).toEqual([])

      send = async () => "delivered"
      await defer()
      await defer()
      expect(responses).toEqual([backgroundJobDeferralNotice])
      expect(released).toHaveLength(1)
    }
  )

  test("an already-acknowledged thread releases nothing", async () => {
    let released = false
    await expect(
      invokeOwnerAgentWithDependencies(
        ownerHuman({ messageText: "again?" }),
        OWNER_USER,
        "again?",
        TEST_LOG,
        ownerDependencies({
          activeJobLockIdentity: async () => "job-lock-token",
          isDuplicateMessage: async () => true,
          releaseMessageClaimForRetry: async () => {
            released = true
            return true
          },
        })
      )
    ).rejects.toThrow("background job")
    expect(released).toBe(false)
  })
})

describe("background-job acknowledgement scope", () => {
  test("a workspace-contended deferral posts no acknowledgement", async () => {
    const responses: string[] = []
    let claimChecked = false
    await expect(
      invokeOwnerAgentWithDependencies(
        ownerHuman({ messageText: "Quick question" }),
        OWNER_USER,
        "Quick question",
        TEST_LOG,
        ownerDependencies({
          activeJobLockIdentity: async () => null,
          tryAcquireSessionLock: async () => null,
          isDuplicateMessage: async () => {
            claimChecked = true
            return false
          },
          sendGoogleChatResponse: async (_space, _thread, text) => {
            responses.push(text)
          },
        })
      )
    ).rejects.toThrow("another turn")
    expect(responses).toEqual([])
    expect(claimChecked).toBe(false)
  })
})

describe("owner workspace attachment locking and contention", () => {
  test("transfers attachments only while holding the workspace lock", async () => {
    const human = ownerHuman({ messageText: "Use the attachment" })
    human.attachments.push({
      name: "notes.txt",
      mimeType: "text/plain",
      source: "chat-upload",
      attachmentResourceName:
        "spaces/owner-dm/messages/one/attachments/one",
    })
    const events: string[] = []

    await invokeOwnerAgentWithDependencies(
      human,
      OWNER_USER,
      human.messageText,
      TEST_LOG,
      ownerDependencies({
        tryAcquireSessionLock: async () => {
          events.push("lock")
          return "owner-lock"
        },
        fetchChatUploads: async (
          _attachments,
          _workspacePrefix,
          _log,
          messageName,
          messageCreatedAt
        ) => {
          expect(messageName).toBe(human.message.name)
          expect(messageCreatedAt).toBe(human.message.createTime)
          events.push("attachments")
        },
        invokeAgentCore: async () => {
          events.push("invoke")
          return AGENT_RESULT
        },
        releaseSessionLock: async () => {
          events.push("release")
        },
      })
    )

    expect(events).toEqual(["lock", "attachments", "invoke", "release"])
  })

  test("defers lock contention without consuming the Chat turn", async () => {
    const human = ownerHuman({
      spaceType: "ROOM",
      spaceName: "spaces/room",
      threadName: "spaces/room/threads/contention",
    })
    await expect(
      invokeOwnerAgentWithDependencies(
        human,
        OWNER_USER,
        human.messageText,
        TEST_LOG,
        ownerDependencies({
          activeJobLockIdentity: async () => null,
          tryAcquireSessionLock: async () => null,
        })
      )
    ).rejects.toThrow("another turn")
  })
})

describe("owner-DM aside fallback, scope, and responses", () => {
  test("queues an aside when the owner workspace is busy", async () => {
    const human = ownerHuman({ messageText: "Quick question" })
    const responses: string[] = []
    let invoked = false
    await expect(
      invokeOwnerAgentWithDependencies(
        human,
        OWNER_USER,
        human.messageText,
        TEST_LOG,
        ownerDependencies({
          activeJobLockIdentity: async () => "job-lock-token",
          tryAcquireSessionLock: async () => null,
          invokeAgentCore: async () => {
            invoked = true
            return AGENT_RESULT
          },
          sendGoogleChatResponse: async (_space, _thread, text) => {
            responses.push(text)
          },
        })
      )
    ).rejects.toThrow("background job")
    expect(invoked).toBe(false)
    expect(responses).toEqual([backgroundJobDeferralNotice])
  })

  test("keeps /btw text on the main route outside owner DMs", async () => {
    const human = ownerHuman({
      spaceType: "ROOM",
      messageText: "/btw This must not use the sidecar",
    })
    let acquiredSessionId = ""
    let invokedPrompt = ""
    const turn = await invokeOwnerAgentWithDependencies(
      human,
      OWNER_USER,
      human.messageText,
      TEST_LOG,
      ownerDependencies({
        tryAcquireSessionLock: async sessionId => {
          acquiredSessionId = sessionId
          return "main-lock"
        },
        invokeAgentCore: async (message, _userId, _sessionId) => {
          invokedPrompt = message
          return AGENT_RESULT
        },
      })
    )

    const mainId = ownerSessionId(human, OWNER_USER)
    expect(acquiredSessionId).toBe(ownerWorkspaceLockId(OWNER_USER))
    expect(turn?.sessionId).toBe(mainId)
    expect(turn?.conversationSessionId).toBe(
      ownerConversationSessionId(human, OWNER_USER)
    )
    expect(turn?.isAside).toBe(false)
    expect(invokedPrompt).toBe("/btw This must not use the sidecar")
  })

  test("defers attachment transfer until the workspace lock is held", async () => {
    const human = ownerHuman({
      spaceType: "ROOM",
      messageText: "Please use this file",
    })
    human.attachments.push({
      name: "notes.txt",
      mimeType: "text/plain",
      source: "chat-upload",
      attachmentResourceName: "spaces/owner-room/messages/one/attachments/one",
    })
    let fetchedAttachments: OwnerHuman["attachments"] | undefined
    let fetchedWorkspacePrefix = ""
    const responses: string[] = []

    await expect(
      invokeOwnerAgentWithDependencies(
        human,
        OWNER_USER,
        human.messageText,
        TEST_LOG,
        ownerDependencies({
          fetchChatUploads: async (attachments, workspacePrefix) => {
            fetchedAttachments = attachments
            fetchedWorkspacePrefix = workspacePrefix
          },
          activeJobLockIdentity: async () => "job-lock-token",
          invokeAgentCore: async () => {
            throw new Error("busy shared-space turns must not invoke the agent")
          },
          sendGoogleChatResponse: async (_space, _thread, text) => {
            responses.push(text)
          },
        })
      )
    ).rejects.toThrow("background job")
    expect(fetchedAttachments).toBeUndefined()
    expect(fetchedWorkspacePrefix).toBe("")
    expect(responses).toEqual([backgroundJobDeferralNotice])
  })

  test("marks explicit aside replies and preserves the aside id for promotion", async () => {
    const human = ownerHuman({ messageText: "/btw Check deployment status" })
    const turn = await invokeOwnerAgentWithDependencies(
      human,
      OWNER_USER,
      human.messageText,
      TEST_LOG,
      ownerDependencies()
    )
    expect(turn).not.toBeNull()

    const promotableTurn: OwnerTurn = {
      ...turn!,
      result: {
        ...turn!.result,
        failed: true,
        errorClass: "ChatDeadlineExpired",
      },
    }
    expect(shouldPromoteToJob(promotableTurn.result.errorClass)).toBe(true)
    const promotion = buildOwnerJobPromotionInput(
      human,
      OWNER_USER,
      promotableTurn,
      "deadline"
    )
    expect(promotion.promotionId).toBe(human.message.name)
    expect(promotion.sessionId).toBe(ownerSessionId(human, OWNER_USER))
    expect(promotion.conversationSessionId).toBe(
      asideSessionId(human, OWNER_USER)
    )
    expect(promotion.acknowledgementPrefix).toBe("[aside] ")
    expect(promotion.responsePrefix).toBe("[aside] ")
    expect(
      buildOwnerResponse(human, turn!.result, turn!.responsePrefix)
    ).toStartWith("[aside] ")
  })
})

describe("background promotion launch identity", () => {
  test("derives a stable ECS client token and matching payload lock token", () => {
    const first = jobPromotionIdentity(JOB_PROMOTION_INPUT)
    const retry = jobPromotionIdentity({ ...JOB_PROMOTION_INPUT })
    const otherMessage = jobPromotionIdentity({
      ...JOB_PROMOTION_INPUT,
      promotionId: "spaces/owner-dm/messages/two",
    })

    expect(first).toEqual(retry)
    expect(first).not.toEqual(otherMessage)
    expect(first.clientToken).toHaveLength(64)
    expect(first.clientToken).toMatch(/^[\x21-\x7E]+$/)
    expect(first.lockToken).toStartWith("job-")

    const command = promotedJobRunTaskCommand(
      promotionDependencies().getConfig()!,
      '{"job":"payload"}',
      first.clientToken
    )
    expect(command.input.clientToken).toBe(first.clientToken)
  })

  test("re-enters the same workspace lock token on a delivery retry", async () => {
    const identity = jobPromotionIdentity(JOB_PROMOTION_INPUT)
    let commandInput: Record<string, unknown> | undefined

    const acquired = await tryAcquireSessionLock(
      JOB_PROMOTION_INPUT.workspaceLockId,
      TEST_LOG,
      "job",
      {
        tableName: "agent-session-locks-dev",
        send: async command => {
          commandInput = command.input as Record<string, unknown>
        },
      },
      identity.lockToken
    )

    expect(acquired).toBe(identity.lockToken)
    expect(commandInput?.ConditionExpression).toContain(
      "OR lockToken = :tok"
    )
    expect(commandInput?.ExpressionAttributeValues).toMatchObject({
      ":tok": identity.lockToken,
    })
  })

  test("classifies explicit service rejection separately from ambiguity", () => {
    expect(
      runTaskFailureCertainty(
        Object.assign(new Error("invalid task"), {
          name: "ClientException",
          $metadata: { httpStatusCode: 400 },
        })
      )
    ).toBe("definite")
    expect(
      runTaskFailureCertainty(
        Object.assign(new Error("socket timed out"), {
          name: "TimeoutError",
        })
      )
    ).toBe("ambiguous")
    expect(
      runTaskFailureCertainty({
        name: "ServerException",
        $metadata: { httpStatusCode: 500 },
      })
    ).toBe("ambiguous")
    expect(
      runTaskFailureCertainty({
        name: "ThrottlingException",
        $metadata: { httpStatusCode: 429 },
      })
    ).toBe("definite")
    expect(
      runTaskFailureCertainty({ name: "ThrottlingException" })
    ).toBe("ambiguous")
  })
})

describe("background promotion ambiguous launch safety", () => {
  test("retains the owner lock when RunTask transport completion is uncertain", async () => {
    const released: string[] = []
    const requestedTokens: string[] = []
    const clientTokens: string[] = []
    const acknowledgements: string[] = []

    const promoted = await promoteToJobWithDependencies(
      JOB_PROMOTION_INPUT,
      TEST_LOG,
      promotionDependencies({
        acquireLock: async (_workspaceLockId, requestedLockToken) => {
          requestedTokens.push(requestedLockToken)
          return requestedLockToken
        },
        releaseLock: async workspaceLockId => {
          released.push(workspaceLockId)
        },
        runJob: async (_config, _payload, clientToken) => {
          clientTokens.push(clientToken)
          throw Object.assign(new Error("socket disconnected"), {
            name: "TimeoutError",
          })
        },
        sendResponse: async (_space, _thread, text) => {
          acknowledgements.push(text)
          return "delivered"
        },
      })
    )

    const identity = jobPromotionIdentity(JOB_PROMOTION_INPUT)
    expect(promoted).toBe(true)
    expect(requestedTokens).toEqual([identity.lockToken])
    expect(clientTokens).toEqual([
      identity.clientToken,
      identity.clientToken,
    ])
    expect(released).toEqual([])
    expect(acknowledgements[0]).toContain("still being confirmed")
  })

  test("releases after a definite RunTask rejection", async () => {
    const released: string[] = []

    const promoted = await promoteToJobWithDependencies(
      JOB_PROMOTION_INPUT,
      TEST_LOG,
      promotionDependencies({
        releaseLock: async workspaceLockId => {
          released.push(workspaceLockId)
        },
        runJob: async () => {
          throw Object.assign(new Error("invalid task definition"), {
            name: "ClientException",
            $metadata: { httpStatusCode: 400 },
          })
        },
      })
    )

    expect(promoted).toBe(false)
    expect(released).toEqual([JOB_PROMOTION_INPUT.workspaceLockId])
  })

  test("treats an explicit throttling response as a definite non-acceptance", async () => {
    const released: string[] = []
    let attempts = 0

    const promoted = await promoteToJobWithDependencies(
      JOB_PROMOTION_INPUT,
      TEST_LOG,
      promotionDependencies({
        releaseLock: async workspaceLockId => {
          released.push(workspaceLockId)
        },
        runJob: async () => {
          attempts += 1
          throw Object.assign(new Error("rate exceeded"), {
            name: "ThrottlingException",
            $metadata: { httpStatusCode: 429 },
          })
        },
      })
    )

    expect(promoted).toBe(false)
    expect(attempts).toBe(1)
    expect(released).toEqual([JOB_PROMOTION_INPUT.workspaceLockId])
  })

  test("does not release an accepted task when acknowledgement delivery throws", async () => {
    const released: string[] = []

    const promoted = await promoteToJobWithDependencies(
      JOB_PROMOTION_INPUT,
      TEST_LOG,
      promotionDependencies({
        releaseLock: async workspaceLockId => {
          released.push(workspaceLockId)
        },
        sendResponse: async () => {
          throw new Error("Chat unavailable")
        },
      })
    )

    expect(promoted).toBe(true)
    expect(released).toEqual([])
  })

  test("releases a payload failure that occurs before RunTask", async () => {
    const released: string[] = []
    let runTaskCalled = false

    const promoted = await promoteToJobWithDependencies(
      {
        ...JOB_PROMOTION_INPUT,
        reason: "context-overflow",
        originalPrompt: "x".repeat(20_000),
      },
      TEST_LOG,
      promotionDependencies({
        releaseLock: async workspaceLockId => {
          released.push(workspaceLockId)
        },
        runJob: async () => {
          runTaskCalled = true
          return "unexpected"
        },
      })
    )

    expect(promoted).toBe(false)
    expect(runTaskCalled).toBe(false)
    expect(released).toEqual([JOB_PROMOTION_INPUT.workspaceLockId])
  })
})

describe("background promotion bounded idempotent retry", () => {
  test("recovers an ambiguous first attempt with the same client token", async () => {
    const clientTokens: string[] = []
    const released: string[] = []
    const acknowledgements: string[] = []
    let attempt = 0

    const promoted = await promoteToJobWithDependencies(
      JOB_PROMOTION_INPUT,
      TEST_LOG,
      promotionDependencies({
        releaseLock: async workspaceLockId => {
          released.push(workspaceLockId)
        },
        runJob: async (_config, _payload, clientToken) => {
          clientTokens.push(clientToken)
          attempt += 1
          if (attempt === 1) {
            throw Object.assign(new Error("response lost"), {
              name: "TimeoutError",
            })
          }
          return "arn:aws:ecs:us-east-1:123456789012:task/task-123"
        },
        sendResponse: async (_space, _thread, text) => {
          acknowledgements.push(text)
          return "delivered"
        },
      })
    )

    expect(promoted).toBe(true)
    expect(clientTokens).toHaveLength(2)
    expect(new Set(clientTokens).size).toBe(1)
    expect(released).toEqual([])
    expect(acknowledgements[0]).toContain("moved it to a background job")
  })

  test("retains after ambiguity even if the retry is explicitly rejected", async () => {
    const released: string[] = []
    let attempt = 0

    const promoted = await promoteToJobWithDependencies(
      JOB_PROMOTION_INPUT,
      TEST_LOG,
      promotionDependencies({
        releaseLock: async workspaceLockId => {
          released.push(workspaceLockId)
        },
        runJob: async () => {
          attempt += 1
          if (attempt === 1) {
            throw Object.assign(new Error("response lost"), {
              name: "TimeoutError",
            })
          }
          throw Object.assign(new Error("explicit retry rejection"), {
            name: "ClientException",
            $metadata: { httpStatusCode: 400 },
          })
        },
      })
    )

    expect(promoted).toBe(true)
    expect(attempt).toBe(2)
    expect(released).toEqual([])
  })
})

describe("userActivityUpdate", () => {
  const { userActivityUpdate } = agentRouterTestHelpers
  const now = "2026-08-17T20:00:00.000Z"

  test("records activity and the DM space when one is known", () => {
    const update = userActivityUpdate(
      "owner@psd401.net",
      "spaces/AAA1",
      now,
    )
    expect(update.UpdateExpression).toBe(
      "SET lastActiveAt = :now, email = :email, dmSpaceName = :dm",
    )
    expect(update.ExpressionAttributeValues).toEqual({
      ":now": now,
      ":email": "owner@psd401.net",
      ":dm": "spaces/AAA1",
    })
  })

  test("omits the DM space outside a 1:1 DM", () => {
    const update = userActivityUpdate("owner@psd401.net", undefined, now)
    expect(update.UpdateExpression).toBe("SET lastActiveAt = :now, email = :email")
    expect(update.ExpressionAttributeValues).not.toHaveProperty(":dm")
  })

  // The email-index GSI is queried with a lowercased address and DynamoDB key
  // equality is byte-exact, so a mixed-case record is invisible to the
  // schedules service, triage poll, and cross-user invocation. Writing the
  // normalized address on every touch heals those records.
  test("normalizes the stored email so the email-index stays queryable", () => {
    const update = userActivityUpdate("EXAMPLEG@psd401.net", undefined, now)
    expect(update.ExpressionAttributeValues[":email"]).toBe(
      "exampleg@psd401.net",
    )
  })

  test("writes email on every touch, not only at record creation", () => {
    for (const dm of [undefined, "spaces/AAA1"]) {
      expect(userActivityUpdate("Owner@PSD401.NET", dm, now).UpdateExpression)
        .toContain("email = :email")
    }
  })
})

describe("dmSpaceForUserRecord", () => {
  const { dmSpaceForUserRecord } = agentRouterTestHelpers

  test("records the space for a 1:1 DM", () => {
    expect(
      dmSpaceForUserRecord({ name: "spaces/AAA1", type: "DM" }, "spaces/AAA1"),
    ).toBe("spaces/AAA1")
  })

  // Scheduled runs deliver to whatever is stored here. A ROOM is shared, so
  // recording one would publish an owner's scheduled output to other people.
  test("never records a shared ROOM", () => {
    expect(
      dmSpaceForUserRecord({ name: "spaces/BBB2", type: "ROOM" }, "spaces/BBB2"),
    ).toBeUndefined()
  })

  test("fails closed on an unspecified space type", () => {
    expect(
      dmSpaceForUserRecord(
        { name: "spaces/CCC3", type: "TYPE_UNSPECIFIED" },
        "spaces/CCC3",
      ),
    ).toBeUndefined()
  })

  test("rejects a malformed space resource name", () => {
    expect(
      dmSpaceForUserRecord({ name: "DDD4", type: "DM" }, "DDD4"),
    ).toBeUndefined()
    expect(dmSpaceForUserRecord({ name: "", type: "DM" }, "")).toBeUndefined()
  })
})

describe("settling a promoted turn's harness failure row", () => {
  // The harness writes its deadline / overflow row from inside the container
  // the moment the interactive clock runs out — before the router decides to
  // resume the same request on the job path and answer it for real. Every
  // promotable row in prod during the week of 2026-08-21 was in fact promoted
  // within ~20 seconds (10/10 ChatDeadlineExpired*, 4/4 ContextOverflow), so
  // 14 of that week's 35 hard-error rows described turns the user got answered.
  function sqlSpy() {
    const statements: string[] = []
    const values: unknown[][] = []
    const sql = ((strings: TemplateStringsArray, ...args: unknown[]) => {
      statements.push(strings.join("?"))
      values.push(args)
      return Promise.resolve([{ id: 1 }])
    }) as unknown as Parameters<
      typeof markPromotedTurnRecoveredWithDependencies
    >[3] extends () => Promise<infer S>
      ? S
      : never
    return { sql, statements, values }
  }

  const log = createLogger({ action: "test" })

  test("downgrades and self-acknowledges the row rather than deleting it", async () => {
    const spy = sqlSpy()

    await markPromotedTurnRecoveredWithDependencies(
      "agent-rt-abc-def",
      "ChatDeadlineExpired",
      log,
      async () => spy.sql
    )

    expect(spy.statements).toHaveLength(1)
    const statement = spy.statements[0]
    // Kept, not removed: the 550s ceiling is worth trending.
    expect(statement).toContain("UPDATE agent_failures")
    expect(statement).not.toContain("DELETE")
    expect(statement).toContain("severity = 'warn'")
    expect(statement).toContain("acknowledged = TRUE")
    expect(statement).toContain("'system:job-promotion'")
    expect(statement).toContain('\'{"promoted":true}\'::jsonb')
    expect(spy.values[0]).toEqual([
      "agent-rt-abc-def",
      "ChatDeadlineExpired",
    ])
  })

  test("cannot settle a row belonging to another turn", async () => {
    // The runtime session id is stable per OWNER, not per turn, so an
    // unbounded match could acknowledge a genuinely-broken failure of theirs.
    const spy = sqlSpy()

    await markPromotedTurnRecoveredWithDependencies(
      "agent-rt-abc-def",
      "ContextOverflow",
      log,
      async () => spy.sql
    )

    const statement = spy.statements[0]
    expect(statement).toContain("acknowledged = FALSE")
    expect(statement).toContain("NOW() - INTERVAL '5 minutes'")
    expect(statement).toContain("ORDER BY occurred_at DESC")
    expect(statement).toContain("LIMIT 1")
  })

  test("does nothing without a session id or an error class", async () => {
    const spy = sqlSpy()

    await markPromotedTurnRecoveredWithDependencies("", "ChatDeadlineExpired", log, async () => spy.sql)
    await markPromotedTurnRecoveredWithDependencies("agent-rt-abc-def", "", log, async () => spy.sql)

    expect(spy.statements).toHaveLength(0)
  })

  test("never lets telemetry hygiene fail a promotion that already succeeded", async () => {
    // Reached only AFTER the job task is accepted. The user's work is already
    // in flight; a database problem here must not turn that into an error.
    await expect(
      markPromotedTurnRecoveredWithDependencies(
        "agent-rt-abc-def",
        "ChatDeadlineExpired",
        log,
        async () => {
          throw new Error("pool exhausted")
        }
      )
    ).resolves.toBeUndefined()
  })
})

describe("dead-letter telemetry", () => {
  const RECORD = (attributes: Record<string, string>, body = "{}") => ({
    messageId: "msg-1",
    receiptHandle: "rh",
    body,
    attributes,
    messageAttributes: {},
    md5OfBody: "",
    eventSource: "aws:sqs",
    eventSourceARN: "arn",
    awsRegion: "us-east-1",
  }) as unknown as Parameters<typeof recordIfHeadedForDlq>[0]

  const capture = () => {
    const rows: Record<string, unknown>[] = []
    const errors: Record<string, unknown>[] = []
    return {
      rows,
      errors,
      log: {
        ...createLogger({ action: "test" }),
        error: (_m: string, meta: Record<string, unknown> = {}) => {
          errors.push(meta)
        },
      },
      deps: { recordFailure: async (p: Record<string, unknown>) => { rows.push(p) } },
    }
  }

  test("says nothing before the final attempt", async () => {
    const c = capture()
    await recordIfHeadedForDlq(
      RECORD({ ApproximateReceiveCount: "1" }),
      new Error("boom"),
      c.log,
      c.deps,
    )
    expect(c.rows).toEqual([])
    expect(c.errors).toEqual([])
  })

  test("records on the attempt that dead-letters", async () => {
    const c = capture()
    await recordIfHeadedForDlq(
      RECORD({ ApproximateReceiveCount: "3" }),
      new Error("boom"),
      c.log,
      c.deps,
    )
    expect(c.rows).toHaveLength(1)
    expect(c.rows[0].errorClass).toBe("ChatTurnDeadLettered")
  })

  test("records when the receive count is missing", async () => {
    // Unknown must mean RECORD. Defaulting to '1' meant a record with no
    // attributes dead-lettered in silence, which is the bug this exists for.
    const c = capture()
    await recordIfHeadedForDlq(RECORD({}), new Error("boom"), c.log, c.deps)
    expect(c.rows).toHaveLength(1)
  })

  test("names WHO lost the message", async () => {
    // A row that cannot answer "whose turn died?" still leaves someone
    // decoding SQS bodies by hand.
    const chatEvent = {
      type: "MESSAGE",
      eventTime: "2026-09-02T00:00:00Z",
      message: {
        name: "spaces/AAA/messages/1",
        sender: { email: "someone@psd401.net", displayName: "Someone" },
        text: "hi",
      },
      space: { name: "spaces/AAA", type: "DM" },
    }
    const body = JSON.stringify({
      message: { data: Buffer.from(JSON.stringify(chatEvent)).toString("base64") },
    })
    const c = capture()
    await recordIfHeadedForDlq(
      RECORD({ ApproximateReceiveCount: "3" }, body),
      new Error("boom"),
      c.log,
      c.deps,
    )
    expect(c.rows[0].userId).toBe("someone@psd401.net")
    expect(c.rows[0].sessionId).toBe("spaces/AAA")
  })

  test("still records when the body cannot be parsed", async () => {
    const c = capture()
    await recordIfHeadedForDlq(
      RECORD({ ApproximateReceiveCount: "3" }, "not json"),
      new Error("boom"),
      c.log,
      c.deps,
    )
    expect(c.rows).toHaveLength(1)
    expect(c.rows[0].userId).toBeNull()
  })

  test("a telemetry failure never propagates", async () => {
    // Best-effort by design: losing the row must not change how the record
    // is handled.
    const c = capture()
    await recordIfHeadedForDlq(
      RECORD({ ApproximateReceiveCount: "3" }),
      new Error("boom"),
      c.log,
      { recordFailure: async () => { throw new Error("pool exhausted") } },
    )
    expect(c.errors.length).toBeGreaterThan(0)
  })
})

describe("front-door rejections and the owner workspace mutex", () => {
  const httpFailure = (status: number, body = "") =>
    agentCoreHttpFailure(
      {
        status,
        text: async () => body,
      } as unknown as Parameters<typeof agentCoreHttpFailure>[0],
      TEST_LOG
    )

  // A status in this set never reached a microVM, so nothing can be writing to
  // the workspace and the owner's mutex must be dropped immediately. Retaining
  // it made every later turn for that owner defer on `workspace-contended`
  // until the 30-minute TTL lapsed.
  test.each([
    [502, "an edge failure that never reaches the runtime"],
    [429, "a throttle refused before scheduling"],
    [503, "an unavailable front door"],
  ])("releases the workspace lock after %i (%s)", async status => {
    const result = await httpFailure(status)

    expect(result.failed).toBe(true)
    expect(result.workspaceFinalizationConfirmed).toBe(true)
  })

  // The other half of the contract: these may have left a microVM mid-write,
  // so the conservative retention has to survive.
  test.each([
    [504, "the gateway can time out while a long turn is still running"],
    [424, "the wrapper boots and restores the workspace before readiness fails"],
    [500, "an opaque server error proves nothing about the runtime"],
  ])("retains the workspace lock after %i (%s)", async status => {
    const result = await httpFailure(status)

    expect(result.failed).toBe(true)
    expect(result.workspaceFinalizationConfirmed).toBe(false)
  })

  test("keeps the 502 error class distinct from a throttle", async () => {
    const throttle = await httpFailure(503)
    const edge = await httpFailure(502)

    expect(throttle.errorClass).toBe("AgentCoreThrottled_503")
    expect(edge.errorClass).toBe("AgentCoreHttpError_502")
  })

  test("an edge 502 actually frees the lease rather than only reporting it safe", async () => {
    const released: string[] = []

    await invokeWithSessionLockLease(
      { sessionId: "workspace-lock", ownerEmail: "owner@psd401.net" },
      "lock-token",
      TEST_LOG,
      async () => httpFailure(502),
      {
        renewSessionLock: async () => true,
        releaseSessionLock: async sessionId => {
          released.push(sessionId)
        },
        scheduler: {
          start: () => "renewal-timer",
          stop: () => {},
        },
      }
    )

    expect(released).toEqual(["workspace-lock"])
  })

  test("a 504 still retains the lease so a finalizing microVM is not raced", async () => {
    const released: string[] = []

    await invokeWithSessionLockLease(
      { sessionId: "workspace-lock", ownerEmail: "owner@psd401.net" },
      "lock-token",
      TEST_LOG,
      async () => httpFailure(504),
      {
        renewSessionLock: async () => true,
        releaseSessionLock: async sessionId => {
          released.push(sessionId)
        },
        scheduler: {
          start: () => "renewal-timer",
          stop: () => {},
        },
      }
    )

    expect(released).toEqual([])
  })
})

describe("live message during an owner turn", () => {
  test("feeds the live message from the turn and removes it when the turn throws", async () => {
    const human = ownerHuman({ spaceType: "DM", messageText: "Hello" })
    const seen: string[] = []
    const live = {
      onAgentEvent: (event: Record<string, unknown>) => {
        seen.push(String(event.type))
      },
      discard: async () => {
        seen.push("discard")
      },
    } as unknown as LiveProgress
    let shownFor = ""
    const run = (outcome: () => typeof AGENT_RESULT) =>
      invokeOwnerAgentWithDependencies(
        human,
        OWNER_USER,
        human.messageText,
        TEST_LOG,
        ownerDependencies({
          startLiveProgress: (_human, turn) => {
            shownFor = turn.turnId
            return live
          },
          invokeAgentCore: async (_m, _u, _s, _log, context) => {
            expect(context?.turnId).toBe(shownFor)
            context?.onEvent?.({ type: "progress", tool: "read" })
            return outcome()
          },
        })
      )

    expect((await run(() => AGENT_RESULT))?.live).toBe(live)
    expect(seen).toEqual(["progress"])
    await expect(
      run(() => {
        throw new Error("runtime unavailable")
      })
    ).rejects.toThrow("runtime unavailable")
    expect(seen).toEqual(["progress", "progress", "discard"])
  })

  test("only the owner's own DM counts as private", () => {
    const { isOwnerDm } = agentRouterTestHelpers
    const messageText = "Hello"
    expect(isOwnerDm(ownerHuman({ spaceType: "DM", messageText }))).toBe(true)
    expect(isOwnerDm(ownerHuman({ spaceType: "ROOM", messageText }))).toBe(false)
  })

  test("shows no live message for a turn that is deferred", async () => {
    const human = ownerHuman({ spaceType: "DM", messageText: "Hello" })
    let started = 0
    await expect(
      invokeOwnerAgentWithDependencies(
        human,
        OWNER_USER,
        human.messageText,
        TEST_LOG,
        ownerDependencies({
          tryAcquireSessionLock: async () => null,
          startLiveProgress: () => {
            started += 1
            return undefined
          },
        })
      )
    ).rejects.toThrow()
    expect(started).toBe(0)
  })
})

describe("replies Chat renders as Markdown", () => {
  const TABLE = "| a | b |\n| --- | --- |\n| 1 | 2 |"

  test("only a reply the runtime marked is treated as Markdown", () => {
    const { parseAgentCoreResult } = agentRouterTestHelpers
    expect(
      parseAgentCoreResult({ result: TABLE, metadata: { markdown: true } }).markdown
    ).toBe(true)
    expect(parseAgentCoreResult({ result: "a", metadata: {} }).markdown).toBeUndefined()
  })

  test("a name in front does not break the first table or heading", () => {
    const { buildOwnerResponse } = agentRouterTestHelpers
    const room = ownerHuman({ spaceType: "ROOM", messageText: "Hi" })
    const lead = `[${room.senderDisplayName}'s Agent]`
    const reply = { ...AGENT_RESULT, response: TABLE }
    expect(buildOwnerResponse(room, { ...reply, markdown: true })).toBe(
      `${lead}\n\n${TABLE}`
    )
    expect(buildOwnerResponse(room, reply)).toBe(`${lead} ${TABLE}`)
  })

  test("the markup is sent with the message and survives a queued retry", async () => {
    const {
      buildDeferredChatDeliveryEnvelope,
      parseDeferredChatDelivery,
      sendGoogleChatResponseWithDependencies,
    } = agentRouterTestHelpers
    const requestId = "3f0c5a52-7c1e-4f0a-9d53-0d6f5b1a2c3d"
    const queued = (markdown?: boolean) => {
      const delivery = parseDeferredChatDelivery(
        buildDeferredChatDeliveryEnvelope(
          {
            spaceName: "spaces/one",
            text: TABLE,
            deliveryContext: markdown ? { markdown } : {},
          },
          requestId
        )
      )
      if (!delivery) throw new Error("envelope was rejected")
      return delivery
    }
    const bodies: Array<Record<string, unknown>> = []
    for (const delivery of [queued(true), queued()]) {
      await sendGoogleChatResponseWithDependencies(
        delivery,
        TEST_LOG,
        chatResponseDependencies({
          createMessage: async request => {
            bodies.push(request.requestBody)
          },
        })
      )
    }
    expect(bodies[0].markupSyntax).toBe("MARKUP_SYNTAX_MARKDOWN")
    expect(bodies[1]).not.toHaveProperty("markupSyntax")
  })
})
