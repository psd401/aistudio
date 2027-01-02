/**
 * Agent Router Lambda
 *
 * Core message pipeline for the PSD AI Agent Platform:
 *   Google Chat (Pub/Sub) → Router Lambda → Bedrock Guardrails → AgentCore → Google Chat API
 *
 * Flow:
 *   1. Receive Google Chat event via Pub/Sub (SNS/SQS trigger)
 *   2. Extract sender identity from event payload
 *   3. Validate sender belongs to allowed domain (@psd401.net)
 *   4. Look up user in DynamoDB (create record if new)
 *   5. Run message through Bedrock Guardrails (K-12 content safety)
 *   6. If blocked → respond with safety message, log to telemetry
 *   7. Invoke user's AgentCore session
 *   8. Log telemetry to Aurora (user, model, tokens, timestamp, latency)
 *   9. Send response back via Google Chat API
 *
 * Environment variables (injected by CDK):
 *   ENVIRONMENT            — dev/staging/prod
 *   USERS_TABLE            — DynamoDB table name
 *   GUARDRAIL_ID           — Bedrock Guardrail ID
 *   GUARDRAIL_VERSION      — Bedrock Guardrail version
 *   AGENTCORE_RUNTIME_ID   — AgentCore Runtime ID (resolved from SSM at runtime if not set;
 *                              the value is not known at CDK deploy time because the Runtime
 *                              is conditionally created only when an image tag is provided)
 *   DATABASE_RESOURCE_ARN  — Aurora cluster ARN
 *   DATABASE_SECRET_ARN    — Aurora credentials secret ARN
 *   DATABASE_NAME          — Aurora database name
 *   GOOGLE_CHAT_WIF_AUDIENCE — Google STS audience for the chat-app WIF provider
 *   GOOGLE_CHAT_SERVICE_ACCOUNT_EMAIL — Chat app service account to impersonate
 *   TOKEN_LIMIT_PER_INTERACTION — Alerting threshold for token usage (default 100000)
 *   ALLOWED_DOMAINS        — Comma-separated list of allowed email domains (default: 'psd401.net')
 */

import {
  BedrockRuntimeClient,
  ApplyGuardrailCommand,
} from '@aws-sdk/client-bedrock-runtime';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import postgres from 'postgres';
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from '@aws-sdk/client-secrets-manager';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { SignatureV4 } from '@smithy/signature-v4';
import { Sha256 } from '@aws-crypto/sha256-js';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { HttpRequest } from '@smithy/protocol-http';
import { ECSClient, RunTaskCommand } from '@aws-sdk/client-ecs';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  ChangeMessageVisibilityCommand,
  type MessageAttributeValue,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { Upload } from '@aws-sdk/lib-storage';
import { Context as LambdaContext, SQSBatchResponse, SQSEvent, SQSRecord } from 'aws-lambda';
import * as crypto from 'node:crypto';
import type { Readable } from 'node:stream';
import * as chatPkg from '@googleapis/chat';
import { createGoogleChatWifAuth, type GoogleChatWifAuth } from './google-chat-wif';
import {
  type AgentStreamEvent,
  isRealChatMessageName,
  LiveProgress,
  readStopRequest,
  type StopRequest,
  type StreamRequest,
} from './live-progress';
import { Agent as UndiciAgent, fetch as undiciFetch } from 'undici';
import { classifyTopic, isPrivateMessage, isoWeek, type Topic } from './topic-classifier';
import {
  extractRichEnvelope,
  recomposeRichText,
  type RichEnvelope,
  withClickTopic,
} from './rich-envelope';
import {
  readChatSessionTitle,
  sessionTitleUpdate,
  startsThread,
  type ChatSessionTitle,
} from './chat-session';
import {
  showWaitingNotice,
  takeWaitingNotice,
  type WaitingNoticeDependencies,
} from './waiting-notice';
import { acknowledgeCardClick, type CardAckRequest } from './card-ack';
import {
  feedbackWidgets,
  readFeedbackVote,
  withFeedbackButtons,
} from './feedback';
import {
  isCleanupCommand,
  readCleanupClick,
  runCleanupStep,
  type CleanupDependencies,
  type CleanupStep,
} from './chat-cleanup';
import {
  isShownByDriveLink,
  readChatFiles,
  sendChatFiles,
  type ChatFile,
  type ChatFileDependencies,
} from './chat-files';
import {
  citeSources,
  safeElements,
  withoutCitationTags,
  type MessageElements,
} from './sources';
import { shortcutPrompt } from './shortcut-command';
import {
  messageActionPrompt,
  openMessageActionChat,
  readMessageAction,
  type MessageAction,
  type MessageActionRequest,
} from './message-action';
import {
  cardClickMessageName,
  cardClickMessageText,
  clickedCardMessageName,
  readCardClickAction,
  readCardFormInputs,
  type CardClickAction,
  type CardFormInput,
} from './card-click';
import { fitChatMessageText, utf8Bytes } from './chat-text-budget';
import {
  buildWorkspacePath,
  extractAttachments,
  type AgentAttachment,
  type ChatAnnotation,
  type ChatAttachment,
} from './attachments';
import {
  buildJobPayload,
  jobChatDeliveryContext,
  JOB_DEADLINE_S,
  JOB_INVOCATION_CONTEXT_TTL_S,
  promotionReason,
  type PromotionReason,
} from './job-promotion';
import type { ScheduledRunWrite } from './scheduled-run-telemetry';
import {
  createAgentRequestProof,
  createInvocationContextToken,
  deriveInvocationRequestProofKey,
  type InvocationMode,
} from './invocation-context';
import { buildAccountRequestBody } from './account-request-payload';
import { canInvokeOwnerAgent } from './delegation-policy';
import {
  conversationSessionIdHash,
  lookupThreadSession,
  resolveThreadConversationSessionId,
} from './thread-session-map';
import {
  readContainerAge,
  replaceSessionIfNeeded,
  runWithStartRetry,
} from './session-age';
import {
  closeWorkspaceToJoins,
  conversationKey,
  isSharedLockToken,
  joinWorkspace,
  keepWorkspaceToSelf,
  leaveWorkspace,
  renewWorkspace,
  runningConversations,
  type SharedWorkspaceOptions,
  type SharingChat,
} from './shared-workspace';
import {
  leaveLine,
  olderTurnIsWaiting,
  type TurnLineOptions,
  waitInLine,
  type WaitingTurn,
} from './turn-line';
import {
  ACCOUNT_SETUP_NOTICE,
  saveAccountStatus,
  type AccountStatus,
} from './account-setup';
import { withWhatsNew } from './whats-new';
import {
  sanitizeDiagnostic,
  sanitizeEmailForLog,
} from './log-sanitization';

// ---------------------------------------------------------------------------
// Structured logging (Lambda-compatible, no console.* per CLAUDE.md exception)
// ---------------------------------------------------------------------------

function generateRequestId(): string {
  return `req_${crypto.randomUUID()}`;
}

function createLogger(context: Record<string, unknown> = {}) {
  const baseContext = {
    service: 'agent-router',
    ...context,
  };

  return {
    info: (message: string, meta: Record<string, unknown> = {}) => {
      process.stdout.write(
        JSON.stringify({ level: 'INFO', message, timestamp: new Date().toISOString(), ...baseContext, ...meta }) +
          '\n'
      );
    },
    error: (message: string, meta: Record<string, unknown> = {}) => {
      process.stderr.write(
        JSON.stringify({ level: 'ERROR', message, timestamp: new Date().toISOString(), ...baseContext, ...meta }) +
          '\n'
      );
    },
    warn: (message: string, meta: Record<string, unknown> = {}) => {
      process.stdout.write(
        JSON.stringify({ level: 'WARN', message, timestamp: new Date().toISOString(), ...baseContext, ...meta }) +
          '\n'
      );
    },
  };
}

// ---------------------------------------------------------------------------
// AWS SDK clients (re-used across invocations for connection pooling)
// ---------------------------------------------------------------------------

const bedrockClient = new BedrockRuntimeClient({});
const dynamoClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const secretsClient = new SecretsManagerClient({});
const ssmClient = new SSMClient({});
const s3Client = new S3Client({});
const ecsClient = new ECSClient({});
const sqsClient = new SQSClient({});

// SigV4 signer — promoted to module scope to avoid re-creating the credential
// provider chain on every invocation. In a Lambda context credentials are stable
// for the container lifetime; defaultProvider() caches after first resolution.
const agentCoreCredentials = defaultProvider();
const agentCoreSigner = new SignatureV4({
  service: 'bedrock-agentcore',
  region: process.env.AWS_REGION || 'us-east-1',
  credentials: agentCoreCredentials,
  sha256: Sha256,
});

// Custom undici dispatcher for AgentCore invocations.
//
// Node's global `fetch()` is backed by undici with DEFAULT headersTimeout
// and bodyTimeout of 300_000 ms (5 min). We observed 5-min `fetch failed`
// errors after deploys: the Lambda timeout is 15 min, but undici was
// bailing at 5 min while the agent microVM was still streaming tokens
// (logs show GLM-5 still producing output >1 min after the Lambda
// already gave up). The Lambda timeout bump in #888 / commit 5a10b361
// was necessary but not sufficient.
//
// Set both knobs to 14 minutes so undici never fires before the Lambda
// timeout, and the Lambda's own 15-min ceiling is the only upper bound.
// `connectTimeout` stays at 10s because establishing the TLS handshake
// should always be fast; if it isn't, that's a real networking problem.
//
// AGENTCORE_TIMEOUT_MS_OVERRIDE (issue #1138 async jobs): the job-runner
// Fargate task reuses this module outside Lambda and must hold the SSE
// stream for up to the 2h job deadline + margin — it sets this env var.
// The Lambda path leaves it unset and keeps the 14-min default.
const AGENTCORE_TIMEOUT_MS =
  parseInt(process.env.AGENTCORE_TIMEOUT_MS_OVERRIDE || '', 10) || 14 * 60 * 1000;
const agentCoreDispatcher = new UndiciAgent({
  headersTimeout: AGENTCORE_TIMEOUT_MS,
  bodyTimeout: AGENTCORE_TIMEOUT_MS,
  connectTimeout: 10_000,
  keepAliveTimeout: 30_000,
  keepAliveMaxTimeout: 60_000,
});

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const ENVIRONMENT = process.env.ENVIRONMENT || 'dev';
const USERS_TABLE = process.env.USERS_TABLE || '';
const GUARDRAIL_ID = process.env.GUARDRAIL_ID || '';
const GUARDRAIL_VERSION = process.env.GUARDRAIL_VERSION || 'DRAFT';
const DATABASE_SECRET_ARN = process.env.DATABASE_SECRET_ARN || '';
const DATABASE_HOST = process.env.DATABASE_HOST || '';
const DATABASE_NAME = process.env.DATABASE_NAME || 'aistudio';
const DATABASE_PORT = parseInt(process.env.DATABASE_PORT || '5432', 10);
const TOKEN_LIMIT = parseInt(
  process.env.TOKEN_LIMIT_PER_INTERACTION || '100000',
  10
);
// Fail closed by default in K-12 environment — only allow through on explicit opt-in
// Domain allowlist for sender identity validation
const ALLOWED_DOMAINS = (process.env.ALLOWED_DOMAINS || 'psd401.net')
  .split(',')
  .map((d) => d.trim().toLowerCase());
// Max message length before hitting Guardrails/AgentCore — prevents timeouts
// and unexpected costs from unusually long inputs (e.g., pasted documents).
const MAX_MESSAGE_LENGTH = parseInt(
  process.env.MAX_MESSAGE_LENGTH || '10000',
  10
);
// Inter-agent communication limits
const MAX_INTERAGENT_MESSAGES_PER_HOUR = parseInt(
  process.env.MAX_INTERAGENT_MESSAGES_PER_HOUR || '5',
  10
);
const INTERAGENT_TABLE = process.env.INTERAGENT_TABLE || '';
// Organizational Nervous System signal store — see topic-classifier.ts
const SIGNALS_TABLE = process.env.SIGNALS_TABLE || '';
// TTL on signals: 90 days is long enough for the weekly pattern scanner's
// rolling 4-week comparison plus headroom for backfills / investigations.
const SIGNAL_TTL_DAYS = 90;

// Agent Workspace account auto-provisioning (#1233). When APP_BASE_URL + the
// internal API key are set, the router deterministically ensures each staff
// member's agnt_ Workspace account is provisioned via the app's
// account-request endpoint (which writes to the OneSync sheet). Unset → no-op.
const APP_BASE_URL = process.env.APP_BASE_URL || '';
const AGENT_INTERNAL_API_KEY_SECRET_ID =
  process.env.AGENT_INTERNAL_API_KEY_SECRET_ID || '';
const AGENT_INVOCATION_SIGNING_SECRET_ID =
  process.env.AGENT_INVOCATION_SIGNING_SECRET_ID || '';
// Once an account isn't active, don't re-check more than hourly per user (the
// OneSync sync cadence is ~10–30 min, so hourly is ample).
const AGENT_ACCOUNT_RECHECK_MS = 60 * 60 * 1000;

// Cold-start diagnostic: log if AGENTCORE_RUNTIME_ID is not set at module load.
// When the env var is absent, every invocation pays an SSM GetParameter call.
// This makes the operational issue visible immediately in CloudWatch.
if (!process.env.AGENTCORE_RUNTIME_ID) {
  process.stdout.write(
    JSON.stringify({
      level: 'WARN',
      message: 'AGENTCORE_RUNTIME_ID not set — will resolve from SSM on each cold start',
      service: 'agent-router',
      timestamp: new Date().toISOString(),
    }) + '\n'
  );
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface GoogleChatEvent {
  type:
    | 'MESSAGE'
    | 'ADDED_TO_SPACE'
    | 'REMOVED_FROM_SPACE'
    | 'CARD_CLICKED'
    | 'MESSAGE_ACTION'
    | 'STOP_REQUESTED';
  eventTime: string;
  space: {
    name: string;
    type: 'DM' | 'ROOM' | 'TYPE_UNSPECIFIED';
    displayName?: string;
    /** `type` calls every conversation between people a ROOM; this does not. */
    spaceType?: string;
    /** True only for one person's own direct message with the app. */
    singleUserBotDm?: boolean;
    /** `THREAD` once the app has sessions: each thread is its own chat. */
    sessionState?: string;
  };
  message?: {
    name: string;
    text: string;
    /**
     * Message text with bot @mentions stripped. Populated by Google Chat
     * for messages sent into a Space where the bot is mentioned. In a DM
     * this matches `text`. Prefer this over `text` in router logic so bot
     * mention chips don't pollute downstream parsing (e.g., cross-user
     * invocation regex).
     */
    argumentText?: string;
    sender: {
      name: string; // users/{userId}
      displayName: string;
      email: string;
      type: 'HUMAN' | 'BOT';
    };
    thread?: {
      name: string;
    };
    /**
     * Populated when the user invokes a registered slash command (e.g., /ask).
     * Contains only the commandId — the command name is mapped locally via
     * SLASH_COMMAND_NAMES for usage help text.
     */
    slashCommand?: {
      commandId: string;
    };
    /**
     * Files the user attached in Chat — uploaded content or a Drive file
     * added via the "+" menu. Forwarded to the agent so it knows a file
     * arrived (issue #1138 F1). Rides through normalizeChatEvent unchanged.
     */
    attachment?: ChatAttachment[];
    /**
     * Inline annotations, including Drive chips / rich links
     * (`type: 'RICH_LINK'`). Their driveFileId is surfaced to the agent.
     */
    annotations?: ChatAnnotation[];
    /** On CARD_CLICKED events, the cards of the message that was clicked. */
    cardsV2?: unknown[];
    createTime: string;
  };
  /**
   * Populated on CARD_CLICKED events. Carries the function name + parameters
   * configured on the button's onClick.action. Our convention: every card
   * button emitted by the chat-card skill sets function="psd-agent" and
   * encodes the intent + any params as the parameters[] list. The Lambda
   * synthesizes a user message from these and routes through the normal
   * agent path so the agent decides the follow-up.
   */
  action?: CardClickAction;
  /** On STOP_REQUESTED events, the live message whose Stop was pressed. */
  stopRequest?: StopRequest;
  /** On MESSAGE_ACTION events, who picked it and on which message. */
  messageAction?: MessageAction;
  /** On CARD_CLICKED events, the values of the card's input widgets. */
  formInputs?: CardFormInput[];
  /**
   * The user who clicked a card, or who added the app. The shape mirrors
   * message.sender so domain validation can reuse the same accessor.
   */
  user?: {
    name: string;
    displayName: string;
    email: string;
    type: 'HUMAN' | 'BOT';
  };
}

/**
 * Normalize a Chat event into the legacy `{type, space, message}` shape that
 * the rest of this Lambda consumes. Accepts either:
 *   - the legacy webhook format (already normalized), or
 *   - the Workspace common-event format published by Pub/Sub-connected
 *     Chat apps: `{commonEventObject, chat: {user, eventTime, messagePayload}}`
 *
 * For the common-event format the event type is inferred from which payload
 * key is present (`messagePayload`, `addedToSpacePayload`, etc.). Event types
 * we don't handle degrade to `TYPE_UNSPECIFIED` and are logged and ignored
 * downstream.
 */
function normalizeAddedToSpaceEvent(
  chat: Record<string, unknown>,
  eventTime: string,
  payload: {
    space: GoogleChatEvent['space'];
    user?: NonNullable<GoogleChatEvent['message']>['sender'];
  }
): GoogleChatEvent {
  const user =
    (chat.user as NonNullable<GoogleChatEvent['message']>['sender'] | undefined) ??
    payload.user;
  return {
    type: 'ADDED_TO_SPACE',
    eventTime,
    space: payload.space,
    message: user
      ? {
          name: '',
          text: '',
          sender: user,
          createTime: eventTime,
        }
      : undefined,
  };
}

/**
 * A registered slash command. A Workspace add-on app gets it in a payload of its
 * own, where a Chat API app gets an ordinary message with `slashCommand` set.
 */
function readAddOnSlashCommand(
  chat: Record<string, unknown>
): Required<Pick<GoogleChatEvent, 'space' | 'message'>> | undefined {
  const payload = chat.appCommandPayload as
    | {
        appCommandMetadata?: { appCommandId?: string | number };
        space?: GoogleChatEvent['space'];
        thread?: { name: string };
        message?: NonNullable<GoogleChatEvent['message']>;
      }
    | undefined;
  const commandId = payload?.appCommandMetadata?.appCommandId;
  // A quick command has no message, and none is registered.
  if (!payload?.space || !payload.message || commandId === undefined) {
    return undefined;
  }
  const { message, space, thread } = payload;
  return {
    space,
    message: {
      ...message,
      sender:
        message.sender ??
        (chat.user as NonNullable<GoogleChatEvent['message']>['sender']),
      ...(message.thread ?? thread ? { thread: message.thread ?? thread } : {}),
      slashCommand: { commandId: String(commandId) },
    },
  };
}

function normalizeCommonChatEvent(
  chat: Record<string, unknown>,
  eventTime: string,
  commonEventObject?: unknown
): GoogleChatEvent {
  const messagePayload = chat.messagePayload as
    | { space?: GoogleChatEvent['space']; message?: GoogleChatEvent['message'] }
    | undefined;
  const addedPayload = chat.addedToSpacePayload as
    | { space?: GoogleChatEvent['space']; user?: NonNullable<GoogleChatEvent['message']>['sender'] }
    | undefined;
  const removedPayload = chat.removedFromSpacePayload as
    | { space?: GoogleChatEvent['space'] }
    | undefined;

  if (messagePayload?.message && messagePayload?.space) {
    return {
      type: 'MESSAGE',
      eventTime,
      space: messagePayload.space,
      message: messagePayload.message,
    };
  }

  const command = readAddOnSlashCommand(chat);
  if (command) return { type: 'MESSAGE', eventTime, ...command };

  if (addedPayload?.space) {
    return normalizeAddedToSpaceEvent(chat, eventTime, {
      space: addedPayload.space,
      user: addedPayload.user,
    });
  }

  if (removedPayload?.space) {
    return {
      type: 'REMOVED_FROM_SPACE',
      eventTime,
      space: removedPayload.space,
    };
  }

  // CARD_CLICKED (button on a card the agent posted). Google's common-event
  // shape names this `buttonClickedPayload`. We mirror legacy fields so the
  // CARD_CLICKED handler can read message/space/user/action through the same
  // accessors as MESSAGE. The button's parameters and any form values sit
  // beside the payload, in `commonEventObject`.
  const buttonPayload = chat.buttonClickedPayload as
    | {
        space?: GoogleChatEvent['space'];
        message?: GoogleChatEvent['message'];
        action?: unknown;
      }
    | undefined;
  if (buttonPayload?.space) {
    const user = chat.user as GoogleChatEvent['user'] | undefined;
    return {
      type: 'CARD_CLICKED',
      eventTime,
      space: buttonPayload.space,
      message: buttonPayload.message,
      action: readCardClickAction(buttonPayload.action, commonEventObject),
      formInputs: readCardFormInputs(commonEventObject),
      user,
    };
  }

  // Unknown common-event variant; mark unspecified and let caller skip it.
  return {
    type: 'TYPE_UNSPECIFIED' as GoogleChatEvent['type'],
    eventTime,
    space: { name: '', type: 'TYPE_UNSPECIFIED' },
  };
}

function normalizeChatEvent(raw: Record<string, unknown>): GoogleChatEvent {
  const stopRequest = readStopRequest(raw);
  if (stopRequest) {
    return {
      type: 'STOP_REQUESTED',
      eventTime: '',
      space: { name: '', type: 'TYPE_UNSPECIFIED' },
      stopRequest,
    };
  }
  const messageAction = readMessageAction(raw);
  if (messageAction) {
    return {
      type: 'MESSAGE_ACTION',
      eventTime: messageAction.eventTime,
      space: { name: '', type: 'TYPE_UNSPECIFIED' },
      messageAction,
    };
  }
  if (typeof raw.type === 'string') {
    const event = raw as unknown as GoogleChatEvent;
    if (event.type !== 'CARD_CLICKED') return event;
    return {
      ...event,
      action: readCardClickAction(raw.action, raw.common),
      formInputs: readCardFormInputs(raw.common),
    };
  }

  const chat = (raw.chat ?? {}) as Record<string, unknown>;
  const eventTime = (chat.eventTime as string | undefined) ?? '';
  return normalizeCommonChatEvent(chat, eventTime, raw.commonEventObject);
}

// Rich-output envelope helper extracted to its own module so the Cron
// Lambda can mirror the same logic and we can unit-test it independently.
// Keep behaviour in lockstep with infra/agent-image/chat_format.py.

interface AgentUser {
  googleIdentity: string;
  email: string;
  displayName: string;
  department: string;
  workspacePrefix: string;
  createdAt: string;
  lastActiveAt: string;
  sessionCount: number;
  // Agent Workspace account provisioning state (#1233). Records without these
  // fields (created before #1233) are treated as 'none'.
  //   none      — not yet checked / no request made
  //   requested — a username row is queued on the OneSync sheet; awaiting sync
  //   active    — the agnt_ account exists (broker probe succeeded)
  //   excluded  — a student (numeric-prefix) username; never provisioned
  agentAccountStatus?: AccountStatus;
  agentAccountCheckedAt?: string;
  // Resource name of this user's 1:1 DM space with the bot ("spaces/..."),
  // captured from live DM events. Scheduled runs post their results here, and
  // the schedules service refuses to create a schedule without it. Absent until
  // the user has DM'd the agent at least once.
  dmSpaceName?: string;
  /** The last "what's new" version this person was shown (whats-new.ts). */
  whatsNewSeen?: string;
}

/**
 * Result of parsing a cross-user invocation — either from @agent:username
 * (deprecated text prefix) or from a /ask slash command.
 */
interface CrossUserInvocation {
  /** The username portion (email local part) of the target agent owner */
  targetUsername: string;
  /** The message text with the invocation syntax stripped */
  strippedMessage: string;
  /** Which invocation method was used — drives deprecation notices */
  source: 'slash-command' | 'text-prefix';
  /** The slash command name that was invoked (e.g., "/ask", "/consult"). Only set for slash-command source. */
  commandName?: string;
}

interface AsideInvocation {
  /** The question with the /btw command token stripped. */
  messageText: string;
  /** Whether Google supplied a registered command id or text fallback matched. */
  source: 'slash-command' | 'text-prefix';
}

// ---------------------------------------------------------------------------
// Slash command configuration
// ---------------------------------------------------------------------------

/**
 * Recognized slash command IDs for cross-user invocation. These must match
 * the command IDs configured in the Google Cloud Console under
 * Chat API -> Configuration -> Slash commands.
 *
 * Command registration (manual in Cloud Console):
 *   /ask     -> commandId "1"  -> "Ask another PSD staff member's agent a question"
 *   /consult -> commandId "2"  -> "Consult another PSD staff member's agent"
 *
 * Both commands behave identically — /consult is a synonym for /ask.
 */
const CROSS_USER_SLASH_COMMAND_IDS = new Set(['1', '2']);

/**
 * Persistent owner-DM sidecar session command (issue #1405).
 *
 * Manual deploy-time registration in Google Cloud Console:
 *   /btw -> commandId "3" -> "Use a separate side-conversation transcript"
 */
const BTW_SLASH_COMMAND_ID = '3';

const RECOGNIZED_SLASH_COMMAND_IDS = new Set([
  ...CROSS_USER_SLASH_COMMAND_IDS,
  BTW_SLASH_COMMAND_ID,
]);

/** Maps commandId to the human-readable command name for usage help text. */
const SLASH_COMMAND_NAMES: Record<string, string> = {
  '1': '/ask',
  '2': '/consult',
  [BTW_SLASH_COMMAND_ID]: '/btw',
};

const ASIDE_RESPONSE_PREFIX = '[aside] ';
const WORKSPACE_RETRY_FIRST_DELAY_MAX_SECONDS = 5;
const WORKSPACE_RETRY_SOON_DELAY_MAX_SECONDS = 10;
const WORKSPACE_RETRY_SOON_ATTEMPTS = 30;
const WORKSPACE_RETRY_MAX_DELAY_SECONDS = 60;
const CHAT_DELIVERY_RETRY_VISIBILITY_SECONDS = 60;
const WORKSPACE_DEFER_ATTRIBUTE = 'PsdWorkspaceDeferV1';
/** Enough for the retries above to reach the three-hour limit below. */
const WORKSPACE_DEFER_MAX_ATTEMPTS = 210;
const WORKSPACE_DEFER_MAX_AGE_SECONDS = 3 * 60 * 60;
const MESSAGE_DEDUP_TTL_SECONDS = 60 * 60;
/**
 * The one-per-job acknowledgement claim (#1892) has to outlive the longest
 * deferral window, or a job still running after the claim expired would
 * acknowledge the same thread a second time.
 */
const BACKGROUND_JOB_ACK_TTL_SECONDS = WORKSPACE_DEFER_MAX_AGE_SECONDS;
/**
 * Deliberately short and non-committal: the deferred turn may still fail, so
 * this promises only that the message is queued behind the running job. It
 * does not say "your" task: a scheduled run (Morning Brief and the like)
 * holds the same job lock, and the user never asked for that.
 */
const BACKGROUND_JOB_DEFERRAL_NOTICE =
  "I'm finishing another task first. I'll get to this message as soon " +
  "as it's done.";
// The queue's own redrive limit, supplied by the stack that sets it. Used to
// decide whether THIS attempt is the one that dead-letters the record.
//
// This was a hardcoded 3 duplicating `maxReceiveCount: 3` in
// agent-platform-stack.ts with nothing linking them: raising the stack's value
// would have made the Lambda emit a false "dead-lettered" row on every attempt
// from the third onward, and lowering it would have stopped the row being
// written at all. Every other queue setting already arrives by env var.
const ROUTER_QUEUE_MAX_RECEIVE_COUNT = parseInt(
  process.env.ROUTER_QUEUE_MAX_RECEIVE_COUNT || '3',
  10
);
const CHAT_DELIVERY_ENVELOPE_KIND = 'agent-chat-delivery-v1';
const SCHEDULED_RUN_SETTLEMENT_KIND = 'agent-scheduled-run-settlement-v1';
/**
 * The durable outbox must never reject a reply the primary Chat call accepted,
 * so both bounds sit above the 32,000-byte message budget with headroom for
 * JSON escaping and the re-wrapped rich envelope. SQS itself allows 256 KiB.
 *
 * Raise these two together with GOOGLE_CHAT_MESSAGE_BYTE_LIMIT — a mismatch is
 * invisible until a long reply's first delivery attempt fails and its retry is
 * silently dropped on the floor.
 */
const MAX_CHAT_DELIVERY_ENVELOPE_BYTES = 240 * 1024;
/**
 * Canonical text is bounded by construction: prose fits the 32,000-byte budget
 * and the re-wrapped envelope is reserved out of that same budget, so the worst
 * case is roughly 64,000 bytes. This is double that, in UTF-16 units.
 */
const MAX_CHAT_DELIVERY_TEXT_CHARS = 128 * 1024;

class WorkspaceTurnDeferredError extends Error {
  readonly messageName: string | undefined;
  readonly reason: 'workspace-contended' | 'background-job-active';

  constructor(
    messageName: string | undefined,
    reason: WorkspaceTurnDeferredError['reason']
  ) {
    super(
      reason === 'background-job-active'
        ? 'Owner workspace is held by a background job'
        : 'Owner workspace is held by another turn'
    );
    this.name = 'WorkspaceTurnDeferredError';
    this.messageName = messageName;
    this.reason = reason;
  }
}

class ChatDeliveryRetryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChatDeliveryRetryError';
  }
}

function isSlashCommandAvailable(
  commandId: string | undefined,
  spaceType: GoogleChatEvent['space']['type']
): boolean {
  if (!commandId || !RECOGNIZED_SLASH_COMMAND_IDS.has(commandId)) return false;
  return commandId !== BTW_SLASH_COMMAND_ID || spaceType === 'DM';
}

function logUnavailableSlashCommand(
  commandId: string,
  spaceType: GoogleChatEvent['space']['type'],
  log: ReturnType<typeof createLogger>
): void {
  const recognized = RECOGNIZED_SLASH_COMMAND_IDS.has(commandId);
  log.warn(
    recognized
      ? 'Ignoring slash command outside its allowed scope'
      : 'Ignoring unrecognized slash command',
    { commandId, spaceType }
  );
}

// ---------------------------------------------------------------------------
// Cached secrets
// ---------------------------------------------------------------------------

const CREDENTIALS_TTL_MS = 10 * 60 * 1000; // 10 minutes

// Cached Google Chat API client — keyless WIF auth (#1989). The auth client
// caches its access token and refreshes it on expiry, so one instance serves
// every warm invocation.
let cachedChatClient: ReturnType<typeof chatPkg.chat> | null = null;
let cachedChatAuth: GoogleChatWifAuth | null = null;

// Cache SSM lookups at module scope to avoid redundant API calls on every invocation.
// Fallback path only. The stack now sets AGENTCORE_RUNTIME_ID directly; this
// SSM lookup remains for out-of-band overrides and for any deploy where the
// runtime is not created in the same stack.
let cachedRuntimeId: string | null = null;
let runtimeIdCachedAt: number | null = null;
const RUNTIME_ID_TTL_MS = 10 * 60 * 1000; // 10 minutes

// Lazy-initialized postgres.js connection — reused across warm invocations.
// Uses direct PostgreSQL (same as the rest of the app) instead of RDS Data API
// for consistency and ~100-300ms lower latency per query.
let pgClient: postgres.Sql | null = null;

// Sentinel token for the intentional local-development pass-through scenario
// where no lock table is configured. A configured table must fail closed:
// running without the owner workspace mutex can corrupt durable history.
const LOCK_PASS_THROUGH = '__lock-pass-through__';
// Covers the complete interactive lifecycle, not merely Lambda's caller
// lifetime: AgentCore can still be stopping OpenClaw and flushing SQLite after
// a transport disconnect. Five-minute renewals normally keep this farther
// ahead; 30 minutes is the fail-safe when one renewal is missed.
const SESSION_LOCK_TTL_SECONDS = 30 * 60;
const SESSION_LOCK_RENEW_INTERVAL_MS = 5 * 60 * 1000;

interface SessionLockAcquireDependencies {
  tableName: string | undefined;
  send: (command: PutCommand) => Promise<unknown>;
}

/**
 * Try to acquire the per-session lock. Returns the unique lock token on
 * success, `null` if another holder already has it or a configured DynamoDB
 * table cannot prove ownership, or `LOCK_PASS_THROUGH` when locking is
 * intentionally disabled for local development.
 *
 * Each acquisition writes a random `lockToken` into the DynamoDB row. The
 * token is required by `releaseSessionLock` so that a stale holder (whose
 * lock expired and was re-acquired by a different invocation) cannot
 * accidentally delete a newer holder's lock. A caller-supplied stable token
 * may re-enter and extend its own row; promoted-job delivery retries use this
 * together with ECS clientToken idempotency.
 *
 * The 30-minute lease covers cold restore, the 14-minute harness budget, and
 * the wrapper's bounded final workspace flush. Interactive turns and async
 * jobs renew it while they run. The conditional-delete token prevents a stale
 * holder from releasing a newer holder's lock after expiry + re-acquisition.
 */
async function tryAcquireSessionLock(
  sessionId: string,
  log: ReturnType<typeof createLogger>,
  kind: 'turn' | 'job' = 'turn',
  override?: SessionLockAcquireDependencies,
  requestedLockToken?: string
): Promise<string | null> {
  const tableName = override?.tableName ?? process.env.SESSION_LOCKS_TABLE;
  if (!tableName) return LOCK_PASS_THROUGH; // Lock disabled (e.g. local) — pass through.

  const lockToken = requestedLockToken ?? crypto.randomUUID();
  const expiresAt =
    Math.floor(Date.now() / 1000) + SESSION_LOCK_TTL_SECONDS;
  try {
    const command = new PutCommand({
      TableName: tableName,
      // `kind: 'job'` marks a lock held by the async job-runner (#1138).
      // A turn that arrives while it is held is requeued for a later retry
      // rather than run, and the thread gets one "finishing another task
      // first" reply per job (#1892) — see
      // `acknowledgeBackgroundJobDeferral`. The runner renews expiresAt every
      // ~5 min, leaving enough lease margin for a full missed renewal.
      Item: {
        sessionId,
        expiresAt,
        lockToken,
        kind,
        claimedAt: new Date().toISOString(),
      },
      ConditionExpression:
        'attribute_not_exists(sessionId) OR expiresAt < :now ' +
        'OR lockToken = :tok',
      ExpressionAttributeValues: {
        ':now': Math.floor(Date.now() / 1000),
        ':tok': lockToken,
      },
    });
    await (override?.send(command) ?? dynamoClient.send(command));
    return lockToken;
  } catch (error) {
    const errName = (error as { name?: string } | null)?.name;
    if (errName === 'ConditionalCheckFailedException') return null;
    log.error('Session lock acquire failed; refusing unlocked workspace turn', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** For the chats that share a workspace (see shared-workspace.ts). */
function sharedWorkspaceOptions(
  log: ReturnType<typeof createLogger>
): SharedWorkspaceOptions {
  return {
    tableName: process.env.SESSION_LOCKS_TABLE,
    client: dynamoClient,
    log,
    leaseSeconds: SESSION_LOCK_TTL_SECONDS,
  };
}

/**
 * Release the per-session lock. Uses a conditional delete on `lockToken` so
 * only the current owner can release — prevents a stale holder from deleting
 * a newer holder's lock after TTL expiry + re-acquisition.
 *
 * Pass-through tokens (`LOCK_PASS_THROUGH`) are no-ops — no DDB row was
 * written, so there is nothing to delete.
 */
async function releaseSessionLock(
  sessionId: string,
  lockToken: string,
  log: ReturnType<typeof createLogger>
): Promise<void> {
  const tableName = process.env.SESSION_LOCKS_TABLE;
  if (!tableName || lockToken === LOCK_PASS_THROUGH) return;
  if (isSharedLockToken(lockToken)) {
    await leaveWorkspace(sessionId, lockToken, sharedWorkspaceOptions(log));
    return;
  }
  try {
    await dynamoClient.send(
      new DeleteCommand({
        TableName: tableName,
        Key: { sessionId },
        ConditionExpression: 'lockToken = :tok',
        ExpressionAttributeValues: { ':tok': lockToken },
      })
    );
  } catch (error) {
    const errName = (error as { name?: string } | null)?.name;
    if (errName === 'ConditionalCheckFailedException') {
      // Another invocation re-acquired the lock (ours expired). This is
      // expected in long-running scenarios — the TTL backstop handles cleanup.
      log.info('Session lock already re-acquired by another holder; skipping release');
      return;
    }
    log.warn('Session lock release failed; relying on TTL backstop', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Renew a held session lock by extending expiresAt another 30 minutes,
 * conditioned on still owning it (lockToken match). Interactive turns and the
 * async job-runner call this every ~5 min. Returns false when the lock was lost
 * (expired + re-acquired by someone else), and in confirmation mode when a
 * transient error prevents proving the startup extension. The runner refuses
 * to start external work without that proof; later losses remain advisory
 * because work may already have side effects and OpenClaw serializes the
 * session itself.
 */
async function renewSessionLock(
  sessionId: string,
  lockToken: string,
  log: ReturnType<typeof createLogger>,
  requireConfirmation = false,
): Promise<boolean> {
  const tableName = process.env.SESSION_LOCKS_TABLE;
  if (!tableName || lockToken === LOCK_PASS_THROUGH) return true;
  if (isSharedLockToken(lockToken)) {
    return renewWorkspace(sessionId, lockToken, sharedWorkspaceOptions(log));
  }
  try {
    await dynamoClient.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { sessionId },
        UpdateExpression: 'SET expiresAt = :exp',
        ConditionExpression: 'lockToken = :tok',
        ExpressionAttributeValues: {
          ':exp':
            Math.floor(Date.now() / 1000) + SESSION_LOCK_TTL_SECONDS,
          ':tok': lockToken,
        },
      })
    );
    return true;
  } catch (error) {
    const errName = (error as { name?: string } | null)?.name;
    if (errName === 'ConditionalCheckFailedException') {
      log.warn('Session lock renewal lost ownership — continuing without lock');
      return false;
    }
    log.warn('Session lock renewal failed; will retry on next interval', {
      error: error instanceof Error ? error.message : String(error),
    });
    // Once external work is underway, a transient error is advisory and the
    // interval keeps trying. At startup there is no work to preserve, so
    // require an actually confirmed extension before invoking AgentCore.
    return !requireConfirmation;
  }
}

/**
 * The identity of the ACTIVE `kind='job'` lock holding this session, or
 * `null` when no background job is running (#1138). The identity is the
 * lock's token, which is stable for the life of one job and changes with
 * the next one — so it also keys the one-per-job deferral acknowledgement
 * (#1892). Fail-open on errors: a DDB blip must not block normal message
 * processing.
 */
async function activeJobLockIdentity(
  sessionId: string,
  log: ReturnType<typeof createLogger>
): Promise<string | null> {
  const tableName = process.env.SESSION_LOCKS_TABLE;
  if (!tableName) return null;
  try {
    const result = await dynamoClient.send(
      // Strongly consistent: an eventually consistent read can miss a lock
      // written moments ago (the turn then defers as workspace-contended with
      // no notice) or return one just deleted (a misleading notice and a
      // needless deferral).
      new GetCommand({
        TableName: tableName,
        Key: { sessionId },
        ConsistentRead: true,
      })
    );
    const item = result.Item as
      | { kind?: string; expiresAt?: number; lockToken?: string }
      | undefined;
    if (
      !item ||
      item.kind !== 'job' ||
      typeof item.expiresAt !== 'number' ||
      item.expiresAt <= Math.floor(Date.now() / 1000)
    ) {
      return null;
    }
    // A lock written before tokens existed still identifies a live job; fall
    // back to the session id so the caller never mistakes it for "no job".
    // Every current writer sets lockToken, so this only covers rows written
    // before the deploy (30-min lease); for those, back-to-back jobs share
    // one acknowledgement key and the second job may go unacknowledged.
    return item.lockToken ?? sessionId;
  } catch (error) {
    log.warn('Job-lock check failed; treating as no job', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Returns true if this message name has already been processed (or is being
 * processed concurrently) by claiming its row via a conditional PutItem. The
 * row carries a TTL (1 hour by default) so the table self-prunes.
 *
 * Conservative on errors: if the dedup table is unreachable we return `false`
 * so the message still flows. Better to risk a rare double-send than to drop
 * messages on a transient DDB blip.
 */
async function isDuplicateMessage(
  messageName: string,
  log: ReturnType<typeof createLogger>,
  override?: {
    tableName: string | undefined;
    send: (command: PutCommand) => Promise<unknown>;
  },
  ttlSeconds: number = MESSAGE_DEDUP_TTL_SECONDS
): Promise<boolean> {
  const tableName =
    override?.tableName ?? process.env.MESSAGE_DEDUP_TABLE;
  if (!tableName) {
    return false; // Dedup not configured (e.g., local tests) — pass through
  }

  const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
  const now = Math.floor(Date.now() / 1000);
  try {
    const command = new PutCommand({
        TableName: tableName,
        Item: {
          messageName,
          expiresAt,
          claimedAt: new Date().toISOString(),
        },
        ConditionExpression:
          'attribute_not_exists(messageName) OR expiresAt < :now',
        ExpressionAttributeValues: { ':now': now },
      });
    await (override?.send(command) ?? dynamoClient.send(command));
    return false; // Successfully claimed → first time we've seen this msg
  } catch (error) {
    const errName = (error as { name?: string } | null)?.name;
    if (errName === 'ConditionalCheckFailedException') {
      return true; // Someone else already claimed it
    }
    log.warn('Dedup check failed; proceeding without dedup', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

async function releaseMessageClaimForRetry(
  messageName: string | undefined,
  log: ReturnType<typeof createLogger>
): Promise<boolean> {
  const tableName = process.env.MESSAGE_DEDUP_TABLE;
  if (!tableName || !messageName) return true;
  try {
    await dynamoClient.send(
      new DeleteCommand({
        TableName: tableName,
        Key: { messageName },
      })
    );
    return true;
  } catch (error) {
    log.error('Failed to release message claim for deferred workspace turn', {
      messageName,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

async function deferWorkspaceTurn(
  record: SQSRecord,
  error: WorkspaceTurnDeferredError,
  log: ReturnType<typeof createLogger>,
  dependencies: {
    releaseClaim: typeof releaseMessageClaimForRetry;
    enqueue: (
      input: ConstructorParameters<typeof SendMessageCommand>[0]
    ) => Promise<unknown>;
    nowSeconds: () => number;
  } = {
    releaseClaim: releaseMessageClaimForRetry,
    enqueue: input => sqsClient.send(new SendMessageCommand(input)),
    nowSeconds: () => Math.floor(Date.now() / 1000),
  }
): Promise<boolean> {
  const queueUrl = process.env.ROUTER_QUEUE_URL;
  if (!queueUrl) {
    log.error(
      'ROUTER_QUEUE_URL is missing; deferred turn will use default visibility'
    );
    return false;
  }
  const nowSeconds = dependencies.nowSeconds();
  const deferState = nextWorkspaceDeferState(record, nowSeconds);
  if (!deferState) {
    log.error('Workspace deferral budget exhausted; record will follow DLQ redrive', {
      messageName: error.messageName,
      reason: error.reason,
      maxAttempts: WORKSPACE_DEFER_MAX_ATTEMPTS,
      maxAgeSeconds: WORKSPACE_DEFER_MAX_AGE_SECONDS,
      receiveCount: record.attributes?.ApproximateReceiveCount ?? '1',
    });
    return false;
  }
  const retryAfterSeconds = workspaceRetryDelaySeconds(
    deferState,
    error.messageName ??
      crypto.createHash('sha256').update(record.body).digest('hex')
  );
  const claimReleased = await dependencies.releaseClaim(
    error.messageName,
    log
  );
  if (!claimReleased) {
    // Leave the source queue's normal 90-minute visibility in place. The
    // one-hour dedup claim will expire before that retry, so the turn remains
    // recoverable even while DynamoDB is unhealthy.
    return false;
  }

  await dependencies.enqueue({
    QueueUrl: queueUrl,
    MessageBody: record.body,
    DelaySeconds: retryAfterSeconds,
    MessageAttributes: workspaceRetryMessageAttributes(
      record,
      deferState
    ),
  });
  log.info('Requeued Chat turn for durable workspace retry', {
    messageName: error.messageName,
    reason: error.reason,
    retryAfterSeconds,
    deferAttempt: deferState.attempt,
    firstDeferredAt: deferState.firstDeferredAt,
    receiveCount: record.attributes?.ApproximateReceiveCount ?? '1',
  });
  return true;
}

type WorkspaceDeferState = {
  firstDeferredAt: number;
  attempt: number;
};

/**
 * Assign each logical Chat message a stable delay: 1-5s, then 6-10s for about
 * the first four minutes, then 60s. The short delays matter because nothing
 * wakes a waiting turn when the one before it ends. Persisted attempt state
 * makes the schedule survive SQS copies; hashing the logical message identity
 * spreads contending turns without introducing nondeterministic retry behavior.
 */
function workspaceRetryDelaySeconds(
  state: WorkspaceDeferState,
  messageIdentity: string
): number {
  if (state.attempt > WORKSPACE_RETRY_SOON_ATTEMPTS) {
    return WORKSPACE_RETRY_MAX_DELAY_SECONDS;
  }
  const isFirst = state.attempt === 1;
  const lowerBound = isFirst ? 1 : WORKSPACE_RETRY_FIRST_DELAY_MAX_SECONDS + 1;
  const upperBound = isFirst
    ? WORKSPACE_RETRY_FIRST_DELAY_MAX_SECONDS
    : WORKSPACE_RETRY_SOON_DELAY_MAX_SECONDS;
  const bandSize = upperBound - lowerBound + 1;
  const sample = crypto
    .createHash('sha256')
    .update(`${messageIdentity}\0${state.firstDeferredAt}\0${state.attempt}`)
    .digest()
    .readUInt32BE(0);
  return lowerBound + (sample % bandSize);
}

function nextWorkspaceDeferState(
  record: SQSRecord,
  nowSeconds: number
): WorkspaceDeferState | null {
  const attribute = record.messageAttributes?.[WORKSPACE_DEFER_ATTRIBUTE];
  if (!attribute) {
    if (Object.keys(record.messageAttributes ?? {}).length >= 10) {
      return null;
    }
    return { firstDeferredAt: nowSeconds, attempt: 1 };
  }
  const state = parseWorkspaceDeferState(attribute);
  if (
    !state ||
    !workspaceDeferStateIsEligible(state, nowSeconds)
  ) {
    return null;
  }
  return {
    firstDeferredAt: state.firstDeferredAt,
    attempt: state.attempt + 1,
  };
}

function parseWorkspaceDeferState(
  attribute: SQSRecord['messageAttributes'][string]
): WorkspaceDeferState | null {
  if (
    attribute.dataType !== 'String' ||
    typeof attribute.stringValue !== 'string'
  ) {
    return null;
  }
  let value: unknown;
  try {
    value = JSON.parse(attribute.stringValue);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const state = value as Record<string, unknown>;
  if (
    Object.keys(state).length !== 2 ||
    typeof state.firstDeferredAt !== 'number' ||
    !Number.isSafeInteger(state.firstDeferredAt) ||
    state.firstDeferredAt < 0 ||
    typeof state.attempt !== 'number' ||
    !Number.isSafeInteger(state.attempt) ||
    state.attempt < 1
  ) {
    return null;
  }
  return state as WorkspaceDeferState;
}

function workspaceDeferStateIsEligible(
  state: WorkspaceDeferState,
  nowSeconds: number
): boolean {
  return (
    state.firstDeferredAt <=
      nowSeconds + WORKSPACE_RETRY_MAX_DELAY_SECONDS &&
    state.attempt < WORKSPACE_DEFER_MAX_ATTEMPTS &&
    nowSeconds - state.firstDeferredAt < WORKSPACE_DEFER_MAX_AGE_SECONDS
  );
}

function workspaceRetryMessageAttributes(
  record: SQSRecord,
  state: WorkspaceDeferState
): Record<string, MessageAttributeValue> {
  const attributes = Object.fromEntries(
    Object.entries(record.messageAttributes ?? {}).map(([name, value]) => [
      name,
      {
        DataType: value.dataType,
        ...(value.stringValue !== undefined
          ? { StringValue: value.stringValue }
          : {}),
        ...(value.binaryValue !== undefined
          ? { BinaryValue: Buffer.from(value.binaryValue, 'base64') }
          : {}),
        ...(value.stringListValues !== undefined
          ? { StringListValues: value.stringListValues }
          : {}),
        ...(value.binaryListValues !== undefined
          ? {
              BinaryListValues: value.binaryListValues.map(item =>
                Buffer.from(item, 'base64')
              ),
            }
          : {}),
      },
    ])
  );
  attributes[WORKSPACE_DEFER_ATTRIBUTE] = {
    DataType: 'String',
    StringValue: JSON.stringify(state),
  };
  return attributes;
}

async function deferChatDeliveryRetry(
  record: SQSRecord,
  log: ReturnType<typeof createLogger>
): Promise<void> {
  const queueUrl = process.env.ROUTER_QUEUE_URL;
  if (!queueUrl) {
    log.error(
      'ROUTER_QUEUE_URL is missing; Chat delivery retry will use default visibility'
    );
    return;
  }
  await sqsClient.send(
    new ChangeMessageVisibilityCommand({
      QueueUrl: queueUrl,
      ReceiptHandle: record.receiptHandle,
      VisibilityTimeout: CHAT_DELIVERY_RETRY_VISIBILITY_SECONDS,
    })
  );
  log.warn('Deferred completed Chat response delivery for retry', {
    retryAfterSeconds: CHAT_DELIVERY_RETRY_VISIBILITY_SECONDS,
    receiveCount: record.attributes?.ApproximateReceiveCount ?? '1',
  });
}

async function getDbClient(): Promise<postgres.Sql> {
  if (pgClient) return pgClient;

  if (!DATABASE_HOST || !DATABASE_SECRET_ARN) {
    throw new Error('DATABASE_HOST and DATABASE_SECRET_ARN must be configured for telemetry');
  }

  // Read DB credentials from Secrets Manager (same secret used by the ECS app)
  const result = await secretsClient.send(
    new GetSecretValueCommand({ SecretId: DATABASE_SECRET_ARN })
  );
  const secret = JSON.parse(result.SecretString || '{}') as {
    username: string;
    password: string;
  };

  pgClient = postgres({
    host: DATABASE_HOST,
    port: DATABASE_PORT,
    database: DATABASE_NAME,
    username: secret.username,
    password: secret.password,
    ssl: 'require',
    // Lambda-appropriate pool settings — small pool, short idle timeout
    max: 2,
    idle_timeout: 60,
    connect_timeout: 10,
  });

  return pgClient;
}

// Internal API key for calling the Next.js app's /api/agent/* endpoints
// (#1233 account-request). Prefers the direct env var (local/dev), else the
// Secrets Manager value; TTL-cached. Returns null if
// unconfigured so callers can no-op fail-closed.
let cachedInternalApiKey: string | null = null;
let internalApiKeyCachedAt: number | null = null;
async function getInternalApiKey(): Promise<string | null> {
  if (process.env.AGENT_INTERNAL_API_KEY) return process.env.AGENT_INTERNAL_API_KEY;
  if (
    cachedInternalApiKey &&
    internalApiKeyCachedAt &&
    Date.now() - internalApiKeyCachedAt < CREDENTIALS_TTL_MS
  ) {
    return cachedInternalApiKey;
  }
  if (!AGENT_INTERNAL_API_KEY_SECRET_ID) return null;
  const result = await secretsClient.send(
    new GetSecretValueCommand({ SecretId: AGENT_INTERNAL_API_KEY_SECRET_ID })
  );
  cachedInternalApiKey = result.SecretString || '';
  internalApiKeyCachedAt = Date.now();
  return cachedInternalApiKey;
}

// The model-facing runtime never receives this secret. It receives only a
// short-lived signed context that binds actor, owner, mode, session, and
// workspace. The Next.js agent routes verify the token before honoring an
// owner-scoped operation.
let cachedInvocationSigningSecret: string | null = null;
let invocationSigningSecretCachedAt: number | null = null;
async function getInvocationSigningSecret(): Promise<string> {
  if (
    cachedInvocationSigningSecret &&
    invocationSigningSecretCachedAt &&
    Date.now() - invocationSigningSecretCachedAt < CREDENTIALS_TTL_MS
  ) {
    return cachedInvocationSigningSecret;
  }
  if (!AGENT_INVOCATION_SIGNING_SECRET_ID) {
    throw new Error('AGENT_INVOCATION_SIGNING_SECRET_ID not configured');
  }
  const result = await secretsClient.send(
    new GetSecretValueCommand({ SecretId: AGENT_INVOCATION_SIGNING_SECRET_ID })
  );
  const secret = result.SecretString || '';
  if (Buffer.byteLength(secret, 'utf8') < 32) {
    throw new Error('Agent invocation signing secret is missing or too short');
  }
  cachedInvocationSigningSecret = secret;
  invocationSigningSecretCachedAt = Date.now();
  return secret;
}

async function issueInvocationContext(input: {
  actorEmail: string;
  ownerEmail: string;
  mode: InvocationMode;
  sessionId: string;
  workspacePrefix: string;
}, options: { ttlSeconds?: number } = {}): Promise<{
  token: string;
  requestProofKey: string;
}> {
  const secret = await getInvocationSigningSecret();
  const token = createInvocationContextToken(secret, input, {
    ...(options.ttlSeconds === undefined
      ? {}
      : { ttlSeconds: options.ttlSeconds }),
  });
  return {
    token,
    requestProofKey: deriveInvocationRequestProofKey(secret, token),
  };
}

/**
 * Deterministically ensure the caller's agnt_ Workspace account is provisioned
 * (#1233). Fire-and-forget (`void`): must NOT add latency to the user reply, so
 * it runs off the hot path with a short network timeout and swallows all
 * errors — a failure just retries on a later message.
 *
 * Dedupe/throttle: a conditional UpdateCommand on agentAccountCheckedAt is the
 * gate — only one caller per hour (and only one of N concurrent Lambdas for the
 * same user) proceeds to call the app. Students (numeric-prefix usernames) are
 * marked 'excluded' once and never re-checked.
 */
async function maybeProvisionAgentAccount(
  user: AgentUser,
  senderEmail: string,
  log: ReturnType<typeof createLogger>,
  onFirstRequest: () => Promise<void>
): Promise<void> {
  if (!shouldCheckAgentAccount(user)) return;
  const localPart = (senderEmail.split('@')[0] || '').toLowerCase();
  if (/^\d/.test(localPart)) {
    await markAgentAccountExcluded(user, log);
    return;
  }

  if (!(await claimAgentAccountCheck(user, log))) return;
  const status = await requestAgentAccountStatus(user, senderEmail, log);
  if (!status) return;
  await saveAccountStatus(
    user.agentAccountStatus,
    status,
    value => persistAgentAccountStatus(user, value, log),
    onFirstRequest
  );
}

/** Tell a new person about the wait, in their own direct message only. */
async function sendAccountSetupNotice(
  human: HumanMessage,
  log: ReturnType<typeof createLogger>,
  send: typeof sendGoogleChatResponse = sendGoogleChatResponse
): Promise<void> {
  if (human.isSharedSpace) return;
  try {
    await send(
      human.spaceName,
      human.threadName,
      ACCOUNT_SETUP_NOTICE,
      log,
      humanChatDeliveryContext(human)
    );
  } catch (error) {
    log.warn('Account setup notice could not be sent', {
      error: sanitizeDiagnostic(errorMessage(error)),
    });
  }
}

function shouldCheckAgentAccount(user: AgentUser): boolean {
  const keyConfigured =
    Boolean(AGENT_INTERNAL_API_KEY_SECRET_ID) ||
    Boolean(process.env.AGENT_INTERNAL_API_KEY);
  const terminalStatus =
    user.agentAccountStatus === 'active' ||
    user.agentAccountStatus === 'excluded';
  return Boolean(USERS_TABLE && APP_BASE_URL && keyConfigured && !terminalStatus);
}

async function markAgentAccountExcluded(
  user: AgentUser,
  log: ReturnType<typeof createLogger>
): Promise<void> {
  try {
    await dynamoClient.send(
      new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { googleIdentity: user.googleIdentity },
        UpdateExpression: 'SET agentAccountStatus = :excluded, agentAccountCheckedAt = :now',
        ConditionExpression:
          'attribute_exists(googleIdentity) AND (attribute_not_exists(agentAccountStatus) OR agentAccountStatus <> :excluded)',
        ExpressionAttributeValues: { ':excluded': 'excluded', ':now': new Date().toISOString() },
      })
    );
  } catch (error) {
    if ((error as { name?: string }).name !== 'ConditionalCheckFailedException') {
      log.error('Failed to mark student username provisioning-excluded', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

async function claimAgentAccountCheck(
  user: AgentUser,
  log: ReturnType<typeof createLogger>
): Promise<boolean> {
  const cutoff = new Date(Date.now() - AGENT_ACCOUNT_RECHECK_MS).toISOString();
  try {
    await dynamoClient.send(
      new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { googleIdentity: user.googleIdentity },
        UpdateExpression: 'SET agentAccountCheckedAt = :now',
        ConditionExpression:
          'attribute_exists(googleIdentity) AND (attribute_not_exists(agentAccountCheckedAt) OR agentAccountCheckedAt < :cutoff)',
        ExpressionAttributeValues: { ':now': new Date().toISOString(), ':cutoff': cutoff },
      })
    );
    return true;
  } catch (error) {
    if ((error as { name?: string }).name === 'ConditionalCheckFailedException') return false;
    log.error('Failed to claim agent-account provisioning check', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

async function requestAgentAccountStatus(
  user: AgentUser,
  senderEmail: string,
  log: ReturnType<typeof createLogger>
): Promise<'active' | 'requested' | null> {
  try {
    const apiKey = await getInternalApiKey();
    if (!apiKey) return null;
    const invocationAuthority = await issueInvocationContext({
      actorEmail: senderEmail,
      ownerEmail: senderEmail,
      mode: 'owner',
      sessionId: `account-provision:${user.googleIdentity}`,
      workspacePrefix: user.workspacePrefix,
    });
    const requestBody = buildAccountRequestBody();
    const resp = await fetch(`${APP_BASE_URL.replace(/\/+$/, '')}/api/agent/account-request`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'X-Agent-Invocation-Context': invocationAuthority.token,
        ...createAgentRequestProof(invocationAuthority.requestProofKey, {
          method: 'POST',
          route: '/api/agent/account-request',
          body: requestBody,
        }),
      },
      body: requestBody,
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) {
      log.warn('account-request returned non-OK', { httpStatus: resp.status });
      return null;
    }
    const respBody = (await resp.json().catch(() => ({}))) as { status?: string };
    return respBody.status === 'active' || respBody.status === 'requested'
      ? respBody.status
      : null;
  } catch (error) {
    log.warn('account-request call failed (will retry on a later message)', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function persistAgentAccountStatus(
  user: AgentUser,
  status: 'active' | 'requested',
  log: ReturnType<typeof createLogger>
): Promise<boolean> {
  try {
    await dynamoClient.send(
      new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { googleIdentity: user.googleIdentity },
        UpdateExpression: 'SET agentAccountStatus = :s',
        ConditionExpression: 'attribute_exists(googleIdentity)',
        ExpressionAttributeValues: { ':s': status },
      })
    );
    return true;
  } catch (error) {
    log.error('Failed to persist agent-account status', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

// ---------------------------------------------------------------------------
// User management
// ---------------------------------------------------------------------------

/**
 * The DM space to record on a user's record for this event, or undefined.
 *
 * Only a 1:1 DM identifies an owner's personal delivery space. Scheduled runs
 * post their results to whatever is stored here, so recording a ROOM would
 * publish that owner's scheduled output into a space other people can read.
 * Fail closed on anything that is not explicitly a DM.
 */
function dmSpaceForUserRecord(
  space: GoogleChatEvent['space'],
  spaceName: string
): string | undefined {
  if (space?.type !== 'DM') return undefined;
  if (typeof spaceName !== 'string' || !/^spaces\/[\w-]{1,256}$/.test(spaceName)) {
    return undefined;
  }
  return spaceName;
}

/**
 * The "owner touched the agent" mutation applied on every inbound message.
 *
 * `email` is rewritten on every touch, not only at creation. All four
 * email-index consumers — the schedules service, triage poll, cross-user
 * invocation, and the schedule target backfill — query that GSI with a
 * lowercased address, and DynamoDB key equality is byte-exact, so a record
 * persisted with whatever casing Google Chat happened to supply is invisible
 * to all of them. That surfaced as
 * schedule creation failing with "Owner must first open a direct message with
 * the agent" for owners whose DM space was in fact already recorded.
 * Normalizing here keeps new records queryable and heals legacy mixed-case
 * records on the owner's next message.
 */
function userActivityUpdate(
  senderEmail: string,
  dmSpaceName: string | undefined,
  now: string
): {
  UpdateExpression: string;
  ExpressionAttributeValues: Record<string, string>;
} {
  const assignments = ['lastActiveAt = :now', 'email = :email'];
  const values: Record<string, string> = {
    ':now': now,
    ':email': senderEmail.toLowerCase(),
  };
  if (dmSpaceName) {
    assignments.push('dmSpaceName = :dm');
    values[':dm'] = dmSpaceName;
  }
  return {
    UpdateExpression: `SET ${assignments.join(', ')}`,
    ExpressionAttributeValues: values,
  };
}

async function getOrCreateUser(
  senderName: string,
  senderEmail: string,
  senderDisplayName: string,
  dmSpaceName: string | undefined,
  log: ReturnType<typeof createLogger>
): Promise<AgentUser> {
  // The DM space resource name is only knowable from a live DM event, and it is
  // a hard precondition for scheduled delivery: agent-cron posts results to
  // schedule.dmSpaceName and the schedules service refuses to create a schedule
  // for an owner whose user record has none. Nothing else writes it here, so
  // without this a user could DM the agent for months and still be unable to
  // create a schedule. Persist it whenever a DM tells us what it is.
  const now = new Date().toISOString();
  // Optimized: single conditional UpdateCommand for existing users instead of
  // Get + Update (saves ~10–30ms per message). Falls back to PutCommand for new users.
  try {
    const updateResult = await dynamoClient.send(
      new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { googleIdentity: senderName },
        ...userActivityUpdate(senderEmail, dmSpaceName, now),
        ConditionExpression: 'attribute_exists(googleIdentity)',
        ReturnValues: 'ALL_NEW',
      })
    );
    return updateResult.Attributes as AgentUser;
  } catch (error: unknown) {
    // ConditionalCheckFailedException means user doesn't exist — create new record
    const errorName = (error as { name?: string }).name;
    if (errorName !== 'ConditionalCheckFailedException') {
      throw error;
    }
  }

  // New user — create record with workspace prefix.
  // Use email local part + UUID suffix for guaranteed collision-free prefixes.
  // Previous approach used a custom hash (2.2B values) which had theoretical
  // collision risk; UUID v4 eliminates this entirely.
  const emailNormalized = senderEmail.toLowerCase();
  const localPart = emailNormalized.split('@')[0].replace(/[^a-z0-9-]/g, '-');
  const uuidSuffix = crypto.randomUUID().split('-')[0]; // 8 hex chars
  const workspacePrefix = `${localPart}-${uuidSuffix}`;
  const newUser: AgentUser = {
    googleIdentity: senderName,
    email: emailNormalized,
    displayName: senderDisplayName,
    department: 'unknown', // Updated by admin later or via directory sync
    workspacePrefix,
    createdAt: now,
    lastActiveAt: now,
    sessionCount: 0,
    agentAccountStatus: 'none', // #1233 — provisioned automatically on first messages
    ...(dmSpaceName ? { dmSpaceName } : {}),
  };

  // Conditional put prevents race condition: if two messages arrive simultaneously
  // from the same new user, only the first PutCommand succeeds. The second gets
  // ConditionalCheckFailedException and falls through to fetch the existing record.
  try {
    await dynamoClient.send(
      new PutCommand({
        TableName: USERS_TABLE,
        Item: newUser,
        ConditionExpression: 'attribute_not_exists(googleIdentity)',
      })
    );

    log.info('New agent user created', {
      googleIdentity: senderName,
      workspacePrefix,
    });

    return newUser;
  } catch (putError: unknown) {
    const putErrorName = (putError as { name?: string }).name;
    if (putErrorName !== 'ConditionalCheckFailedException') {
      throw putError;
    }
    // Another concurrent invocation created the user first — fetch their record
    log.info('Concurrent user creation detected, fetching existing record', {
      googleIdentity: senderName,
    });
    const retryResult = await dynamoClient.send(
      new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { googleIdentity: senderName },
        ...userActivityUpdate(senderEmail, dmSpaceName, now),
        ConditionExpression: 'attribute_exists(googleIdentity)',
        ReturnValues: 'ALL_NEW',
      })
    );
    return retryResult.Attributes as AgentUser;
  }
}

// ---------------------------------------------------------------------------
// Cross-user agent invocation
// ---------------------------------------------------------------------------

/**
 * Validate that a string is a plausible email local part (username).
 * Allows alphanumeric characters, dots, hyphens, and underscores.
 * Must start and end with alphanumeric (single-char usernames like "a" are
 * accepted; punctuation-only inputs like "." or "---" are rejected).
 *
 * Shared between parseCrossUserInvocation() and parseSlashCommandInvocation()
 * to ensure consistent input validation regardless of invocation method.
 */
function isValidUsername(value: string): boolean {
  if (value.length === 0) return false;
  const isAlphaNumeric = (character: string) => /^[a-zA-Z0-9]$/.test(character);
  if (!isAlphaNumeric(value[0]) || !isAlphaNumeric(value.at(-1) ?? '')) {
    return false;
  }
  return [...value].every(
    (character) => isAlphaNumeric(character) || character === '.' || character === '_' || character === '-'
  );
}

/**
 * Parse @agent:username from the beginning of a message (DEPRECATED).
 * Supports formats:
 *   @agent:ashley what's the budget?
 *   @agent:ashley.jones what's the budget?
 *
 * The username is matched against the email local part (before @) of users in
 * DynamoDB. Returns null if no @agent: prefix is found.
 *
 * Deprecated in favor of /ask slash commands (issue #907). Kept for backward
 * compatibility during the sunset window — the caller appends a deprecation
 * notice to responses triggered via this parser.
 */
function parseCrossUserInvocation(text: string): CrossUserInvocation | null {
  // Trim leading whitespace — Google Chat formatting may add spaces.
  // Match @agent: followed by a username (alphanumeric, dots, hyphens, underscores).
  // Must start and end with alphanumeric; rejects punctuation-only inputs like
  // @agent:. or @agent:--- which are not valid email local parts.
  const trimmed = text.trim();
  if (!trimmed.startsWith('@agent:')) return null;

  const invocation = trimmed.slice('@agent:'.length);
  const whitespaceIndex = invocation.search(/\s/);
  const username = whitespaceIndex === -1
    ? invocation
    : invocation.slice(0, whitespaceIndex);
  if (!isValidUsername(username)) return null;

  return {
    targetUsername: username.toLowerCase(),
    strippedMessage: whitespaceIndex === -1
      ? ''
      : invocation.slice(whitespaceIndex).trim(),
    source: 'text-prefix',
  };
}

function slashCommandArgumentText(
  message: NonNullable<GoogleChatEvent['message']>
): string {
  const argumentText = (message.argumentText ?? '').trim();
  if (argumentText) return argumentText;

  const text = (message.text ?? '').trim();
  const firstSpace = text.search(/\s/);
  return firstSpace === -1 ? '' : text.substring(firstSpace).trim();
}

/**
 * Parse the owner-DM /btw sidecar command.
 *
 * Google Chat's registered command id is authoritative. The text-prefix path
 * remains for clients/events that do not populate message.slashCommand.
 */
function parseAsideInvocation(
  message: NonNullable<GoogleChatEvent['message']>
): AsideInvocation | null {
  if (message.slashCommand?.commandId === BTW_SLASH_COMMAND_ID) {
    return {
      messageText: slashCommandArgumentText(message),
      source: 'slash-command',
    };
  }

  if (message.slashCommand) return null;
  const text = (message.argumentText ?? message.text ?? '').trim();
  if (!text.startsWith('/btw')) return null;
  const remainder = text.slice('/btw'.length);
  if (remainder && remainder[0].trim()) return null;
  return {
    messageText: remainder.trim(),
    source: 'text-prefix',
  };
}

/**
 * Parse a /ask (or /consult) slash command invocation from a Google Chat message.
 *
 * Slash commands are the preferred invocation method (issue #907). When a user
 * types `/ask reese what's on the calendar?`, Google Chat delivers:
 *   - message.slashCommand.commandId = "1"
 *   - message.argumentText = "reese what's on the calendar?"
 *
 * The first token of argumentText is the target username; the remainder is the
 * question. Returns null if the message doesn't contain a recognized slash command.
 *
 * Fallback: if `argumentText` is absent (older API versions / edge cases),
 * derives arguments from `message.text` by stripping the leading slash command
 * token (e.g., "/ask reese question" -> "reese question").
 */
function parseSlashCommandInvocation(
  message: NonNullable<GoogleChatEvent['message']>,
): CrossUserInvocation | null {
  const commandId = message.slashCommand?.commandId;
  if (!commandId || !CROSS_USER_SLASH_COMMAND_IDS.has(commandId)) {
    return null;
  }

  const cmdName = SLASH_COMMAND_NAMES[commandId] ?? '/ask';

  // argumentText contains everything after the slash command itself.
  // For "/ask reese what's up?" -> argumentText = "reese what's up?"
  // Google Chat strips bot @mentions from argumentText, so we don't need
  // to worry about mention chips polluting the parse.
  //
  // Fallback: when argumentText is absent (older API versions or edge cases
  // where only message.text is populated), derive arguments from message.text
  // by stripping the leading slash command token.
  const argText = slashCommandArgumentText(message);

  if (!argText) {
    // No arguments — caller should prompt with usage help or a dialog
    return {
      targetUsername: '',
      strippedMessage: '',
      source: 'slash-command',
      commandName: cmdName,
    };
  }

  // Split on whitespace: first token = target username, remainder = question.
  // Using split(/\s+/) handles multiple spaces between username and question
  // without leaving residual whitespace in the question text.
  const parts = argText.split(/\s+/);
  const username = parts[0];
  const question = parts.slice(1).join(' ');

  // Validate the extracted username against the same rules used by the
  // @agent:username parser — prevents arbitrary input reaching DynamoDB queries.
  if (!isValidUsername(username)) {
    return null;
  }

  return {
    targetUsername: username.toLowerCase(),
    strippedMessage: question,
    source: 'slash-command',
    commandName: cmdName,
  };
}

/**
 * Look up a user by their email local part (the portion before @).
 * Uses the email-index GSI to query by full email address, constructed
 * by appending each allowed domain to the username.
 *
 * Returns the first matching user or null if no match is found.
 */
async function resolveUserByEmailPrefix(
  username: string,
  log: ReturnType<typeof createLogger>
): Promise<AgentUser | null> {
  // Query all allowed domains in parallel for faster resolution
  const results = await Promise.allSettled(
    ALLOWED_DOMAINS.map(async (domain) => {
      const email = `${username}@${domain}`;
      const result = await dynamoClient.send(
        new QueryCommand({
          TableName: USERS_TABLE,
          IndexName: 'email-index',
          KeyConditionExpression: 'email = :email',
          ExpressionAttributeValues: { ':email': email },
          Limit: 1,
        })
      );
      if (result.Items && result.Items.length > 0) {
        return { email, item: result.Items[0] };
      }
      return null;
    })
  );

  for (const result of results) {
    if (result.status === 'fulfilled' && result.value) {
      const { email, item } = result.value;
      // Validate required fields before casting — DynamoDB items are
      // Record<string, AttributeValue>, not AgentUser
      const user = item as Record<string, unknown>;
      if (!user.email || !user.workspacePrefix) {
        log.warn('User record missing required fields', {
          username,
          email,
          hasEmail: !!user.email,
          hasWorkspacePrefix: !!user.workspacePrefix,
        });
        continue;
      }
      log.info('Resolved cross-user target', {
        username,
        email,
        targetGoogleIdentity: (item as AgentUser).googleIdentity,
      });
      return item as AgentUser;
    }
    if (result.status === 'rejected') {
      log.error('Failed to query email-index GSI', {
        username,
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
    }
  }

  log.warn('Cross-user target not found', { username });
  return null;
}

// Thread context fetching is a Phase 2 feature — requires domain-wide
// delegation for spaces.messages.list. For Phase 1, the invoker's message
// alone provides sufficient context. See issue #903 for Phase 2 plan.

// ---------------------------------------------------------------------------
// Guardrails
// ---------------------------------------------------------------------------

/**
 * Apply Bedrock Guardrails for telemetry only.
 *
 * The guardrail runs in detect-and-log mode: we capture whether the
 * service would have intervened and record it in agent_messages via
 * the guardrailBlocked column, but we never refuse or rewrite the
 * user's message. Product direction from the PSD owner is that
 * guardrails must not block any user message — the K-12 filter stays
 * armed as a diagnostic signal only.
 *
 * Service errors (timeouts, throttles, IAM failures) are logged and
 * treated as "did not intervene" so a Bedrock hiccup cannot bounce
 * a chat turn. GUARDRAIL_FAIL_OPEN env var is deprecated — this
 * function always fails open regardless of its value.
 */
async function applyGuardrails(
  text: string,
  log: ReturnType<typeof createLogger>
): Promise<{ allowed: boolean; wouldHaveBlocked: boolean; blockedReason?: string }> {
  if (!GUARDRAIL_ID) {
    return { allowed: true, wouldHaveBlocked: false };
  }

  try {
    const result = await bedrockClient.send(
      new ApplyGuardrailCommand({
        guardrailIdentifier: GUARDRAIL_ID,
        guardrailVersion: GUARDRAIL_VERSION,
        source: 'INPUT',
        content: [{ text: { text } }],
      })
    );

    if (result.action === 'GUARDRAIL_INTERVENED') {
      const outputs = result.outputs?.map((o) => o.text).join(' ') || '';
      log.warn('Guardrail would have blocked — passing through per policy', {
        // Stable marker for the GuardrailDenialRate metric filter (#1161).
        marker: 'GUARDRAIL_DENIAL',
        action: result.action,
        outputPreview: outputs.substring(0, 200),
      });
      return {
        allowed: true,
        wouldHaveBlocked: true,
        blockedReason: outputs || 'guardrail intervened',
      };
    }

    return { allowed: true, wouldHaveBlocked: false };
  } catch (error) {
    // Even a service error does not stop a message from going through.
    log.error('Guardrail invocation failed — passing through per policy', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { allowed: true, wouldHaveBlocked: false };
  }
}

// ---------------------------------------------------------------------------
// AgentCore invocation
// ---------------------------------------------------------------------------

/**
 * Drain an AgentCore SSE stream and return the last event carrying a `result`
 * field. Every other event goes to `onEvent`, which feeds the live message.
 *
 * Stream contract (see infra/agent-image/agentcore_wrapper.py):
 *   - start event:     {"type": "start", "stoppable"?: bool}
 *   - heartbeat event: {"type": "heartbeat", "elapsed_s": int} when quiet
 *   - progress event:  {"type": "progress", "tool": str, "skill"?: str}, only
 *                      for a turn sent with a `turn_id`
 *   - final event:     {"result": "...", "metadata": {...}}
 *
 * SYNC: This function is intentionally duplicated in agent-cron/index.ts
 * (function `consumeAgentCoreStream`). The two Lambda bundles compile
 * independently (each has its own tsconfig with rootDir=./), so sharing
 * source files requires build pipeline changes. If you modify the SSE
 * parsing logic here, update `consumeAgentCoreStream` in
 * infra/lambdas/agent-cron/index.ts too, and vice versa.
 *
 * Known differences (intentional):
 *   - agent-cron accepts `Response`, agent-router accepts `{ body: unknown }`
 *   - agent-cron logs `totalElapsedMs` and `mode: 'streaming'`
 *   - agent-cron has no live message, so it has no `onEvent`
 */
async function consumeAgentCoreStream(
  response: { body: unknown },
  log: ReturnType<typeof createLogger>,
  onEvent?: (event: AgentStreamEvent) => void,
): Promise<Record<string, unknown> | null> {
  if (!response.body) {
    log.error('AgentCore SSE response has no body');
    return null;
  }

  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let heartbeats = 0;
  let lastResultEvent: Record<string, unknown> | null = null;

  const flushEvent = (rawEvent: string) => {
    const dataLines = rawEvent
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trimStart());
    if (dataLines.length === 0) return;
    const payload = dataLines.join('\n');
    try {
      const parsed: unknown = JSON.parse(payload);
      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        if (obj.type === 'heartbeat') heartbeats += 1;
        if (typeof obj.type === 'string') {
          onEvent?.(obj);
          return;
        }
        if (typeof obj.result === 'string') {
          lastResultEvent = obj;
        }
      }
    } catch {
      // Ignore non-JSON SSE frames.
    }
  };

  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    // Normalize \r\n → \n (SSE spec allows \r\n and \r as line terminators)
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    let sep: number;
    while ((sep = buffer.indexOf('\n\n')) !== -1) {
      const rawEvent = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      flushEvent(rawEvent);
    }
  }
  // Flush any residual bytes from the TextDecoder's internal buffer
  // (required by spec when { stream: true } was used).
  const residual = decoder.decode();
  if (residual) buffer += residual;
  if (buffer.length > 0) flushEvent(buffer);

  log.info('AgentCore SSE stream complete', {
    heartbeats,
    haveResult: lastResultEvent !== null,
  });

  return lastResultEvent;
}

interface AgentInvocationContext {
  displayName?: string;
  workspacePrefix?: string;
  /**
   * OpenClaw transcript identity. This is deliberately distinct from the
   * AgentCore runtime session id: one owner-wide runtime serializes durable
   * workspace writes, while each Google Chat space/thread gets independent
   * conversational memory.
   */
  conversationSessionId?: string;
  invokedBy?: { email: string; displayName: string };
  audience?: 'shared-space';
  threadContext?: string;
  attachments?: AgentAttachment[];
  deadlineS?: number;
  runtimeIdOverride?: string;
  /** Asks the runtime for progress events and makes the turn stoppable. */
  turnId?: string;
  /** Asks for a reply in Markdown, for Chat to render itself. */
  markdown?: boolean;
  /** Ask the agent to footnote what it looked up (see sources.ts). */
  sources?: boolean;
  /** Let the agent attach files to its reply. */
  chatFiles?: boolean;
  /** Lets the turn run beside the same person's other chats. */
  shared?: boolean;
  /** Ask the agent to title the chat this turn starts. */
  sessionTitle?: boolean;
  /** Receives the runtime's start, progress and heartbeat events. */
  onEvent?: (event: AgentStreamEvent) => void;
}

interface AgentCoreResult {
  response: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheWriteInputTokens: number;
  model: string | null;
  latencyMs: number;
  // null = the agent image reported no completeness flag (older image), which
  // is NOT the same as reporting an incomplete capture. See migration 177.
  usageCaptureComplete: boolean | null;
  modelCallCount: number;
  durationMs: number;
  nudged: boolean;
  messages: Array<{ role: string; content: string }>;
  toolCalls: Array<{
    name: string;
    args: unknown;
    result: unknown;
    status: 'success' | 'error' | 'timeout';
    error_text: string | null;
    duration_ms: number;
    started_at: string;
    finished_at: string;
  }>;
  failed?: boolean;
  /** `response` is Markdown, so it must be posted with that markup syntax. */
  markdown?: boolean;
  /** The agent's title for a chat this turn started. */
  sessionTitle?: ChatSessionTitle;
  chatFiles?: ChatFile[];
  /** The person pressed Stop. */
  stopped?: boolean;
  errorClass?: string;
  errorSource?: 'harness' | 'router';
  /**
   * True when deleting the lock is safe. Once a runtime call starts, only
   * terminal metadata explicitly proving OpenClaw shutdown, SQLite checkpoint,
   * and the final workspace push can set it. A local rejection before any
   * runtime call is also safe. Transport failure, missing terminal events,
   * legacy results, and false proof remain conservative.
   */
  workspaceFinalizationConfirmed: boolean;
  /** How long the container has been up, if no other turn is using it. */
  containerAgeSeconds?: number;
}

interface FailureRecordParams {
  source: 'router' | 'harness' | 'cron' | 'agent_self_report' | 'tool';
  severity: 'error' | 'warn' | 'empty_response';
  /** False persists a diagnostic without incrementing the failure pager. */
  alert?: boolean;
  userId?: string | null;
  sessionId?: string | null;
  scheduleName?: string | null;
  model?: string | null;
  errorClass?: string | null;
  errorMessage?: string | null;
  stackExcerpt?: string | null;
  context?: Record<string, unknown> | null;
}

function failedAgentCoreResult(
  response: string,
  errorClass: string,
  workspaceFinalizationConfirmed = false
): AgentCoreResult {
  return {
    response,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheWriteInputTokens: 0,
    model: null,
    latencyMs: 0,
    // The turn never produced a usage read at all, so completeness is unknown
    // rather than false — a router-side failure must not look like the
    // transcript-read regression migration 177 exists to surface.
    usageCaptureComplete: null,
    modelCallCount: 0,
    durationMs: 0,
    nudged: false,
    messages: [],
    toolCalls: [],
    failed: true,
    errorClass,
    errorSource: 'router',
    workspaceFinalizationConfirmed,
  };
}

interface SessionLockRenewalScheduler {
  start(callback: () => void, intervalMs: number): unknown;
  stop(timer: unknown): void;
}

interface SessionLockLeaseDependencies {
  renewSessionLock: typeof renewSessionLock;
  releaseSessionLock: typeof releaseSessionLock;
  scheduler: SessionLockRenewalScheduler;
}

const sessionLockLeaseDependencies: SessionLockLeaseDependencies = {
  renewSessionLock,
  releaseSessionLock,
  scheduler: {
    start: (callback, intervalMs) => setInterval(callback, intervalMs),
    stop: timer =>
      clearInterval(timer as ReturnType<typeof setInterval>),
  },
};

/**
 * Keep the owner-wide workspace mutex alive for the entire AgentCore turn.
 *
 * A confirmed terminal result proves the wrapper already stopped OpenClaw,
 * checkpointed SQLite, and finished its final push, so the row can be deleted.
 * On a disconnect, thrown invocation, or missing terminal result, retain the
 * most recently renewed lease. The remote microVM may still be finalizing
 * after this Lambda has stopped receiving bytes.
 */
async function invokeWithSessionLockLease(
  /**
   * The lock's identity plus who it belongs to. `ownerEmail` and `spaceName`
   * are diagnostic only: when a lease ends up RETAINED the warning has to say
   * who is now blocked, and sessionId is a hash that cannot be reversed.
   * Proving six retained-lock events belonged to one user meant correlating
   * requestIds back to spaces by hand; this makes it a log search.
   */
  lease: { sessionId: string; ownerEmail?: string; spaceName?: string },
  lockToken: string,
  log: ReturnType<typeof createLogger>,
  invocation: () => Promise<AgentCoreResult>,
  dependencies: SessionLockLeaseDependencies =
    sessionLockLeaseDependencies
): Promise<AgentCoreResult> {
  const { sessionId, ownerEmail, spaceName } = lease;
  let renewalInFlight: Promise<void> | undefined;
  const renewOnce = () => {
    if (renewalInFlight) return;
    renewalInFlight = (async () => {
      try {
        const renewed = await dependencies.renewSessionLock(
          sessionId,
          lockToken,
          log
        );
        if (!renewed) {
          log.warn('Workspace lock renewal could not confirm ownership', {
            sessionId,
          });
        }
      } catch (error) {
        log.warn('Workspace lock renewal threw unexpectedly', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        renewalInFlight = undefined;
      }
    })();
  };
  const timer = dependencies.scheduler.start(
    renewOnce,
    SESSION_LOCK_RENEW_INTERVAL_MS
  );
  let result: AgentCoreResult | undefined;
  try {
    result = await invocation();
    return result;
  } finally {
    dependencies.scheduler.stop(timer);
    const pendingRenewal = renewalInFlight;
    if (pendingRenewal) await pendingRenewal;
    if (result?.workspaceFinalizationConfirmed) {
      await dependencies.releaseSessionLock(
        sessionId,
        lockToken,
        log
      );
    } else {
      // sessionId alone is not enough to act on: identifying the six events
      // that explained one user's outage meant correlating requestIds back to
      // spaces by hand. The lock is held for up to SESSION_LOCK_TTL_SECONDS
      // (30 min), during which every turn for this owner defers, so whoever
      // reads this needs to know WHO is blocked without a research project.
      log.warn(
        'Retaining workspace lock after unconfirmed AgentCore completion',
        {
          sessionId,
          // The lock is held until its TTL expires, and every turn for this
          // owner defers meanwhile — so name the owner, not just the hash.
          lockHeldForSeconds: SESSION_LOCK_TTL_SECONDS,
          ...(ownerEmail ? { ownerEmail } : {}),
          ...(spaceName ? { spaceName } : {}),
        }
      );
    }
  }
}

function cachedAgentCoreRuntimeId(): string {
  const cacheFresh =
    Boolean(cachedRuntimeId) &&
    Boolean(runtimeIdCachedAt) &&
    Date.now() - (runtimeIdCachedAt ?? 0) < RUNTIME_ID_TTL_MS;
  return cacheFresh ? cachedRuntimeId ?? '' : '';
}

async function resolveAgentCoreRuntimeId(
  userContext: AgentInvocationContext | undefined,
  log: ReturnType<typeof createLogger>
): Promise<string> {
  const configuredRuntimeId =
    userContext?.runtimeIdOverride ||
    process.env.AGENTCORE_RUNTIME_ID ||
    cachedAgentCoreRuntimeId();
  if (configuredRuntimeId) return configuredRuntimeId;

  try {
    const param = await ssmClient.send(
      new GetParameterCommand({
        Name: `/aistudio/${ENVIRONMENT}/agentcore-runtime-id`,
      })
    );
    const runtimeId = param.Parameter?.Value || '';
    if (runtimeId) {
      cachedRuntimeId = runtimeId;
      runtimeIdCachedAt = Date.now();
    }
    return runtimeId;
  } catch {
    log.error('Failed to resolve AgentCore Runtime ID from SSM');
    return '';
  }
}

function invocationTtlOptions(
  deadlineS: number | undefined
): { ttlSeconds?: number } {
  if (deadlineS === undefined) return {};
  return {
    ttlSeconds:
      deadlineS === JOB_DEADLINE_S
        ? JOB_INVOCATION_CONTEXT_TTL_S
        : deadlineS,
  };
}

function addOptionalAgentContext(
  payload: Record<string, unknown>,
  context: AgentInvocationContext
): void {
  if (context.conversationSessionId) {
    payload.conversation_session_id = context.conversationSessionId;
  }
  if (context.invokedBy) {
    payload.invoked_by_email = context.invokedBy.email;
    payload.invoked_by_display_name = context.invokedBy.displayName;
  }
  if (context.audience) payload.audience = context.audience;
  if (context.threadContext) payload.thread_context = context.threadContext;
  if (context.attachments?.length) payload.attachments = context.attachments;
  if (context.deadlineS) payload.deadline_s = context.deadlineS;
  if (context.turnId) payload.turn_id = context.turnId;
  if (context.markdown) payload.markdown = true;
  if (context.sources) payload.sources = true;
  if (context.chatFiles) payload.chat_files = true;
  if (context.shared) payload.shared = true;
  if (context.sessionTitle) payload.session_title = true;
}

async function createAgentCoreRequestBody(
  message: string,
  userId: string,
  sessionId: string,
  userContext?: AgentInvocationContext
): Promise<string> {
  const context = userContext ?? {};
  const invokedBy = context.invokedBy;
  const invocationAuthority = await issueInvocationContext(
    {
      actorEmail: (invokedBy?.email ?? userId).trim().toLowerCase(),
      ownerEmail: userId.trim().toLowerCase(),
      mode: invokedBy ? 'consultation' : 'owner',
      sessionId,
      workspacePrefix: context.workspacePrefix ?? '',
    },
    invocationTtlOptions(context.deadlineS)
  );
  const payload: Record<string, unknown> = {
    prompt: message,
    user_email: userId,
    user_display_name: context.displayName ?? '',
    workspace_prefix: context.workspacePrefix ?? '',
    invocation_context: invocationAuthority.token,
    invocation_request_proof_key: invocationAuthority.requestProofKey,
  };
  addOptionalAgentContext(payload, context);
  return JSON.stringify(payload);
}

async function fetchAgentCoreResponse(
  runtimeId: string,
  message: string,
  userId: string,
  sessionId: string,
  userContext?: AgentInvocationContext
): Promise<Awaited<ReturnType<typeof undiciFetch>>> {
  const body = await createAgentCoreRequestBody(
    message,
    userId,
    sessionId,
    userContext
  );
  return postToAgentCore(runtimeId, userId, sessionId, body);
}

function agentCoreEndpoint(runtimeId: string): {
  hostname: string;
  runtimeArn: string;
} {
  const region = process.env.AWS_REGION || 'us-east-1';
  const account = process.env.AWS_ACCOUNT_ID || '';
  return {
    hostname: `bedrock-agentcore.${region}.amazonaws.com`,
    runtimeArn: runtimeId.startsWith('arn:')
      ? runtimeId
      : `arn:aws:bedrock-agentcore:${region}:${account}:runtime/${runtimeId}`,
  };
}

async function postToAgentCore(
  runtimeId: string,
  userId: string,
  sessionId: string,
  body: string,
  signal?: AbortSignal
): Promise<Awaited<ReturnType<typeof undiciFetch>>> {
  const { hostname, runtimeArn } = agentCoreEndpoint(runtimeId);
  const signed = await agentCoreSigner.sign(
    new HttpRequest({
      method: 'POST',
      protocol: 'https:',
      hostname,
      path: `/runtimes/${encodeURIComponent(runtimeArn)}/invocations`,
      headers: {
        'Content-Type': 'application/json',
        host: hostname,
        'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': sessionId,
        'X-Amzn-Bedrock-AgentCore-Runtime-User-Id': userId,
      },
      body,
    })
  );
  return undiciFetch(`https://${signed.hostname}${signed.path}`, {
    method: signed.method,
    headers: signed.headers as Record<string, string>,
    body: signed.body as string,
    dispatcher: agentCoreDispatcher,
    ...(signal ? { signal } : {}),
  });
}

/** Ends the container. The session id stays valid for the next turn. */
async function stopAgentCoreSession(
  sessionId: string,
  runtimeIdOverride: string | undefined,
  signal: AbortSignal,
  log: ReturnType<typeof createLogger>
): Promise<number> {
  const runtimeId = await resolveAgentCoreRuntimeId({ runtimeIdOverride }, log);
  if (!runtimeId) throw new Error('No agent runtime is configured');
  const { hostname, runtimeArn } = agentCoreEndpoint(runtimeId);
  const signed = await agentCoreSigner.sign(
    new HttpRequest({
      method: 'POST',
      protocol: 'https:',
      hostname,
      path: `/runtimes/${encodeURIComponent(runtimeArn)}/stopruntimesession`,
      headers: {
        'Content-Type': 'application/json',
        host: hostname,
        'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': sessionId,
      },
    })
  );
  const response = await undiciFetch(`https://${signed.hostname}${signed.path}`, {
    method: signed.method,
    headers: signed.headers as Record<string, string>,
    dispatcher: agentCoreDispatcher,
    signal,
  });
  await response.text();
  return response.status;
}

/** When this Lambda is cut off. The job runner is not a Lambda and has no limit. */
let lambdaEndsAt = Number.POSITIVE_INFINITY;

interface ContainerHold {
  sessionId: string;
  workspaceLockId: string;
  lockToken: string;
  runtimeIdOverride?: string;
}

/**
 * Run a turn, retry it in a new container if the agent could not start, and
 * don't leave an old container behind (session-age.ts). Call it with the
 * workspace lock held.
 */
async function invokeInHealthyContainer(
  hold: ContainerHold,
  log: ReturnType<typeof createLogger>,
  invoke: () => Promise<AgentCoreResult>,
  stopSession: typeof stopAgentCoreSession = stopAgentCoreSession
): Promise<AgentCoreResult> {
  const { sessionId, workspaceLockId, lockToken, runtimeIdOverride } = hold;
  const replacement = {
    stopSession: (signal: AbortSignal) =>
      stopSession(sessionId, runtimeIdOverride, signal, log),
    remainingMs: () => lambdaEndsAt - Date.now(),
    mayStop: async () =>
      !isSharedLockToken(lockToken) ||
      keepWorkspaceToSelf(workspaceLockId, lockToken, sharedWorkspaceOptions(log)),
    log,
  };
  const result = await runWithStartRetry(invoke, replacement);
  await replaceSessionIfNeeded(result, replacement);
  return result;
}

const STOP_TURN_TIMEOUT_MS = 10_000;

/**
 * End a running turn. AgentCore delivers this to the microVM that already holds
 * `sessionId`, and the wrapper answers it without waiting for the turn. The turn
 * then ends through its normal path, so the workspace is still saved.
 */
async function stopAgentTurn(
  userId: string,
  sessionId: string,
  turnId: string,
  log: ReturnType<typeof createLogger>
): Promise<boolean> {
  const runtimeId = await resolveAgentCoreRuntimeId(undefined, log);
  if (!runtimeId) return false;
  const response = await postToAgentCore(
    runtimeId,
    userId,
    sessionId,
    JSON.stringify({ control: 'stop', turn_id: turnId }),
    AbortSignal.timeout(STOP_TURN_TIMEOUT_MS)
  );
  if (!response.ok) {
    await response.text();
    throw new Error(`stop request returned HTTP ${response.status}`);
  }
  const answer = await readAgentCoreResponseBody(response, log);
  const metadata = answer.metadata as { stop_accepted?: unknown } | undefined;
  return metadata?.stop_accepted === true;
}

/**
 * Statuses that prove AgentCore rejected the call at its front door, before
 * any microVM was started.
 *
 * 429 and 503 are refusals to schedule the invocation at all. 502 is an edge
 * failure: the body is an nginx error page rather than an AgentCore response,
 * and the call never appears in the runtime's own Invocations metric — the
 * 2026-09-10 incident produced two of these, each failing in ~1.2s, and
 * AgentCore counted neither as an invocation.
 *
 * Deliberately absent:
 *
 *  - 504, which the gateway can return while a microVM is still working. Turns
 *    of 80-200s are normal here, so a gateway timeout is precisely the "may
 *    still be finalizing" case the lock retention exists to protect.
 *  - 424 ("An error occurred when starting the runtime"). By the time
 *    readiness fails the wrapper has already booted and restored the
 *    workspace: the 2026-09-10 runtime logs show BUILD_MARKER, the Mantle
 *    proxy, and workspace restore all completing first. A container that
 *    reached that point may have written to the workspace.
 */
const FRONT_DOOR_REJECTION_STATUSES: ReadonlySet<number> = new Set([
  429, 502, 503,
]);

async function agentCoreHttpFailure(
  response: Awaited<ReturnType<typeof undiciFetch>>,
  log: ReturnType<typeof createLogger>
): Promise<AgentCoreResult> {
  const errorBody = await response.text();
  log.error('AgentCore invocation failed', {
    status: response.status,
    body: errorBody.substring(0, 500),
  });
  const throttled = response.status === 503 || response.status === 429;
  // A front-door rejection never reached a microVM, so no workspace write can
  // be in flight and the owner's mutex must not be held for its full 30-minute
  // TTL. This is the `workspaceFinalizationConfirmed` contract's own "a local
  // rejection before any runtime call is also safe" branch, the same one
  // AgentNotDeployed already takes. Before this, a 1.2s edge 502 retained the
  // lock and every later turn for that owner deferred on `workspace-contended`
  // until the TTL lapsed — on 2026-09-10 that silently froze two users' threads
  // for 30 minutes each, with no signal beyond one generic error.
  const rejectedAtFrontDoor = FRONT_DOOR_REJECTION_STATUSES.has(
    response.status
  );
  return failedAgentCoreResult(
    throttled
      ? "I'm temporarily busy. Please try again in a moment."
      : 'I encountered an error processing your message. Please try again.',
    throttled
      ? `AgentCoreThrottled_${response.status}`
      : `AgentCoreHttpError_${response.status}`,
    rejectedAtFrontDoor
  );
}

async function readAgentCoreResponseBody(
  response: Awaited<ReturnType<typeof undiciFetch>>,
  log: ReturnType<typeof createLogger>,
  onEvent?: (event: AgentStreamEvent) => void
): Promise<Record<string, unknown>> {
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('text/event-stream')) {
    return (await consumeAgentCoreStream(response, log, onEvent)) ?? {};
  }
  return (await response.json()) as Record<string, unknown>;
}

function parseAgentMessages(
  value: unknown
): Array<{ role: string; content: string }> {
  if (!Array.isArray(value)) return [];
  return (value as Array<Record<string, unknown>>)
    .map(message => ({
      role: typeof message.role === 'string' ? message.role : 'assistant',
      content: typeof message.content === 'string' ? message.content : '',
    }))
    .filter(message => message.content.length > 0);
}

function parseToolCallStatus(
  value: unknown
): 'success' | 'error' | 'timeout' {
  return value === 'error' || value === 'timeout' ? value : 'success';
}

function parseAgentToolCalls(value: unknown): AgentCoreResult['toolCalls'] {
  if (!Array.isArray(value)) return [];
  return (value as Array<Record<string, unknown>>).map(toolCall => ({
    name: typeof toolCall.name === 'string' ? toolCall.name : 'unknown',
    args: toolCall.args ?? null,
    result: toolCall.result ?? null,
    status: parseToolCallStatus(toolCall.status),
    error_text:
      typeof toolCall.error_text === 'string' ? toolCall.error_text : null,
    duration_ms:
      typeof toolCall.duration_ms === 'number' ? toolCall.duration_ms : 0,
    started_at:
      typeof toolCall.started_at === 'string'
        ? toolCall.started_at
        : new Date().toISOString(),
    finished_at:
      typeof toolCall.finished_at === 'string'
        ? toolCall.finished_at
        : new Date().toISOString(),
  }));
}

function parseAgentCoreResult(
  responseBody: Record<string, unknown>
): AgentCoreResult {
  const metadata =
    (responseBody.metadata as Record<string, unknown> | undefined) ?? {};
  const failed = metadata.failed === true;
  const workspaceFinalizationConfirmed =
    metadata.workspace_finalization_confirmed === true;
  return {
    response: (responseBody.result as string) || 'No response from agent.',
    inputTokens: (metadata.input_tokens as number) || 0,
    outputTokens: (metadata.output_tokens as number) || 0,
    cacheReadInputTokens: (metadata.cache_read_input_tokens as number) || 0,
    cacheWriteInputTokens: (metadata.cache_write_input_tokens as number) || 0,
    model: (metadata.model as string) || 'unknown',
    latencyMs: (metadata.latency_ms as number) || 0,
    // Deliberately NOT `=== true`: an image that omits the field is unknown,
    // not incomplete. Collapsing absent to false would brand every turn from an
    // older image as a capture failure and drown the real signal.
    usageCaptureComplete:
      typeof metadata.usage_capture_complete === 'boolean'
        ? metadata.usage_capture_complete
        : null,
    modelCallCount: (metadata.model_call_count as number) || 0,
    durationMs: (metadata.duration_ms as number) || 0,
    nudged: metadata.nudged === true,
    messages: parseAgentMessages(metadata.messages),
    toolCalls: parseAgentToolCalls(metadata.tool_calls),
    failed,
    ...(metadata.markdown === true ? { markdown: true } : {}),
    sessionTitle: readChatSessionTitle(metadata.session_title),
    chatFiles: readChatFiles(metadata.chat_files),
    stopped: metadata.stopped === true,
    errorClass:
      typeof metadata.error_class === 'string'
        ? metadata.error_class
        : undefined,
    errorSource: failed ? 'harness' : undefined,
    workspaceFinalizationConfirmed,
    containerAgeSeconds: readContainerAge(metadata.container_age_s),
  };
}

async function invokeAgentCore(
  message: string,
  userId: string,
  sessionId: string,
  log: ReturnType<typeof createLogger>,
  userContext?: AgentInvocationContext
): Promise<AgentCoreResult> {
  const runtimeId = await resolveAgentCoreRuntimeId(userContext, log);
  if (!runtimeId) {
    return failedAgentCoreResult(
      'Your agent is not yet deployed. An administrator needs to push the agent image and deploy the AgentCore Runtime.',
      'AgentNotDeployed',
      true
    );
  }

  try {
    const response = await fetchAgentCoreResponse(
      runtimeId,
      message,
      userId,
      sessionId,
      userContext
    );
    if (!response.ok) return agentCoreHttpFailure(response, log);
    return parseAgentCoreResult(
      await readAgentCoreResponseBody(response, log, userContext?.onEvent)
    );
  } catch (error) {
    log.error('AgentCore invocation error', {
      error: error instanceof Error ? error.message : String(error),
    });
    const errorClass =
      error instanceof Error
        ? error.name || 'AgentCoreInvocationError'
        : 'AgentCoreInvocationError';
    return failedAgentCoreResult(
      "I'm temporarily unable to help. Please try again shortly.",
      errorClass
    );
  }
}

// ---------------------------------------------------------------------------
// Google Chat response
// ---------------------------------------------------------------------------

/**
 * Build (or reuse) the authenticated Google Chat API client. The `chat.bot`
 * scope covers both message sends AND `media.download` of message
 * attachments, so the same client serves responses and attachment fetches.
 * Auth is keyless workload identity federation (google-chat-wif.ts); an
 * exchange failure surfaces from the API call, not from building the client.
 */
async function getChatClient(): Promise<NonNullable<typeof cachedChatClient>> {
  if (!cachedChatClient) {
    cachedChatClient = chatPkg.chat({ version: 'v1', auth: getChatAuth() });
  }
  return cachedChatClient;
}

function getChatAuth(): GoogleChatWifAuth {
  cachedChatAuth ??= createGoogleChatWifAuth();
  return cachedChatAuth;
}

const CHAT_STREAM_TIMEOUT_MS = 10_000;

/** For Chat methods the pinned client library does not have yet. */
async function requestChatApi(
  input: Omit<StreamRequest, 'method'> & {
    method: StreamRequest['method'] | 'GET' | 'DELETE';
  }
): Promise<Record<string, unknown>> {
  const response = await getChatAuth().request<Record<string, unknown>>({
    url: input.url,
    method: input.method,
    ...(input.body ? { data: withClickTopic(input.body) } : {}),
    timeout: CHAT_STREAM_TIMEOUT_MS,
    // A repeated append would carry a token the first one already used.
    retry: false,
  });
  return response.data ?? {};
}

// ---------------------------------------------------------------------------
// Live message while a turn runs (see live-progress.ts)
// ---------------------------------------------------------------------------

/** Off unless the stack turns it on: the Chat API behind it is new. */
const CHAT_LIVE_PROGRESS = process.env.CHAT_LIVE_PROGRESS === 'true';

/**
 * Let Chat render tables and headings itself. Off unless the stack turns it on.
 * An older agent image ignores the request and answers in Chat's own syntax.
 */
const CHAT_NATIVE_MARKDOWN = process.env.CHAT_NATIVE_MARKDOWN === 'true';
const WHATS_NEW_NOTE_ENABLED = process.env.WHATS_NEW_NOTE === 'true';

const STOP_REQUEST_TTL_SECONDS = 60 * 60;

/**
 * A press of Stop is stored beside the session locks. Chat message streams are
 * named `spaces/<id>/streamMessages/<id>`, so the key cannot collide with one.
 */
function stopRequestKey(streamName: string): string {
  return `chat-stop#${streamName}`;
}

/** The turn itself runs in another Lambda invocation, which reads this row. */
async function saveStopRequest(
  request: StopRequest,
  log: ReturnType<typeof createLogger>,
  send: (command: PutCommand) => Promise<unknown> = command =>
    dynamoClient.send(command)
): Promise<void> {
  const tableName = process.env.SESSION_LOCKS_TABLE;
  if (!tableName) return;
  await send(
    new PutCommand({
      TableName: tableName,
      Item: {
        sessionId: stopRequestKey(request.streamName),
        requestedBy: request.userEmail,
        expiresAt: Math.floor(Date.now() / 1000) + STOP_REQUEST_TTL_SECONDS,
      },
    })
  );
  log.info('Stop pressed on a live message', { stream: request.streamName });
}

/**
 * Chat only offers Stop to the person who sent the message, but the check is
 * repeated here: nobody else may end someone's turn.
 */
async function isStopRequestedBy(
  streamName: string,
  userEmail: string,
  send: (command: GetCommand) => Promise<{ Item?: Record<string, unknown> }> =
    command => dynamoClient.send(command)
): Promise<boolean> {
  const tableName = process.env.SESSION_LOCKS_TABLE;
  if (!tableName) return false;
  const { Item } = await send(
    new GetCommand({
      TableName: tableName,
      Key: { sessionId: stopRequestKey(streamName) },
      ConsistentRead: true,
    })
  );
  return Item?.requestedBy === userEmail.trim().toLowerCase();
}

interface StoppableTurn {
  sessionId: string;
  turnId: string;
}

/** True when only the person who asked can read this conversation. */
function isOwnerDm(human: HumanMessage): boolean {
  return human.chatEvent.space.type === 'DM' && !human.isSharedSpace;
}

function startLiveProgress(
  human: HumanMessage,
  turn: StoppableTurn,
  log: ReturnType<typeof createLogger>
): LiveProgress | undefined {
  // A click has a made-up name, so its live message goes under the card.
  const referencedMessage = clickedCardMessageName(human.message.name);
  if (!CHAT_LIVE_PROGRESS || !isRealChatMessageName(referencedMessage)) {
    return undefined;
  }
  return new LiveProgress(human.spaceName, referencedMessage, {
    request: requestChatApi,
    isStopRequested: streamName =>
      isStopRequestedBy(streamName, human.senderEmail),
    stopTurn: () =>
      stopAgentTurn(human.senderEmail, turn.sessionId, turn.turnId, log),
    isPrivate: isOwnerDm(human),
    resume: () =>
      takeWaitingNotice(human.message.name, waitingNoticeDependencies(log)),
    markdown: CHAT_NATIVE_MARKDOWN,
    log,
  });
}

function waitingNoticeDependencies(
  log: ReturnType<typeof createLogger>
): WaitingNoticeDependencies {
  return {
    tableName: process.env.SESSION_LOCKS_TABLE,
    client: dynamoClient,
    request: requestChatApi,
    log,
  };
}

/** Tell the person their message is waiting for another of their chats. */
async function showWaiting(
  human: HumanMessage,
  log: ReturnType<typeof createLogger>
): Promise<void> {
  if (!CHAT_LIVE_PROGRESS || !isRealChatMessageName(human.message.name)) return;
  await showWaitingNotice(
    {
      spaceName: human.spaceName,
      messageName: human.message.name,
      markdown: CHAT_NATIVE_MARKDOWN,
    },
    waitingNoticeDependencies(log)
  );
}

/** Whether this turn opens a new chat in the person's own direct message. */
function startsChatSession(human: HumanMessage): boolean {
  return (
    human.chatEvent.space.type === 'DM' &&
    human.chatEvent.space.sessionState === 'THREAD' &&
    startsThread(human.message.name, human.threadName)
  );
}

/** Best effort: without it Chat shows the first message as the title. */
async function titleChatSession(
  human: HumanMessage,
  title: ChatSessionTitle | undefined,
  log: ReturnType<typeof createLogger>
): Promise<void> {
  const { threadName } = human;
  // Only whether there was a title: its words can be personal.
  log.info('Chat session', {
    sessionState: human.chatEvent.space.sessionState ?? 'absent',
    titleRequested: startsChatSession(human),
    titleReceived: title !== undefined,
  });
  if (!threadName || !title) return;
  try {
    await requestChatApi(sessionTitleUpdate(threadName, title));
    log.info('Chat session titled');
  } catch (error) {
    log.warn('Chat session could not be titled', {
      error: sanitizeDiagnostic(errorMessage(error)),
    });
  }
}

/** Everything a message has besides its text, as chunks of a live message. */
function streamExtras(
  messageBody: Record<string, unknown>
): Array<Record<string, unknown>> {
  const chunks = (key: string, values: unknown) =>
    (Array.isArray(values) ? values : []).map(value => ({ [key]: value }));
  const elements = messageBody.elements as MessageElements | undefined;
  return [
    ...chunks('card', messageBody.cardsV2),
    ...chunks('citation', elements?.citations),
    ...chunks('citedSource', elements?.citedSources),
    ...chunks('accessoryWidget', messageBody.accessoryWidgets),
  ];
}

/**
 * Finish the live message with the reply. False means the caller still has to
 * post it: the live message is gone, or it cannot carry this reply. That is a
 * reply with an action response, or one written in the other markup syntax, which
 * is fixed when the live message starts.
 */
async function finishLiveReply(
  live: Pick<LiveProgress, 'finish' | 'discard' | 'markdown'> | undefined,
  spaceName: string,
  text: string,
  log: ReturnType<typeof createLogger>,
  markdown = false
): Promise<boolean> {
  if (!live) return false;
  const { messageBody, hasCards } =
    prepareGoogleChatMessage(spaceName, text, log, markdown);
  if (messageBody.actionResponse || live.markdown !== markdown) {
    await live.discard();
    return false;
  }
  const finished = await live.finish(
    String(messageBody.text),
    streamExtras(messageBody)
  );
  if (finished) {
    log.info('Response sent to Google Chat', {
      space: spaceName,
      responseLength: text.length,
      hasCards,
      live: true,
    });
  }
  return finished;
}

async function chatFileDependencies(
  log: ReturnType<typeof createLogger>
): Promise<ChatFileDependencies> {
  const chat = await getChatClient();
  return {
    log,
    open: async key => {
      const object = await s3Client.send(
        new GetObjectCommand({ Bucket: process.env.WORKSPACE_BUCKET, Key: key })
      );
      return {
        body: object.Body as Readable,
        bytes: object.ContentLength ?? Number.POSITIVE_INFINITY,
      };
    },
    upload: async (parent, file, body) => {
      const { data } = await chat.media.upload({
        parent,
        requestBody: { filename: file.name },
        media: { mimeType: file.contentType, body },
      });
      return { ...data };
    },
    post: async (parent, requestBody) => {
      await chat.spaces.messages.create({
        parent,
        messageReplyOption: 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD',
        requestBody,
      });
    },
  };
}

/** Record that a person has seen this version. False if that is already so. */
async function claimWhatsNew(
  user: AgentUser,
  version: string,
  log: ReturnType<typeof createLogger>
): Promise<boolean> {
  try {
    await dynamoClient.send(
      new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { googleIdentity: user.googleIdentity },
        UpdateExpression: 'SET whatsNewSeen = :version',
        ConditionExpression:
          'attribute_exists(googleIdentity) AND ' +
          '(attribute_not_exists(whatsNewSeen) OR whatsNewSeen < :version)',
        ExpressionAttributeValues: { ':version': version },
      })
    );
    log.info("What's new shown", { version });
    return true;
  } catch (error) {
    if ((error as { name?: string }).name !== 'ConditionalCheckFailedException') {
      log.warn("What's new could not be recorded, so it was not shown", {
        error: sanitizeDiagnostic(errorMessage(error)),
      });
    }
    return false;
  }
}

async function addWhatsNew(
  reply: string,
  user: AgentUser,
  result: AgentCoreResult,
  log: ReturnType<typeof createLogger>
): Promise<string> {
  if (!WHATS_NEW_NOTE_ENABLED || result.stopped) return reply;
  return withWhatsNew(reply, user, result.markdown === true, version =>
    claimWhatsNew(user, version, log)
  );
}

/** Best effort: the reply already links to the same files in Drive. */
async function attachReplyFiles(
  human: HumanMessage,
  user: AgentUser,
  files: ChatFile[] | undefined,
  reply: { text: string; markdown: boolean },
  log: ReturnType<typeof createLogger>
): Promise<void> {
  if (
    !files?.length ||
    human.chatEvent.space.type !== 'DM' ||
    !user.workspacePrefix ||
    !process.env.WORKSPACE_BUCKET
  ) {
    return;
  }
  // The text as it was posted: a long reply is cut, and can lose its link.
  const { messageBody } = prepareGoogleChatMessage(
    human.spaceName,
    reply.text,
    log,
    reply.markdown
  );
  if (isShownByDriveLink(files, String(messageBody.text))) {
    log.info('File not attached: Chat previews its Drive link');
    return;
  }
  try {
    await sendChatFiles(
      {
        spaceName: human.spaceName,
        threadName: human.threadName,
        workspacePrefix: user.workspacePrefix,
      },
      files,
      await chatFileDependencies(log)
    );
  } catch (error) {
    log.warn('Files could not be attached', {
      error: sanitizeDiagnostic(errorMessage(error)),
    });
  }
}

/**
 * Fetch Chat-uploaded attachment bytes into the agent's S3 workspace
 * (issue #1138 F1 byte-fetch). Drive files are deliberately NOT fetched —
 * the drive.file scope barrier is a design decision; only content the user
 * pushed directly into the conversation with the agent is delivered.
 *
 * For each `chat-upload` attachment, streams `media.download` (authorized by
 * the same `chat.bot` app credential used to send responses) into
 * `s3://$WORKSPACE_BUCKET/<workspacePrefix>/attachments/...` via multipart
 * upload, so even large uploads never buffer fully in Lambda memory (Chat's
 * own per-file ceiling is 200 MB). On success the attachment gains a
 * `workspacePath`; the container pulls exactly that key into the microVM
 * before the turn. Failures are logged and leave the attachment without a
 * `workspacePath` — the prompt header then tells the agent the file could
 * not be downloaded, instead of silently pretending it doesn't exist.
 *
 * Mutates the passed attachments in place. Never throws: a fetch failure
 * must not take down the whole turn — the message text still flows.
 */
async function fetchChatUploads(
  attachments: AgentAttachment[],
  workspacePrefix: string,
  log: ReturnType<typeof createLogger>,
  messageName = '',
  messageCreatedAt = ''
): Promise<void> {
  const uploads = attachments.filter(
    (a) => a.source === 'chat-upload' && a.attachmentResourceName
  );
  if (uploads.length === 0 || !workspacePrefix) return;

  const bucket = process.env.WORKSPACE_BUCKET || '';
  if (!bucket) {
    log.warn('WORKSPACE_BUCKET not configured — Chat uploads not fetched', {
      count: uploads.length,
    });
    return;
  }

  let chatClient: Awaited<ReturnType<typeof getChatClient>>;
  try {
    chatClient = await getChatClient();
  } catch (error) {
    log.error('Chat client unavailable — Chat uploads not fetched', {
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }

  for (const [index, att] of uploads.entries()) {
    const startedAt = Date.now();
    try {
      // `alt: 'media'` returns the raw bytes; responseType 'stream' keeps
      // them as a Readable instead of buffering the whole file.
      const download = await chatClient.media.download(
        { resourceName: att.attachmentResourceName as string, alt: 'media' },
        { responseType: 'stream' }
      );
      const parsedCreateTime = new Date(messageCreatedAt);
      const stableCreateTime = Number.isNaN(parsedCreateTime.getTime())
        ? new Date(0)
        : parsedCreateTime;
      const messageIdentity = crypto
        .createHash('sha256')
        .update(
          `${messageName}\0${att.attachmentResourceName ?? ''}\0${index}`
        )
        .digest('hex')
        .slice(0, 16);
      const workspacePath = buildWorkspacePath(
        att.name,
        index,
        stableCreateTime,
        messageIdentity
      );
      const upload = new Upload({
        client: s3Client,
        params: {
          Bucket: bucket,
          Key: `${workspacePrefix}/${workspacePath}`,
          Body: download.data as unknown as Readable,
          ...(att.mimeType ? { ContentType: att.mimeType } : {}),
        },
      });
      await upload.done();
      att.workspacePath = workspacePath;
      log.info('Chat upload fetched to agent workspace', {
        name: att.name,
        mimeType: att.mimeType,
        workspacePath,
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      log.error('Chat upload fetch failed — forwarding metadata only', {
        name: att.name,
        durationMs: Date.now() - startedAt,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * Promote a deadline-expired turn to a background ECS job (#1138).
 *
 * Called when a MESSAGE turn returns ChatDeadlineExpired(Partial): instead
 * of posting the failure-framed partial, the router pre-acquires a
 * `kind='job'` session lock, launches the job-runner Fargate task with a
 * JOB_PAYLOAD env override, and posts a background ack. The runner resumes
 * the SAME AgentCore session with a 2-hour deadline and posts the final
 * answer when done.
 *
 * Returns true when the job launched or RunTask acceptance is uncertain, so
 * the caller never starts overlapping fallback work. Returns false only when
 * configuration, lock contention, payload validation, or an explicit service
 * rejection proves no task was accepted.
 */
interface JobPromotionInput {
  /** Immutable source-message identity used for ECS idempotency. */
  promotionId: string;
  reason: PromotionReason;
  /** Build-rotated AgentCore runtime affinity identity. */
  sessionId: string;
  /** Deployment-stable owner workspace mutex. */
  workspaceLockId: string;
  /** OpenClaw transcript identity for the originating Chat space/thread. */
  conversationSessionId?: string;
  userEmail: string;
  googleIdentity: string;
  displayName: string;
  workspacePrefix: string;
  spaceName: string;
  threadName?: string;
  isDM: boolean;
  originalPrompt: string;
  acknowledgementPrefix?: string;
  responsePrefix?: string;
}

interface JobPromotionConfig {
  clusterArn: string;
  taskDefArn: string;
  subnets: string[];
  securityGroup: string;
  containerName: string;
}

function getJobPromotionConfig(): JobPromotionConfig | null {
  const config: JobPromotionConfig = {
    clusterArn: process.env.JOB_CLUSTER_ARN || '',
    taskDefArn: process.env.JOB_TASK_DEF_ARN || '',
    subnets: (process.env.JOB_SUBNETS || '').split(',').filter(Boolean),
    securityGroup: process.env.JOB_SECURITY_GROUP || '',
    containerName: process.env.JOB_CONTAINER_NAME || 'job-runner',
  };
  const requiredValues = [
    config.clusterArn,
    config.taskDefArn,
    config.securityGroup,
  ];
  return requiredValues.some(value => value.length === 0) ||
    config.subnets.length === 0
    ? null
    : config;
}

function promotedJobRunTaskCommand(
  config: JobPromotionConfig,
  payload: string,
  clientToken: string
): RunTaskCommand {
  return new RunTaskCommand({
    clientToken,
    cluster: config.clusterArn,
    taskDefinition: config.taskDefArn,
    launchType: 'FARGATE',
    count: 1,
    startedBy: 'agent-router-promotion',
    networkConfiguration: {
      awsvpcConfiguration: {
        subnets: config.subnets,
        securityGroups: [config.securityGroup],
        assignPublicIp: 'DISABLED',
      },
    },
    overrides: {
      containerOverrides: [
        {
          name: config.containerName,
          environment: [{ name: 'JOB_PAYLOAD', value: payload }],
        },
      ],
    },
  });
}

async function runPromotedJob(
  config: JobPromotionConfig,
  payload: string,
  clientToken: string
): Promise<string> {
  const result = await ecsClient.send(
    promotedJobRunTaskCommand(config, payload, clientToken)
  );
  const taskArn = result.tasks?.[0]?.taskArn;
  if (taskArn) return taskArn;
  if (result.failures?.length) {
    const failureSummary = result.failures
      .map(failure =>
        `${failure.reason ?? 'unknown'}${
          failure.detail ? ` (${failure.detail})` : ''
        }`
      )
      .join('; ');
    throw new DefiniteRunTaskFailure(
      `RunTask failures: ${failureSummary}`
    );
  }
  throw new AmbiguousRunTaskFailure(
    'RunTask returned without a task ARN or explicit failure'
  );
}

class DefiniteRunTaskFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DefiniteRunTaskFailure';
  }
}

class AmbiguousRunTaskFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AmbiguousRunTaskFailure';
  }
}

type RunTaskFailureCertainty = 'definite' | 'ambiguous';

const DEFINITE_RUN_TASK_ERROR_NAMES = new Set([
  'AccessDeniedException',
  'ClientException',
  'ClusterNotFoundException',
  'InvalidParameterException',
  'PlatformTaskDefinitionIncompatibilityException',
  'PlatformUnknownException',
  'SerializationException',
  'UnsupportedFeatureException',
  'ValidationException',
]);
const DEFINITE_RUN_TASK_HTTP_STATUSES = new Set([401, 403, 404, 429]);
const RUN_TASK_THROTTLE_ERROR_NAMES = new Set([
  'ThrottlingException',
  'TooManyRequestsException',
]);
const RUN_TASK_THROTTLE_HTTP_STATUSES = new Set([400, 429]);
const RUN_TASK_AMBIGUOUS_ATTEMPTS = 2;

function runTaskFailureCertainty(error: unknown): RunTaskFailureCertainty {
  if (error instanceof DefiniteRunTaskFailure) return 'definite';
  if (error instanceof AmbiguousRunTaskFailure) return 'ambiguous';
  const details = error as {
    name?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  } | null;
  const name = typeof details?.name === 'string' ? details.name : '';
  if (DEFINITE_RUN_TASK_ERROR_NAMES.has(name)) return 'definite';
  const rawStatus = details?.$metadata?.httpStatusCode;
  const status = typeof rawStatus === 'number' ? rawStatus : undefined;
  const explicitThrottle =
    RUN_TASK_THROTTLE_ERROR_NAMES.has(name) &&
    status !== undefined &&
    RUN_TASK_THROTTLE_HTTP_STATUSES.has(status);
  if (
    explicitThrottle ||
    (status !== undefined &&
      DEFINITE_RUN_TASK_HTTP_STATUSES.has(status))
  ) {
    // These are explicit client/auth/throttling rejections. In particular,
    // a 429 means ECS declined the request; no task was accepted.
    return 'definite';
  }
  // Timeouts, disconnects, conflicts, 5xx responses, and unknown SDK errors
  // cannot prove whether ECS accepted the task before the caller lost contact.
  return 'ambiguous';
}

function jobPromotionIdentity(
  input: Pick<
    JobPromotionInput,
    'promotionId' | 'reason' | 'workspaceLockId'
  >
): { clientToken: string; lockToken: string } {
  const digest = crypto
    .createHash('sha256')
    .update(
      `${input.workspaceLockId}\0${input.promotionId}\0${input.reason}`
    )
    .digest('hex');
  return {
    // ECS RunTask accepts at most 64 visible ASCII characters.
    clientToken: `agent-job-${digest.slice(0, 54)}`,
    // JOB_PAYLOAD is part of RunTask's idempotency comparison, so its DDB
    // token must be stable across delivery retries too.
    lockToken: `job-${digest}`,
  };
}

interface JobPromotionDependencies {
  getConfig(): JobPromotionConfig | null;
  getRuntimeId(): string;
  acquireLock(
    workspaceLockId: string,
    requestedLockToken: string,
    log: ReturnType<typeof createLogger>
  ): Promise<string | null>;
  releaseLock(
    workspaceLockId: string,
    lockToken: string,
    log: ReturnType<typeof createLogger>
  ): Promise<void>;
  runJob(
    config: JobPromotionConfig,
    payload: string,
    clientToken: string
  ): Promise<string>;
  sendResponse: typeof sendGoogleChatResponse;
}

/**
 * How long a job waits for the person's other chats to finish. The turn it
 * replaces has used up to 550 of the router's 900 seconds by then.
 */
const JOB_WAIT_FOR_CHATS_MS = 120_000;
const JOB_WAIT_POLL_MS = 5_000;

/**
 * Take the workspace for a background job. Other chats may still be running:
 * then let no more join, and wait for them.
 */
async function acquireWorkspaceForJob(
  acquire: () => Promise<string | null>,
  closeToJoins: () => Promise<boolean>,
  wait: (ms: number) => Promise<unknown> = ms =>
    new Promise(resolve => setTimeout(resolve, ms))
): Promise<string | null> {
  for (let waited = 0; ; waited += JOB_WAIT_POLL_MS) {
    const lockToken = await acquire();
    if (lockToken !== null || waited >= JOB_WAIT_FOR_CHATS_MS) return lockToken;
    // Each time, because a new group of chats can take a workspace that came
    // free between two tries.
    if (!(await closeToJoins())) return acquire();
    await wait(JOB_WAIT_POLL_MS);
  }
}

const jobPromotionDependencies: JobPromotionDependencies = {
  getConfig: getJobPromotionConfig,
  getRuntimeId: () =>
    process.env.AGENTCORE_RUNTIME_ID || cachedRuntimeId || '',
  acquireLock: (workspaceLockId, requestedLockToken, log) =>
    acquireWorkspaceForJob(
      () =>
        tryAcquireSessionLock(
          workspaceLockId,
          log,
          'job',
          undefined,
          requestedLockToken
        ),
      () => closeWorkspaceToJoins(workspaceLockId, sharedWorkspaceOptions(log))
    ),
  releaseLock: releaseSessionLock,
  runJob: runPromotedJob,
  sendResponse: sendGoogleChatResponse,
};

function promotionAcknowledgement(
  input: JobPromotionInput,
  launchAmbiguous: boolean
): string {
  const prefix =
    input.acknowledgementPrefix ?? input.responsePrefix ?? '';
  return launchAmbiguous
    ? prefix +
        '⏳ The background handoff is still being confirmed. I protected this ' +
        'workspace from overlapping work and will post here if the job started.'
    : prefix +
        '⏳ This is taking longer than one pass allows — I\'ve moved it to a ' +
        'background job and will post the result here when it\'s done.';
}

async function sendPromotionAcknowledgement(
  input: JobPromotionInput,
  launchAmbiguous: boolean,
  log: ReturnType<typeof createLogger>,
  dependencies: JobPromotionDependencies
): Promise<void> {
  try {
    await dependencies.sendResponse(
      input.spaceName,
      input.threadName,
      promotionAcknowledgement(input, launchAmbiguous),
      log,
      jobChatDeliveryContext(input, true)
    );
  } catch (error) {
    // Once RunTask is accepted or uncertain, Chat delivery must not roll back
    // the workspace lock or trigger an overlapping fallback turn.
    log.error('Background promotion acknowledgement delivery failed', {
      launchAmbiguous,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function promoteToJobWithDependencies(
  input: JobPromotionInput,
  log: ReturnType<typeof createLogger>,
  dependencies: JobPromotionDependencies
): Promise<boolean> {
  const config = dependencies.getConfig();
  if (!config) {
    log.warn('Job promotion not configured — falling back to failure frame');
    return false;
  }

  const runtimeId = dependencies.getRuntimeId();
  if (!runtimeId) {
    log.warn('Job promotion aborted — no resolved AgentCore runtime id');
    return false;
  }

  const identity = jobPromotionIdentity(input);
  // Pre-acquire the job lock so there is no unlocked gap between promotion
  // and the runner's first renewal (~60s task cold start). If someone else
  // grabbed the session in the meantime, skip promotion.
  const jobLockToken = await dependencies.acquireLock(
    input.workspaceLockId,
    identity.lockToken,
    log
  );
  if (jobLockToken === null) {
    log.warn('Job promotion aborted — session lock contended');
    return false;
  }

  let payload: string;
  try {
    payload = buildJobPayload({
      reason: input.reason,
      sessionId: input.sessionId,
      workspaceLockId: input.workspaceLockId,
      conversationSessionId: input.conversationSessionId,
      lockToken: jobLockToken,
      runtimeId,
      userEmail: input.userEmail,
      googleIdentity: input.googleIdentity,
      displayName: input.displayName,
      workspacePrefix: input.workspacePrefix,
      spaceName: input.spaceName,
      threadName: input.threadName,
      isDM: input.isDM,
      originalPrompt: input.originalPrompt,
      responsePrefix: input.responsePrefix,
    });
  } catch (error) {
    // Payload/configuration failures happen before RunTask and are therefore
    // safe to roll back.
    await dependencies.releaseLock(
      input.workspaceLockId,
      jobLockToken,
      log
    );
    log.error('Job promotion rejected before RunTask', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }

  let taskArn: string | undefined;
  let launchError: unknown;
  let sawAmbiguousOutcome = false;
  for (
    let attempt = 1;
    attempt <= RUN_TASK_AMBIGUOUS_ATTEMPTS;
    attempt += 1
  ) {
    try {
      taskArn = await dependencies.runJob(
        config,
        payload,
        identity.clientToken
      );
      launchError = undefined;
      break;
    } catch (error) {
      launchError = error;
      const certainty = runTaskFailureCertainty(error);
      if (certainty === 'definite' && !sawAmbiguousOutcome) {
        await dependencies.releaseLock(
          input.workspaceLockId,
          jobLockToken,
          log
        );
        log.error('Job promotion rejected by RunTask', {
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      }
      sawAmbiguousOutcome = true;
      if (attempt < RUN_TASK_AMBIGUOUS_ATTEMPTS) {
        log.warn('RunTask completion uncertain; retrying idempotently', {
          attempt,
          clientToken: identity.clientToken,
        });
      }
    }
  }

  if (!taskArn) {
    log.error('RunTask remained uncertain; retaining workspace lock', {
      error:
        launchError instanceof Error
          ? launchError.message
          : String(launchError),
      clientToken: identity.clientToken,
      attempts: RUN_TASK_AMBIGUOUS_ATTEMPTS,
    });
    await sendPromotionAcknowledgement(input, true, log, dependencies);
    return true;
  }

  await sendPromotionAcknowledgement(input, false, log, dependencies);
  log.info('Turn promoted to background job', {
    // Stable marker for the BackgroundPromotion metric filter (#1161). This
    // is a "platform compensating for model behavior" counter — its trend is
    // an input to Loop-2 instruction tuning, so it's a metric without an alarm.
    marker: 'BACKGROUND_PROMOTION',
    reason: input.reason,
    sessionId: input.sessionId,
    taskArn,
    clientToken: identity.clientToken,
  });
  return true;
}

async function promoteToJob(
  input: JobPromotionInput,
  log: ReturnType<typeof createLogger>
): Promise<boolean> {
  return promoteToJobWithDependencies(
    input,
    log,
    jobPromotionDependencies
  );
}

async function sendGoogleChatResponse(
  spaceName: string,
  threadName: string | undefined,
  text: string,
  log: ReturnType<typeof createLogger>,
  deliveryContext: ChatResponseDeliveryContext = {}
): Promise<ChatResponseDeliveryOutcome> {
  const retryableContext =
    deliveryContext.durableDelivery === true
      ? {
          ...deliveryContext,
          deliveryRequestId:
            deliveryContext.deliveryRequestId ?? crypto.randomUUID(),
        }
      : deliveryContext;
  // Normalize once, here, so the primary Chat call and the durable outbox carry
  // byte-identical content. Before this, the outbox received the raw reply and
  // its own envelope guard could reject a response the primary path had already
  // shortened and accepted — a silently dropped redelivery.
  const prepared = prepareGoogleChatMessage(
    spaceName,
    text,
    log,
    deliveryContext?.markdown
  );
  const input = {
    spaceName,
    threadName,
    text: prepared.deliverableText,
    deliveryContext: retryableContext,
  };
  try {
    const chatClient = await getChatClient();
    const outcome = await sendGoogleChatResponseWithDependencies(
      input,
      log,
      {
        createMessage: async request => {
          await chatClient.spaces.messages.create(request);
        },
        recordFailure,
      },
      prepared
    );
    if (
      outcome !== 'failed' ||
      retryableContext.durableDelivery !== true
    ) {
      return outcome;
    }
    await enqueueDeferredChatDelivery(input, log);
    return 'deferred';
  } catch (error) {
    if (retryableContext.durableDelivery !== true) throw error;
    try {
      await enqueueDeferredChatDelivery(input, log);
      return 'deferred';
    } catch (enqueueError) {
      log.error('Failed to enqueue completed Chat response for retry', {
        error: sanitizeDiagnostic(errorMessage(enqueueError)),
      });
      throw error;
    }
  }
}

interface ChatResponseDeliveryContext {
  isSharedSpace?: boolean;
  /** Queue this exact response for idempotent retry instead of rerunning AgentCore. */
  durableDelivery?: boolean;
  /** Stable Google Chat request id carried across delivery retries. */
  deliveryRequestId?: string;
  userId?: string;
  sessionId?: string;
  /** The text is Markdown for Chat to render, not Chat's own syntax. */
  markdown?: boolean;
}

interface ChatResponseInput {
  spaceName: string;
  threadName?: string;
  text: string;
  deliveryContext: ChatResponseDeliveryContext;
}

/**
 * The scheduled fire whose `deferred` run row this delivery resolves (#1890).
 * Present only on envelopes the cron queues for a scheduled post.
 */
interface DeferredScheduledRunRef {
  fireKey: string;
}

/**
 * Queued by the router to ITSELF when a deferred run's row could not be
 * settled inline — after the post landed, or on the final failed delivery
 * attempt — so the settlement retries durably on its own record (#1890).
 *
 * A separate kind, carrying no message text, rather than the delivery envelope with a
 * "settle only" flag: a router that predates this kind (a rollback, or an
 * instance mid-deploy) would drop an unknown flag and post the message again.
 * An unknown kind it cannot post at all.
 */
interface ScheduledRunSettlementEnvelope {
  kind: typeof SCHEDULED_RUN_SETTLEMENT_KIND;
  scheduledRun: DeferredScheduledRunRef;
  /** The outcome to record. `errorMessage` is present only with `error`. */
  status: 'success' | 'error';
  errorMessage?: string;
}

interface DeferredChatDeliveryEnvelope {
  kind: typeof CHAT_DELIVERY_ENVELOPE_KIND;
  spaceName: string;
  threadName?: string;
  text: string;
  deliveryContext: ChatResponseDeliveryContext;
  scheduledRun?: DeferredScheduledRunRef;
}

function isBoundedString(
  value: unknown,
  minLength: number,
  maxLength: number
): value is string {
  return (
    typeof value === 'string' &&
    value.length >= minLength &&
    value.length <= maxLength
  );
}

function strictObject(value: unknown): Record<string, unknown> | null {
  return value &&
    typeof value === 'object' &&
    !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>
): boolean {
  return Object.keys(value).every(key => allowed.has(key));
}

function validOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean';
}

function validOptionalBoundedString(
  value: unknown,
  maximumLength: number
): boolean {
  return (
    value === undefined ||
    isBoundedString(value, 1, maximumLength)
  );
}

const DEFERRED_CHAT_CONTEXT_KEYS = new Set([
  'isSharedSpace',
  // Accepted only so retry envelopes queued by the preceding deployment can
  // be delivered after rollout. These legacy routing hints are discarded:
  // delivery is always bound to the envelope's exact space + thread.
  'allowDmFallback',
  'durableDelivery',
  'deliveryRequestId',
  'senderGoogleIdentity',
  'userId',
  'sessionId',
  'markdown',
]);

function parseDeferredChatDeliveryContext(
  value: unknown
): ChatResponseDeliveryContext | null {
  const rawContext = strictObject(value);
  if (!rawContext) return null;
  if (!hasOnlyKeys(rawContext, DEFERRED_CHAT_CONTEXT_KEYS)) return null;
  if (rawContext.durableDelivery !== false) return null;
  if (!isBoundedString(rawContext.deliveryRequestId, 36, 36)) return null;
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      .test(rawContext.deliveryRequestId)
  ) {
    return null;
  }
  if (!validOptionalBoolean(rawContext.isSharedSpace)) return null;
  if (!validOptionalBoolean(rawContext.allowDmFallback)) return null;
  if (!validOptionalBoolean(rawContext.markdown)) return null;
  if (!validOptionalBoundedString(rawContext.senderGoogleIdentity, 512)) {
    return null;
  }
  if (!validOptionalBoundedString(rawContext.userId, 512)) return null;
  if (!validOptionalBoundedString(rawContext.sessionId, 256)) return null;
  return {
    isSharedSpace: rawContext.isSharedSpace === true,
    durableDelivery: false,
    deliveryRequestId: rawContext.deliveryRequestId,
    ...(typeof rawContext.userId === 'string'
      ? { userId: rawContext.userId }
      : {}),
    ...(typeof rawContext.sessionId === 'string'
      ? { sessionId: rawContext.sessionId }
      : {}),
    ...(rawContext.markdown === true ? { markdown: true } : {}),
  };
}

const DEFERRED_CHAT_ENVELOPE_KEYS = new Set([
  'kind',
  'spaceName',
  'threadName',
  'text',
  'deliveryContext',
  'scheduledRun',
]);

const DEFERRED_SCHEDULED_RUN_KEYS = new Set(['fireKey']);

/**
 * Strict parse of the optional scheduled-run reference.
 *
 * `null` means "absent or unusable" rather than throwing: a malformed
 * reference must not stop a reply the owner is waiting for. The row then stays
 * `deferred`, which is still a truthful non-success — never a false success.
 */
function parseDeferredScheduledRun(
  value: unknown
): DeferredScheduledRunRef | null {
  if (value === undefined) return null;
  const raw = strictObject(value);
  if (!raw) return null;
  if (!hasOnlyKeys(raw, DEFERRED_SCHEDULED_RUN_KEYS)) return null;
  // Matches agent_scheduled_runs.fire_key (VARCHAR(192)).
  return isBoundedString(raw.fireKey, 1, 192)
    ? { fireKey: raw.fireKey }
    : null;
}

function parseDeferredChatDelivery(
  body: string
): DeferredChatDeliveryEnvelope | null {
  if (
    Buffer.byteLength(body, 'utf8') >
    MAX_CHAT_DELIVERY_ENVELOPE_BYTES
  ) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const envelope = strictObject(parsed);
  if (!envelope) return null;
  if (!hasOnlyKeys(envelope, DEFERRED_CHAT_ENVELOPE_KEYS)) return null;
  if (envelope.kind !== CHAT_DELIVERY_ENVELOPE_KIND) return null;
  if (!isBoundedString(envelope.spaceName, 1, 512)) return null;
  if (!validOptionalBoundedString(envelope.threadName, 1024)) return null;
  if (!isBoundedString(envelope.text, 1, MAX_CHAT_DELIVERY_TEXT_CHARS)) {
    return null;
  }
  const deliveryContext = parseDeferredChatDeliveryContext(
    envelope.deliveryContext
  );
  if (!deliveryContext) return null;
  const scheduledRun = parseDeferredScheduledRun(envelope.scheduledRun);
  return {
    kind: CHAT_DELIVERY_ENVELOPE_KIND,
    spaceName: envelope.spaceName,
    ...(typeof envelope.threadName === 'string'
      ? { threadName: envelope.threadName }
      : {}),
    text: envelope.text,
    deliveryContext,
    ...(scheduledRun ? { scheduledRun } : {}),
  };
}

/**
 * Distinguish a malformed durable-delivery envelope from an ordinary Chat
 * event after strict parsing fails. Reserved envelopes must remain failed SQS
 * records so they can retry and ultimately reach the DLQ instead of being
 * acknowledged as TYPE_UNSPECIFIED Chat events.
 */
function hasDeferredChatDeliveryKind(body: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  return strictObject(parsed)?.kind === CHAT_DELIVERY_ENVELOPE_KIND;
}

function parseDeferredChatDeliveryRecord(
  body: string
): DeferredChatDeliveryEnvelope | null {
  const delivery = parseDeferredChatDelivery(body);
  if (delivery) return delivery;
  if (hasDeferredChatDeliveryKind(body)) {
    throw new ChatDeliveryRetryError(
      'Malformed durable Chat delivery envelope'
    );
  }
  return null;
}

/**
 * Serialize the durable-delivery envelope for an already-normalized reply.
 * Exposed for tests: the outbox's bounds have to stay wide enough for anything
 * the primary Chat path accepted.
 */
function buildDeferredChatDeliveryEnvelope(
  input: ChatResponseInput,
  requestId: string
): string {
  const envelope: DeferredChatDeliveryEnvelope = {
    kind: CHAT_DELIVERY_ENVELOPE_KIND,
    spaceName: input.spaceName,
    ...(input.threadName ? { threadName: input.threadName } : {}),
    text: input.text,
    deliveryContext: {
      ...input.deliveryContext,
      durableDelivery: false,
      deliveryRequestId: requestId,
    },
  };
  const messageBody = JSON.stringify(envelope);
  if (
    Buffer.byteLength(messageBody, 'utf8') >
    MAX_CHAT_DELIVERY_ENVELOPE_BYTES
  ) {
    throw new Error('Durable Chat delivery envelope is too large');
  }
  return messageBody;
}

async function sendToRouterQueueWithRetry(
  request: ConstructorParameters<typeof SendMessageCommand>[0]
): Promise<void> {
  let lastError: unknown;
  for (const delayMs of [0, 250, 750]) {
    if (delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    try {
      await sqsClient.send(new SendMessageCommand(request));
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

const SCHEDULED_RUN_SETTLEMENT_KEYS = new Set([
  'kind',
  'scheduledRun',
  'status',
  'errorMessage',
]);

/**
 * `null` for any body that is not this kind. A body that claims the kind but
 * is malformed throws, so it retries and dead-letters visibly instead of
 * falling through to the Chat event parser and being acknowledged.
 */
function parseScheduledRunSettlementRecord(
  body: string
): ScheduledRunSettlementEnvelope | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const envelope = strictObject(parsed);
  if (envelope?.kind !== SCHEDULED_RUN_SETTLEMENT_KIND) return null;
  const scheduledRun = hasOnlyKeys(envelope, SCHEDULED_RUN_SETTLEMENT_KEYS)
    ? parseDeferredScheduledRun(envelope.scheduledRun)
    : null;
  const { status, errorMessage } = envelope;
  if (scheduledRun && status === 'success' && errorMessage === undefined) {
    return { kind: SCHEDULED_RUN_SETTLEMENT_KIND, scheduledRun, status };
  }
  if (
    scheduledRun &&
    status === 'error' &&
    isBoundedString(errorMessage, 1, 4000)
  ) {
    return {
      kind: SCHEDULED_RUN_SETTLEMENT_KIND,
      scheduledRun,
      status,
      errorMessage,
    };
  }
  throw new ChatDeliveryRetryError(
    'Malformed scheduled-run settlement envelope'
  );
}

/**
 * Hand a settlement that could not be made inline to its own retrying SQS
 * record: `success` after a post landed, or `error` on the final failed
 * delivery attempt — the two points after which the delivery record itself
 * can no longer settle the row (one would post again, the other dead-letters).
 *
 * NEVER throws: on the success path a throw would post the message again. If
 * even the queue is unavailable the only honest remainder is a loud log, and
 * the row stays `deferred` — never a false success.
 */
async function enqueueDeferredSettlement(
  delivery: Pick<DeferredChatDeliveryEnvelope, 'scheduledRun'>,
  log: ReturnType<typeof createLogger>,
  outcome:
    | { status: 'success' }
    | { status: 'error'; errorMessage: string } = { status: 'success' }
): Promise<void> {
  const scheduledRun = delivery.scheduledRun;
  if (!scheduledRun) return;
  const { fireKey } = scheduledRun;
  const queueUrl = process.env.ROUTER_QUEUE_URL;
  if (!queueUrl) {
    log.error('Cannot queue the settlement of a deferred scheduled run', {
      fireKey,
      status: outcome.status,
      reason: 'ROUTER_QUEUE_URL is not configured',
    });
    return;
  }
  const envelope: ScheduledRunSettlementEnvelope = {
    kind: SCHEDULED_RUN_SETTLEMENT_KIND,
    scheduledRun: { fireKey },
    ...(outcome.status === 'error'
      ? {
          status: 'error',
          errorMessage: sanitizeDiagnostic(outcome.errorMessage, 4000),
        }
      : { status: 'success' }),
  };
  try {
    await sendToRouterQueueWithRetry({
      QueueUrl: queueUrl,
      MessageBody: JSON.stringify(envelope),
      DelaySeconds: 15,
    });
    log.warn('Queued settlement for a deferred scheduled run', {
      fireKey,
      status: outcome.status,
    });
  } catch (error) {
    log.error('Cannot queue the settlement of a deferred scheduled run', {
      fireKey,
      status: outcome.status,
      error: sanitizeDiagnostic(errorMessage(error)),
    });
  }
}

async function enqueueDeferredChatDelivery(
  input: ChatResponseInput,
  log: ReturnType<typeof createLogger>
): Promise<void> {
  const queueUrl = process.env.ROUTER_QUEUE_URL;
  if (!queueUrl) {
    throw new Error('ROUTER_QUEUE_URL is not configured');
  }
  const requestId = input.deliveryContext.deliveryRequestId;
  if (!requestId) {
    throw new Error('Durable Chat delivery requires a request id');
  }
  const messageBody = buildDeferredChatDeliveryEnvelope(input, requestId);
  await sendToRouterQueueWithRetry({
    QueueUrl: queueUrl,
    MessageBody: messageBody,
    DelaySeconds: 15,
  });
  log.warn('Queued completed Chat response for durable delivery retry', {
    spaceName: input.spaceName,
    hasThread: Boolean(input.threadName),
    deliveryRequestId: requestId,
  });
}

type ChatResponseDeliveryOutcome =
  | 'delivered'
  | 'deferred'
  | 'failed';

interface ChatMessageCreateRequest {
  parent: string;
  requestBody: Record<string, unknown>;
  requestId?: string;
  messageReplyOption?: 'REPLY_MESSAGE_OR_FAIL';
}

interface ChatResponseDependencies {
  createMessage(request: ChatMessageCreateRequest): Promise<void>;
  recordFailure(
    params: FailureRecordParams,
    log: ReturnType<typeof createLogger>
  ): Promise<void>;
}

function errorStatusCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const candidate = error as Record<string, unknown>;
  const response =
    typeof candidate.response === 'object' && candidate.response !== null
      ? (candidate.response as Record<string, unknown>)
      : undefined;
  for (const value of [
    candidate.code,
    candidate.status,
    response?.status,
  ]) {
    const parsed =
      typeof value === 'number'
        ? value
        : typeof value === 'string'
          ? Number.parseInt(value, 10)
          : Number.NaN;
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function isChatPostPermissionDenied(error: unknown): boolean {
  return errorStatusCode(error) === 403;
}

/**
 * A reply whose target THREAD no longer resolves. Google answers
 * `REPLY_MESSAGE_OR_FAIL` against a deleted/unreachable thread with 404
 * "Requested entity was not found."
 *
 * The space itself is usually still fine, so this is recoverable by posting to
 * the space instead of the thread — see the rebind in
 * sendGoogleChatResponseWithDependencies.
 */
function isChatThreadNotFound(error: unknown): boolean {
  return errorStatusCode(error) === 404;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface PreparedGoogleChatMessage {
  messageBody: Record<string, unknown>;
  hasCards: boolean;
  hasAccessoryWidgets: boolean;
  /** True when prose was dropped to fit Google Chat's per-message budget. */
  truncated: boolean;
  /**
   * The canonical reply for the durable outbox: the already-fitted prose with
   * any rich envelope re-wrapped, so a retry re-extracts the identical body.
   * Running `prepareGoogleChatMessage` over this value is a no-op.
   */
  deliverableText: string;
}

/** The parts of an envelope Google gets. Everything else in it is dropped. */
function forwardedParts(envelope: RichEnvelope | null): Record<string, unknown> {
  return withClickTopic({
    ...(envelope?.cardsV2 ? { cardsV2: envelope.cardsV2 } : {}),
    ...(envelope?.accessoryWidgets
      ? { accessoryWidgets: envelope.accessoryWidgets }
      : {}),
    ...(envelope?.actionResponse
      ? { actionResponse: envelope.actionResponse }
      : {}),
  });
}

/**
 * Fit a Markdown reply, adding the sources its footnotes name to `richParts`.
 * `queued` holds them already when this is a retry from the delivery queue.
 */
function fitCitedText(
  prose: string,
  richParts: Record<string, unknown>,
  queued: unknown
): ReturnType<typeof fitChatMessageText> {
  const cited = citeSources(prose);
  const elements = cited.elements ?? safeElements(queued);
  if (!elements) return fitChatMessageText(prose, richParts);
  richParts.elements = elements;
  const fitted = fitChatMessageText(cited.text, richParts);
  if (!fitted.truncated) return fitted;
  // A cut could land inside a citation tag, so keep only the links below.
  richParts.elements = { citedSources: elements.citedSources };
  return fitChatMessageText(withoutCitationTags(cited.text), richParts);
}

/**
 * Build the `spaces.messages.create` request body for an agent reply.
 *
 * This is the **only** place the router shortens a reply. Ordering matters: the
 * rich envelope has to come out before anything is cut, or a long reply that
 * carries a card gets its closing sentinel chopped off and the user sees raw
 * JSON instead of a card (`rich_envelope_malformed`). Truncation then happens
 * against Google's real 32,000-**byte** request budget, with the card payload
 * reserved out of it.
 */
function prepareGoogleChatMessage(
  spaceName: string,
  text: string,
  log: ReturnType<typeof createLogger>,
  markdown = false
): PreparedGoogleChatMessage {
  // Pull a rich-output envelope out of the agent reply, if one is present.
  // The envelope carries cardsV2 / accessoryWidgets the chat-card / chat-chart
  // skills produced. Remaining prose becomes the message's `text` field
  // (notification preview + fallback for clients that don't render cards).
  const { envelope, remaining, malformed } = extractRichEnvelope(text);
  if (malformed) {
    log.warn('rich_envelope_malformed — sending plain text', {
      space: spaceName,
      preview: text.slice(0, 200),
    });
  }

  const richParts = forwardedParts(envelope);
  // Google Chat requires `text` non-empty for notification previews, even when
  // cardsV2 carries the visible payload. Prefer the agent's prose, then the
  // explicit textFallback, then a generic placeholder.
  // `remaining` arrives trimmed; trim the fallback too so re-preparing
  // `deliverableText` yields the identical body (extraction trims the prose it
  // returns, and the outbox re-runs this function on retry).
  const prose = envelope
    ? remaining || envelope.textFallback?.trim() || 'Rich response'
    : remaining || text;
  // Cards count against the same 32,000-byte request budget as the text field.
  const fitted = markdown
    ? fitCitedText(prose, richParts, envelope?.elements)
    : fitChatMessageText(prose, richParts);
  if (fitted.truncated) {
    log.warn('chat_text_truncated_at_cap', {
      space: spaceName,
      originalBytes: fitted.originalBytes,
      deliveredBytes: fitted.deliveredBytes,
      reservedBytes: fitted.reservedBytes,
      budgetExhausted: fitted.budgetExhausted,
      hasCards: Boolean(envelope?.cardsV2),
    });
  }

  return {
    messageBody: { ...richParts, text: fitted.text },
    hasCards: Boolean(envelope?.cardsV2),
    hasAccessoryWidgets: Boolean(envelope?.accessoryWidgets),
    truncated: fitted.truncated,
    deliverableText: recomposeRichText(fitted.text, richParts),
  };
}

async function recordInPlaceChatDeliveryFailure(
  input: ChatResponseInput,
  error: unknown,
  log: ReturnType<typeof createLogger>,
  dependencies: ChatResponseDependencies,
  options: { attemptedRebind?: boolean } = {}
): Promise<void> {
  // `channelRebound` reports whether we actually fell back to the space. It was
  // hardcoded false while no rebind existed; it is now the real outcome, so a
  // row that still says false means the thread was never the problem.
  const channelRebound = options.attemptedRebind === true;
  const permissionDenied = isChatPostPermissionDenied(error);
  const completedResponse =
    typeof input.deliveryContext.deliveryRequestId === 'string';
  const errorClass = permissionDenied
    ? 'ChatPostPermissionDenied'
    : completedResponse
      ? 'ChatResponseDeliveryFailed'
      : 'ChatLifecycleNoticeDeliveryFailed';
  const phase = completedResponse
    ? 'google_chat_response'
    : 'google_chat_lifecycle_notice';
  log[completedResponse ? 'error' : 'warn'](
    'Google Chat delivery failed in its originating space/thread',
    {
    space: input.spaceName,
    ...(input.threadName ? { thread: input.threadName } : {}),
    errorClass,
    retryInPlace: completedResponse,
    channelRebound,
    }
  );
  await dependencies.recordFailure(
    {
      source: 'router',
      severity: completedResponse ? 'error' : 'warn',
      ...(completedResponse ? {} : { alert: false }),
      userId: input.deliveryContext.userId,
      sessionId: input.deliveryContext.sessionId,
      errorClass,
      errorMessage: sanitizeDiagnostic(errorMessage(error)),
      context: {
        phase,
        spaceName: input.spaceName,
        ...(input.threadName ? { threadName: input.threadName } : {}),
        retryInPlace: completedResponse,
        channelRebound,
      },
    },
    log
  );
}

/**
 * Post a message. If Chat refuses it as malformed while it has sources or
 * buttons, post it once more without them: the answer matters more.
 */
async function createMessageOrPlain(
  request: ChatMessageCreateRequest,
  dependencies: Pick<ChatResponseDependencies, 'createMessage'>,
  log: ReturnType<typeof createLogger>
): Promise<void> {
  try {
    await dependencies.createMessage(request);
  } catch (error) {
    const { elements, accessoryWidgets, ...plain } =
      request.requestBody as Record<string, unknown>;
    if (errorStatusCode(error) !== 400 || !(elements || accessoryWidgets)) {
      throw error;
    }
    log.warn('Chat refused the reply; posting it without sources or buttons', {
      hasSources: Boolean(elements),
      hasButtons: Boolean(accessoryWidgets),
      error: sanitizeDiagnostic(errorMessage(error)),
    });
    await dependencies.createMessage({
      ...request,
      requestBody: {
        ...plain,
        text: withoutCitationTags(String(plain.text ?? '')),
      },
    });
  }
}

async function sendGoogleChatResponseWithDependencies(
  input: ChatResponseInput,
  log: ReturnType<typeof createLogger>,
  dependencies: ChatResponseDependencies,
  /**
   * Reuse of the caller's already-normalized request body. Recomputing it is
   * safe (preparation is idempotent over `deliverableText`) but would log the
   * truncation warning twice for one delivery.
   */
  preparedMessage?: PreparedGoogleChatMessage
): Promise<ChatResponseDeliveryOutcome> {
  const { spaceName, threadName, text, deliveryContext } = input;
  const prepared =
    preparedMessage ??
    prepareGoogleChatMessage(spaceName, text, log, deliveryContext.markdown);
  const messageBody: Record<string, unknown> = {
    ...prepared.messageBody,
    // Left out, Chat uses the app's own default, which is Chat syntax today.
    ...(deliveryContext.markdown
      ? { markupSyntax: 'MARKUP_SYNTAX_MARKDOWN' }
      : {}),
    ...(threadName ? { thread: { name: threadName } } : {}),
  };
  const createRequest: ChatMessageCreateRequest = {
    parent: spaceName,
    requestBody: messageBody,
    ...(deliveryContext.deliveryRequestId
      ? { requestId: deliveryContext.deliveryRequestId }
      : {}),
    ...(threadName
      ? {
          messageReplyOption: 'REPLY_MESSAGE_OR_FAIL',
        }
      : {}),
  };
  let channelRebound = false;
  try {
    await createMessageOrPlain(createRequest, dependencies, log);
  } catch (error) {
    // The thread is gone but the space is not. Retrying the same threadName can
    // only fail the same way, so before 2026-08-05 a dead thread turned into a
    // redelivery storm — one thread produced 8 identical failures in 4 minutes
    // and the user never received the reply at all.
    //
    // Rebind to the space: drop the thread binding (and REPLY_MESSAGE_OR_FAIL
    // with it) so the answer lands as a new thread rather than being lost. Only
    // for a 404 on a threaded reply; an unthreaded post has nothing to rebind
    // to, and a 403 is a permission problem that reposting cannot fix.
    if (!threadName || !isChatThreadNotFound(error)) {
      await recordInPlaceChatDeliveryFailure(input, error, log, dependencies);
      return 'failed';
    }
    log.warn('Chat thread no longer resolves — rebinding to the space', {
      space: spaceName,
      thread: threadName,
    });
    const { thread: _thread, ...bodyWithoutThread } = messageBody;
    try {
      await dependencies.createMessage({
        parent: spaceName,
        requestBody: bodyWithoutThread,
        ...(deliveryContext.deliveryRequestId
          ? { requestId: deliveryContext.deliveryRequestId }
          : {}),
      });
      channelRebound = true;
    } catch (reboundError) {
      await recordInPlaceChatDeliveryFailure(
        input,
        reboundError,
        log,
        dependencies,
        { attemptedRebind: true }
      );
      return 'failed';
    }
  }

  log.info('Response sent to Google Chat', {
    space: spaceName,
    responseLength: text.length,
    responseBytes: utf8Bytes(text),
    truncatedAtCap: prepared.truncated,
    hasCards: prepared.hasCards,
    hasAccessoryWidgets: prepared.hasAccessoryWidgets,
    ...(channelRebound ? { channelRebound: true } : {}),
  });
  return 'delivered';
}

// ---------------------------------------------------------------------------
// Telemetry
// ---------------------------------------------------------------------------

/** Content text cap before truncation — 64KB matches the migration. */
const CONTENT_CHAR_CAP = 64_000;
/** Stringified JSON cap for tool args/result — 16KB matches the migration. */
const TOOL_JSON_CHAR_CAP = 16_000;

function truncateContent(text: string): { value: string; truncated: boolean } {
  if (text.length <= CONTENT_CHAR_CAP) return { value: text, truncated: false };
  return { value: text.slice(0, CONTENT_CHAR_CAP), truncated: true };
}

/**
 * Encode `value` as a JSON string for storage in a jsonb column. postgres.js
 * has a `sql.json()` helper but it expects a typed JSONValue and we're
 * working with `unknown` from the harness — easier to stringify ourselves
 * and let postgres.js pass it through verbatim into the jsonb column.
 */
function truncateJsonValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  let s: string;
  try {
    s = JSON.stringify(value);
  } catch {
    return JSON.stringify({ _truncated: true, error: 'JSON.stringify failed' });
  }
  if (s.length <= TOOL_JSON_CHAR_CAP) return s;
  return JSON.stringify({
    _truncated: true,
    preview: s.slice(0, TOOL_JSON_CHAR_CAP - 32),
  });
}

interface TelemetryToolCall {
  name: string;
  args: unknown;
  result: unknown;
  status: 'success' | 'error' | 'timeout';
  error_text: string | null;
  duration_ms: number;
  started_at: string;
  finished_at: string;
}

interface TelemetryParams {
  /** The row's id, when the reply was posted with buttons that carry it. */
  messageId?: string;
  userId: string;
  sessionId: string;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens?: number;
  usageCaptureComplete?: boolean | null;
  cacheWriteInputTokens?: number;
  latencyMs: number;
  modelCallCount?: number;
  durationMs?: number;
  nudged?: boolean;
  guardrailBlocked: boolean;
  spaceName: string;
  invokedBy?: string;
  agentOwnerId?: string;
  topic?: Topic | null;
  messages?: Array<{ role: string; content: string }>;
  toolCalls?: TelemetryToolCall[];
}

interface TelemetryDefaults {
  invokedBy: string | null;
  agentOwnerId: string | null;
  topic: Topic | null;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  usageCaptureComplete: boolean | null;
  modelCallCount: number;
  durationMs: number;
  nudged: boolean;
  totalTokens: number;
}

const MAX_MESSAGES_PER_TURN = 200;
const MAX_TOOLS_PER_TURN = 200;

function normalizeTelemetryParams(params: TelemetryParams): TelemetryDefaults {
  const cacheReadTokens = params.cacheReadInputTokens ?? 0;
  const cacheWriteTokens = params.cacheWriteInputTokens ?? 0;
  return {
    invokedBy: params.invokedBy ?? null,
    agentOwnerId: params.agentOwnerId ?? null,
    topic: params.topic ?? null,
    cacheReadTokens,
    cacheWriteTokens,
    // `??` not `||`: false is a meaningful value here and must survive.
    usageCaptureComplete: params.usageCaptureComplete ?? null,
    modelCallCount: params.modelCallCount ?? 0,
    durationMs: params.durationMs ?? 0,
    nudged: params.nudged ?? false,
    totalTokens:
      params.inputTokens +
      params.outputTokens +
      cacheReadTokens +
      cacheWriteTokens,
  };
}

async function insertTelemetrySummary(
  sql: postgres.Sql,
  params: TelemetryParams,
  defaults: TelemetryDefaults
): Promise<number | undefined> {
  const [messageRow] = await Promise.all([
    sql<{ id: number }[]>`INSERT INTO agent_messages
        (id, user_id, session_id, model, input_tokens, output_tokens,
         cache_read_input_tokens, cache_write_input_tokens,
         latency_ms, usage_capture_complete, model_call_count, duration_ms, nudged,
         guardrail_blocked, space_name, invoked_by, agent_owner_id, topic, created_at)
        OVERRIDING SYSTEM VALUE
        VALUES (COALESCE(CAST(${params.messageId ?? null} AS bigint),
                         nextval(pg_get_serial_sequence('agent_messages', 'id'))),
                ${params.userId}, ${params.sessionId}, ${params.model},
                ${params.inputTokens}, ${params.outputTokens},
                ${defaults.cacheReadTokens}, ${defaults.cacheWriteTokens},
                ${params.latencyMs}, ${defaults.usageCaptureComplete},
                ${defaults.modelCallCount}, ${defaults.durationMs}, ${defaults.nudged},
                ${params.guardrailBlocked},
                ${params.spaceName}, ${defaults.invokedBy}, ${defaults.agentOwnerId}, ${defaults.topic}, NOW())
        RETURNING id`,
    sql`INSERT INTO agent_sessions
        (user_id, session_id, session_start, total_messages, total_tokens, created_at, updated_at)
        VALUES (${params.userId}, ${params.sessionId}, NOW(), 1, ${defaults.totalTokens}, NOW(), NOW())
        ON CONFLICT (session_id) DO UPDATE SET
          total_messages = agent_sessions.total_messages + 1,
          total_tokens = agent_sessions.total_tokens + EXCLUDED.total_tokens,
          session_end = NOW()`,
  ]);
  return messageRow[0]?.id;
}

function buildMessageTelemetryWrites(
  sql: postgres.Sql,
  messageId: number,
  params: TelemetryParams,
  log: ReturnType<typeof createLogger>
): Promise<unknown>[] {
  const messages = params.messages ?? [];
  const cappedMessages = messages.slice(0, MAX_MESSAGES_PER_TURN);
  if (messages.length > MAX_MESSAGES_PER_TURN) {
    log.warn('Deep telemetry message cap hit — truncating', {
      actual: messages.length,
      cap: MAX_MESSAGES_PER_TURN,
      sessionId: params.sessionId,
    });
  }
  return cappedMessages.map(message => {
    const { value, truncated } = truncateContent(message.content);
    return sql`INSERT INTO agent_message_content
        (message_id, session_id, user_email, role, content_text, content_truncated, created_at)
        VALUES (${messageId}, ${params.sessionId}, ${params.userId},
                ${message.role}, ${value}, ${truncated}, NOW())`;
  });
}

function buildToolTelemetryWrites(
  sql: postgres.Sql,
  messageId: number,
  params: TelemetryParams,
  log: ReturnType<typeof createLogger>
): Promise<unknown>[] {
  const toolCalls = params.toolCalls ?? [];
  const cappedToolCalls = toolCalls.slice(0, MAX_TOOLS_PER_TURN);
  if (toolCalls.length > MAX_TOOLS_PER_TURN) {
    log.warn('Deep telemetry tool-call cap hit — truncating', {
      actual: toolCalls.length,
      cap: MAX_TOOLS_PER_TURN,
      sessionId: params.sessionId,
    });
  }
  return cappedToolCalls.map(toolCall =>
    sql`INSERT INTO agent_tool_invocations
        (message_id, session_id, user_email, tool_name, tool_args,
         tool_result, status, error_text, duration_ms, started_at, finished_at, created_at)
        VALUES (${messageId}, ${params.sessionId}, ${params.userId},
                ${toolCall.name},
                ${truncateJsonValue(toolCall.args)}::jsonb,
                ${truncateJsonValue(toolCall.result)}::jsonb,
                ${toolCall.status}, ${toolCall.error_text}, ${toolCall.duration_ms},
                ${toolCall.started_at}, ${toolCall.finished_at}, NOW())`
  );
}

async function writeDeepTelemetry(
  sql: postgres.Sql,
  messageId: number,
  params: TelemetryParams,
  log: ReturnType<typeof createLogger>
): Promise<void> {
  const writes = [
    ...buildMessageTelemetryWrites(sql, messageId, params, log),
    ...buildToolTelemetryWrites(sql, messageId, params, log),
  ];
  if (writes.length === 0) return;

  try {
    await Promise.all(writes);
  } catch (error) {
    log.error('Failed to write deep telemetry rows', {
      error: sanitizeDiagnostic(
        error instanceof Error ? error.message : String(error),
      ),
      messageId,
      contentCount: params.messages?.length ?? 0,
      toolCount: params.toolCalls?.length ?? 0,
    });
  }
}

/**
 * Take the id the next `agent_messages` row will use, so the reply's feedback
 * buttons can carry it. Undefined when the database can't say, and the reply
 * then goes out without buttons.
 */
async function reserveTelemetryMessageId(
  log: ReturnType<typeof createLogger>,
  getClient: typeof getDbClient = getDbClient
): Promise<string | undefined> {
  if (!DATABASE_HOST || !DATABASE_SECRET_ARN) return undefined;
  try {
    const sql = await getClient();
    const [row] = await sql<{ id: string }[]>`
      SELECT nextval(pg_get_serial_sequence('agent_messages', 'id')) AS id`;
    return row ? String(row.id) : undefined;
  } catch (error) {
    log.warn('Reply posted without feedback buttons', {
      error: sanitizeDiagnostic(errorMessage(error)),
    });
    return undefined;
  }
}

const FEEDBACK_RETRY_DELAY_MS = 2_000;

interface FeedbackDependencies {
  getDbClient: typeof getDbClient;
  request: CardAckRequest;
  retryDelayMs: number;
}

/**
 * Record a thumbs up or down and fill in the chosen one. Returns false when the
 * click was some other button. A failed vote is only logged: it is not worth
 * running the record again.
 */
async function handleFeedbackVote(
  event: GoogleChatEvent,
  log: ReturnType<typeof createLogger>,
  dependencies: FeedbackDependencies = {
    getDbClient,
    request: requestChatApi,
    retryDelayMs: FEEDBACK_RETRY_DELAY_MS,
  }
): Promise<boolean> {
  if (event.type !== 'CARD_CLICKED') return false;
  const vote = readFeedbackVote(event.action);
  if (!vote) return false;
  const voter = event.user?.email;
  const chatMessage = event.message?.name;
  if (!voter || !chatMessage) {
    log.warn('Feedback click without a person or a message');
    return true;
  }
  const save = async (): Promise<boolean> => {
    const sql = await dependencies.getDbClient();
    // Selecting the row means a person can only vote on their own answers.
    const saved = await sql`INSERT INTO agent_feedback
        (user_id, message_id, thumbs_up)
      SELECT user_id, id, ${vote.thumbsUp} FROM agent_messages
      WHERE id = CAST(${vote.messageId} AS bigint)
        AND LOWER(user_id) = LOWER(${voter})
      ON CONFLICT (user_id, message_id)
        DO UPDATE SET thumbs_up = EXCLUDED.thumbs_up
      RETURNING id`;
    return saved.length > 0;
  };
  try {
    let saved = await save();
    if (!saved) {
      // The answer's row is written just after the answer is posted.
      await new Promise(resolve =>
        setTimeout(resolve, dependencies.retryDelayMs)
      );
      saved = await save();
    }
    if (!saved) {
      log.warn('Feedback matched no answer of this person');
      return true;
    }
    log.info('Feedback recorded', { thumbsUp: vote.thumbsUp });
    await dependencies.request({
      method: 'PATCH',
      url: `https://chat.googleapis.com/v1/${chatMessage}?updateMask=accessoryWidgets`,
      body: {
        accessoryWidgets: feedbackWidgets(vote.messageId, vote.thumbsUp),
      },
    });
  } catch (error) {
    log.warn('Feedback could not be recorded or shown', {
      error: sanitizeDiagnostic(errorMessage(error)),
    });
  }
  return true;
}

async function logTelemetry(
  params: TelemetryParams,
  log: ReturnType<typeof createLogger>
): Promise<void> {
  if (!DATABASE_HOST || !DATABASE_SECRET_ARN) {
    log.warn('Database not configured, skipping telemetry');
    return;
  }

  try {
    const sql = await getDbClient();
    const defaults = normalizeTelemetryParams(params);
    const messageId = await insertTelemetrySummary(sql, params, defaults);
    if (messageId) await writeDeepTelemetry(sql, messageId, params, log);
  } catch (error) {
    // Telemetry failure should not affect user experience
    log.error('Failed to write telemetry', {
      error: sanitizeDiagnostic(
        error instanceof Error ? error.message : String(error),
      ),
    });
  }
}

async function writeScheduledRun(params: ScheduledRunWrite): Promise<void> {
  if (!DATABASE_HOST || !DATABASE_SECRET_ARN) {
    throw new Error('Database not configured for scheduled run telemetry');
  }
  const sql = await getDbClient();
  const errorMessage = params.errorMessage
    ? sanitizeDiagnostic(params.errorMessage, 4000)
    : null;
  if (params.scheduledRunId) {
    const updated = await sql`UPDATE agent_scheduled_runs
      SET schedule_name = ${params.scheduleName ?? null},
          fire_key = COALESCE(fire_key, ${params.fireKey ?? null}),
          input_tokens = input_tokens + ${params.inputTokens},
          output_tokens = output_tokens + ${params.outputTokens},
          latency_ms = latency_ms + ${params.latencyMs},
          status = ${params.status},
          error_message = ${errorMessage}
      WHERE id = CAST(${params.scheduledRunId} AS bigint)
        AND user_id = ${params.userEmail}
        AND schedule_id = ${params.scheduleId}
        AND session_id = ${params.sessionId}
        AND status = 'promoted'
      RETURNING id`;
    if (updated.length !== 1) {
      throw new Error(
        `Promoted scheduled run ${params.scheduledRunId} was not updateable`,
      );
    }
    return;
  }
  await sql`INSERT INTO agent_scheduled_runs
      (user_id, schedule_id, schedule_name, session_id,
       input_tokens, output_tokens, latency_ms, status, error_message, fire_key)
    VALUES (${params.userEmail}, ${params.scheduleId},
            ${params.scheduleName ?? null}, ${params.sessionId},
            ${params.inputTokens}, ${params.outputTokens},
            ${params.latencyMs}, ${params.status},
            ${errorMessage}, ${params.fireKey ?? null})`;
}

interface DeferredRunDependencies {
  databaseConfigured?: boolean;
  getDbClient?: typeof getDbClient;
}

/**
 * Settle the `deferred` run row the cron left when its own Chat post failed
 * and was queued here (#1890). Throws on a database error.
 *
 * Scoped to `status = 'deferred'`: a later redelivery, or a row the ECS
 * supervisor has already repaired, must not be rewritten. Idempotent, so a
 * duplicate SQS receive is harmless — the second update simply matches nothing.
 */
async function settleDeferredScheduledRun(
  reference: DeferredScheduledRunRef | undefined,
  status: 'success' | 'error',
  errorMessage: string | null,
  log: ReturnType<typeof createLogger>,
  dependencies: DeferredRunDependencies = {}
): Promise<void> {
  if (!reference) return;
  const configured =
    dependencies.databaseConfigured
    ?? Boolean(DATABASE_HOST && DATABASE_SECRET_ARN);
  if (!configured) return;
  const sql = await (dependencies.getDbClient ?? getDbClient)();
  const updated = await sql`UPDATE agent_scheduled_runs
    SET status = ${status},
        error_message = ${
          errorMessage ? sanitizeDiagnostic(errorMessage, 4000) : null
        }
    WHERE fire_key = ${reference.fireKey}
      AND status = 'deferred'
    RETURNING id`;
  log.info('Resolved a deferred scheduled run', {
    fireKey: reference.fireKey,
    status,
    // 0 is expected on a duplicate receive or after a supervisor repair.
    rowsUpdated: updated.length,
  });
}

/**
 * `settleDeferredScheduledRun` that NEVER throws, for the calls made right
 * after a Chat post has landed (or on the final failed attempt): a telemetry
 * error re-raised there would be retried and post the same message twice.
 *
 * Returns whether the row is settled — `false` only when the update failed,
 * so the caller can hand the settlement to a durable retry.
 */
async function resolveDeferredScheduledRun(
  reference: DeferredScheduledRunRef | undefined,
  status: 'success' | 'error',
  errorMessage: string | null,
  log: ReturnType<typeof createLogger>,
  dependencies: DeferredRunDependencies = {}
): Promise<boolean> {
  try {
    await settleDeferredScheduledRun(
      reference,
      status,
      errorMessage,
      log,
      dependencies
    );
    return true;
  } catch (error) {
    log.error('Failed to resolve a deferred scheduled run', {
      fireKey: reference?.fireKey,
      status,
      error: sanitizeDiagnostic(
        error instanceof Error ? error.message : String(error)
      ),
    });
    return false;
  }
}

// ---------------------------------------------------------------------------
// Failure capture (agent_failures)
// ---------------------------------------------------------------------------

/**
 * Persist a failure row in agent_failures. Never throws — failure-of-the-failure-writer
 * must not affect the user-facing flow. Logs to CloudWatch on insert error so the
 * original failure remains discoverable there.
 */
async function recordFailure(
  params: FailureRecordParams,
  log: ReturnType<typeof createLogger>
): Promise<void> {
  const logContext = {
    source: params.source,
    severity: params.severity,
    userId: params.userId ? sanitizeEmailForLog(params.userId) : null,
    sessionId: params.sessionId ?? null,
    errorClass: params.errorClass ?? null,
  };
  if (params.alert === false) {
    // Persist recovered policy outcomes for diagnostics without ticking the
    // AGENT_FAILURE_RECORD metric filter and production failure pager.
    log.warn('AGENT_DIAGNOSTIC_RECORD', logContext);
  } else {
    // Emit a structured CloudWatch line first so the metric filter ticks even
    // when the DB write fails. Keep AGENT_FAILURE_RECORD stable.
    log.error('AGENT_FAILURE_RECORD', logContext);
  }
  if (!DATABASE_HOST || !DATABASE_SECRET_ARN) {
    log.warn('Database not configured, skipping failure record');
    return;
  }
  try {
    const sql = await getDbClient();
    const truncate = (s: string | null | undefined, max: number) =>
      typeof s === 'string' ? s.slice(0, max) : null;
    const ctx = params.context ? JSON.stringify(params.context) : null;
    await sql`INSERT INTO agent_failures
        (source, severity, user_id, session_id, schedule_name, model,
         error_class, error_message, stack_excerpt, context, occurred_at)
        VALUES (${params.source}, ${params.severity},
                ${params.userId ?? null}, ${params.sessionId ?? null},
                ${params.scheduleName ?? null}, ${params.model ?? null},
                ${truncate(params.errorClass, 128)},
                ${truncate(params.errorMessage, 4000)},
                ${truncate(params.stackExcerpt, 4000)},
                ${ctx}::jsonb, NOW())`;
  } catch (error) {
    log.error('Failed to record agent failure', {
      error: sanitizeDiagnostic(
        error instanceof Error ? error.message : String(error),
      ),
      originalSource: params.source,
      originalSeverity: params.severity,
    });
  }
}

/**
 * Settle the harness's failure row after the turn was promoted to a job.
 *
 * The harness writes the row the moment the interactive clock runs out (or the
 * transcript overflows) — it cannot know that this Lambda is about to hand the
 * same request to the job runner on a 2-hour deadline and deliver the real
 * answer. Left alone, a designed, successful recovery reads as an
 * unacknowledged failure: in the week of 2026-08-21 EVERY promotable row in
 * prod had in fact been promoted within ~20 seconds — 10/10
 * ChatDeadlineExpired* and 4/4 ContextOverflow — 14 of that week's 35
 * hard-error rows describing turns the user got answered.
 *
 * The row is kept (the 550s ceiling and the overflow rate are both worth
 * trending) but downgraded to warn and self-acknowledged, so the Failures tab
 * shows what actually broke.
 *
 * Never throws — this is telemetry hygiene running after the user's work is
 * already safely in flight.
 *
 * Scoping note: `sessionId` is the build-rotated runtime session, which is
 * stable per owner rather than per turn, so the match is additionally bounded
 * to the newest unacknowledged row of THIS error class in the last five
 * minutes. A promotable turn ends either at the ~550s ceiling or on a
 * first-call overflow, so the wrong row cannot be in range.
 */
async function markPromotedTurnRecovered(
  sessionId: string,
  errorClass: string,
  log: ReturnType<typeof createLogger>
): Promise<void> {
  if (!DATABASE_HOST || !DATABASE_SECRET_ARN) return;
  await markPromotedTurnRecoveredWithDependencies(
    sessionId,
    errorClass,
    log,
    getDbClient
  );
}

async function markPromotedTurnRecoveredWithDependencies(
  sessionId: string,
  errorClass: string,
  log: ReturnType<typeof createLogger>,
  getSql: () => Promise<postgres.Sql>
): Promise<void> {
  if (!sessionId || !errorClass) return;
  try {
    const sql = await getSql();
    const updated = await sql`
      UPDATE agent_failures
         SET severity = 'warn',
             acknowledged = TRUE,
             acknowledged_by = 'system:job-promotion',
             acknowledged_at = NOW(),
             context = COALESCE(context, '{}'::jsonb)
                       || '{"promoted":true}'::jsonb
       WHERE id = (
         SELECT id
           FROM agent_failures
          WHERE session_id = ${sessionId}
            AND error_class = ${errorClass}
            AND acknowledged = FALSE
            AND occurred_at > NOW() - INTERVAL '5 minutes'
          ORDER BY occurred_at DESC
          LIMIT 1
       )
       RETURNING id`;
    log.info('Settled the promoted turn\'s failure row', {
      sessionId,
      errorClass,
      rowsSettled: updated.length,
    });
  } catch (error) {
    log.warn('Could not settle the promoted turn\'s failure row', {
      sessionId,
      errorClass,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Observe a failed agent turn without changing the user-facing behavior (the
 * error text is still delivered to Chat by the caller). Fixes the gap where a
 * 0-token error turn — e.g. an OpenClaw session-init conflict — was logged as a
 * clean "Message processed" success and left no alertable signal.
 *
 * Harness-origin failures (errorSource === 'harness') are already persisted in
 * agent_failures by the container, so we only log them here to avoid a
 * double-counted row. Router-origin failures (invocation errors) are persisted
 * here since nothing else recorded them. Returns whether the turn was failed so
 * the caller can suppress its success log.
 */
async function flagFailedTurn(
  agentResult: {
    failed?: boolean;
    errorClass?: string;
    errorSource?: 'harness' | 'router';
    response: string;
    model: string | null;
  },
  ctx: { userId: string; sessionId: string; latencyMs: number },
  log: ReturnType<typeof createLogger>,
): Promise<boolean> {
  if (!agentResult.failed) return false;
  log.warn('Agent returned an error turn', {
    // Stable marker for the ErrorTurnRate metric filter (#1161). The errorClass
    // field carries EmptyAgentResponse for empty-final turns, which the
    // dedicated EmptyAgentResponse filter matches on the same line.
    marker: 'AGENT_ERROR_TURN',
    errorClass: agentResult.errorClass ?? 'unknown',
    errorSource: agentResult.errorSource ?? 'unknown',
    latencyMs: ctx.latencyMs,
  });
  if (agentResult.errorSource === 'router') {
    await recordFailure(
      {
        source: 'router',
        severity: 'error',
        userId: ctx.userId,
        sessionId: ctx.sessionId,
        model: agentResult.model,
        errorClass: agentResult.errorClass ?? 'AgentCoreError',
        errorMessage: agentResult.response,
        context: { phase: 'agentcore_invoke' },
      },
      log,
    );
  }
  return true;
}

function classifyError(err: unknown): { errorClass: string; message: string; stack: string | null } {
  if (err instanceof Error) {
    return {
      errorClass: err.name || 'Error',
      message: err.message,
      stack: err.stack ? err.stack.split('\n').slice(0, 20).join('\n') : null,
    };
  }
  return { errorClass: 'NonError', message: String(err), stack: null };
}

// ---------------------------------------------------------------------------
// Organizational Nervous System — signal store
// ---------------------------------------------------------------------------

/**
 * Record a topic signal in DynamoDB for the Pattern Scanner to analyze.
 *
 * Privacy contract (CRITICAL — see issue #890):
 *   - Writes ONLY: {building, weekTopic, topic, week, count, expiresAt}
 *   - Writes NEVER: user id, email, workspace prefix, message content, model
 *   - Count is increment-only via ADD; no upsert of user-derived fields.
 *
 * The building column uses `department` from the users table as the rollup
 * unit. For K-12 PSD the taxonomy is "building" (physical school); we store
 * whatever aggregation unit is currently populated. When department is
 * missing/unknown we skip the write entirely — a null aggregation key would
 * degenerate into a global bucket that proxies individuals in low-traffic
 * weeks.
 */
async function recordSignal(
  params: {
    building: string;
    topic: Topic;
  },
  log: ReturnType<typeof createLogger>
): Promise<void> {
  if (!SIGNALS_TABLE) {
    // Not configured — no-op. The admin dashboard will show an empty
    // Patterns tab until the stack is deployed with SIGNALS_TABLE set.
    return;
  }
  if (!params.building || params.building === 'unknown') {
    // Skip rollup when the user's department isn't populated yet.
    return;
  }

  const week = isoWeek();
  const weekTopic = `${week}#${params.topic}`;
  const expiresAt = Math.floor(Date.now() / 1000) + SIGNAL_TTL_DAYS * 86400;

  try {
    await dynamoClient.send(
      new UpdateCommand({
        TableName: SIGNALS_TABLE,
        Key: {
          building: params.building,
          weekTopic,
        },
        UpdateExpression:
          'ADD #count :one SET #topic = if_not_exists(#topic, :topic), #week = if_not_exists(#week, :week), #exp = :exp',
        ExpressionAttributeNames: {
          '#count': 'count',
          '#topic': 'topic',
          '#week': 'week',
          '#exp': 'expiresAt',
        },
        ExpressionAttributeValues: {
          ':one': 1,
          ':topic': params.topic,
          ':week': week,
          ':exp': expiresAt,
        },
      })
    );
  } catch (error) {
    // Signal failure must not affect the user's message — this is pure
    // observability. Log and continue.
    log.error('Failed to record signal', {
      error: error instanceof Error ? error.message : String(error),
      topic: params.topic,
      building: params.building,
    });
  }
}

// ---------------------------------------------------------------------------
// Inter-agent communication
// ---------------------------------------------------------------------------

/**
 * Check if an inter-agent message is rate-limited.
 * Counts messages from a sender bot in the last hour using DynamoDB.
 * Returns true if the rate limit is exceeded.
 */
async function isInterAgentRateLimited(
  senderBotId: string,
  log: ReturnType<typeof createLogger>
): Promise<boolean> {
  if (!INTERAGENT_TABLE) {
    log.warn('Inter-agent table not configured, allowing message');
    return false;
  }

  try {
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { Count: count } = await dynamoClient.send(
      new QueryCommand({
        TableName: INTERAGENT_TABLE,
        KeyConditionExpression: 'senderBotId = :sender AND sentAt > :since',
        ExpressionAttributeValues: {
          ':sender': senderBotId,
          ':since': oneHourAgo,
        },
        Select: 'COUNT',
      })
    );

    const messageCount = count || 0;
    // With write-before-read ordering, the current message is already counted.
    // Use > (not >=) to maintain the same effective limit: N messages allowed,
    // the (N+1)th is blocked.
    if (messageCount > MAX_INTERAGENT_MESSAGES_PER_HOUR) {
      log.warn('Inter-agent rate limit exceeded', {
        senderBotId,
        messageCount,
        limit: MAX_INTERAGENT_MESSAGES_PER_HOUR,
      });
      return true;
    }

    return false;
  } catch (error) {
    // Fail-open: if the check fails we prefer a delivered message over a
    // dropped one. A CloudWatch alarm on this error should trigger ops review.
    log.error('Inter-agent rate check failed; allowing message', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * Record an inter-agent message for rate limiting and anti-loop tracking.
 * TTL of 2 hours for automatic cleanup.
 */
async function recordInterAgentMessage(
  senderBotId: string,
  targetBotId: string,
  spaceName: string,
  threadName: string | undefined,
  log: ReturnType<typeof createLogger>
): Promise<void> {
  if (!INTERAGENT_TABLE) return;

  const expiresAt = Math.floor(Date.now() / 1000) + 7200; // 2 hour TTL
  try {
    await dynamoClient.send(
      new PutCommand({
        TableName: INTERAGENT_TABLE,
        Item: {
          senderBotId,
          sentAt: new Date().toISOString(),
          targetBotId,
          spaceName,
          // Thread key is already normalized at the call site (real thread name
          // or space-stable `unthreaded-<spaceName>` for top-level messages) so
          // record and anti-loop query agree on the same correlation key.
          threadName: threadName || 'unknown',
          expiresAt,
        },
      })
    );
  } catch (error) {
    log.error('Failed to record inter-agent message', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Anti-loop detection: check if a bot has already sent too many messages
 * in this thread within the last hour. With write-before-read ordering,
 * the current message is already recorded, so the threshold is 3 (allows
 * 2 actual exchanges before blocking the 3rd).
 *
 * This prevents the "ant death spiral" observed at Every.to where agents
 * enter infinite conversation loops.
 *
 * Design: We query by the sender's partition key + thread filter. This
 * works without a GSI because we're checking "has THIS bot talked too
 * much in this thread" rather than tracking specific bot pairs. In a
 * two-bot loop, each bot independently hits the threshold.
 */
async function isAntiLoopTriggered(
  senderBotId: string,
  threadName: string | undefined,
  log: ReturnType<typeof createLogger>
): Promise<boolean> {
  if (!INTERAGENT_TABLE || !threadName) return false;

  try {
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();

    // Count messages from this sender in the same thread in the last hour.
    // If the sender already has 2+ messages, a loop is likely forming.
    const result = await dynamoClient.send(
      new QueryCommand({
        TableName: INTERAGENT_TABLE,
        KeyConditionExpression: 'senderBotId = :sender AND sentAt > :since',
        FilterExpression: 'threadName = :thread',
        ExpressionAttributeValues: {
          ':sender': senderBotId,
          ':since': oneHourAgo,
          ':thread': threadName,
        },
        Select: 'COUNT',
      })
    );

    const senderMessageCount = result.Count || 0;

    // Anti-loop: if this bot has sent 3+ messages in this thread (including
    // the one just recorded via write-before-read), block further exchanges.
    // The threshold of 3 allows 2 actual exchanges before blocking the 3rd.
    if (senderMessageCount >= 3) {
      log.warn('Anti-loop triggered — blocking agent-to-agent conversation', {
        senderBotId,
        threadName,
        senderMessageCount,
      });
      return true;
    }

    return false;
  } catch (error) {
    // Fail-open: if the check fails we prefer a delivered message over a
    // dropped one. A CloudWatch alarm on this error should trigger ops review.
    log.error('Anti-loop check failed; allowing message', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

export async function handler(
  event: SQSEvent,
  context: LambdaContext
): Promise<SQSBatchResponse> {
  lambdaEndsAt = Date.now() + context.getRemainingTimeInMillis();
  const requestId = generateRequestId();
  const log = createLogger({ requestId, environment: ENVIRONMENT });

  log.info('Router invoked', { recordCount: event.Records.length });

  // Process records concurrently with partial failure reporting.
  // Uses reportBatchItemFailures so only failed records are retried —
  // prevents duplicate Google Chat messages for records that already succeeded.
  // Safe at any batchSize (currently 1 in CDK, but this handles increases).
  const results = await Promise.allSettled(
    event.Records.map((record) => processRecord(record, log))
  );

  const batchItemFailures: { itemIdentifier: string }[] = [];
  await Promise.all(
    results.map(async (result, idx) => {
      if (result.status === 'rejected') {
        const messageId = event.Records[idx].messageId;
        if (result.reason instanceof ChatDeliveryRetryError) {
          batchItemFailures.push({ itemIdentifier: messageId });
          try {
            // Shorten visibility BEFORE the telemetry write. This branch
            // exists to retry promptly, and recordFailure touches the
            // database — putting it first coupled the retry's latency to
            // pool health, which this codebase already models as exhaustible.
            await deferChatDeliveryRetry(event.Records[idx], log);
          } catch (error) {
            log.error(
              'Failed to shorten visibility for Chat delivery retry',
              {
                messageId,
                error: error instanceof Error
                  ? error.message
                  : String(error),
              }
            );
          }
          await recordIfHeadedForDlq(
            event.Records[idx],
            result.reason,
            log
          );
          return;
        }
        if (result.reason instanceof WorkspaceTurnDeferredError) {
          if (
            await workspaceDeferredRecordNeedsRetry(
              event.Records[idx],
              result.reason,
              log
            )
          ) {
            batchItemFailures.push({ itemIdentifier: messageId });
            await recordIfHeadedForDlq(
              event.Records[idx],
              result.reason,
              log
            );
          }
          return;
        }
        batchItemFailures.push({ itemIdentifier: messageId });
        const classified = classifyError(result.reason);
        log.error('Record processing failed', {
          messageId,
          error: classified.message,
        });
        await recordFailure(
          {
            source: 'router',
            severity: 'error',
            errorClass: classified.errorClass,
            errorMessage: classified.message,
            stackExcerpt: classified.stack,
            context: { messageId, requestId, attempt: event.Records[idx].attributes?.ApproximateReceiveCount ?? "0" },
          },
          log
        );
      }
    })
  );

  return { batchItemFailures };
}

/**
 * Record a failure row when a record is about to dead-letter.
 *
 * Every path that fails a record eventually lands it in the DLQ, but the two
 * deferral paths return early without calling recordFailure — so a turn could
 * exhaust its retries and vanish with NO agent_failures row, no metric, and
 * nothing on the usage dashboard. In prod that is exactly what happened:
 * 50 real user messages died between 2026-08-20 and 2026-08-31 across 8 people
 * while the failure table recorded 2 router-sourced rows all week. The only
 * thing that noticed was a DLQ alarm publishing to a topic with no subscribers.
 *
 * SQS gives ApproximateReceiveCount for the attempt in hand, so the last
 * attempt is identifiable before the redrive happens. Best-effort by design:
 * a failure to write telemetry must never change how the record is handled.
 */
/**
 * Who a dead-lettering record belonged to.
 *
 * Without this the failure row says a Chat turn died and nothing else, so
 * answering "who was affected this week?" still means decoding SQS bodies by
 * hand — the work this telemetry exists to remove.
 *
 * Best-effort: a body we cannot parse must still produce a row, because an
 * unparseable body is itself a reason a record dead-letters and losing the row
 * would hide it.
 */
async function deadLetterIdentity(
  record: SQSRecord,
  log: ReturnType<typeof createLogger>
): Promise<{ userId: string | null; sessionId: string | null }> {
  try {
    const chatEvent = await parseChatEventRecord(record, log);
    return {
      userId: chatEvent.message?.sender?.email ?? null,
      sessionId: chatEvent.space?.name ?? null,
    };
  } catch {
    return { userId: null, sessionId: null };
  }
}

async function recordIfHeadedForDlq(
  record: SQSRecord,
  reason: unknown,
  log: ReturnType<typeof createLogger>,
  dependencies: { recordFailure: typeof recordFailure } = { recordFailure }
): Promise<void> {
  const raw = record.attributes?.ApproximateReceiveCount;
  const receiveCount = parseInt(raw ?? '', 10);
  // A missing or unparseable count used to default to 1, i.e. "not the last
  // attempt", so a record with no attributes dead-lettered with no row and no
  // log — failing silent inside the function written to end silent failure.
  // Unknown now means RECORD: a spare row costs nothing, a missing one is the
  // bug. Only a count we can read AND that is below the threshold skips.
  if (Number.isFinite(receiveCount) &&
      receiveCount < ROUTER_QUEUE_MAX_RECEIVE_COUNT) {
    return;
  }
  const attempts = Number.isFinite(receiveCount) ? receiveCount : null;
  const classified = classifyError(reason);

  const { userId, sessionId } = await deadLetterIdentity(record, log);

  log.error('Chat turn exhausted its retries and is being dead-lettered', {
    messageId: record.messageId,
    receiveCount: attempts,
    userId: userId ? sanitizeEmailForLog(userId) : null,
    spaceName: sessionId,
    errorClass: classified.errorClass,
    error: classified.message,
  });
  try {
    await dependencies.recordFailure(
      {
        source: 'router',
        severity: 'error',
        userId,
        sessionId,
        errorClass: 'ChatTurnDeadLettered',
        errorMessage:
          `Chat turn dead-lettered after ${attempts ?? 'an unknown number of'} ` +
          `attempts: ${classified.message}`,
        stackExcerpt: classified.stack,
        context: {
          messageId: record.messageId,
          receiveCount: attempts,
          underlyingErrorClass: classified.errorClass,
        },
      },
      log
    );
  } catch (error) {
    log.error('Failed to record dead-letter telemetry', {
      messageId: record.messageId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function workspaceDeferredRecordNeedsRetry(
  record: SQSRecord,
  error: WorkspaceTurnDeferredError,
  log: ReturnType<typeof createLogger>,
  defer: typeof deferWorkspaceTurn = deferWorkspaceTurn
): Promise<boolean> {
  try {
    // A confirmed SendMessage transfers ownership to a fresh delayed record,
    // so this source record must be acknowledged. Every uncertain transfer
    // leaves the source failed and lets SQS redrive it normally.
    return !(await defer(record, error, log));
  } catch (enqueueError) {
    log.error('Failed to requeue deferred workspace turn', {
      messageId: record.messageId,
      error: enqueueError instanceof Error
        ? enqueueError.message
        : String(enqueueError),
    });
    return true;
  }
}

/**
 * Google does not document what it sends when a pick or a mention adds the app,
 * so record the shape: field names and types only, with no user content.
 */
function logAddedToSpace(
  raw: Record<string, unknown>,
  chatEvent: GoogleChatEvent,
  log: ReturnType<typeof createLogger>
): void {
  const chat = (raw.chat ?? {}) as Record<string, unknown>;
  const payload = (chat.addedToSpacePayload ?? raw) as Record<string, unknown>;
  const space = (payload.space ?? {}) as GoogleChatEvent['space'];
  const command = (payload.appCommandMetadata ?? {}) as Record<string, unknown>;
  log.info('App added to a conversation', {
    handledAs: chatEvent.type,
    eventKeys: Object.keys(raw),
    chatKeys: Object.keys(chat),
    payloadKeys: Object.keys(payload),
    messageKeys: Object.keys((payload.message ?? {}) as object),
    commandType: command.appCommandType,
    interactionAdd: payload.interactionAdd,
    type: space.type,
    spaceType: space.spaceType,
  });
}

async function parseChatEventRecord(
  record: SQSRecord,
  log: ReturnType<typeof createLogger>
): Promise<GoogleChatEvent> {
  try {
    const sqsBody = JSON.parse(record.body) as {
      message?: { data?: unknown };
      Message?: unknown;
    };
    const pubsubData =
      sqsBody.message?.data || sqsBody.Message || sqsBody;
    const decoded =
      typeof pubsubData === 'string'
        ? Buffer.from(pubsubData, 'base64').toString('utf-8')
        : JSON.stringify(pubsubData);
    const raw = JSON.parse(decoded) as Record<string, unknown>;
    const chatEvent = normalizeChatEvent(raw);
    if (raw.type === 'ADDED_TO_SPACE' || chatEvent.type === 'ADDED_TO_SPACE') {
      logAddedToSpace(raw, chatEvent, log);
    }
    if (!HANDLED_CHAT_EVENT_TYPES.has(chatEvent.type)) {
      // Key names only: enough to see what Google sent, with no user content.
      log.warn('Unhandled Chat event', {
        type: chatEvent.type,
        eventKeys: Object.keys(raw),
        chatKeys: Object.keys((raw.chat ?? {}) as Record<string, unknown>),
      });
    }
    return chatEvent;
  } catch (error) {
    log.error('Failed to parse chat event', {
      error: error instanceof Error ? error.message : String(error),
      body: record.body.substring(0, 500),
    });
    throw error;
  }
}

const HANDLED_CHAT_EVENT_TYPES: ReadonlySet<string> = new Set([
  'MESSAGE',
  'ADDED_TO_SPACE',
  'REMOVED_FROM_SPACE',
  'CARD_CLICKED',
  'MESSAGE_ACTION',
  'STOP_REQUESTED',
]);

function convertCardClickToMessage(
  chatEvent: GoogleChatEvent,
  log: ReturnType<typeof createLogger>
): GoogleChatEvent {
  if (chatEvent.type !== 'CARD_CLICKED') return chatEvent;

  const { intent, text, paramCount, formInputCount } = cardClickMessageText(
    chatEvent.action ?? {},
    chatEvent.formInputs
  );
  log.info('CARD_CLICKED — synthesising user message', {
    intent,
    paramCount,
    formInputCount,
    space: chatEvent.space?.name,
  });
  const sender =
    chatEvent.user ??
    chatEvent.message?.sender ?? {
      name: '',
      displayName: '',
      email: '',
      type: 'HUMAN' as const,
    };
  return {
    ...chatEvent,
    type: 'MESSAGE',
    message: {
      name: cardClickMessageName(
        chatEvent.message?.name,
        chatEvent.eventTime,
        sender.name,
        text
      ),
      text,
      argumentText: text,
      sender,
      thread: chatEvent.message?.thread,
      createTime: chatEvent.eventTime,
    },
  };
}

/**
 * Move an "Ask PSD Agent" pick into the person's direct message, as a message
 * from them. Null when there is nothing to answer.
 */
async function convertMessageActionToMessage(
  event: GoogleChatEvent,
  log: ReturnType<typeof createLogger>,
  request: MessageActionRequest = requestChatApi
): Promise<GoogleChatEvent | null> {
  const action = event.messageAction;
  if (!action) return event;
  const domain = action.user.email.split('@')[1]?.toLowerCase();
  if (!domain || !ALLOWED_DOMAINS.includes(domain)) {
    log.warn('Message action from a domain that is not allowed', { domain });
    return null;
  }
  const chat = await openMessageActionChat(action, request);
  if (!chat) {
    log.warn('Message action from a person with no direct message');
    return null;
  }
  log.info('Message action moved to the direct message', {
    textLength: action.message.text?.length ?? 0,
  });
  const text = messageActionPrompt(action);
  return {
    type: 'MESSAGE',
    eventTime: event.eventTime,
    space: chat.space,
    user: action.user,
    message: {
      name: chat.messageName,
      text,
      argumentText: text,
      sender: action.user,
      ...(chat.threadName ? { thread: { name: chat.threadName } } : {}),
      attachment: action.message.attachment,
      annotations: action.message.annotations,
      createTime: chat.createTime,
    },
  };
}

/**
 * Swap `/schedules` and the like for the request they stand for. Only in a
 * direct message: they are about one person's own things.
 */
function expandShortcutCommand(event: GoogleChatEvent): GoogleChatEvent {
  const { message, space } = event;
  if (!message || message.sender?.type === 'BOT' || isSharedChatSpaceType(space.type)) {
    return event;
  }
  const prompt = shortcutPrompt(message);
  if (!prompt) return event;
  const { slashCommand: _command, ...rest } = message;
  return { ...event, message: { ...rest, text: prompt, argumentText: prompt } };
}

/**
 * Show the click on the card before the agent starts. Best effort: the turn
 * runs either way. Only in a direct message, because in a shared space the
 * other members may still need the buttons.
 */
async function showCardClick(
  event: GoogleChatEvent,
  log: ReturnType<typeof createLogger>,
  request: CardAckRequest = requestChatApi
): Promise<void> {
  const messageName = event.message?.name;
  if (
    event.type !== 'CARD_CLICKED' ||
    isSharedChatSpaceType(event.space.type) ||
    !messageName ||
    !isRealChatMessageName(messageName)
  ) {
    return;
  }
  try {
    const changed = await acknowledgeCardClick(
      {
        messageName,
        cardsV2: event.message?.cardsV2,
        action: event.action ?? {},
        formInputs: event.formInputs,
      },
      request
    );
    log.info('Card click shown on the card', { changed });
  } catch (error) {
    log.warn('Card click could not be shown on the card', {
      error: sanitizeDiagnostic(errorMessage(error)),
    });
    await sayClickArrived(event, log, request);
  }
}

const CHAT_CLEANUP_ROUTE = '/api/agent/chat-cleanup';
/** Reading a long direct message, or waiting out Google's write limit. */
const CHAT_CLEANUP_TIMEOUT_MS = 120_000;

async function callChatCleanup(
  user: AgentUser,
  email: string,
  input: Record<string, unknown>
): Promise<Record<string, unknown>> {
  // The session name is what lets this call in: no agent turn ever has it.
  const authority = await issueInvocationContext({
    actorEmail: email,
    ownerEmail: email,
    mode: 'owner',
    sessionId: `chat-cleanup:${user.googleIdentity}`,
    workspacePrefix: user.workspacePrefix,
  });
  const body = JSON.stringify(input);
  const response = await fetch(
    `${APP_BASE_URL.replace(/\/+$/, '')}${CHAT_CLEANUP_ROUTE}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Agent-Invocation-Context': authority.token,
        ...createAgentRequestProof(authority.requestProofKey, {
          method: 'POST',
          route: CHAT_CLEANUP_ROUTE,
          body,
        }),
      },
      body,
      signal: AbortSignal.timeout(CHAT_CLEANUP_TIMEOUT_MS),
    }
  );
  if (!response.ok) {
    throw new Error(`Chat cleanup returned HTTP ${response.status}`);
  }
  return (await response.json()) as Record<string, unknown>;
}

interface SessionCleanupDependencies {
  isDuplicateMessage: typeof isDuplicateMessage;
  getOrCreateUser: typeof getOrCreateUser;
  callChatCleanup: typeof callChatCleanup;
  request: CleanupDependencies['request'];
}

/** The `/cleanup` step this event asks for. Only in a direct message. */
function readCleanupStep(event: GoogleChatEvent): CleanupStep | undefined {
  if (event.space.type !== 'DM') return undefined;
  if (event.type === 'CARD_CLICKED') {
    return readCleanupClick(event.action, event.formInputs);
  }
  return event.type === 'MESSAGE' &&
    event.message &&
    event.message.sender?.type !== 'BOT' &&
    isCleanupCommand(event.message)
    ? { step: 'list' }
    : undefined;
}

/** Who sent or clicked, when it is someone in the district. */
function cleanupPerson(
  event: GoogleChatEvent
): { name: string; displayName: string; email: string } | undefined {
  const person =
    event.type === 'CARD_CLICKED' ? event.user : event.message?.sender;
  const email = person?.email?.toLowerCase();
  return person && email && ALLOWED_DOMAINS.includes(email.split('@')[1] ?? '')
    ? { name: person.name, displayName: person.displayName, email }
    : undefined;
}

/**
 * Handle `/cleanup` and the buttons on its card (chat-cleanup.ts). Returns false
 * for anything else. It needs no workspace, so it doesn't wait for a turn.
 */
async function handleSessionCleanup(
  event: GoogleChatEvent,
  log: ReturnType<typeof createLogger>,
  dependencies: SessionCleanupDependencies = {
    isDuplicateMessage,
    getOrCreateUser,
    callChatCleanup,
    request: requestChatApi,
  }
): Promise<boolean> {
  const step = readCleanupStep(event);
  if (!step) return false;
  const clicked = event.type === 'CARD_CLICKED';
  const person = cleanupPerson(event);
  const messageName = event.message?.name;
  if (!person || !messageName) {
    log.warn('Session cleanup without an allowed person or a message');
    return true;
  }
  if (!clicked && (await dependencies.isDuplicateMessage(messageName, log))) {
    return true;
  }
  const user = await dependencies.getOrCreateUser(
    person.name,
    person.email,
    person.displayName,
    dmSpaceForUserRecord(event.space, event.space.name),
    log
  );
  await runCleanupStep(
    {
      space: event.space.name,
      thread: event.message?.thread?.name,
      ...(clicked ? { cardMessage: messageName } : {}),
    },
    step,
    {
      callApp: input => dependencies.callChatCleanup(user, person.email, input),
      request: dependencies.request,
      now: Date.now,
      sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
      warn: (message, error) =>
        log.warn(message, { error: sanitizeDiagnostic(errorMessage(error)) }),
    }
  );
  log.info('Session cleanup step done', { step: step.step });
  return true;
}

/** The same news as a message in the card's thread, when the card can't change. */
async function sayClickArrived(
  event: GoogleChatEvent,
  log: ReturnType<typeof createLogger>,
  request: CardAckRequest
): Promise<void> {
  const thread = event.message?.thread?.name;
  try {
    await request({
      method: 'POST',
      url:
        `https://chat.googleapis.com/v1/${event.space.name}/messages` +
        '?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD',
      body: {
        text: 'Got it. Working on your answer…',
        ...(thread ? { thread: { name: thread } } : {}),
      },
    });
  } catch (error) {
    log.warn('Card click could not be acknowledged', {
      error: sanitizeDiagnostic(errorMessage(error)),
    });
  }
}

async function handleNonMessageEvent(
  chatEvent: GoogleChatEvent,
  log: ReturnType<typeof createLogger>,
  sendResponse: typeof sendGoogleChatResponse = sendGoogleChatResponse
): Promise<boolean> {
  if (chatEvent.type === 'MESSAGE') return false;

  log.info('Ignoring non-message event', { type: chatEvent.type });
  if (chatEvent.type !== 'ADDED_TO_SPACE') return true;
  if (isConversationBetweenPeople(chatEvent.space)) {
    log.info('No welcome in a conversation between people');
    return true;
  }

  // Chat's own event format names the person only in the top-level `user`.
  const addedByEmail =
    chatEvent.message?.sender?.email ?? chatEvent.user?.email;
  const addedByDomain = addedByEmail?.split('@')[1]?.toLowerCase();
  if (addedByDomain && ALLOWED_DOMAINS.includes(addedByDomain)) {
    const isSharedSpace = isSharedChatSpaceType(chatEvent.space.type);
    await sendResponse(
      chatEvent.space.name,
      undefined,
      "Hello! I'm your PSD AI Agent. Send me a message to get started.",
      log,
      {
        isSharedSpace,
        userId: addedByEmail,
      }
    );
  } else {
    log.warn('ADDED_TO_SPACE from unverified domain, skipping welcome message', {
      space: chatEvent.space.name,
      domain: addedByDomain || 'unknown',
    });
  }
  return true;
}

interface IncomingMessage {
  chatEvent: GoogleChatEvent;
  message: NonNullable<GoogleChatEvent['message']>;
  rawText: string;
  attachments: AgentAttachment[];
  isSharedSpace: boolean;
}

/**
 * A direct message or group chat that people are having with each other. A
 * welcome there interrupts them, so it is only for a person's own direct
 * message with the app and for named spaces.
 */
function isConversationBetweenPeople(space: GoogleChatEvent['space']): boolean {
  // Not `type`: Google does not say that it is never DM between two people.
  if (space.singleUserBotDm) return false;
  return (
    space.spaceType === 'DIRECT_MESSAGE' || space.spaceType === 'GROUP_CHAT'
  );
}

function isSharedChatSpaceType(
  spaceType: GoogleChatEvent['space']['type']
): boolean {
  // Treat unknown future/non-DM types as shared. This keeps privacy and
  // delivery behavior fail-safe and matches the promoted-job `!isDM`
  // classification.
  return spaceType !== 'DM';
}

function extractIncomingMessage(
  chatEvent: GoogleChatEvent,
  log: ReturnType<typeof createLogger>
): IncomingMessage | null {
  const message = chatEvent.message;
  if (!message?.sender) {
    log.warn('Message event missing required fields');
    return null;
  }

  const rawText = (message.argumentText ?? message.text ?? '').trim();
  const attachments = extractAttachments(message);
  const slashCommandId = message.slashCommand?.commandId;
  const hasRecognizedSlashCommand = isSlashCommandAvailable(
    slashCommandId,
    chatEvent.space.type
  );
  if (slashCommandId && !hasRecognizedSlashCommand) {
    logUnavailableSlashCommand(
      slashCommandId,
      chatEvent.space.type,
      log
    );
    return null;
  }
  const hasProcessableContent =
    Boolean(rawText) ||
    hasRecognizedSlashCommand ||
    attachments.length > 0;
  if (!hasProcessableContent) {
    log.warn('Message event missing required fields');
    return null;
  }
  return {
    chatEvent,
    message,
    rawText,
    attachments,
    isSharedSpace: isSharedChatSpaceType(chatEvent.space.type),
  };
}

async function handleBotMessage(
  incoming: IncomingMessage,
  log: ReturnType<typeof createLogger>
): Promise<boolean> {
  const { message, chatEvent, isSharedSpace } = incoming;
  if (message.sender.type !== 'BOT') return false;
  if (!isSharedSpace) return true;

  const senderBotId = message.sender.name;
  const spaceName = chatEvent.space.name;
  const threadName = message.thread?.name || `unthreaded-${spaceName}`;
  const startTime = Date.now();
  log.info('Inter-agent message detected', {
    senderBot: senderBotId,
    senderDisplayName: message.sender.displayName,
    space: spaceName,
    thread: threadName,
  });
  await recordInterAgentMessage(
    senderBotId,
    'broadcast',
    spaceName,
    threadName,
    log
  );

  if (await isInterAgentRateLimited(senderBotId, log)) {
    log.warn('Inter-agent message rate-limited', { senderBot: senderBotId });
    await sendGoogleChatResponse(
      spaceName,
      threadName,
      `⚠️ Rate limit reached: ${message.sender.displayName} has sent too many inter-agent messages this hour. Please wait before continuing this conversation.`,
      log
    );
    return true;
  }
  if (await isAntiLoopTriggered(senderBotId, threadName, log)) {
    await sendGoogleChatResponse(
      spaceName,
      threadName,
      `🔄 Anti-loop protection: This agent conversation in this thread has been paused ` +
        `(too many bot messages detected). A human can continue by replying in this thread — ` +
        `the counter resets after 1 hour.`,
      log
    );
    return true;
  }

  await logTelemetry(
    {
      userId: `bot:${senderBotId}`,
      sessionId: `interagent-${spaceName}-${threadName || 'none'}`,
      model: null,
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: Date.now() - startTime,
      guardrailBlocked: false,
      spaceName,
    },
    log
  );
  log.info('Inter-agent message logged', {
    senderBot: senderBotId,
    space: spaceName,
  });
  return true;
}

interface HumanMessage {
  chatEvent: GoogleChatEvent;
  message: NonNullable<GoogleChatEvent['message']>;
  attachments: AgentAttachment[];
  isSharedSpace: boolean;
  senderName: string;
  senderEmail: string;
  senderDisplayName: string;
  messageText: string;
  spaceName: string;
  threadName?: string;
}

function createHumanMessage(incoming: IncomingMessage): HumanMessage {
  const { chatEvent, message, rawText, attachments, isSharedSpace } = incoming;
  return {
    chatEvent,
    message,
    attachments,
    isSharedSpace,
    senderName: message.sender.name,
    senderEmail: message.sender.email,
    senderDisplayName: message.sender.displayName,
    messageText:
      rawText ||
      (attachments.length > 0
        ? '(The user attached a file with no accompanying message.)'
        : rawText),
    spaceName: chatEvent.space.name,
    threadName: message.thread?.name,
  };
}

function humanChatDeliveryContext(
  human: HumanMessage,
  sessionId?: string,
  durableDelivery = false
): ChatResponseDeliveryContext {
  return {
    isSharedSpace: human.isSharedSpace,
    durableDelivery,
    userId: human.senderEmail,
    ...(sessionId ? { sessionId } : {}),
  };
}

function buildAgentInvocationContext(
  human: HumanMessage,
  owner: Pick<AgentUser, 'displayName' | 'workspacePrefix'>,
  invokedBy?: { email: string; displayName: string },
  conversationSessionId?: string
): AgentInvocationContext {
  return {
    displayName: invokedBy ? owner.displayName : human.senderDisplayName,
    workspacePrefix: owner.workspacePrefix,
    ...(conversationSessionId ? { conversationSessionId } : {}),
    ...(invokedBy ? { invokedBy, threadContext: '' } : {}),
    ...(human.isSharedSpace
      ? { audience: 'shared-space' }
      : {}),
    ...(human.attachments.length > 0
      ? { attachments: human.attachments }
      : {}),
  };
}

async function admitHumanMessage(
  human: HumanMessage,
  log: ReturnType<typeof createLogger>
): Promise<boolean> {
  if (
    human.message.name &&
    (await isDuplicateMessage(human.message.name, log))
  ) {
    log.info('Duplicate Chat message — skipping', {
      messageName: human.message.name,
    });
    return false;
  }

  const emailDomain = human.senderEmail.split('@')[1]?.toLowerCase();
  if (!emailDomain || !ALLOWED_DOMAINS.includes(emailDomain)) {
    log.warn('Sender email not in allowed domains', {
      sender: human.senderName,
      domain: emailDomain,
      allowedDomains: ALLOWED_DOMAINS,
    });
    return false;
  }
  log.info('Processing message', {
    sender: human.senderName,
    space: human.spaceName,
    textLength: human.messageText.length,
    attachmentCount: human.attachments.length,
    attachmentSources: human.attachments.map(attachment => attachment.source),
  });

  if (human.messageText.length <= MAX_MESSAGE_LENGTH) return true;
  log.warn('Message exceeds maximum length', {
    length: human.messageText.length,
    limit: MAX_MESSAGE_LENGTH,
  });
  await sendGoogleChatResponse(
    human.spaceName,
    human.threadName,
    `Your message is too long (${human.messageText.length.toLocaleString()} characters). ` +
      `Please keep messages under ${MAX_MESSAGE_LENGTH.toLocaleString()} characters.`,
    log,
    humanChatDeliveryContext(human)
  );
  return false;
}

interface PreparedHumanTurn {
  user: AgentUser;
  guardrailResult: Awaited<ReturnType<typeof applyGuardrails>>;
  topic: Topic | null;
}

async function prepareHumanTurn(
  human: HumanMessage,
  log: ReturnType<typeof createLogger>
): Promise<PreparedHumanTurn> {
  const user = await getOrCreateUser(
    human.senderName,
    human.senderEmail,
    human.senderDisplayName,
    dmSpaceForUserRecord(human.chatEvent.space, human.spaceName),
    log
  );
  void maybeProvisionAgentAccount(user, human.senderEmail, log, () =>
    sendAccountSetupNotice(human, log)
  );
  const guardrailResult = await applyGuardrails(human.messageText, log);
  const topic = isPrivateMessage(human.messageText)
    ? null
    : classifyTopic(human.messageText);
  if (topic) {
    void recordSignal({ building: user.department, topic }, log);
  }
  return { user, guardrailResult, topic };
}

function agentResultTelemetry(
  result: AgentCoreResult
): Pick<
  TelemetryParams,
  | 'model'
  | 'inputTokens'
  | 'outputTokens'
  | 'cacheReadInputTokens'
  | 'cacheWriteInputTokens'
  | 'usageCaptureComplete'
  | 'modelCallCount'
  | 'durationMs'
  | 'nudged'
  | 'messages'
  | 'toolCalls'
> {
  return {
    model: result.model,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    cacheReadInputTokens: result.cacheReadInputTokens,
    cacheWriteInputTokens: result.cacheWriteInputTokens,
    usageCaptureComplete: result.usageCaptureComplete,
    modelCallCount: result.modelCallCount,
    durationMs: result.durationMs,
    nudged: result.nudged,
    messages: result.messages,
    toolCalls: result.toolCalls,
  };
}

/**
 * Tokens for the usage ALERT — deliberately not the same as billed volume.
 *
 * This used to add cacheReadInputTokens, which made the alert fire on almost
 * every turn: measured over 30 days of prod, median total-with-cache was
 * 153,409 against a 100,000 threshold, p90 was 1,083,781 and the max was
 * 14.2M. Cache reads are large BY DESIGN — that is prompt caching working —
 * and they bill at roughly a tenth of input, so they are the last thing an
 * "unusually expensive turn" alert should be dominated by. 3,485 warnings in
 * 30 days is not a signal, it is noise that buries the 24 real ones.
 *
 * Excluding cache reads, the same 30 days gives p50 597, p90 5,277, p99
 * 17,856 and a maximum of 42,572 — so the existing 100,000 threshold now
 * means what it says, and would not have fired once on ordinary traffic.
 * Cache WRITES stay in: they bill at a premium over input, so a turn writing
 * a large cache genuinely is expensive.
 */
function alertableAgentTokens(result: AgentCoreResult): number {
  return (
    result.inputTokens +
    result.outputTokens +
    result.cacheWriteInputTokens
  );
}

function findCrossUserInvocation(
  human: HumanMessage
): CrossUserInvocation | null {
  const slashInvocation = parseSlashCommandInvocation(human.message);
  if (slashInvocation) return slashInvocation;
  return human.isSharedSpace
    ? parseCrossUserInvocation(human.messageText)
    : null;
}

function crossUserUsageHelp(invocation: CrossUserInvocation): string {
  const commandLabel = invocation.commandName ?? '/ask';
  return invocation.source === 'slash-command'
    ? `Usage: \`${commandLabel} <username> <question>\`\n\nExample: \`${commandLabel} reese what's on the calendar for today?\``
    : 'Usage: `@agent:<username> <question>`\n\nExample: `@agent:reese what\'s on the calendar for today?`';
}

function emptyCrossUserQuestionHelp(
  invocation: CrossUserInvocation
): string {
  const commandLabel = invocation.commandName ?? '/ask';
  return invocation.source === 'slash-command'
    ? `Please include a question. Example: \`${commandLabel} ${invocation.targetUsername} what's the budget status?\``
    : `Please include a question after @agent:${invocation.targetUsername}. ` +
        `Example: @agent:${invocation.targetUsername} what's the budget status?`;
}

function scopedAgentSessionId(
  user: Pick<AgentUser, 'workspacePrefix'>,
  kind: 'runtime' | 'chat' | 'chat-aside',
  scope: string
): string {
  const scopeHash = crypto
    .createHash('sha256')
    .update(`${user.workspacePrefix}\0${scope}`)
    .digest('hex');
  // AgentCore runtime session ids are capped at 100 characters. Use the
  // compact "rt" discriminator for runtime affinity; the prior
  // "agent-runtime" prefix produced a 103-character id after the build hash
  // was appended and was rejected before the request reached the container.
  const base = `agent-${kind === 'runtime' ? 'rt' : kind}-${scopeHash}`;
  // Runtime affinity must rotate on every deployed image/config revision so
  // AgentCore cannot sticky-route to an obsolete microVM. Conversation keys
  // intentionally do not: their SQLite-backed transcripts must survive that
  // runtime rotation and VM shutdown.
  if (kind !== 'runtime') return base;
  const buildTag = process.env.AGENT_BUILD_TAG || 'unset';
  const buildHash = crypto
    .createHash('sha256')
    .update(buildTag)
    .digest('hex')
    .slice(0, 24);
  return `${base}-${buildHash}`;
}

/**
 * One sticky AgentCore runtime and one DynamoDB lock per owner workspace.
 *
 * Do not add Chat space/thread identity here. Multiple warm microVMs for the
 * same S3 workspace retain stale local SQLite state and can overwrite each
 * other's later checkpoints even when their individual turns do not overlap.
 */
function ownerSessionId(
  _human: HumanMessage,
  user: Pick<AgentUser, 'workspacePrefix'>
): string {
  return scopedAgentSessionId(
    user,
    'runtime',
    `workspace:${user.workspacePrefix}`
  );
}

/**
 * Logical OpenClaw conversation identity for a Google Chat thread.
 *
 * The owner prefix isolates agents, the space isolates DMs/rooms, and the
 * Google thread name isolates parallel conversations within either surface.
 * A stable sentinel preserves continuity for legacy events without a thread.
 */
function ownerConversationSessionId(
  /**
   * Narrowed to the two fields the key is built from: a full `HumanMessage`
   * still satisfies it, and widening the function later is then a compile
   * error rather than a silently-undefined read in a test double.
   */
  human: Pick<HumanMessage, 'spaceName' | 'threadName'>,
  user: Pick<AgentUser, 'workspacePrefix'>
): string {
  return scopedAgentSessionId(
    user,
    'chat',
    `space:${human.spaceName}\nthread:${human.threadName ?? '__unthreaded__'}`
  );
}

/** Read-only: scheduled posts are written by the cron, never by the router. */
const threadSessionDynamoClient = {
  get: (input: ConstructorParameters<typeof GetCommand>[0]) =>
    dynamoClient.send(new GetCommand(input)),
};

/**
 * Conversation identity for an owner turn, with one exception to the plain
 * `space + thread` key: a thread that a scheduled post STARTED resolves to
 * that run's transcript, so a reply to a morning brief can see the brief
 * (#1891). Every other thread — including a new top-level message, which
 * Google gives a brand-new thread name — keeps today's key.
 *
 * Fails open: no table, no row, an owner mismatch or a lookup error all fall
 * back to the unmapped key rather than dropping the turn.
 */
async function resolveConversationSessionIdWithDependencies(
  human: Pick<HumanMessage, 'spaceName' | 'threadName'>,
  user: Pick<AgentUser, 'workspacePrefix'>,
  log: ReturnType<typeof createLogger>,
  dependencies: {
    tableName?: string;
    lookup: typeof lookupThreadSession;
  }
): Promise<string> {
  const fallback = ownerConversationSessionId(human, user);
  const { tableName } = dependencies;
  if (!tableName || !human.threadName) return fallback;
  const mapped = await dependencies.lookup(
    threadSessionDynamoClient,
    { tableName, spaceName: human.spaceName, threadName: human.threadName },
    log
  );
  const resolved = resolveThreadConversationSessionId(
    {
      mapped,
      workspacePrefix: user.workspacePrefix,
      fallbackConversationSessionId: fallback,
    },
    log
  );
  if (resolved !== fallback) {
    // Hashed: a scheduled run's conversation id embeds the owner's email
    // local part, and every other session id in this file is hashed too.
    log.info('Reply resolved to a scheduled run conversation', {
      conversationSessionIdHash: conversationSessionIdHash(resolved),
      thread: human.threadName,
    });
  }
  return resolved;
}

function resolveOwnerConversationSessionId(
  human: HumanMessage,
  user: Pick<AgentUser, 'workspacePrefix'>,
  log: ReturnType<typeof createLogger>
): Promise<string> {
  return resolveConversationSessionIdWithDependencies(human, user, log, {
    tableName: process.env.THREAD_SESSIONS_TABLE,
    lookup: lookupThreadSession,
  });
}

/**
 * Deployment-stable mutex for every process that can mutate an owner's
 * durable workspace. Cron intentionally duplicates this exact derivation
 * because its independently bundled Lambda cannot import router code.
 */
function ownerWorkspaceLockId(
  user: Pick<AgentUser, 'workspacePrefix'>
): string {
  const workspaceHash = crypto
    .createHash('sha256')
    .update(`owner-workspace-lock\0${user.workspacePrefix}`)
    .digest('hex');
  return `agent-workspace-${workspaceHash}`;
}

function crossUserSessionId(
  human: HumanMessage,
  targetUser: AgentUser
): string {
  return ownerConversationSessionId(human, targetUser);
}

async function invokeCrossUserAgent(
  human: HumanMessage,
  invocation: CrossUserInvocation,
  targetUser: AgentUser,
  log: ReturnType<typeof createLogger>
): Promise<{ result: AgentCoreResult; sessionId: string } | null> {
  const sessionId = ownerSessionId(human, targetUser);
  const conversationSessionId = crossUserSessionId(human, targetUser);
  const workspaceLockId = ownerWorkspaceLockId(targetUser);
  const lockToken = await acquireWorkspaceInTurn(
    workspaceLockId,
    human.message,
    log,
    { turnLine, tryAcquireSessionLock, releaseSessionLock }
  );
  const result = await invokeWithSessionLockLease(
    {
      sessionId: workspaceLockId,
      ownerEmail: targetUser.email,
      spaceName: human.spaceName,
    },
    lockToken,
    log,
    async () => {
      await fetchChatUploads(
        human.attachments,
        targetUser.workspacePrefix,
        log,
        human.message.name,
        human.message.createTime
      );
      const context = buildAgentInvocationContext(
        human,
        targetUser,
        {
          email: human.senderEmail,
          displayName: human.senderDisplayName,
        },
        conversationSessionId
      );
      return invokeInHealthyContainer(
        { sessionId, workspaceLockId, lockToken },
        log,
        () =>
          invokeAgentCore(
            invocation.strippedMessage,
            targetUser.email,
            sessionId,
            log,
            context
          )
      );
    },
    sessionLockLeaseDependencies,
  );
  return { result, sessionId: conversationSessionId };
}

function buildCrossUserResponse(
  invocation: CrossUserInvocation,
  targetUser: AgentUser,
  result: AgentCoreResult
): string {
  const deprecationNotice =
    invocation.source === 'text-prefix'
      ? `\n\n_Tip: \`/ask ${invocation.targetUsername} ...\` works too (and is faster)_`
      : '';
  const ownerLabel = targetUser.displayName || targetUser.email;
  const prefix = `[${ownerLabel}'s Agent] `;
  // Composition only. Fitting the result into Google Chat's byte budget happens
  // once, in prepareGoogleChatMessage, after the rich envelope has been lifted
  // out — see chat-text-budget.ts. In the rare case the reply exceeds the
  // budget, the truncation notice replaces this `/ask` tip; the notice is the
  // more useful of the two at that point.
  return `${prefix}${result.response}${deprecationNotice}`;
}

interface CrossUserTurnContext {
  human: HumanMessage,
  invocation: CrossUserInvocation,
  targetUser: AgentUser,
  topic: Topic | null,
  startTime: number;
}

async function recordCrossUserResult(
  context: CrossUserTurnContext & {
    result: AgentCoreResult;
    sessionId: string;
  },
  log: ReturnType<typeof createLogger>
): Promise<void> {
  const {
    human,
    invocation,
    targetUser,
    result,
    sessionId,
    topic,
    startTime,
  } = context;
  const latencyMs =
    result.latencyMs > 0 ? result.latencyMs : Date.now() - startTime;
  await logTelemetry(
    {
      userId: human.senderEmail,
      sessionId,
      ...agentResultTelemetry(result),
      latencyMs,
      guardrailBlocked: false,
      spaceName: human.spaceName,
      invokedBy: human.senderEmail,
      agentOwnerId: targetUser.email,
      topic,
    },
    log
  );
  const failed = await flagFailedTurn(
    result,
    { userId: human.senderEmail, sessionId, latencyMs },
    log
  );
  if (!failed) {
    log.info('Cross-user invocation processed', {
      invoker: human.senderEmail,
      agentOwner: targetUser.email,
      model: result.model,
      source: invocation.source,
      latencyMs,
    });
  }
}

async function runCrossUserTurn(
  context: CrossUserTurnContext,
  log: ReturnType<typeof createLogger>
): Promise<void> {
  const { human, invocation, targetUser } = context;
  if (!invocation.strippedMessage) {
    await sendGoogleChatResponse(
      human.spaceName,
      human.threadName,
      emptyCrossUserQuestionHelp(invocation),
      log,
      humanChatDeliveryContext(human)
    );
    return;
  }
  await applyGuardrails(invocation.strippedMessage, log);
  const turn = await invokeCrossUserAgent(human, invocation, targetUser, log);
  if (!turn) return;

  const totalTokens = alertableAgentTokens(turn.result);
  if (totalTokens > TOKEN_LIMIT) {
    log.warn('Token usage exceeds alerting threshold (cross-user)', {
      invoker: human.senderEmail,
      agentOwner: targetUser.email,
      totalTokens,
      threshold: TOKEN_LIMIT,
    });
  }
  await sendGoogleChatResponse(
    human.spaceName,
    human.threadName,
    buildCrossUserResponse(invocation, targetUser, turn.result),
    log,
    humanChatDeliveryContext(human, turn.sessionId, true)
  );
  await recordCrossUserResult(
    {
      ...context,
      result: turn.result,
      sessionId: turn.sessionId,
    },
    log
  );
}

interface CrossUserRouteResult {
  handled: boolean;
  messageText: string;
}

async function handleCrossUserInvocation(
  human: HumanMessage,
  topic: Topic | null,
  startTime: number,
  log: ReturnType<typeof createLogger>
): Promise<CrossUserRouteResult> {
  const invocation = findCrossUserInvocation(human);
  if (!invocation) return { handled: false, messageText: human.messageText };
  if (!invocation.targetUsername) {
    await sendGoogleChatResponse(
      human.spaceName,
      human.threadName,
      crossUserUsageHelp(invocation),
      log,
      humanChatDeliveryContext(human)
    );
    return { handled: true, messageText: human.messageText };
  }

  log.info('Cross-user invocation detected', {
    sender: human.senderEmail,
    targetUsername: invocation.targetUsername,
    source: invocation.source,
    space: human.spaceName,
  });
  const targetUser = await resolveUserByEmailPrefix(
    invocation.targetUsername,
    log
  );
  if (!targetUser) {
    await sendGoogleChatResponse(
      human.spaceName,
      human.threadName,
      'Agent not found. If you believe this is an error, contact your workspace admin.',
      log,
      humanChatDeliveryContext(human)
    );
    return { handled: true, messageText: human.messageText };
  }
  if (!canInvokeOwnerAgent(human.senderEmail, targetUser.email)) {
    log.warn('Cross-owner invocation denied: no explicit delegation', {
      actorEmail: human.senderEmail,
      ownerEmail: targetUser.email,
      source: invocation.source,
    });
    await sendGoogleChatResponse(
      human.spaceName,
      human.threadName,
      'Cross-user agent consultation is unavailable until the owner grants explicit access.',
      log,
      humanChatDeliveryContext(human)
    );
    return { handled: true, messageText: human.messageText };
  }

  const selfInvocation =
    targetUser.email.toLowerCase() === human.senderEmail.toLowerCase();
  if (selfInvocation && !invocation.strippedMessage) {
    const commandLabel = invocation.commandName ?? '/ask';
    const help =
      invocation.source === 'slash-command'
        ? `You can talk to your own agent by sending a message directly -- no need for \`${commandLabel}\`.`
        : 'Please include a message. You can talk to your agent normally without the @agent: prefix.';
    await sendGoogleChatResponse(
      human.spaceName,
      human.threadName,
      help,
      log,
      humanChatDeliveryContext(human)
    );
    return { handled: true, messageText: human.messageText };
  }
  if (selfInvocation) {
    log.info('Self-invocation detected, treating as normal message', {
      sender: human.senderEmail,
    });
    return { handled: false, messageText: invocation.strippedMessage };
  }

  await runCrossUserTurn(
    { human, invocation, targetUser, topic, startTime },
    log
  );
  return { handled: true, messageText: human.messageText };
}

function asideSessionId(human: HumanMessage, user: AgentUser): string {
  return scopedAgentSessionId(
    user,
    'chat-aside',
    `space:${human.spaceName}\nthread:${human.threadName ?? '__unthreaded__'}`
  );
}

interface OwnerAgentTurn {
  result: AgentCoreResult;
  /** Build-rotated AgentCore runtime affinity identity. */
  sessionId: string;
  /** Deployment-stable mutex shared with cron and promoted jobs. */
  workspaceLockId: string;
  /** OpenClaw transcript identity scoped to the originating Chat thread. */
  conversationSessionId: string;
  prompt: string;
  responsePrefix: string;
  isAside: boolean;
  /** The live message to finish or take away; absent when none was shown. */
  live?: LiveProgress;
}

/** Off unless the stack turns it on. Needs an agent image that supports it. */
const CHATS_SIDE_BY_SIDE = process.env.CHATS_SIDE_BY_SIDE === 'true';

interface SharedWorkspace {
  running: (
    workspaceLockId: string,
    log: ReturnType<typeof createLogger>
  ) => Promise<ReadonlySet<string>>;
  join: (
    workspaceLockId: string,
    chat: SharingChat,
    log: ReturnType<typeof createLogger>
  ) => Promise<string | null>;
}

const sharedWorkspace: SharedWorkspace = {
  running: (lockId, log) =>
    runningConversations(lockId, sharedWorkspaceOptions(log)),
  join: (lockId, chat, log) =>
    joinWorkspace(lockId, chat, sharedWorkspaceOptions(log)),
};

interface TurnLine {
  olderTurnIsWaiting: (
    workspaceLockId: string,
    turn: WaitingTurn,
    log: ReturnType<typeof createLogger>,
    running?: ReadonlySet<string>
  ) => Promise<boolean>;
  waitInLine: (
    workspaceLockId: string,
    turn: WaitingTurn,
    log: ReturnType<typeof createLogger>
  ) => Promise<void>;
  leaveLine: (
    workspaceLockId: string,
    turn: WaitingTurn,
    log: ReturnType<typeof createLogger>
  ) => Promise<void>;
}

function turnLineOptions(
  log: ReturnType<typeof createLogger>
): TurnLineOptions {
  return {
    tableName: process.env.SESSION_LOCKS_TABLE,
    client: dynamoClient,
    log,
  };
}

const turnLine: TurnLine = {
  olderTurnIsWaiting: (lockId, turn, log, running) =>
    olderTurnIsWaiting(lockId, turn, turnLineOptions(log), running),
  waitInLine: (lockId, turn, log) =>
    waitInLine(lockId, turn, turnLineOptions(log)),
  leaveLine: (lockId, turn, log) =>
    leaveLine(lockId, turn, turnLineOptions(log)),
};

/**
 * Take the workspace lock when it is this turn's place in the line. Otherwise
 * keep the turn's place and defer it.
 */
async function acquireWorkspaceInTurn(
  workspaceLockId: string,
  message: Pick<HumanMessage['message'], 'name' | 'createTime'>,
  log: ReturnType<typeof createLogger>,
  dependencies: {
    turnLine: TurnLine;
    tryAcquireSessionLock: typeof tryAcquireSessionLock;
    releaseSessionLock: typeof releaseSessionLock;
    sharedWorkspace?: SharedWorkspace;
  },
  /** Set for a turn that may run beside the same person's other chats. */
  chat?: SharingChat
): Promise<string> {
  const { turnLine: line } = dependencies;
  const shared = chat && dependencies.sharedWorkspace;
  const turn: WaitingTurn = {
    messageName: message.name,
    sentAt: message.createTime,
    ...(shared ? { conversation: conversationKey(chat.conversationId) } : {}),
  };
  const isBehindOlderTurn = async () =>
    line.olderTurnIsWaiting(
      workspaceLockId,
      turn,
      log,
      shared ? await shared.running(workspaceLockId, log) : undefined
    );

  if (!(await isBehindOlderTurn())) {
    const lockToken = await (shared
      ? shared.join(workspaceLockId, chat, log)
      : dependencies.tryAcquireSessionLock(workspaceLockId, log));
    // An older turn can take its place between the first look and the lock.
    if (lockToken && !(await isBehindOlderTurn())) {
      await line.leaveLine(workspaceLockId, turn, log);
      return lockToken;
    }
    if (lockToken) {
      await dependencies.releaseSessionLock(workspaceLockId, lockToken, log);
    }
  }
  await line.waitInLine(workspaceLockId, turn, log);
  throw new WorkspaceTurnDeferredError(message.name, 'workspace-contended');
}

interface OwnerInvocationDependencies {
  turnLine: TurnLine;
  fetchChatUploads: typeof fetchChatUploads;
  activeJobLockIdentity: typeof activeJobLockIdentity;
  isDuplicateMessage: typeof isDuplicateMessage;
  releaseMessageClaimForRetry: typeof releaseMessageClaimForRetry;
  tryAcquireSessionLock: typeof tryAcquireSessionLock;
  renewSessionLock: typeof renewSessionLock;
  releaseSessionLock: typeof releaseSessionLock;
  renewalScheduler: SessionLockRenewalScheduler;
  invokeAgentCore: typeof invokeAgentCore;
  stopAgentCoreSession?: typeof stopAgentCoreSession;
  sendGoogleChatResponse: typeof sendGoogleChatResponse;
  startLiveProgress?: typeof startLiveProgress;
  showWaiting?: typeof showWaiting;
  /** Absent when the person's chats run one at a time. */
  sharedWorkspace?: SharedWorkspace;
}

const ownerInvocationDependencies: OwnerInvocationDependencies = {
  turnLine,
  fetchChatUploads,
  activeJobLockIdentity,
  isDuplicateMessage,
  releaseMessageClaimForRetry,
  tryAcquireSessionLock,
  renewSessionLock,
  releaseSessionLock,
  renewalScheduler: sessionLockLeaseDependencies.scheduler,
  invokeAgentCore,
  sendGoogleChatResponse,
  startLiveProgress,
  showWaiting,
  ...(CHATS_SIDE_BY_SIDE && process.env.SESSION_LOCKS_TABLE
    ? { sharedWorkspace }
    : {}),
};

/**
 * Claim rows for the background-job acknowledgement share the message-dedup
 * table. A Chat message name is `spaces/<id>/messages/<id>`, which never
 * contains `#`, so this synthetic name cannot collide with a real one.
 */
function backgroundJobAckClaimName(
  jobIdentity: string,
  spaceName: string,
  threadName: string | undefined
): string {
  return [
    'job-ack',
    jobIdentity,
    spaceName,
    threadName ?? '__unthreaded__',
  ].join('#');
}

/**
 * Post the promised "finishing another task first" reply for a turn
 * being deferred behind a background job (#1892). Before this, a message
 * sent during a long job was silently requeued for up to three hours, and
 * staff restated the request into the void.
 *
 * One reply per job per thread: the dedup claim is keyed by the job's lock
 * token, so the next job acknowledges the thread again. A DDB failure makes
 * the claim fail OPEN (a possible second reply) rather than mute the thread.
 *
 * A reply that does not reach Chat releases the claim, so the next
 * redelivery tries again instead of the thread staying mute for the job.
 * Accepted gap: if the Lambda dies between the claim and the send (timeout,
 * crash), nothing releases the claim and that thread gets no notice for this
 * job. Claiming after the send would trade that for duplicate notices.
 *
 * Never throws. The deferral is what keeps the message alive; a failed
 * courtesy reply must not turn into a failed turn.
 */
async function acknowledgeBackgroundJobDeferral(
  human: HumanMessage,
  jobIdentity: string,
  log: ReturnType<typeof createLogger>,
  dependencies: Pick<
    OwnerInvocationDependencies,
    | 'isDuplicateMessage'
    | 'releaseMessageClaimForRetry'
    | 'sendGoogleChatResponse'
  >
): Promise<void> {
  const claimName = backgroundJobAckClaimName(
    jobIdentity,
    human.spaceName,
    human.threadName
  );
  let claimed = false;
  try {
    const alreadyAcknowledged = await dependencies.isDuplicateMessage(
      claimName,
      log,
      undefined,
      BACKGROUND_JOB_ACK_TTL_SECONDS
    );
    if (alreadyAcknowledged) {
      log.info('Background-job deferral already acknowledged in this thread', {
        spaceName: human.spaceName,
        threadName: human.threadName,
      });
      return;
    }
    claimed = true;
    const outcome = await dependencies.sendGoogleChatResponse(
      human.spaceName,
      human.threadName,
      BACKGROUND_JOB_DEFERRAL_NOTICE,
      log,
      humanChatDeliveryContext(human)
    );
    if (outcome === 'failed') {
      throw new Error('Chat did not accept the acknowledgement');
    }
    log.info('Acknowledged a turn deferred behind a background job', {
      spaceName: human.spaceName,
      threadName: human.threadName,
    });
  } catch (error) {
    log.warn('Failed to acknowledge a turn deferred behind a background job', {
      spaceName: human.spaceName,
      error: error instanceof Error ? error.message : String(error),
    });
    if (claimed) {
      await dependencies.releaseMessageClaimForRetry(claimName, log);
    }
  }
}

async function invokeOwnerAgentWithDependencies(
  human: HumanMessage,
  user: AgentUser,
  messageText: string,
  log: ReturnType<typeof createLogger>,
  dependencies: OwnerInvocationDependencies
): Promise<OwnerAgentTurn | null> {
  const mainSessionId = ownerSessionId(human, user);
  const workspaceLockId = ownerWorkspaceLockId(user);
  const ownerDm = isOwnerDm(human);
  const asideInvocation = ownerDm
    ? parseAsideInvocation(human.message)
    : null;
  // Scheduled posts only ever land in the owner's own DM space, and an aside
  // deliberately gets its own transcript — so neither a room turn nor a `/btw`
  // pays for the mapping lookup.
  const mainConversationSessionId =
    ownerDm && !asideInvocation
      ? await resolveOwnerConversationSessionId(human, user, log)
      : ownerConversationSessionId(human, user);

  if (asideInvocation && !asideInvocation.messageText) {
    await dependencies.sendGoogleChatResponse(
      human.spaceName,
      human.threadName,
      'Usage: `/btw <question>`',
      log,
      humanChatDeliveryContext(human)
    );
    return null;
  }

  const sessionId = mainSessionId;
  let conversationSessionId = mainConversationSessionId;
  let prompt = messageText;
  let responsePrefix = '';
  let isAside = false;

  if (asideInvocation) {
    conversationSessionId = asideSessionId(human, user);
    prompt = asideInvocation.messageText;
    responsePrefix = ASIDE_RESPONSE_PREFIX;
    isAside = true;
    log.info('Explicit aside invocation detected', {
      source: asideInvocation.source,
      sessionId: conversationSessionId,
      workspaceSessionId: sessionId,
    });
  }

  const jobIdentity = await dependencies.activeJobLockIdentity(
    workspaceLockId,
    log
  );
  if (jobIdentity !== null) {
    // Tell the thread before deferring: the requeued turn can wait up to
    // three hours, and silence is what made staff restate the request.
    await acknowledgeBackgroundJobDeferral(
      human,
      jobIdentity,
      log,
      dependencies
    );
    await dependencies.turnLine.waitInLine(
      workspaceLockId,
      { messageName: human.message.name, sentAt: human.message.createTime },
      log
    );
    throw new WorkspaceTurnDeferredError(
      human.message.name,
      'background-job-active'
    );
  }

  const lockToken = await acquireWorkspaceInTurn(
    workspaceLockId,
    human.message,
    log,
    dependencies,
    { conversationId: conversationSessionId, runtimeSessionId: sessionId }
  ).catch(async (error: unknown) => {
    if (error instanceof WorkspaceTurnDeferredError) {
      await dependencies.showWaiting?.(human, log);
    }
    throw error;
  });
  const turnId = crypto.randomUUID();
  let live: LiveProgress | undefined;
  const result = await invokeWithSessionLockLease(
    {
      sessionId: workspaceLockId,
      ownerEmail: user.email,
      spaceName: human.spaceName,
    },
    lockToken,
    log,
    async () => {
      // Only once the turn really starts: a deferred turn is retried, and each
      // try would otherwise show its own live message.
      live = dependencies.startLiveProgress?.(human, { sessionId, turnId }, log);
      await dependencies.fetchChatUploads(
        human.attachments,
        user.workspacePrefix,
        log,
        human.message.name,
        human.message.createTime
      );
      const context: AgentInvocationContext = {
        ...buildAgentInvocationContext(
          human,
          user,
          undefined,
          conversationSessionId
        ),
        ...(CHAT_NATIVE_MARKDOWN ? { markdown: true, sources: true } : {}),
        ...(human.chatEvent.space.type === 'DM' ? { chatFiles: true } : {}),
        ...(startsChatSession(human) ? { sessionTitle: true } : {}),
        ...(isSharedLockToken(lockToken) ? { shared: true } : {}),
        ...(live
          ? { turnId, onEvent: event => live?.onAgentEvent(event) }
          : {}),
      };
      return invokeInHealthyContainer(
        { sessionId, workspaceLockId, lockToken },
        log,
        () =>
          dependencies.invokeAgentCore(
            prompt,
            human.senderEmail,
            sessionId,
            log,
            context
          ),
        dependencies.stopAgentCoreSession
      );
    },
    {
      renewSessionLock: dependencies.renewSessionLock,
      releaseSessionLock: dependencies.releaseSessionLock,
      scheduler: dependencies.renewalScheduler,
    },
  ).catch(async (error: unknown) => {
    await live?.discard();
    throw error;
  });
  return {
    ...(live ? { live } : {}),
    result,
    sessionId,
    workspaceLockId,
    conversationSessionId,
    prompt,
    responsePrefix,
    isAside,
  };
}

async function invokeOwnerAgent(
  human: HumanMessage,
  user: AgentUser,
  messageText: string,
  log: ReturnType<typeof createLogger>
): Promise<OwnerAgentTurn | null> {
  return invokeOwnerAgentWithDependencies(
    human,
    user,
    messageText,
    log,
    ownerInvocationDependencies
  );
}

interface OwnerTurnContext {
  human: HumanMessage,
  prepared: PreparedHumanTurn,
  turn: OwnerAgentTurn,
  startTime: number;
}

function buildOwnerJobPromotionInput(
  human: HumanMessage,
  user: AgentUser,
  turn: OwnerAgentTurn,
  reason: PromotionReason
): JobPromotionInput {
  return {
    promotionId: human.message.name,
    reason,
    sessionId: turn.sessionId,
    workspaceLockId: turn.workspaceLockId,
    conversationSessionId: turn.conversationSessionId,
    userEmail: human.senderEmail,
    googleIdentity: human.senderName,
    displayName: human.senderDisplayName,
    workspacePrefix: user.workspacePrefix,
    spaceName: human.spaceName,
    threadName: human.threadName,
    isDM: human.chatEvent.space.type === 'DM',
    originalPrompt: turn.prompt,
    acknowledgementPrefix: turn.responsePrefix,
    responsePrefix: turn.isAside
      ? ASIDE_RESPONSE_PREFIX
      : turn.responsePrefix,
  };
}

async function promoteOwnerTurn(
  context: OwnerTurnContext,
  log: ReturnType<typeof createLogger>
): Promise<boolean> {
  const { human, prepared, turn, startTime } = context;
  const reason = promotionReason(turn.result.errorClass);
  if (!reason) return false;
  const promoted = await promoteToJob(
    buildOwnerJobPromotionInput(
      human,
      prepared.user,
      turn,
      reason
    ),
    log
  );
  if (!promoted) return false;

  // The turn is recovering on the job path, so the harness's row no longer
  // describes a failed turn. Settle it before telemetry.
  await markPromotedTurnRecovered(
    turn.sessionId,
    turn.result.errorClass ?? '',
    log
  );

  const latencyMs =
    turn.result.latencyMs > 0
      ? turn.result.latencyMs
      : Date.now() - startTime;
  await logTelemetry(
    {
      userId: human.senderEmail,
      sessionId: turn.conversationSessionId,
      ...agentResultTelemetry(turn.result),
      latencyMs,
      guardrailBlocked: prepared.guardrailResult.wouldHaveBlocked,
      spaceName: human.spaceName,
      topic: prepared.topic,
    },
    log
  );
  return true;
}

function buildOwnerResponse(
  human: HumanMessage,
  result: AgentCoreResult,
  responsePrefix = ''
): string {
  const prefix =
    responsePrefix ||
    (human.chatEvent.space.type === 'DM'
      ? ''
      : `[${human.senderDisplayName}'s Agent] `);
  // Markdown reads a heading or a table only at the start of a line.
  const lead = result.markdown && prefix ? `${prefix.trimEnd()}\n\n` : prefix;
  // Composition only — see buildCrossUserResponse and chat-text-budget.ts.
  return `${lead}${result.response}`;
}

async function recordOwnerResult(
  { human, prepared, turn, startTime }: OwnerTurnContext,
  log: ReturnType<typeof createLogger>,
  messageId?: string
): Promise<void> {
  const latencyMs =
    turn.result.latencyMs > 0
      ? turn.result.latencyMs
      : Date.now() - startTime;
  await logTelemetry(
    {
      ...(messageId ? { messageId } : {}),
      userId: human.senderEmail,
      sessionId: turn.conversationSessionId,
      ...agentResultTelemetry(turn.result),
      latencyMs,
      guardrailBlocked: prepared.guardrailResult.wouldHaveBlocked,
      spaceName: human.spaceName,
      topic: prepared.topic,
    },
    log
  );
  const failed = await flagFailedTurn(
    turn.result,
    {
      userId: human.senderEmail,
      sessionId: turn.conversationSessionId,
      latencyMs,
    },
    log
  );
  if (!failed) {
    log.info('Message processed', {
      sender: human.senderName,
      model: turn.result.model,
      latencyMs,
      inputTokens: turn.result.inputTokens,
      outputTokens: turn.result.outputTokens,
    });
  }
}

async function handleOwnerTurn(
  human: HumanMessage,
  prepared: PreparedHumanTurn,
  messageText: string,
  startTime: number,
  log: ReturnType<typeof createLogger>
): Promise<void> {
  const turn = await invokeOwnerAgent(
    human,
    prepared.user,
    messageText,
    log
  );
  if (!turn) return;

  const totalTokens = alertableAgentTokens(turn.result);
  if (totalTokens > TOKEN_LIMIT) {
    log.warn('Token usage exceeds alerting threshold', {
      inputTokens: turn.result.inputTokens,
      outputTokens: turn.result.outputTokens,
      totalTokens,
      threshold: TOKEN_LIMIT,
    });
  }
  let promoted: boolean;
  try {
    promoted = await promoteOwnerTurn(
      { human, prepared, turn, startTime },
      log
    );
  } catch (error) {
    await turn.live?.discard();
    throw error;
  }
  if (promoted) {
    // The background job posts its own reply later.
    await turn.live?.discard();
    return;
  }
  let reply = buildOwnerResponse(human, turn.result, turn.responsePrefix);
  // Only in a direct message, where the reader is the person who asked.
  const messageId =
    human.chatEvent.space.type === 'DM' &&
    !turn.result.failed &&
    !turn.result.errorClass
      ? await reserveTelemetryMessageId(log)
      : undefined;
  const markdown = turn.result.markdown === true;
  if (messageId) {
    reply = await addWhatsNew(reply, prepared.user, turn.result, log);
    reply = withFeedbackButtons(reply, messageId);
  }
  const finished = await finishLiveReply(
    turn.live,
    human.spaceName,
    reply,
    log,
    markdown
  );
  if (!finished) {
    await sendGoogleChatResponse(human.spaceName, human.threadName, reply, log, {
      ...humanChatDeliveryContext(human, turn.conversationSessionId, true),
      ...(markdown ? { markdown } : {}),
    });
  }
  // First, because a thumbs up or down is saved against this row.
  await recordOwnerResult({ human, prepared, turn, startTime }, log, messageId);
  await attachReplyFiles(
    human,
    prepared.user,
    turn.result.chatFiles,
    { text: reply, markdown },
    log
  );
  await titleChatSession(human, turn.result.sessionTitle, log);
}

/**
 * Whether THIS attempt is the one that dead-letters the record, using the same
 * receive-count rule as `recordIfHeadedForDlq`: an unreadable count counts as
 * final, because a run row left `deferred` forever is the failure mode #1890
 * exists to end.
 */
function isFinalDeliveryAttempt(record: SQSRecord): boolean {
  const receiveCount = parseInt(
    record.attributes?.ApproximateReceiveCount ?? '',
    10
  );
  return !(
    Number.isFinite(receiveCount) &&
    receiveCount < ROUTER_QUEUE_MAX_RECEIVE_COUNT
  );
}

interface DeferredChatDeliveryDependencies {
  send?: typeof sendGoogleChatResponse;
  resolve?: typeof resolveDeferredScheduledRun;
  requeueSettlement?: typeof enqueueDeferredSettlement;
}

async function processDeferredChatDelivery(
  delivery: DeferredChatDeliveryEnvelope,
  record: SQSRecord,
  log: ReturnType<typeof createLogger>,
  dependencies: DeferredChatDeliveryDependencies = {}
): Promise<void> {
  const send = dependencies.send ?? sendGoogleChatResponse;
  const resolve = dependencies.resolve ?? resolveDeferredScheduledRun;
  const requeueSettlement =
    dependencies.requeueSettlement ?? enqueueDeferredSettlement;

  try {
    const outcome = await send(
      delivery.spaceName,
      delivery.threadName,
      delivery.text,
      log,
      delivery.deliveryContext
    );
    if (outcome === 'failed') {
      throw new Error('Google Chat delivery returned a failed outcome');
    }
  } catch (error) {
    const detail = sanitizeDiagnostic(errorMessage(error));
    if (isFinalDeliveryAttempt(record)) {
      // This record dead-letters after this throw, so if the row cannot be
      // settled now nothing would ever settle it. Same hand-off as below.
      const message = `Queued Chat delivery never succeeded: ${detail}`;
      if (!(await resolve(delivery.scheduledRun, 'error', message, log))) {
        await requeueSettlement(delivery, log, {
          status: 'error',
          errorMessage: message,
        });
      }
    }
    throw new ChatDeliveryRetryError(detail);
  }

  // The post the cron could not make has now landed, so the run it left as
  // `deferred` really did reach its owner (#1890). If that update fails, the
  // row must not be left looking like a failure — yet this record cannot be
  // retried, since a retry posts again. Hand the settlement to a settle-only
  // record instead.
  if (await resolve(delivery.scheduledRun, 'success', null, log)) return;
  await requeueSettlement(delivery, log);
}

/**
 * The settlement a delivered post could not make inline. Strict, unlike the
 * delivery path: nothing is posted here, so a throw costs only a retry — and
 * the record dead-letters, visibly, if it never lands.
 */
async function processScheduledRunSettlement(
  envelope: ScheduledRunSettlementEnvelope,
  log: ReturnType<typeof createLogger>,
  settle: typeof settleDeferredScheduledRun = settleDeferredScheduledRun
): Promise<void> {
  try {
    await settle(
      envelope.scheduledRun,
      envelope.status,
      envelope.errorMessage ?? null,
      log
    );
  } catch (error) {
    throw new ChatDeliveryRetryError(
      `Deferred scheduled-run settlement failed: ${
        sanitizeDiagnostic(errorMessage(error))
      }`
    );
  }
}

async function processRecord(
  record: SQSRecord,
  log: ReturnType<typeof createLogger>
): Promise<void> {
  const startTime = Date.now();
  const settlement = parseScheduledRunSettlementRecord(record.body);
  if (settlement) {
    await processScheduledRunSettlement(settlement, log);
    return;
  }
  const deferredDelivery = parseDeferredChatDeliveryRecord(record.body);
  if (deferredDelivery) {
    await processDeferredChatDelivery(deferredDelivery, record, log);
    return;
  }
  const parsedEvent = await parseChatEventRecord(record, log);
  if (parsedEvent.stopRequest) {
    // Before the per-owner lock, which the turn to stop is holding.
    await saveStopRequest(parsedEvent.stopRequest, log);
    return;
  }
  // Also before the lock: a vote changes nothing the running turn uses.
  if (await handleFeedbackVote(parsedEvent, log)) return;
  if (await handleSessionCleanup(parsedEvent, log)) return;
  const converted = await convertMessageActionToMessage(parsedEvent, log);
  if (!converted) return;
  const chatEvent = expandShortcutCommand(
    convertCardClickToMessage(converted, log)
  );
  if (await handleNonMessageEvent(chatEvent, log)) return;
  const incoming = extractIncomingMessage(chatEvent, log);
  if (!incoming) return;
  if (await handleBotMessage(incoming, log)) return;
  const human = createHumanMessage(incoming);
  if (!(await admitHumanMessage(human, log))) return;
  const [prepared] = await Promise.all([
    prepareHumanTurn(human, log),
    showCardClick(parsedEvent, log),
  ]);
  const route = await handleCrossUserInvocation(
    human,
    prepared.topic,
    startTime,
    log
  );
  if (route.handled) return;
  await handleOwnerTurn(
    human,
    prepared,
    route.messageText,
    startTime,
    log
  );
}

export const agentRouterTestHelpers = {
  isOwnerDm,
  agentCoreHttpFailure,
  dmSpaceForUserRecord,
  userActivityUpdate,
  normalizeChatEvent,
  convertCardClickToMessage,
  convertMessageActionToMessage,
  expandShortcutCommand,
  handleFeedbackVote,
  sendAccountSetupNotice,
  handleSessionCleanup,
  reserveTelemetryMessageId,
  insertTelemetrySummary,
  normalizeTelemetryParams,
  showCardClick,
  parseAgentCoreResult,
  alertableAgentTokens,
  recordIfHeadedForDlq,
  tryAcquireSessionLock,
  invokeWithSessionLockLease,
  jobPromotionIdentity,
  promotedJobRunTaskCommand,
  runTaskFailureCertainty,
  promoteToJobWithDependencies,
  parseAsideInvocation,
  ownerSessionId,
  ownerConversationSessionId,
  resolveOwnerConversationSessionId,
  resolveConversationSessionIdWithDependencies,
  ownerWorkspaceLockId,
  asideSessionId,
  invokeOwnerAgentWithDependencies,
  acquireWorkspaceForJob,
  acquireWorkspaceInTurn,
  consumeAgentCoreStream,
  finishLiveReply,
  saveStopRequest,
  isStopRequestedBy,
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
  backgroundJobDeferralNotice: BACKGROUND_JOB_DEFERRAL_NOTICE,
  parseDeferredChatDelivery,
  parseDeferredChatDeliveryRecord,
  processDeferredChatDelivery,
  parseScheduledRunSettlementRecord,
  processScheduledRunSettlement,
  enqueueDeferredSettlement,
  parseDeferredScheduledRun,
  isFinalDeliveryAttempt,
  resolveDeferredScheduledRun,
  prepareGoogleChatMessage,
  buildDeferredChatDeliveryEnvelope,
  markPromotedTurnRecoveredWithDependencies,
  btwSlashCommandId: BTW_SLASH_COMMAND_ID,
};

// ---------------------------------------------------------------------------
// Exports for the async job-runner entrypoint (job-main.ts, issue #1138).
// The runner is the same compiled package running as an ECS Fargate task —
// it reuses the router's AgentCore invocation, Chat delivery, telemetry,
// failure recording, and session-lock helpers outside Lambda.
// ---------------------------------------------------------------------------
export {
  invokeInHealthyContainer,
  createLogger,
  invokeAgentCore,
  sendGoogleChatResponse,
  logTelemetry,
  writeScheduledRun,
  recordFailure,
  tryAcquireSessionLock,
  renewSessionLock,
  releaseSessionLock,
};
