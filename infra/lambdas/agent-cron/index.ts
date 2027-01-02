/**
 * Agent Cron Lambda — v2 (per-user, per-schedule)
 *
 * Triggered by EventBridge Scheduler. Each user-defined schedule in the
 * psd-agent-schedules-{env} DynamoDB table has exactly one corresponding
 * EventBridge Scheduler entry that targets this Lambda with a compact,
 * non-authoritative record reference:
 *
 *   {
 *     ownerEmail: "hagelk@psd401.net",
 *     scheduleId: "3f1e9d...",
 *     version: 3,
 *     scheduledTime: "2026-07-28T15:00:00Z"
 *   }
 *
 * Cron loads the authoritative DynamoDB row and validates owner, version,
 * enabled state, prompt, and delivery destination before invoking anything.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
  RunTaskCommand,
  type RunTaskCommandInput,
} from '@aws-sdk/client-ecs';
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from '@aws-sdk/client-secrets-manager';
import {
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { SignatureV4 } from '@smithy/signature-v4';
import { Sha256 } from '@aws-crypto/sha256-js';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { HttpRequest } from '@smithy/protocol-http';
import type {
  Context as LambdaContext,
  SQSEvent,
} from 'aws-lambda';
import { resolveAbortMs, resolveTurnDeadlineS } from './turn-deadline';
import {
  buildJobPayload,
  promotionReason,
  type PromotionReason,
} from './job-promotion';
import * as chatPkg from '@googleapis/chat';
import {
  createGoogleChatWifAuth,
  type GoogleChatWifAuth,
} from './google-chat-wif';
import { scheduledSessionTitle } from './chat-session-title';
import * as crypto from 'node:crypto';
import {
  ExecuteStatementCommand,
  RDSDataClient,
} from '@aws-sdk/client-rds-data';
import {
  extractRichEnvelope,
  recomposeRichText,
  withClickTopic,
} from './rich-envelope';
import { fitChatMessageText } from './chat-text-budget';
import {
  createAgentRequestProof,
  createScheduledInvocationContextToken,
  deriveScheduledRequestProofKey,
} from './invocation-context';
import {
  buildScheduleFailureNoticeText,
  decideScheduleFailureNotice,
  signInReasonInError,
  type ScheduleFailureNoticeReason,
} from './schedule-failure-notice';
import {
  loadAuthorizedSchedule,
  type AuthorizedSchedule,
  type ScheduleReferenceEvent,
} from './schedule-record';
import {
  JobLockAcquisitionError,
  renewJobLock,
  runWithJobLock,
  type JobLockFailure,
  type LockedJobExecution,
  type LockedJobResult,
} from './job-lock';
import {
  ownerRuntimeSessionId,
  ownerWorkspaceLockId,
  scheduledConversationSessionId,
} from './workspace-identity';
import {
  readContainerAge,
  replaceSessionIfNeeded,
  runWithStartRetry,
} from './session-age';
import {
  lookupScheduleChatSession,
  saveScheduleChatSession,
  type ScheduleChatSession,
} from './schedule-chat-session';
import { recordThreadSession } from './thread-session-map';
import {
  createPromotedRun,
  createRunTelemetry,
  isPromotedRunPending,
  reservePromotedRunId,
  settlePromotedTurnFailure,
  updatePromotedRunTerminal,
  type RunTelemetry,
  type ScheduledRunRecord,
} from './run-telemetry';
import {
  GOAL_FAILURE_LIMIT,
  GOAL_PAUSED_TEXT,
  buildGoalCheckPrompt,
  createGoalStore,
  goalAllowsRun,
  type GoalStore,
} from './goal-check';
import { runSchedulePreflight } from './schedule-preflight';
import {
  buildSignInNoticeText,
  createScheduleSignIns,
  decideSignIn,
  parseSignInState,
  signInAllowsRun,
  signInServiceLabel,
  type ScheduleSignIns,
  type ScheduleSignInState,
  type SignInNeed,
} from './sign-in-pause';
import {
  beginScheduleFireExecution,
  claimScheduleFire,
  completeScheduleFire,
  releaseScheduleFire,
  resolveScheduleLockContention,
  scheduleFireIdentity,
  scheduleFireLaunchIdentity,
  ScheduleFireExecutionError,
  scheduledRunStartedBy,
  type ScheduleFireClaim,
  type ScheduleFireFailure,
  type ScheduleFireIdentity,
} from './schedule-fire';
import { sanitizeEmailForLog } from './log-sanitization';
import {
  isJobRunnerStoppedEvent,
  monitorStoppedJob,
  type JobRunnerStoppedEvent,
  type ScheduledJobNoticeTarget,
} from './job-monitor';
import {
  findRunTaskByStartedBy,
  reconcileRunTaskLaunch,
  type RunTaskAttempt,
  type RunTaskLookupDependencies,
} from './run-task-reconciliation';
import {
  parseScheduledRunReconciliationMessage,
  reconcileScheduledRun,
  SCHEDULED_RUN_RECONCILIATION_DELAY_SECONDS,
  type ScheduledRunReconciliationMessage,
} from './scheduled-run-reconciliation';
import { sanitizeDiagnostic } from './diagnostic-sanitization';

// ---------------------------------------------------------------------------
// Structured logging
// ---------------------------------------------------------------------------

function generateRequestId(): string {
  return `cron_${crypto.randomUUID()}`;
}

type Logger = {
  info: (msg: string, meta?: Record<string, unknown>) => void;
  warn: (msg: string, meta?: Record<string, unknown>) => void;
  error: (msg: string, meta?: Record<string, unknown>) => void;
};

function createLogger(context: Record<string, unknown> = {}): Logger {
  const base = { service: 'agent-cron', ...context };
  const emit = (
    level: 'INFO' | 'WARN' | 'ERROR',
    stream: NodeJS.WritableStream,
    msg: string,
    meta: Record<string, unknown> = {},
  ) => {
    stream.write(
      JSON.stringify({
        level,
        message: msg,
        timestamp: new Date().toISOString(),
        ...base,
        ...meta,
      }) + '\n',
    );
  };
  return {
    info: (m, meta) => emit('INFO', process.stdout, m, meta),
    warn: (m, meta) => emit('WARN', process.stdout, m, meta),
    error: (m, meta) => emit('ERROR', process.stderr, m, meta),
  };
}

// ---------------------------------------------------------------------------
// AWS SDK clients (shared across warm invocations)
// ---------------------------------------------------------------------------

const dynamoClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const secretsClient = new SecretsManagerClient({});
const ssmClient = new SSMClient({});
const rdsDataClient = new RDSDataClient({});
const ecsClient = new ECSClient({});
const sqsClient = new SQSClient({});
const RDS_DATA_REQUEST_TIMEOUT_MS = 30_000;
const runTelemetryRdsClient = {
  execute: (input: ConstructorParameters<typeof ExecuteStatementCommand>[0]) =>
    rdsDataClient.send(
      new ExecuteStatementCommand(input),
      {
        abortSignal: AbortSignal.timeout(RDS_DATA_REQUEST_TIMEOUT_MS),
      },
    ),
};
const jobLockDynamoClient = {
  put: (input: ConstructorParameters<typeof PutCommand>[0]) =>
    dynamoClient.send(new PutCommand(input)),
  get: (input: ConstructorParameters<typeof GetCommand>[0]) =>
    dynamoClient.send(new GetCommand(input)),
  delete: (input: ConstructorParameters<typeof DeleteCommand>[0]) =>
    dynamoClient.send(new DeleteCommand(input)),
  update: (input: ConstructorParameters<typeof UpdateCommand>[0]) =>
    dynamoClient.send(new UpdateCommand(input)),
};
const scheduleFireDynamoClient = {
  ...jobLockDynamoClient,
  get: (input: ConstructorParameters<typeof GetCommand>[0]) =>
    dynamoClient.send(new GetCommand(input)),
};
const scheduleRecordDynamoClient = {
  get: (input: ConstructorParameters<typeof GetCommand>[0]) =>
    dynamoClient.send(new GetCommand(input)),
};
const threadSessionDynamoClient = {
  put: (input: ConstructorParameters<typeof PutCommand>[0]) =>
    dynamoClient.send(new PutCommand(input)),
  get: (input: ConstructorParameters<typeof GetCommand>[0]) =>
    dynamoClient.send(new GetCommand(input)),
};

const agentCoreCredentials = defaultProvider();
const agentCoreSigner = new SignatureV4({
  service: 'bedrock-agentcore',
  region: process.env.AWS_REGION || 'us-east-1',
  credentials: agentCoreCredentials,
  sha256: Sha256,
});

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const ENVIRONMENT = process.env.ENVIRONMENT || 'dev';
const SCHEDULES_TABLE = process.env.SCHEDULES_TABLE || '';
const DATABASE_RESOURCE_ARN = process.env.DATABASE_RESOURCE_ARN || '';
const DATABASE_SECRET_ARN = process.env.DATABASE_SECRET_ARN || '';
const DATABASE_NAME = process.env.DATABASE_NAME || 'aistudio';
const AGENT_INVOCATION_SIGNING_SECRET_ID =
  process.env.AGENT_INVOCATION_SIGNING_SECRET_ID || '';
const SESSION_LOCKS_TABLE = process.env.SESSION_LOCKS_TABLE || '';
const THREAD_SESSIONS_TABLE = process.env.THREAD_SESSIONS_TABLE || '';
/** Off unless the stack turns it on: the Chat app needs Agentic features. */
const CHAT_SESSION_TITLES = process.env.CHAT_SESSION_TITLES === 'true';
const SCHEDULES_SHARE_SESSION =
  process.env.SCHEDULES_SHARE_SESSION === 'true';
const JOB_CONTAINER_NAME = process.env.JOB_CONTAINER_NAME || 'job-runner';
const ROUTER_QUEUE_URL = process.env.ROUTER_QUEUE_URL || '';
const SCHEDULE_RECONCILIATION_QUEUE_URL =
  process.env.SCHEDULE_RECONCILIATION_QUEUE_URL || '';
// Web-tier broker, used only to mint the owner's re-authorization link when a
// schedule fails on a revoked Google grant (#1890). Unset → the failure DM
// still goes out, with the reply-to-me wording instead of a link.
const APP_BASE_URL = process.env.APP_BASE_URL || '';
const AGENT_INTERNAL_API_KEY_SECRET_ID =
  process.env.AGENT_INTERNAL_API_KEY_SECRET_ID || '';

const runTelemetry = createRunTelemetry(
  {
    databaseResourceArn: DATABASE_RESOURCE_ARN,
    databaseSecretArn: DATABASE_SECRET_ARN,
    databaseName: DATABASE_NAME,
  },
  runTelemetryRdsClient,
);

// ---------------------------------------------------------------------------
// Cached secrets and clients
// ---------------------------------------------------------------------------

const CREDENTIALS_TTL_MS = 10 * 60 * 1000;

let cachedChatClient: ReturnType<typeof chatPkg.chat> | null = null;
let cachedChatAuth: GoogleChatWifAuth | null = null;
const CHAT_TITLE_TIMEOUT_MS = 10_000;

let cachedRuntimeId: string | null = null;
let runtimeIdCachedAt: number | null = null;
const RUNTIME_ID_TTL_MS = 10 * 60 * 1000;

let cachedInvocationSigningSecret: string | null = null;
let invocationSigningSecretCachedAt: number | null = null;

let cachedInternalApiKey: string | null = null;
let internalApiKeyCachedAt: number | null = null;


// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface InvokeResult {
  response: string;
  inputTokens: number;
  outputTokens: number;
  ok: boolean;
  /**
   * True when deleting the lock is safe: either no runtime call started, or
   * terminal metadata explicitly proved final workspace shutdown and push.
   */
  workspaceFinalizationConfirmed: boolean;
  /** How long the container has been up, once the workspace is saved. */
  containerAgeSeconds?: number;
  /**
   * Harness error class from the response metadata, when the turn failed.
   *
   * Previously discarded. It is what distinguishes "ran out of clock" (
   * ChatDeadlineExpired) from "actually broke", and therefore what decides
   * whether a failed scheduled turn is worth promoting to a background job.
   */
  errorClass?: string;
  /**
   * The model deliberately ended the run in silence (OpenClaw's NO_REPLY,
   * surfaced by the harness as metadata.silent). A watcher with nothing new
   * does this on purpose: the run succeeded and there is nothing to post.
   */
  silent?: boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function getInvocationSigningSecret(): Promise<string> {
  if (
    cachedInvocationSigningSecret
    && invocationSigningSecretCachedAt
    && Date.now() - invocationSigningSecretCachedAt < CREDENTIALS_TTL_MS
  ) {
    return cachedInvocationSigningSecret;
  }
  if (!AGENT_INVOCATION_SIGNING_SECRET_ID) {
    throw new Error('AGENT_INVOCATION_SIGNING_SECRET_ID not configured');
  }
  const result = await secretsClient.send(
    new GetSecretValueCommand({ SecretId: AGENT_INVOCATION_SIGNING_SECRET_ID }),
  );
  const secret = result.SecretString || '';
  if (Buffer.byteLength(secret, 'utf8') < 32) {
    throw new Error('Agent invocation signing secret is missing or too short');
  }
  cachedInvocationSigningSecret = secret;
  invocationSigningSecretCachedAt = Date.now();
  return secret;
}

/**
 * Internal API key for the Next.js `/api/agent/*` broker, mirroring the
 * router. Returns `null` when unconfigured so the caller fails closed to the
 * link-free wording rather than issuing an unauthenticated request.
 */
async function getInternalApiKey(): Promise<string | null> {
  if (process.env.AGENT_INTERNAL_API_KEY) {
    return process.env.AGENT_INTERNAL_API_KEY;
  }
  if (
    cachedInternalApiKey
    && internalApiKeyCachedAt
    && Date.now() - internalApiKeyCachedAt < CREDENTIALS_TTL_MS
  ) {
    return cachedInternalApiKey;
  }
  if (!AGENT_INTERNAL_API_KEY_SECRET_ID) return null;
  const result = await secretsClient.send(
    new GetSecretValueCommand({
      SecretId: AGENT_INTERNAL_API_KEY_SECRET_ID,
    }),
  );
  cachedInternalApiKey = result.SecretString || '';
  internalApiKeyCachedAt = Date.now();
  return cachedInternalApiKey;
}

const CONSENT_LINK_ROUTE = '/api/agent/consent-link';
const CONSENT_LINK_TIMEOUT_MS = 5000;

type OwnerConsentLinkRequest = {
  kind: SignInNeed['kind'];
  /** The key to save. Only for `credential_entry`. */
  name?: string;
};

/** Which sign-in each auth-type notice reason needs; `streak` needs none. */
function signInNeedFor(
  reason: ScheduleFailureNoticeReason,
): SignInNeed | null {
  if (reason === 'auth') return { kind: 'user_account' };
  if (reason === 'prr-credential') {
    return { kind: 'credential_entry', detail: 'prr_pat' };
  }
  return null;
}

function consentLinkRequestFor(need: SignInNeed): OwnerConsentLinkRequest {
  return need.kind === 'credential_entry' && need.detail
    ? { kind: need.kind, name: need.detail }
    : { kind: need.kind };
}

/**
 * Mint the owner's fix-it link for a failure DM (#1890): a Google
 * re-authorization link by default, or the link for whichever service the
 * run could not sign in to.
 *
 * Deliberately best-effort and `null` on every failure: the owner must still
 * hear that their schedule is broken even if the link cannot be issued (the
 * broker rate-limits consent links to 20/hour per owner), so the DM text has a
 * link-free fallback. The owner is taken from the authoritative schedule
 * record and bound into the signed context — the broker derives it from there
 * and rejects any body selector.
 */
async function mintOwnerConsentLink(
  schedule: { ownerEmail: string; scheduleId: string; workspacePrefix: string },
  sessionId: string,
  log: Logger,
  consent: OwnerConsentLinkRequest = { kind: 'user_account' },
): Promise<string | null> {
  if (!APP_BASE_URL) return null;
  try {
    const apiKey = await getInternalApiKey();
    if (!apiKey) return null;
    const invocationSecret = await getInvocationSigningSecret();
    const invocationContext = createScheduledInvocationContextToken(
      invocationSecret,
      {
        ownerEmail: schedule.ownerEmail,
        sessionId,
        workspacePrefix: schedule.workspacePrefix,
      },
    );
    const requestBody = JSON.stringify(consent);
    const response = await fetch(
      `${APP_BASE_URL.replace(/\/+$/, '')}${CONSENT_LINK_ROUTE}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'X-Agent-Invocation-Context': invocationContext,
          ...createAgentRequestProof(
            deriveScheduledRequestProofKey(
              invocationSecret,
              invocationContext,
            ),
            {
              method: 'POST',
              route: CONSENT_LINK_ROUTE,
              body: requestBody,
            },
          ),
        },
        body: requestBody,
        signal: AbortSignal.timeout(CONSENT_LINK_TIMEOUT_MS),
      },
    );
    if (!response.ok) {
      log.warn('Consent link for a failing schedule returned non-OK', {
        httpStatus: response.status,
        scheduleId: schedule.scheduleId,
      });
      return null;
    }
    const body = (await response.json().catch(() => ({}))) as {
      url?: unknown;
    };
    // Only an absolute https URL on the app's own origin reaches the owner: a
    // Chat hyperlink is a click target, so an unexpected shape is dropped
    // rather than rendered.
    if (typeof body.url !== 'string') return null;
    const expectedOrigin = new URL(APP_BASE_URL).origin;
    const parsed = new URL(body.url, expectedOrigin);
    if (parsed.protocol !== 'https:' || parsed.origin !== expectedOrigin) {
      log.warn('Consent link had an unexpected origin', {
        scheduleId: schedule.scheduleId,
      });
      return null;
    }
    return parsed.toString();
  } catch (error) {
    log.warn('Failed to mint a consent link for a failing schedule', {
      scheduleId: schedule.scheduleId,
      error: errorDetail(error),
    });
    return null;
  }
}

// Keyless WIF auth (#1989); the auth client refreshes its own token.
async function getChatClient(): Promise<ReturnType<typeof chatPkg.chat>> {
  if (cachedChatClient) return cachedChatClient;
  cachedChatClient = chatPkg.chat({
    version: 'v1',
    auth: getChatAuth(),
  });
  return cachedChatClient;
}

function getChatAuth(): GoogleChatWifAuth {
  cachedChatAuth ??= createGoogleChatWifAuth();
  return cachedChatAuth;
}

/**
 * Name the Chat session a scheduled post opened, so the person can find it in
 * their list. Best effort: the post is already delivered. False means the title
 * did not change, so the next run should try again.
 */
async function titleScheduledSession(
  threadName: string,
  scheduleName: string,
  log: Logger,
): Promise<boolean> {
  if (!CHAT_SESSION_TITLES) return false;
  try {
    const { url, body } = scheduledSessionTitle(
      threadName,
      scheduleName,
      SCHEDULES_SHARE_SESSION ? null : new Date(),
    );
    await getChatAuth().request({
      url,
      method: 'PATCH',
      data: body,
      timeout: CHAT_TITLE_TIMEOUT_MS,
      retry: false,
    });
    return true;
  } catch (error) {
    log.warn('Scheduled Chat session could not be titled', {
      error: errorDetail(error),
    });
    return false;
  }
}

async function getRuntimeId(log: Logger): Promise<string> {
  let runtimeId = process.env.AGENTCORE_RUNTIME_ID || '';
  if (runtimeId) return runtimeId;
  if (
    cachedRuntimeId &&
    runtimeIdCachedAt &&
    Date.now() - runtimeIdCachedAt < RUNTIME_ID_TTL_MS
  ) {
    return cachedRuntimeId;
  }
  try {
    const param = await ssmClient.send(
      new GetParameterCommand({
        Name: `/aistudio/${ENVIRONMENT}/agentcore-runtime-id`,
      }),
    );
    runtimeId = param.Parameter?.Value || '';
    if (runtimeId) {
      cachedRuntimeId = runtimeId;
      runtimeIdCachedAt = Date.now();
    }
  } catch (error) {
    log.error('Failed to resolve AgentCore Runtime ID from SSM', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return runtimeId;
}

/**
 * Drain an AgentCore SSE stream, discard heartbeat and start events, and
 * return the last event carrying a `result` field.
 *
 * Stream contract (see infra/agent-image/agentcore_wrapper.py):
 *   - start event:     {"type": "start"} — immediate header flush
 *   - heartbeat event: {"type": "heartbeat", "elapsed_s": int} every ~30s
 *   - progress event:  only sent for a router turn (it asks with `turn_id`)
 *   - final event:     {"result": "...", "metadata": {...}}
 *
 * SYNC: This function is intentionally duplicated in agent-router/index.ts
 * (function `consumeAgentCoreStream`). The two Lambda bundles compile
 * independently (each has its own tsconfig with rootDir=./), so sharing
 * source files requires build pipeline changes. If you modify the SSE
 * parsing logic here, update `consumeAgentCoreStream` in
 * infra/lambdas/agent-router/index.ts too, and vice versa.
 *
 * Known differences (intentional):
 *   - agent-cron accepts `Response`, agent-router accepts `{ body: unknown }`
 *   - agent-cron logs `totalElapsedMs` and `mode: 'streaming'`
 *   - agent-router passes start, heartbeat and progress events to `onEvent`
 */
async function consumeAgentCoreStream(
  response: Response,
  log: Logger,
  fetchStart: number,
): Promise<Record<string, unknown> | null> {
  if (!response.body) {
    log.error('AgentCore SSE response has no body');
    return null;
  }

  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let heartbeats = 0;
  let lastResultEvent: Record<string, unknown> | null = null;

  // SSE events are separated by a blank line. Each event has zero or more
  // `data:` lines whose payload concatenated forms a JSON object.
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
        if (obj.type === 'start') return; // Header-flush event — no payload to process
        if (obj.type === 'heartbeat') {
          heartbeats += 1;
          return;
        }
        if (typeof obj.result === 'string') {
          lastResultEvent = obj;
        }
      }
    } catch {
      // Ignore non-JSON SSE frames (e.g. comments).
    }
  };

  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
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
    totalElapsedMs: Date.now() - fetchStart,
    heartbeats,
    haveResult: lastResultEvent !== null,
    mode: 'streaming',
  });

  return lastResultEvent;
}

function invokeFailure(
  response: string,
  workspaceFinalizationConfirmed = false,
): InvokeResult {
  return {
    response,
    inputTokens: 0,
    outputTokens: 0,
    ok: false,
    workspaceFinalizationConfirmed,
  };
}

function resolveAgentCoreRuntimeArn(
  runtimeId: string,
  log: Logger,
): { runtimeArn: string } | { failure: InvokeResult } {
  if (runtimeId.startsWith('arn:')) return { runtimeArn: runtimeId };

  const region = process.env.AWS_REGION || 'us-east-1';
  const account = process.env.AWS_ACCOUNT_ID || '';
  if (!account) {
    log.error('AWS_ACCOUNT_ID env var not set — cannot construct AgentCore ARN', {
      runtimeId,
    });
    return {
      failure: invokeFailure(
        'Agent configuration error — missing AWS account ID.',
        true,
      ),
    };
  }
  return {
    runtimeArn: `arn:aws:bedrock-agentcore:${region}:${account}:runtime/${runtimeId}`,
  };
}

async function createAgentCoreRequest(options: {
  runtimeArn: string;
  prompt: string;
  userEmail: string;
  sessionId: string;
  userContext: {
    displayName?: string;
    workspacePrefix?: string;
    conversationSessionId?: string;
    goalId?: string;
  };
  remainingMs: () => number;
}): Promise<HttpRequest> {
  const {
    runtimeArn,
    prompt,
    userEmail,
    sessionId,
    userContext,
    remainingMs,
  } = options;
  const region = process.env.AWS_REGION || 'us-east-1';
  const invocationSecret = await getInvocationSigningSecret();
  const invocationContext = createScheduledInvocationContextToken(
    invocationSecret,
    {
      ownerEmail: userEmail,
      sessionId,
      workspacePrefix: userContext.workspacePrefix ?? '',
      goalId: userContext.goalId,
    },
  );
  // Read the clock after fetching the signing secret: the deadline must reflect
  // the time actually left when the request is ready to leave this Lambda.
  const turnDeadlineS = resolveTurnDeadlineS(remainingMs());
  return new HttpRequest({
    method: 'POST',
    protocol: 'https:',
    hostname: `bedrock-agentcore.${region}.amazonaws.com`,
    path: `/runtimes/${encodeURIComponent(runtimeArn)}/invocations`,
    headers: {
      'Content-Type': 'application/json',
      host: `bedrock-agentcore.${region}.amazonaws.com`,
      'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': sessionId,
      'X-Amzn-Bedrock-AgentCore-Runtime-User-Id': userEmail,
    },
    body: JSON.stringify({
      prompt,
      user_email: userEmail,
      user_display_name: userContext.displayName ?? '',
      workspace_prefix: userContext.workspacePrefix ?? '',
      ...(userContext.conversationSessionId
        ? { conversation_session_id: userContext.conversationSessionId }
        : {}),
      invocation_context: invocationContext,
      invocation_request_proof_key: deriveScheduledRequestProofKey(
        invocationSecret,
        invocationContext,
      ),
      // Without this the harness falls back to its fixed 550s default, which is
      // measured from a later start than our abort and so can never fire first.
      deadline_s: turnDeadlineS,
      source: 'scheduled',
    }),
  });
}

type AgentCoreResponseRead =
  | { responseBody: Record<string, unknown> }
  | { failure: InvokeResult };

async function readAgentCoreResponse(
  response: Response,
  log: Logger,
  fetchStart: number,
): Promise<AgentCoreResponseRead> {
  if (!response.ok) {
    const errBody = await response.text();
    log.error('AgentCore invocation failed', {
      status: response.status,
      body: errBody.substring(0, 500),
    });
    return {
      failure: invokeFailure(
        'Agent encountered an error processing scheduled task.',
      ),
    };
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('text/event-stream')) {
    const finalEvent = await consumeAgentCoreStream(response, log, fetchStart);
    return finalEvent
      ? { responseBody: finalEvent }
      : { failure: invokeFailure('No response from agent.') };
  }

  const parsed: unknown = await response.json();
  log.info('AgentCore response body parsed', {
    totalElapsedMs: Date.now() - fetchStart,
    mode: 'buffered',
  });
  if (!parsed || typeof parsed !== 'object') {
    log.error('AgentCore returned non-object body', { kind: typeof parsed });
    return {
      failure: invokeFailure('Agent returned an unexpected response shape.'),
    };
  }
  return { responseBody: parsed as Record<string, unknown> };
}

function toInvokeResult(responseBody: Record<string, unknown>): InvokeResult {
  const rawResult = responseBody.result;
  const metadata =
    responseBody.metadata && typeof responseBody.metadata === 'object'
      ? (responseBody.metadata as Record<string, unknown>)
      : {};
  const containerAgeSeconds = readContainerAge(metadata.container_age_s);
  // Deliberate silence is only trusted on a turn that did not fail; a failed
  // turn always surfaces its error text.
  const silent = metadata.silent === true && metadata.failed !== true;
  if (silent) {
    return {
      response: '',
      inputTokens:
        typeof metadata.input_tokens === 'number' ? metadata.input_tokens : 0,
      outputTokens:
        typeof metadata.output_tokens === 'number' ? metadata.output_tokens : 0,
      ok: true,
      silent: true,
      workspaceFinalizationConfirmed:
        metadata.workspace_finalization_confirmed === true,
      containerAgeSeconds,
    };
  }
  const result = typeof rawResult === 'string' && rawResult.length > 0
    ? rawResult
    : 'No response from agent.';
  const ok =
    typeof rawResult === 'string' &&
    rawResult.length > 0 &&
    metadata.failed !== true;
  const errorClass =
    typeof metadata.error_class === 'string' && metadata.error_class
      ? metadata.error_class
      : undefined;
  return {
    response: result,
    inputTokens:
      typeof metadata.input_tokens === 'number' ? metadata.input_tokens : 0,
    outputTokens:
      typeof metadata.output_tokens === 'number' ? metadata.output_tokens : 0,
    ok,
    errorClass,
    workspaceFinalizationConfirmed:
      metadata.workspace_finalization_confirmed === true,
    containerAgeSeconds,
  };
}

function shouldRetainScheduledTurnLock(result: InvokeResult): boolean {
  return !result.workspaceFinalizationConfirmed;
}

interface AgentCoreInvocation {
  prompt: string;
  userEmail: string;
  sessionId: string;
  log: Logger;
  userContext: {
    displayName?: string;
    workspacePrefix?: string;
    conversationSessionId?: string;
    /** Set when this turn is a check on a goal. */
    goalId?: string;
  };
  remainingMs: () => number;
}

async function invokeAgentCore(
  invocation: AgentCoreInvocation,
): Promise<InvokeResult> {
  const {
    prompt,
    userEmail,
    sessionId,
    log,
    userContext,
    remainingMs,
  } = invocation;
  const runtimeId = await getRuntimeId(log);
  if (!runtimeId) {
    return invokeFailure('Agent is not yet deployed.', true);
  }

  const invokeStart = Date.now();
  try {
    const runtime = resolveAgentCoreRuntimeArn(runtimeId, log);
    if ('failure' in runtime) return runtime.failure;
    const request = await createAgentCoreRequest({
      runtimeArn: runtime.runtimeArn,
      prompt,
      userEmail,
      sessionId,
      userContext,
      remainingMs,
    });
    const signed = await agentCoreSigner.sign(request);
    const fetchStart = Date.now();
    const response = await fetch(`https://${signed.hostname}${signed.path}`, {
      method: signed.method,
      headers: signed.headers as Record<string, string>,
      body: signed.body as string,
      // Derived from the SAME clock as turnDeadlineS above, so the ordering
      // harness-deadline < abort < Lambda-timeout actually holds. The old
      // hardcoded 870s assumed a 900s Lambda and zero startup cost; when
      // reaching the container took ~47s, the abort beat the harness and threw
      // away a turn that had already succeeded.
      signal: AbortSignal.timeout(resolveAbortMs(remainingMs())),
    });
    log.info('AgentCore response headers received', {
      status: response.status,
      contentType: response.headers.get('content-type') ?? 'none',
      timeToHeadersMs: Date.now() - fetchStart,
    });

    const readResult = await readAgentCoreResponse(response, log, fetchStart);
    return 'failure' in readResult
      ? readResult.failure
      : toInvokeResult(readResult.responseBody);
  } catch (error) {
    const errName = error instanceof Error ? error.name : 'Unknown';
    const errMsg = error instanceof Error ? error.message : String(error);
    log.error('AgentCore invocation error', {
      errorName: errName,
      error: errMsg,
      elapsedMs: Date.now() - invokeStart,
    });
    return invokeFailure(
      errName === 'TimeoutError'
        ? 'This scheduled task ran out of time before it could finish. It was still working when the deadline was reached — consider narrowing what it does, or splitting it into smaller scheduled tasks.'
        : 'Agent temporarily unavailable for scheduled task. Please try again later.',
    );
  }
}

/** Ends the owner's container. The session id stays valid for the next turn. */
async function stopAgentCoreSession(
  sessionId: string,
  signal: AbortSignal,
  log: Logger,
): Promise<number> {
  const runtime = resolveAgentCoreRuntimeArn(await getRuntimeId(log), log);
  if ('failure' in runtime) throw new Error(runtime.failure.response);
  const region = process.env.AWS_REGION || 'us-east-1';
  const hostname = `bedrock-agentcore.${region}.amazonaws.com`;
  const signed = await agentCoreSigner.sign(
    new HttpRequest({
      method: 'POST',
      protocol: 'https:',
      hostname,
      path: `/runtimes/${encodeURIComponent(runtime.runtimeArn)}/stopruntimesession`,
      headers: {
        'Content-Type': 'application/json',
        host: hostname,
        'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': sessionId,
      },
    }),
  );
  const response = await fetch(`https://${signed.hostname}${signed.path}`, {
    method: signed.method,
    headers: signed.headers as Record<string, string>,
    signal,
  });
  return response.status;
}

/**
 * Promote a recoverable scheduled turn to the background job-runner.
 *
 * A deadline resumes the same AgentCore session. Context overflow restarts in
 * a derived fresh session because resuming the overflowing transcript would
 * fail again. Both paths use the same ECS runner and post the finished answer
 * to the owner's Chat space.
 *
 * Returns a structured outcome. The caller reports every abort to
 * agent_failures, then falls back to posting the partial response.
 */
interface ScheduledJobInput {
  /** Build-rotated AgentCore runtime affinity. */
  sessionId: string;
  /** Deployment-stable owner workspace mutex shared with interactive turns. */
  workspaceLockId: string;
  /** Schedule/day-scoped OpenClaw transcript identity. */
  conversationSessionId: string;
  scheduleId: string;
  runtimeId: string;
  userEmail: string;
  displayName: string;
  workspacePrefix: string;
  spaceName: string;
  originalPrompt: string;
  scheduleName: string;
  reason: PromotionReason;
}

interface JobRunnerConfig {
  clusterArn: string;
  taskDefArn: string;
  subnets: string[];
  securityGroup: string;
  containerName: string;
}

interface ScheduledJobLaunchIdentity {
  clientToken: string;
  startedBy: string;
}

// The resolver is delivered eight minutes after it is queued. The promoted-row
// insert is bounded to 30 seconds and each of two idempotent RunTask attempts
// to 20 seconds, so even the latest possible acceptance precedes the resolver
// by well over ECS's documented five-minute consistency backoff window.
const RUN_TASK_ATTEMPT_TIMEOUT_MS = 20_000;

interface LaunchScheduledJobOptions {
  input: ScheduledJobInput;
  lockToken: string;
  scheduledRunId: string;
  fireKey?: string;
  launchIdentity: ScheduledJobLaunchIdentity;
  config: JobRunnerConfig;
  log: Logger;
}

interface PromoteScheduledTurnOptions {
  input: ScheduledJobInput;
  lockToken: string;
  fireIdentity: ScheduleFireIdentity | null;
  log: Logger;
  reserveRun: () => Promise<string>;
  prepareLaunch: (
    scheduledRunId: string,
    launchIdentity: ScheduledJobLaunchIdentity,
  ) => Promise<void>;
  persistRun: (scheduledRunId: string) => Promise<void>;
  afterLaunchFailure: (
    scheduledRunId: string,
    errorMessage: string,
  ) => Promise<void>;
}

type PromotionResult =
  | {
      promoted: true;
      /** Present when ECS accepted state could not be resolved safely. */
      ambiguity?: string;
    }
  | {
      promoted: false;
      phase:
        | 'job-runner-config'
        | 'lock-config'
        | 'lock-renew'
        | 'run-telemetry'
        | 'reconciliation-enqueue'
        | 'run-task';
      severity: 'error' | 'warn';
      errorMessage: string;
    };

type PromotionPreparation =
  | {
      prepared: true;
      scheduledRunId: string;
      launchIdentity: ScheduledJobLaunchIdentity;
    }
  | {
      prepared: false;
      failure: Extract<PromotionResult, { promoted: false }>;
    };

class AmbiguousRunTaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AmbiguousRunTaskError';
  }
}

function errorDetail(error: unknown): string {
  return sanitizeDiagnostic(
    error instanceof Error ? error.message : String(error),
  );
}

async function prepareScheduledJobPromotion(
  options: PromoteScheduledTurnOptions,
): Promise<PromotionPreparation> {
  const {
    fireIdentity,
    lockToken,
    log,
    reserveRun,
    prepareLaunch,
    persistRun,
  } = options;
  let scheduledRunId: string;
  try {
    // Reserve the exact future row ID without creating any non-terminal state.
    scheduledRunId = await reserveRun();
  } catch (error) {
    const detail = errorDetail(error);
    log.error('Job promotion telemetry failed — posting the partial instead', {
      error: detail,
    });
    return {
      prepared: false,
      failure: {
        promoted: false,
        phase: 'run-telemetry',
        severity: 'error',
        errorMessage: `Promotion telemetry failed: ${detail}`,
      },
    };
  }
  const launchIdentity = fireIdentity
    ? scheduleFireLaunchIdentity(fireIdentity)
    : legacyScheduledJobLaunchIdentity(lockToken);
  try {
    // Install the delayed, durable resolver before making the side effect.
    await prepareLaunch(scheduledRunId, launchIdentity);
  } catch (error) {
    const detail = errorDetail(error);
    log.error(
      'Job promotion reconciliation could not be prepared — task not launched',
      { error: detail },
    );
    return {
      prepared: false,
      failure: {
        promoted: false,
        phase: 'reconciliation-enqueue',
        severity: 'error',
        errorMessage: `Promotion reconciliation setup failed: ${detail}`,
      },
    };
  }
  try {
    // The durable resolver already carries this reserved ID. A hard crash
    // before/during this insert either leaves no row or a row the resolver can
    // close; no promoted row can exist without a resolver.
    await persistRun(scheduledRunId);
  } catch (error) {
    const detail = errorDetail(error);
    log.error('Job promotion telemetry failed — task not launched', {
      error: detail,
    });
    return {
      prepared: false,
      failure: {
        promoted: false,
        phase: 'run-telemetry',
        severity: 'error',
        errorMessage: `Promotion telemetry failed: ${detail}`,
      },
    };
  }
  return { prepared: true, scheduledRunId, launchIdentity };
}

function readJobRunnerConfig(log: Logger): JobRunnerConfig | null {
  const config = {
    clusterArn: process.env.JOB_CLUSTER_ARN || '',
    taskDefArn: process.env.JOB_TASK_DEF_ARN || '',
    subnets: (process.env.JOB_SUBNETS || '').split(',').filter(Boolean),
    securityGroup: process.env.JOB_SECURITY_GROUP || '',
    containerName: JOB_CONTAINER_NAME,
  };
  if (
    !config.clusterArn
    || !config.taskDefArn
    || config.subnets.length === 0
    || !config.securityGroup
  ) {
    log.warn('Job promotion not configured — posting the partial instead');
    return null;
  }
  return config;
}

function legacyScheduledJobLaunchIdentity(
  lockToken: string,
): ScheduledJobLaunchIdentity {
  const digest = crypto
    .createHash('sha256')
    .update(`legacy-scheduled-lock#${lockToken}`)
    .digest('hex');
  return {
    clientToken: lockToken,
    startedBy: scheduledRunStartedBy(digest),
  };
}

function ecsTaskLookupDependencies(
  clusterArn: string,
  startedBy: string,
): RunTaskLookupDependencies {
  return {
    startedBy,
    // ECS requires startedBy to be the only ListTasks filter. With no status
    // filter this returns live tasks for the exact schedule fire.
    listRunningTasks: async () => {
      const result = await ecsClient.send(
        new ListTasksCommand({
          cluster: clusterArn,
          startedBy,
        }),
      );
      return result.taskArns ?? [];
    },
    // Stopped tasks cannot be queried with startedBy. Page through the bounded
    // recent STOPPED set, then DescribeTasks and filter the exact startedBy.
    listStoppedTasks: async (nextToken) => {
      const result = await ecsClient.send(
        new ListTasksCommand({
          cluster: clusterArn,
          desiredStatus: 'STOPPED',
          maxResults: 100,
          ...(nextToken ? { nextToken } : {}),
        }),
      );
      return {
        taskArns: result.taskArns ?? [],
        ...(result.nextToken ? { nextToken: result.nextToken } : {}),
      };
    },
    describeTasks: async (taskArns) => {
      const result = await ecsClient.send(
        new DescribeTasksCommand({
          cluster: clusterArn,
          tasks: taskArns,
        }),
      );
      return result.tasks?.map((task) => ({
        ...(task.taskArn ? { taskArn: task.taskArn } : {}),
        ...(task.startedBy ? { startedBy: task.startedBy } : {}),
      })) ?? [];
    },
  };
}

async function launchScheduledJob(
  options: LaunchScheduledJobOptions,
): Promise<void> {
  const {
    input,
    lockToken,
    scheduledRunId,
    fireKey,
    launchIdentity,
    config,
    log,
  } = options;
  const payload = buildJobPayload({
    sessionId: input.sessionId,
    workspaceLockId: input.workspaceLockId,
    conversationSessionId: input.conversationSessionId,
    reason: input.reason,
    lockToken,
    runtimeId: input.runtimeId,
    userEmail: input.userEmail,
    displayName: input.displayName,
    workspacePrefix: input.workspacePrefix,
    spaceName: input.spaceName,
    scheduleId: input.scheduleId,
    scheduleName: input.scheduleName,
    scheduledRunId,
    fireKey,
    // Scheduled tasks always deliver to the owner's DM, never a shared space.
    isDM: true,
    originalPrompt: input.originalPrompt,
  });
  const runTaskInput = {
    cluster: config.clusterArn,
    taskDefinition: config.taskDefArn,
    launchType: 'FARGATE',
    count: 1,
    clientToken: launchIdentity.clientToken,
    startedBy: launchIdentity.startedBy,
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
  } satisfies RunTaskCommandInput;
  const launch = await reconcileRunTaskLaunch({
    ...ecsTaskLookupDependencies(
      config.clusterArn,
      launchIdentity.startedBy,
    ),
    runTask: async (): Promise<RunTaskAttempt> => {
      const result = await ecsClient.send(
        new RunTaskCommand(runTaskInput),
        {
          abortSignal: AbortSignal.timeout(RUN_TASK_ATTEMPT_TIMEOUT_MS),
        },
      );
      return {
        taskArns: result.tasks
          ?.map((task) => task.taskArn)
          .filter((taskArn): taskArn is string => !!taskArn) ?? [],
        failures: result.failures?.map((failure) => ({
          ...(failure.reason ? { reason: failure.reason } : {}),
          ...(failure.detail ? { detail: failure.detail } : {}),
        })) ?? [],
      };
    },
    wait: (delayMs) =>
      new Promise((resolve) => {
        setTimeout(resolve, delayMs);
      }),
  });
  if (launch.status === 'ambiguous') {
    throw new AmbiguousRunTaskError(launch.errorMessage);
  }
  if (launch.status === 'rejected') {
    throw new Error(launch.errorMessage);
  }
  log.info('Scheduled turn promoted to background job', {
    marker: 'BACKGROUND_PROMOTION',
    source: 'cron',
    reason: input.reason,
    scheduleName: input.scheduleName,
    sessionId: input.sessionId,
    taskArn: launch.taskArn,
    startedBy: launchIdentity.startedBy,
    reconciled: launch.reconciled,
  });
}

async function promoteScheduledTurnToJob(
  options: PromoteScheduledTurnOptions,
): Promise<PromotionResult> {
  const {
    input,
    lockToken,
    log,
    afterLaunchFailure,
  } = options;
  const config = readJobRunnerConfig(log);
  if (!config) {
    return {
      promoted: false,
      phase: 'job-runner-config',
      severity: 'error',
      errorMessage: 'Background job runner configuration is incomplete',
    };
  }
  const renewal = await renewJobLock(
    input.workspaceLockId,
    lockToken,
    SESSION_LOCKS_TABLE,
    jobLockDynamoClient,
    log,
  );
  if (!renewal.acquired) {
    return {
      promoted: false,
      phase: renewal.phase === 'lock-config' ? 'lock-config' : 'lock-renew',
      severity: renewal.severity,
      errorMessage: renewal.errorMessage,
    };
  }
  const preparation = await prepareScheduledJobPromotion(options);
  if (!preparation.prepared) return preparation.failure;
  const { scheduledRunId, launchIdentity } = preparation;
  try {
    await launchScheduledJob({
      input,
      lockToken,
      scheduledRunId,
      fireKey: options.fireIdentity?.key,
      launchIdentity,
      config,
      log,
    });
    return { promoted: true };
  } catch (error) {
    const detail = errorDetail(error);
    let errorMessage = `RunTask failed: ${detail}`;
    if (error instanceof AmbiguousRunTaskError) {
      // An accepted task may already own this payload. Do not terminalize its
      // row or post the partial: either action can conflict with the eventual
      // full result. Retain the lock and expose the uncertainty to monitoring.
      log.error('Job promotion outcome is ambiguous — retaining the job state', {
        error: detail,
      });
      return { promoted: true, ambiguity: detail };
    }
    log.error('Job promotion failed — posting the partial instead', {
      error: detail,
    });
    try {
      // No task exists to emit STOPPED, so close the exact promoted row before
      // falling back to the partial response. The later ordinary terminal row
      // remains the latest per-fire result shown to users.
      await afterLaunchFailure(scheduledRunId, errorMessage);
    } catch (terminalError) {
      const detail = terminalError instanceof Error
        ? terminalError.message
        : String(terminalError);
      log.error('Failed to terminalize rejected job promotion', {
        scheduledRunId,
        error: detail,
      });
      errorMessage += `; terminal telemetry failed: ${detail}`;
    }
    return {
      promoted: false,
      phase: 'run-task',
      severity: 'error',
      errorMessage,
    };
  }
}

type PreparedScheduledChatMessage = {
  requestBody: Record<string, unknown>;
  retryText: string;
  responseLength: number;
  responseBytes: number;
  truncated: boolean;
  hasCards: boolean;
  hasAccessoryWidgets: boolean;
};

function prepareScheduledChatMessage(
  spaceName: string,
  text: string,
  log: Logger,
): PreparedScheduledChatMessage {
  // Lift any PSD_AGENT_RICH_V1 envelope out of the reply before truncating —
  // a cut inside the sentinels leaves a malformed envelope and the user sees
  // raw JSON instead of a card. Mirrors the agent-router behaviour so
  // scheduled tasks (morning brief etc.) can deliver cards/charts too.
  const { envelope, remaining, malformed } = extractRichEnvelope(text);
  if (malformed) {
    log.warn('rich_envelope_malformed — falling back to plain text', {
      space: spaceName,
      preview: text.slice(0, 200),
    });
  }

  // Deliberately narrower than the router's equivalent: `actionResponse` steers
  // the reply to an interactive Chat event (a card click, a dialog) and a
  // scheduled fire has no such event to respond to, so the cron has never
  // forwarded it. This is not drift from agent-router/index.ts.
  const richParts: Record<string, unknown> = {};
  if (envelope) {
    if (envelope.cardsV2) {
      richParts.cardsV2 = withClickTopic(envelope.cardsV2);
    }
    if (envelope.accessoryWidgets) {
      richParts.accessoryWidgets = withClickTopic(envelope.accessoryWidgets);
    }
  }
  // `remaining` arrives trimmed; trim the fallback too so re-preparing
  // `retryText` yields the identical body on the durable retry.
  const proseSource = envelope
    ? remaining || envelope.textFallback?.trim() || 'Rich response'
    : remaining || text;
  // Google Chat's real ceiling is 32,000 bytes of text + cards, not 4,096
  // characters, and cards share that one budget.
  const fitted = fitChatMessageText(proseSource, richParts);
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
    requestBody: { ...richParts, text: fitted.text },
    // The durable outbox carries the already-fitted prose with the rich
    // envelope re-wrapped, so its bounds can never reject a response the
    // initial Chat call accepted — and a retried card stays a card instead of
    // silently degrading to plain prose.
    retryText: recomposeRichText(fitted.text, richParts),
    responseLength: fitted.text.length,
    responseBytes: fitted.deliveredBytes,
    truncated: fitted.truncated,
    hasCards: Boolean(envelope?.cardsV2),
    hasAccessoryWidgets: Boolean(envelope?.accessoryWidgets),
  };
}

/**
 * A session the person deleted must not lose the post, so Chat opens a new
 * thread instead and the caller stores the name that comes back.
 */
function scheduledChatCreateRequest(
  spaceName: string,
  requestBody: Record<string, unknown>,
  requestId?: string,
  sharedThreadName?: string,
) {
  return {
    parent: spaceName,
    ...(requestId ? { requestId } : {}),
    ...(sharedThreadName
      ? { messageReplyOption: 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD' }
      : {}),
    requestBody: sharedThreadName
      ? { ...requestBody, thread: { name: sharedThreadName } }
      : requestBody,
  };
}

async function sendPreparedChatMessage(
  spaceName: string,
  prepared: PreparedScheduledChatMessage,
  log: Logger,
  requestId?: string,
  sharedThreadName?: string,
): Promise<string | null> {
  const chatClient = await getChatClient();
  const created = await chatClient.spaces.messages.create(
    scheduledChatCreateRequest(
      spaceName,
      prepared.requestBody,
      requestId,
      sharedThreadName,
    ),
  );
  // Google assigns the thread on create. It is the only handle a staff member
  // can reply into, so it is what the thread → session mapping is keyed on.
  const threadName = created?.data?.thread?.name ?? null;
  log.info('Scheduled response sent to Google Chat', {
    space: spaceName,
    thread: threadName,
    responseLength: prepared.responseLength,
    responseBytes: prepared.responseBytes,
    truncatedAtCap: prepared.truncated,
    hasCards: prepared.hasCards,
    hasAccessoryWidgets: prepared.hasAccessoryWidgets,
  });
  return threadName;
}

async function sendChatMessage(
  spaceName: string,
  text: string,
  log: Logger,
  requestId?: string,
  sharedThreadName?: string,
): Promise<string | null> {
  return sendPreparedChatMessage(
    spaceName,
    prepareScheduledChatMessage(spaceName, text, log),
    log,
    requestId,
    sharedThreadName,
  );
}

type ScheduleIdentity = Pick<
  AuthorizedSchedule,
  'workspacePrefix' | 'scheduleId' | 'dmSpaceName'
>;

function scheduleSessionOwner(schedule: ScheduleIdentity) {
  return {
    tableName: THREAD_SESSIONS_TABLE,
    workspacePrefix: schedule.workspacePrefix,
    scheduleId: schedule.scheduleId,
    spaceName: schedule.dmSpaceName,
  };
}

/** The Chat session this schedule already posts into, if it has one. */
async function findScheduleChatSession(
  schedule: ScheduleIdentity,
  log: Logger,
): Promise<ScheduleChatSession | null> {
  if (!SCHEDULES_SHARE_SESSION) return null;
  return lookupScheduleChatSession(
    threadSessionDynamoClient,
    scheduleSessionOwner(schedule),
    log,
  );
}

async function keepScheduleChatSession(
  schedule: ScheduleIdentity,
  session: ScheduleChatSession,
  log: Logger,
): Promise<void> {
  if (!SCHEDULES_SHARE_SESSION) return;
  await saveScheduleChatSession(
    threadSessionDynamoClient,
    scheduleSessionOwner(schedule),
    session,
    log,
  );
}

async function enqueueScheduledChatDelivery(
  spaceName: string,
  text: string,
  requestId: string,
  log: Logger,
  links: { fireKey?: string; threadName?: string } = {},
): Promise<void> {
  if (!ROUTER_QUEUE_URL) {
    throw new Error('ROUTER_QUEUE_URL is not configured');
  }
  const messageBody = buildScheduledChatDeliveryEnvelope(
    spaceName,
    text,
    requestId,
    links.fireKey,
    links.threadName,
  );
  if (
    Buffer.byteLength(messageBody, 'utf8') >
    MAX_SCHEDULED_CHAT_DELIVERY_ENVELOPE_BYTES
  ) {
    throw new Error('Scheduled Chat delivery envelope is too large');
  }
  let lastError: unknown;
  for (const delayMs of [0, 250, 750]) {
    if (delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    try {
      await sqsClient.send(
        new SendMessageCommand({
          QueueUrl: ROUTER_QUEUE_URL,
          MessageBody: messageBody,
          DelaySeconds: 15,
        }),
      );
      lastError = undefined;
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) throw lastError;
  log.warn('Queued scheduled response for durable Chat delivery retry', {
    space: spaceName,
    requestId,
  });
}

/**
 * Must stay in lockstep with the router's MAX_CHAT_DELIVERY_ENVELOPE_BYTES:
 * the router is what parses this envelope back off the queue, and the outbox
 * must never reject a reply the primary Chat call accepted. SQS allows 256 KiB.
 */
const MAX_SCHEDULED_CHAT_DELIVERY_ENVELOPE_BYTES = 240 * 1024;

function buildScheduledChatDeliveryEnvelope(
  spaceName: string,
  text: string,
  requestId: string,
  fireKey?: string,
  threadName?: string,
): string {
  return JSON.stringify({
    kind: 'agent-chat-delivery-v1',
    spaceName,
    ...(threadName ? { threadName } : {}),
    text,
    deliveryContext: {
      isSharedSpace: false,
      durableDelivery: false,
      deliveryRequestId: requestId,
    },
    // Optional: the router resolves the `deferred` run row this fire left
    // behind. A fire with no key (a legacy invocation that carries no
    // occurrence identity) simply omits it; the row then stays `deferred`,
    // which is still truthful — it is never silently promoted to success.
    ...(fireKey ? { scheduledRun: { fireKey } } : {}),
  });
}

type HandlerResult = {
  status: 'success' | 'error' | 'skipped';
  scheduleId: string;
};

interface ScheduledResultContext {
  schedule: AuthorizedSchedule;
  scheduleName: string;
  startTime: number;
  /** After the owner-wide lock was won; `startTime` includes that wait. */
  turnStartedAt: number;
  sessionId: string;
  runtimeSessionId: string;
  workspaceLockId: string;
  fireIdentity: ScheduleFireIdentity | null;
  result: InvokeResult;
  log: Logger;
  /** The session earlier runs of this schedule posted into. */
  chatSession?: ScheduleChatSession | null;
}

async function sendPromotionAcknowledgement(
  context: ScheduledResultContext,
  reason: PromotionReason,
): Promise<void> {
  const { schedule, scheduleName, log } = context;
  const acknowledgement =
    reason === 'context-overflow'
      ? "⏳ This run grew too large to finish in one pass, so I'm starting it over in the background with a longer budget. I'll post the result here when it's done."
      : "⏳ This is taking longer than one pass allows — I've moved it to a background job and will post the result here when it's done.";
  try {
    const ackThreadName = await sendChatMessage(
      schedule.dmSpaceName,
      `📋 **${scheduleName}**\n\n${acknowledgement}`,
      log,
      undefined,
      context.chatSession?.threadName,
    );
    // Map the ack's thread so "did this ever run?" in that thread reaches the
    // run's transcript (#1891). Only for a deadline promotion: a
    // context-overflow promotion deliberately RESTARTS the conversation
    // (resolveJobInvocation), so pointing a reply at the original session
    // would hand it the transcript that just overflowed.
    if (reason !== 'context-overflow') {
      await recordScheduledThreadSession(context, ackThreadName);
    } else {
      await rememberScheduleChatSession(context, ackThreadName);
    }
  } catch (error) {
    // The job is already running, so acknowledgement delivery is best-effort.
    log.warn('Promotion ack delivery failed; job still running', {
      error: errorDetail(error),
    });
  }
}

async function sendPromotionAmbiguityAcknowledgement(
  context: ScheduledResultContext,
): Promise<void> {
  const { schedule, scheduleName, log } = context;
  try {
    await sendChatMessage(
      schedule.dmSpaceName,
      `📋 **${scheduleName}**\n\n` +
        "⚠️ The background launch response was interrupted, so I couldn't " +
        "safely confirm whether it started. I won't launch it again and risk " +
        'duplicating work. If it did start, I will post the result here; ' +
        'the uncertainty has been recorded for monitoring.',
      log,
      undefined,
      context.chatSession?.threadName,
    );
  } catch (error) {
    log.warn('Promotion ambiguity acknowledgement failed', {
      error: errorDetail(error),
    });
  }
}

async function recordPromotedRun(
  context: ScheduledResultContext,
  scheduledRunId: string,
): Promise<void> {
  const { schedule, scheduleName, sessionId, result, startTime, log } = context;
  await createPromotedRun(
    {
      databaseResourceArn: DATABASE_RESOURCE_ARN,
      databaseSecretArn: DATABASE_SECRET_ARN,
      databaseName: DATABASE_NAME,
    },
    runTelemetryRdsClient,
    {
      scheduledRunId,
      fireKey: context.fireIdentity?.key,
      userEmail: schedule.ownerEmail,
      scheduleId: schedule.scheduleId,
      scheduleName,
      sessionId,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      latencyMs: Date.now() - startTime,
      status: 'promoted',
    },
  );
  log.info('Scheduled task promotion state persisted', {
    scheduledRunId,
    scheduleId: schedule.scheduleId,
    scheduleName,
    sessionId,
    email: sanitizeEmailForLog(schedule.ownerEmail),
    latencyMs: Date.now() - startTime,
  });
}

async function reservePromotionRunId(): Promise<string> {
  return reservePromotedRunId(
    {
      databaseResourceArn: DATABASE_RESOURCE_ARN,
      databaseSecretArn: DATABASE_SECRET_ARN,
      databaseName: DATABASE_NAME,
    },
    runTelemetryRdsClient,
  );
}

async function recordPromotionLaunchFailure(
  context: ScheduledResultContext,
  scheduledRunId: string,
  errorMessage: string,
): Promise<void> {
  const { schedule, scheduleName, sessionId, log } = context;
  const fireKey =
    context.fireIdentity?.key ?? `scheduled-run#${scheduledRunId}`;
  // RunTask rejected the request, so no ECS supervisor can repair this path.
  // Write the idempotent failure mirror before terminalizing the promoted row:
  // a failure keeps the row pending for retry, while a later terminalization
  // failure can safely upsert this same fire on the next invocation.
  await runTelemetry.recordCronFailureStrict(
    {
      userEmail: schedule.ownerEmail,
      scheduleId: schedule.scheduleId,
      fireKey,
      scheduleName,
      sessionId,
      errorMessage,
      severity: 'error',
      context: {
        phase: 'run-task',
        scheduledRunId,
      },
    },
    log,
  );
  await updatePromotedRunTerminal(
    {
      databaseResourceArn: DATABASE_RESOURCE_ARN,
      databaseSecretArn: DATABASE_SECRET_ARN,
      databaseName: DATABASE_NAME,
    },
    runTelemetryRdsClient,
    {
      scheduledRunId,
      fireKey,
      userEmail: schedule.ownerEmail,
      scheduleId: schedule.scheduleId,
      scheduleName,
      sessionId,
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: 0,
      status: 'error',
      errorMessage,
    },
  );
  log.info('Rejected job promotion terminalized', {
    scheduledRunId,
    scheduleId: schedule.scheduleId,
    sessionId,
    email: sanitizeEmailForLog(schedule.ownerEmail),
  });
}

async function enqueuePromotionReconciliation(
  context: ScheduledResultContext,
  scheduledRunId: string,
  launchIdentity: ScheduledJobLaunchIdentity,
): Promise<void> {
  const { schedule, scheduleName, sessionId, log } = context;
  const message: ScheduledRunReconciliationMessage = {
    type: 'scheduled-run-reconciliation',
    scheduledRunId,
    fireKey:
      context.fireIdentity?.key ?? `scheduled-run#${scheduledRunId}`,
    userEmail: schedule.ownerEmail,
    scheduleId: schedule.scheduleId,
    scheduleName,
    sessionId,
    startedBy: launchIdentity.startedBy,
    // Carried so a reconciliation that ends in failure can tell the owner,
    // without a second read of the authoritative schedule record (#1890).
    dmSpaceName: schedule.dmSpaceName,
    workspacePrefix: schedule.workspacePrefix,
  };
  try {
    if (!SCHEDULE_RECONCILIATION_QUEUE_URL) {
      throw new Error(
        'SCHEDULE_RECONCILIATION_QUEUE_URL is not configured',
      );
    }
    const result = await sqsClient.send(
      new SendMessageCommand({
        QueueUrl: SCHEDULE_RECONCILIATION_QUEUE_URL,
        DelaySeconds: SCHEDULED_RUN_RECONCILIATION_DELAY_SECONDS,
        MessageBody: JSON.stringify(message),
      }),
    );
    if (!result.MessageId) {
      throw new Error('SQS accepted no reconciliation message ID');
    }
    log.info('Delayed promotion reconciliation queued', {
      scheduledRunId,
      scheduleId: schedule.scheduleId,
      startedBy: launchIdentity.startedBy,
      messageId: result.MessageId,
      delaySeconds: SCHEDULED_RUN_RECONCILIATION_DELAY_SECONDS,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Delayed promotion reconciliation enqueue failed: ` +
        detail,
      { cause: error },
    );
  }
}

/**
 * Why this turn should continue in the job runner, or `null`. Never for a goal:
 * the runner signs a full owner turn, and a goal check may only read. A check
 * that ran out of time counts as failed, and the next one starts fresh.
 */
function schedulePromotionReason(
  schedule: AuthorizedSchedule,
  result: InvokeResult,
): ReturnType<typeof promotionReason> {
  return schedule.goal ? null : promotionReason(result.errorClass);
}

async function tryPromoteScheduledResult(
  context: ScheduledResultContext,
  lockToken: string,
): Promise<boolean> {
  const {
    schedule,
    scheduleName,
    sessionId,
    runtimeSessionId,
    workspaceLockId,
    result,
    log,
  } = context;
  const reason = schedulePromotionReason(schedule, result);
  if (reason === null) return false;
  const runtimeId = await getRuntimeId(log);
  if (!runtimeId) {
    await runTelemetry.recordCronFailure(
      {
        userEmail: schedule.ownerEmail,
        scheduleId: schedule.scheduleId,
        fireKey: context.fireIdentity?.key,
        scheduleName,
        sessionId,
        errorMessage: 'AgentCore Runtime ID is unavailable for job promotion',
        context: {
          phase: 'runtime-config',
          promotionReason: reason,
        },
      },
      log,
    );
    return false;
  }
  const promotion = await promoteScheduledTurnToJob({
    input: {
      sessionId: runtimeSessionId,
      workspaceLockId,
      conversationSessionId: sessionId,
      scheduleId: schedule.scheduleId,
      runtimeId,
      userEmail: schedule.ownerEmail,
      displayName: schedule.displayName ?? '',
      workspacePrefix: schedule.workspacePrefix,
      spaceName: schedule.dmSpaceName,
      ...(context.chatSession
        ? { threadName: context.chatSession.threadName }
        : {}),
      originalPrompt: schedule.prompt,
      scheduleName,
      reason,
    },
    lockToken,
    fireIdentity: context.fireIdentity,
    log,
    reserveRun: reservePromotionRunId,
    prepareLaunch: (scheduledRunId, launchIdentity) =>
      enqueuePromotionReconciliation(
        context,
        scheduledRunId,
        launchIdentity,
      ),
    persistRun: (scheduledRunId) =>
      recordPromotedRun(context, scheduledRunId),
    afterLaunchFailure: (scheduledRunId, errorMessage) =>
      recordPromotionLaunchFailure(context, scheduledRunId, errorMessage),
  });
  if (promotion.promoted && promotion.ambiguity) {
    await runTelemetry.recordCronFailure(
      {
        userEmail: schedule.ownerEmail,
        scheduleId: schedule.scheduleId,
        fireKey: context.fireIdentity?.key,
        scheduleName,
        sessionId,
        errorMessage: promotion.ambiguity,
        severity: 'error',
        context: {
          phase: 'run-task-ambiguous',
          promotionReason: reason,
        },
      },
      log,
    );
    await sendPromotionAmbiguityAcknowledgement(context);
    return true;
  }
  if (!promotion.promoted) {
    await runTelemetry.recordCronFailure(
      {
        userEmail: schedule.ownerEmail,
        scheduleId: schedule.scheduleId,
        fireKey: context.fireIdentity?.key,
        scheduleName,
        sessionId,
        errorMessage: promotion.errorMessage,
        severity: promotion.severity,
        context: {
          phase: promotion.phase,
          promotionReason: reason,
        },
      },
      log,
    );
    return false;
  }
  // The turn is recovering on the job path, so the harness's row no longer
  // describes a failed turn. Telemetry hygiene only — never let it break a
  // promotion that already succeeded.
  try {
    await settlePromotedTurnFailure(
      {
        databaseResourceArn: DATABASE_RESOURCE_ARN,
        databaseSecretArn: DATABASE_SECRET_ARN,
        databaseName: DATABASE_NAME,
      },
      runTelemetryRdsClient,
      {
        sessionId: runtimeSessionId,
        errorClass: result.errorClass ?? '',
      },
    );
  } catch (error) {
    log.warn('Could not settle the promoted turn\'s failure row', {
      sessionId: runtimeSessionId,
      errorClass: result.errorClass ?? null,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  await sendPromotionAcknowledgement(context, reason);
  return true;
}

/**
 * The two boundary calls the delivery path makes after the agent has answered.
 * Injected so a test can prove the mapping row is written with THIS run's
 * identity — the wiring, not just `recordThreadSession` in isolation.
 */
interface ScheduledDeliveryDependencies {
  sendPreparedChatMessage: typeof sendPreparedChatMessage;
  recordThreadSession: typeof recordThreadSession;
  enqueueScheduledChatDelivery: typeof enqueueScheduledChatDelivery;
  recordRun: typeof runTelemetry.recordRun;
  failureStreak: typeof runTelemetry.failureStreak;
  markOwnerNotified: typeof runTelemetry.markOwnerNotified;
  sendChatMessage: typeof sendChatMessage;
  mintOwnerConsentLink: typeof mintOwnerConsentLink;
  titleScheduledSession: typeof titleScheduledSession;
  findScheduleChatSession: typeof findScheduleChatSession;
  keepScheduleChatSession: typeof keepScheduleChatSession;
  signIns: ScheduleSignIns;
  goals: GoalStore;
}

const scheduleSignIns = createScheduleSignIns({
  database: {
    databaseResourceArn: DATABASE_RESOURCE_ARN,
    databaseSecretArn: DATABASE_SECRET_ARN,
    databaseName: DATABASE_NAME,
  },
  rds: runTelemetryRdsClient,
  dynamo: jobLockDynamoClient,
  schedulesTable: SCHEDULES_TABLE,
});

const goalStore = createGoalStore({
  database: {
    databaseResourceArn: DATABASE_RESOURCE_ARN,
    databaseSecretArn: DATABASE_SECRET_ARN,
    databaseName: DATABASE_NAME,
  },
  rds: runTelemetryRdsClient,
  dynamo: jobLockDynamoClient,
  schedulesTable: SCHEDULES_TABLE,
});

const scheduledDeliveryDependencies: ScheduledDeliveryDependencies = {
  sendPreparedChatMessage,
  recordThreadSession,
  enqueueScheduledChatDelivery,
  recordRun: (...args) => runTelemetry.recordRun(...args),
  failureStreak: (...args) => runTelemetry.failureStreak(...args),
  markOwnerNotified: (...args) => runTelemetry.markOwnerNotified(...args),
  sendChatMessage,
  mintOwnerConsentLink,
  titleScheduledSession,
  findScheduleChatSession,
  keepScheduleChatSession,
  signIns: scheduleSignIns,
  goals: goalStore,
};

function deliverScheduledResult(
  context: ScheduledResultContext,
): Promise<HandlerResult> {
  return deliverScheduledResultWithDependencies(
    context,
    scheduledDeliveryDependencies,
  );
}

async function deliverScheduledResultWithDependencies(
  context: ScheduledResultContext,
  dependencies: ScheduledDeliveryDependencies,
): Promise<HandlerResult> {
  const { schedule, scheduleName, sessionId, result, startTime, log } = context;
  if (result.silent) {
    // Nothing to say is the intended outcome for a watcher whose condition did
    // not fire. Posting the bare "📋 name" header (or a fallback sentence)
    // every run is exactly the noise the schedule asked to avoid.
    log.info('Scheduled run ended silently — nothing posted', {
      scheduleId: schedule.scheduleId,
      scheduleName,
    });
    return recordScheduledCompletion(context, dependencies);
  }
  // Single-asterisk bold: Google Chat shows `**name**` as literal asterisks
  // (infra/agent-image/chat_format.py documents the subset). The agent's own
  // prose below is already converted by that module at the harness boundary;
  // this header is composed here and so was never converted.
  const deliveryText = `📋 *${scheduleName}*\n\n${result.response}`;
  const preparedDelivery = prepareScheduledChatMessage(
    schedule.dmSpaceName,
    deliveryText,
    log,
  );
  const deliveryRequestId = crypto.randomUUID();
  // Uninitialized: every path out of the catch below now returns, so a
  // placeholder would only be dead weight.
  let deliveredThreadName: string | null;
  try {
    deliveredThreadName = await dependencies.sendPreparedChatMessage(
      schedule.dmSpaceName,
      preparedDelivery,
      log,
      deliveryRequestId,
      context.chatSession?.threadName,
    );
  } catch (error) {
    const initialDetail = errorDetail(error);
    try {
      await dependencies.enqueueScheduledChatDelivery(
        schedule.dmSpaceName,
        preparedDelivery.retryText,
        deliveryRequestId,
        log,
        // Carries THIS fire's identity so the router can resolve the deferred
        // run row once the queued post lands (or dead-letters). Only for a run
        // that succeeded: a failed run is not waiting on its delivery to know
        // its outcome, and a key here would let the router settle it as
        // `success` the moment its error message reached the owner.
        {
          fireKey: result.ok ? context.fireIdentity?.key : undefined,
          threadName: context.chatSession?.threadName,
        },
      );
    } catch (enqueueError) {
      const enqueueDetail = errorDetail(enqueueError);
      log.error('Failed to deliver or durably queue scheduled response', {
        deliveryError: initialDetail,
        enqueueError: enqueueDetail,
        deliveryRequestId,
      });
      const hardFailure =
        `Chat delivery failed: ${initialDetail}; ` +
        `durable enqueue failed: ${enqueueDetail}`;
      await dependencies.recordRun(
        {
          fireKey: context.fireIdentity?.key,
          userEmail: schedule.ownerEmail,
          scheduleId: schedule.scheduleId,
          scheduleName,
          sessionId,
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
          latencyMs: Date.now() - startTime,
          status: 'error',
          errorMessage: hardFailure,
        },
        log,
      );
      // This branch used to return without attempting the notice, so repeated
      // failures here could reach any streak length in silence — and it is
      // reachable while the owner's DM still works, since the rich scheduled
      // post can be rejected where a short plain-text warning would land.
      await notifyOwnerIfScheduleFailing(
        noticeTargetFromContext(context),
        { errorMessage: hardFailure, fullErrorMessage: hardFailure },
        log,
        dependencies,
      );
      return { status: 'error', scheduleId: schedule.scheduleId };
    }
    // The retry posts into the shared session, so a reply there must reach this
    // run and not the previous one. A schedule with no session yet has no
    // thread name to map until the retry lands.
    await recordScheduledThreadSession(
      context,
      context.chatSession?.threadName ?? null,
      dependencies,
    );
    // A failed run is `error` however its delivery goes (Codex P2 on PR
    // #1925): recorded as `deferred`, the router would settle it as `success`
    // once the queued error message landed, and a schedule failing on every
    // run would reset its own streak whenever Chat hiccuped. The message
    // itself is still queued above, so the owner still receives it.
    if (!result.ok) return recordScheduledCompletion(context, dependencies);
    // The post did NOT happen; it is on the retry queue. Recording this as
    // success is the bug in #1890 — a run row said the brief was delivered
    // while the owner had nothing, and nothing ever came back to correct it.
    // The row is resolved by the router when the queued delivery finishes.
    return recordScheduledDeferral(
      context,
      initialDetail,
      deliveryRequestId,
      dependencies,
    );
  }
  // A reply in this thread is about THIS post, so point it at the run's
  // transcript instead of the generic space+thread session the router would
  // otherwise derive (#1891). Deliberately outside the delivery try/catch:
  // mapping must never be mistaken for a delivery failure and re-queue the
  // post.
  //
  // Two properties of the mapping worth naming, both inherited from the
  // schedule's own identity rather than added here:
  //   - the row is written AFTER the post lands, so a reply in the gap before
  //     the PutItem keeps the pre-#1891 key. Writing it first would be worse:
  //     a post that then failed to deliver would leave a row pointing at a
  //     message nobody can see.
  //   - two fires of the same schedule on the same UTC day share one
  //     conversation (scheduledConversationSessionId is keyed by schedule and
  //     date), so both threads map to that one transcript and a reply in
  //     either joins it. That is the existing "one transcript per schedule per
  //     day" design — the posts already share it — not something the mapping
  //     introduces.
  //
  // Two scheduled posts are knowingly left unmapped, and both degrade to the
  // pre-#1891 key rather than failing:
  //   - a post that only lands via the durable outbox, because the retry
  //     happens in the router with no thread name to record;
  //   - the result of a run promoted to the background job-runner, which posts
  //     from the ECS task through the router's shared Chat helper. That helper
  //     returns a delivery outcome, not the created message, and it is on the
  //     path of every interactive reply — widening it is a change for its own
  //     issue, not a rider on this one. The promotion acknowledgement this
  //     Lambda posts first IS mapped (see sendPromotionAcknowledgement), so a
  //     reply asking after a promoted run still reaches the run's transcript.
  await recordScheduledThreadSession(
    context,
    deliveredThreadName,
    dependencies,
  );
  return recordScheduledCompletion(context, dependencies);
}

/**
 * Best-effort thread → conversation mapping for a scheduled post. Never
 * throws: the post is already delivered by the time this runs.
 */
async function recordScheduledThreadSession(
  context: ScheduledResultContext,
  threadName: string | null,
  dependencies: ScheduledDeliveryDependencies = scheduledDeliveryDependencies,
): Promise<void> {
  if (!threadName) return;
  const { schedule, sessionId, log } = context;
  await dependencies.recordThreadSession(
    threadSessionDynamoClient,
    {
      tableName: THREAD_SESSIONS_TABLE,
      spaceName: schedule.dmSpaceName,
      threadName,
      conversationSessionId: sessionId,
      workspacePrefix: schedule.workspacePrefix,
    },
    log,
  );
  await rememberScheduleChatSession(context, threadName, dependencies);
}

/**
 * Keep the thread this run posted into for the schedule's next run, and title
 * it when it is new or the schedule was renamed. Titling only then leaves a
 * name the person gave the session alone.
 */
async function rememberScheduleChatSession(
  context: ScheduledResultContext,
  threadName: string | null,
  dependencies: ScheduledDeliveryDependencies = scheduledDeliveryDependencies,
): Promise<void> {
  if (!threadName) return;
  const { schedule, scheduleName, chatSession, log } = context;
  const titled =
    (chatSession?.threadName === threadName &&
      chatSession.title === scheduleName) ||
    (await dependencies.titleScheduledSession(threadName, scheduleName, log));
  await dependencies.keepScheduleChatSession(
    schedule,
    // An empty title never matches, so the next run titles it again.
    { threadName, title: titled ? scheduleName : '' },
    log,
  );
}

/**
 * Record a run whose answer exists but whose Chat post is still on the retry
 * queue, and tell the owner if this is the run that makes the schedule
 * visibly broken.
 *
 * Returns `error` rather than `success`: the owner has nothing in hand yet.
 * Nothing acts on this value (the Lambda's return is observational), so the
 * honest status costs nothing and a misleading one costs a month of silence.
 */
async function recordScheduledDeferral(
  context: ScheduledResultContext,
  deliveryDetail: string,
  deliveryRequestId: string,
  dependencies: ScheduledDeliveryDependencies = scheduledDeliveryDependencies,
): Promise<HandlerResult> {
  const { schedule, scheduleName, sessionId, result, startTime, log } = context;
  const errorMessage =
    `Chat delivery failed and was queued for retry: ${deliveryDetail}`;
  await dependencies.recordRun(
    {
      fireKey: context.fireIdentity?.key,
      userEmail: schedule.ownerEmail,
      scheduleId: schedule.scheduleId,
      scheduleName,
      sessionId,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      latencyMs: Date.now() - startTime,
      status: 'deferred',
      errorMessage,
    },
    log,
  );
  log.warn('Scheduled response deferred to the durable retry queue', {
    scheduleId: schedule.scheduleId,
    scheduleName,
    deliveryRequestId,
    hasFireKey: Boolean(context.fireIdentity?.key),
  });
  await notifyOwnerIfScheduleFailing(
    noticeTargetFromContext(context),
    { errorMessage, fullErrorMessage: errorMessage },
    log,
    dependencies,
  );
  return { status: 'error', scheduleId: schedule.scheduleId };
}

/**
 * One Chat DM to the schedule's owner when their standing job has become
 * visibly broken (#1890).
 *
 * Entirely best-effort: a scheduled run that actually worked must never be
 * reported as failed because a courtesy DM could not be sent.
 */
/**
 * Everything the owner notice needs, independent of which path produced the
 * failed run. The direct path builds it from the authoritative schedule
 * record; the promoted path builds it from the JOB_PAYLOAD the cron wrote at
 * promotion time. One notifier serves both (#1890).
 */
interface ScheduleNoticeTarget {
  ownerEmail: string;
  scheduleId: string;
  scheduleName: string;
  dmSpaceName: string;
  workspacePrefix: string;
  sessionId: string;
  fireKey?: string;
  /** When the agent turn began. Absent when the agent never ran. */
  turnStartedAt?: number;
  isGoal?: boolean;
}

/**
 * Narrowed to the fields the target needs, so both the delivery context
 * and the pre-execution guard context satisfy it without a cast.
 */
type NoticeContext = Pick<
  ScheduledResultContext,
  'schedule' | 'scheduleName' | 'sessionId' | 'fireIdentity'
> & { turnStartedAt?: number };

function noticeTargetFromContext(
  context: NoticeContext,
): ScheduleNoticeTarget {
  return {
    ownerEmail: context.schedule.ownerEmail,
    scheduleId: context.schedule.scheduleId,
    scheduleName: context.scheduleName,
    dmSpaceName: context.schedule.dmSpaceName,
    workspacePrefix: context.schedule.workspacePrefix,
    sessionId: context.sessionId,
    ...(context.fireIdentity?.key ? { fireKey: context.fireIdentity.key } : {}),
    ...(context.turnStartedAt ? { turnStartedAt: context.turnStartedAt } : {}),
    ...(context.schedule.goal ? { isGoal: true } : {}),
  };
}

/**
 * Pause a schedule that cannot sign in to a service it needs, and tell its
 * owner the first time. Runs after EVERY turn, not only a failed one: an agent
 * that meets an expired sign-in usually says so and finishes normally.
 *
 * `paused` means the job is stopped for this and its owner knows, so the general
 * failure notice has nothing to add. `needed` is whether the run met a missing
 * sign-in at all. Never throws.
 */
async function handleScheduleSignIn(
  target: ScheduleNoticeTarget,
  fromError: SignInNeed | null,
  log: Logger,
  dependencies: ScheduledDeliveryDependencies,
): Promise<{ needed: boolean; paused: boolean }> {
  const { signIns } = dependencies;
  const { ownerEmail, scheduleId, scheduleName } = target;
  try {
    const nowMs = Date.now();
    const requested = target.turnStartedAt
      ? await signIns.needsSince(ownerEmail, target.turnStartedAt, log)
      : [];
    const needs = requested.length > 0 || !fromError ? requested : [fromError];
    if (needs.length === 0) return { needed: false, paused: false };
    const schedule = await signIns.read(target, log);
    if (!schedule) return { needed: true, paused: false };
    const decision = decideSignIn({
      needs,
      existing: schedule.existing,
      schedule,
      nowMs,
    });
    if (decision.action === 'none') {
      return { needed: true, paused: schedule.existing?.paused === true };
    }
    const { need } = decision;
    const paused = decision.paused && !schedule.oneTime;
    const state = {
      ...need,
      // From the turn's start: an owner who used the link in this run's own
      // message before this line has already signed in.
      since: new Date(target.turnStartedAt ?? nowMs).toISOString(),
      paused,
    };
    // Saved before the message, so that a job is never called paused when it
    // is not. Undone below if the message does not go out: a job must not stop
    // without its owner knowing.
    if (!(await signIns.save(target, state, log))) {
      return { needed: true, paused: false };
    }
    try {
      const url = await dependencies.mintOwnerConsentLink(
        target,
        target.sessionId,
        log,
        consentLinkRequestFor(need),
      );
      await dependencies.sendChatMessage(
        target.dmSpaceName,
        buildSignInNoticeText({
          scheduleName,
          need,
          paused,
          oneTime: schedule.oneTime,
          url,
        }),
        log,
        undefined,
        (await dependencies.findScheduleChatSession(target, log))?.threadName,
      );
    } catch (error) {
      await signIns.clear(target, state, log);
      throw error;
    }
    log.warn('Told the owner their schedule needs a sign-in', {
      scheduleId,
      service: need.kind,
      paused,
    });
    return { needed: true, paused: decision.paused };
  } catch (error) {
    log.error('Failed to handle a schedule that needs a sign-in', {
      scheduleId,
      error: errorDetail(error),
    });
    return { needed: true, paused: false };
  }
}

/** A run that worked can still have asked for a sign-in, or show one is back. */
async function settleSignInAfterSuccess(
  target: ScheduleNoticeTarget,
  state: ScheduleSignInState | null,
  log: Logger,
  dependencies: ScheduledDeliveryDependencies,
): Promise<void> {
  const { needed } = await handleScheduleSignIn(target, null, log, dependencies);
  // The weekly try of a paused job worked, so its access is back.
  if (!needed && state?.paused) {
    await dependencies.signIns.clear(target, state, log);
  }
}

async function notifyOwnerIfScheduleFailing(
  target: ScheduleNoticeTarget,
  recorded: { errorMessage: string | null; fullErrorMessage: string | null },
  log: Logger,
  dependencies: ScheduledDeliveryDependencies = scheduledDeliveryDependencies,
): Promise<void> {
  const { ownerEmail, scheduleId, scheduleName, sessionId } = target;
  const errorReason = signInReasonInError(recorded.fullErrorMessage);
  const signIn = await handleScheduleSignIn(
    target,
    errorReason ? signInNeedFor(errorReason) : null,
    log,
    dependencies,
  );
  if (signIn.paused) return;
  try {
    const streak = await dependencies.failureStreak(
      { userEmail: ownerEmail, scheduleId },
      log,
    );
    // `null` is "unreadable", not "no failures" — staying quiet is the only
    // safe reading, since the streak and the suppression both live in those
    // rows. The next failing run reads them again.
    if (!streak) return;
    const decision = decideScheduleFailureNotice({
      streak,
      currentErrorMessage: recorded.fullErrorMessage,
    });
    const pausesGoal =
      target.isGoal === true && streak.consecutiveFailures >= GOAL_FAILURE_LIMIT;
    // A goal that failed again after it was resumed stops again, and its owner
    // is told again, although this streak already carried a message.
    if (!decision.notify && !pausesGoal) return;
    const reason = decision.notify ? decision.reason : 'streak';
    const need = signInNeedFor(reason);
    const consentUrl = need
      ? await dependencies.mintOwnerConsentLink(
        target,
        sessionId,
        log,
        consentLinkRequestFor(need),
      )
      : null;
    const notice = buildScheduleFailureNoticeText({
      scheduleName,
      reason,
      consecutiveFailures: streak.consecutiveFailures,
      // A caller with no text of its own (the supervisor, when the job
      // runner already stored the real error) defers to the stored newest
      // error, which is what the streak was classified on anyway.
      errorMessage: recorded.errorMessage ?? streak.newestErrorMessage,
      consentUrl,
    });
    const threadName = (
      await dependencies.findScheduleChatSession(target, log)
    )?.threadName;
    const tellOwner = (text: string) =>
      dependencies.sendChatMessage(
        target.dmSpaceName,
        text,
        log,
        undefined,
        threadName,
      );
    await (pausesGoal
      ? dependencies.goals.stop(target, 'failing', () =>
        tellOwner(`${notice}\n\n${GOAL_PAUSED_TEXT}`))
      : tellOwner(notice));
    // Stamp only now that Chat has accepted the message. Stamping first would
    // silence the schedule on a send that never landed — the same silence
    // #1890 exists to end, just harder to notice. Stamping after risks one
    // repeat message instead, which is the right way round.
    await dependencies.markOwnerNotified(
      {
        userEmail: ownerEmail,
        scheduleId,
        ...(target.fireKey ? { fireKey: target.fireKey } : {}),
      },
      log,
    );
    log.warn('Told the owner their schedule is failing', {
      scheduleId,
      scheduleName,
      reason,
      consecutiveFailures: streak.consecutiveFailures,
      hasConsentUrl: Boolean(consentUrl),
    });
  } catch (error) {
    log.error('Failed to notify the owner of a failing schedule', {
      scheduleId,
      error: errorDetail(error),
    });
  }
}

async function recordScheduledCompletion(
  context: ScheduledResultContext,
  dependencies: ScheduledDeliveryDependencies = scheduledDeliveryDependencies,
): Promise<HandlerResult> {
  const { schedule, scheduleName, sessionId, result, startTime, log } = context;
  const status: 'success' | 'error' = result.ok ? 'success' : 'error';
  // Sanitized like every other error text that crosses a boundary here: this
  // one now reaches the owner's Chat DM, not just the admin page.
  const errorMessage = result.ok
    ? undefined
    : sanitizeDiagnostic(result.response, 500);
  await dependencies.recordRun(
    {
      fireKey: context.fireIdentity?.key,
      userEmail: schedule.ownerEmail,
      scheduleId: schedule.scheduleId,
      scheduleName,
      sessionId,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      latencyMs: Date.now() - startTime,
      status,
      errorMessage,
    },
    log,
  );
  if (status === 'error') {
    await notifyOwnerIfScheduleFailing(
      noticeTargetFromContext(context),
      {
        errorMessage: errorMessage ?? null,
        // Untruncated, so an authorization signature sitting past the 500th
        // character still classifies this as the "speak now" case.
        fullErrorMessage: sanitizeDiagnostic(result.response),
      },
      log,
      dependencies,
    );
  } else {
    await settleSignInAfterSuccess(
      noticeTargetFromContext(context),
      parseSignInState(schedule.signInNeeded),
      log,
      dependencies,
    );
  }
  log.info('Scheduled task completed', {
    scheduleId: schedule.scheduleId,
    scheduleName,
    status,
    email: sanitizeEmailForLog(schedule.ownerEmail),
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    latencyMs: Date.now() - startTime,
  });
  return { status, scheduleId: schedule.scheduleId };
}

interface LockedScheduleContext {
  schedule: AuthorizedSchedule;
  scheduleName: string;
  sessionId: string;
  runtimeSessionId: string;
  workspaceLockId: string;
  startTime: number;
  fireIdentity: ScheduleFireIdentity | null;
  /** Set when a paused job runs only because its week is over. */
  weeklyTry?: ScheduleSignInState;
  lambdaContext: LambdaContext;
  log: Logger;
}

async function executeLockedScheduledTurn(
  context: LockedScheduleContext,
  lockToken: string,
): Promise<LockedJobExecution<HandlerResult>> {
  const {
    schedule,
    scheduleName,
    sessionId,
    runtimeSessionId,
    workspaceLockId,
    startTime,
    lambdaContext,
    log,
  } = context;
  log.info('Invoking agent for scheduled task', {
    email: sanitizeEmailForLog(schedule.ownerEmail),
    scheduleName,
    sessionId,
  });

  const turnStartedAt = Date.now();
  if (context.weeklyTry) {
    await scheduleSignIns.markTried(schedule, context.weeklyTry, turnStartedAt, log);
  }
  const replacement = {
    stopSession: (signal: AbortSignal) =>
      stopAgentCoreSession(runtimeSessionId, signal, log),
    remainingMs: () => lambdaContext.getRemainingTimeInMillis(),
    log,
  };
  const result = await runWithStartRetry(() => invokeAgentCore({
    prompt: schedule.goal
      ? buildGoalCheckPrompt(scheduleName, schedule.goal)
      : schedule.prompt,
    userEmail: schedule.ownerEmail,
    sessionId: runtimeSessionId,
    log,
    userContext: {
      displayName: schedule.displayName,
      workspacePrefix: schedule.workspacePrefix,
      conversationSessionId: sessionId,
      ...(schedule.goal ? { goalId: schedule.scheduleId } : {}),
    },
    remainingMs: () => lambdaContext.getRemainingTimeInMillis(),
  }), replacement);
  const scheduledResult = {
    schedule,
    scheduleName,
    startTime,
    turnStartedAt,
    sessionId,
    runtimeSessionId,
    workspaceLockId,
    fireIdentity: context.fireIdentity,
    result,
    log,
    chatSession: await findScheduleChatSession(schedule, log),
  };
  // The background job can run for two hours, so it must not start in an old
  // container. Any other turn is delivered first.
  const promotable = schedulePromotionReason(schedule, result) !== null;
  if (promotable) await replaceSessionIfNeeded(result, replacement);
  if (await tryPromoteScheduledResult(scheduledResult, lockToken)) {
    return {
      value: { status: 'success', scheduleId: schedule.scheduleId },
      retainLock: true,
    };
  }
  const value = await deliverScheduledResult(scheduledResult);
  if (!promotable) await replaceSessionIfNeeded(result, replacement);
  return { value, retainLock: shouldRetainScheduledTurnLock(result) };
}

type ScheduleGuardFailure = JobLockFailure | ScheduleFireFailure;

/**
 * Phases where the failure means the owner got NOTHING, which is the only kind
 * the notice should speak about.
 *
 * An allowlist rather than a denylist, because the message it gates says "has
 * not reached you" — a phase added later that fires after delivery would, by
 * default, tell someone a schedule they just received had not arrived.
 *
 * Left out, deliberately:
 * - `fire-in-progress` / `fire-executing` / `fire-completed`: each is a
 *   duplicate invocation that found ANOTHER invocation already owning this
 *   fire. That other one can still deliver (or already has), so a notice here
 *   could tell the owner a run is missing minutes before it arrives. Today
 *   these are `recordRun: false` and never reach this path at all; leaving
 *   them out keeps that true if the flag ever changes.
 * - `lock-renew`: a renewal failure happens once the turn is already under
 *   way.
 * - `fire-completion` never arrives here: `finalizeScheduleFire` records it
 *   as a failure only, because it fires AFTER delivery.
 */
const OWNER_MISSED_GUARD_PHASES: ReadonlySet<string> = new Set([
  'fire-config',
  'fire-acquire',
  'fire-begin',
  'lock-config',
  'lock-acquire',
  'lock-contention',
]);

function missedTheOwner(failure: ScheduleGuardFailure): boolean {
  return OWNER_MISSED_GUARD_PHASES.has(failure.phase);
}

async function recordScheduleGuardFailure(
  context: Omit<LockedScheduleContext, 'lambdaContext'>,
  failure: ScheduleGuardFailure,
  status: HandlerResult['status'],
  durability: 'best-effort' | 'strict' = 'best-effort',
): Promise<HandlerResult> {
  const { schedule, scheduleName, sessionId, startTime, log } = context;
  await runTelemetry[
    durability === 'strict' ? 'recordRunStrict' : 'recordRun'
  ](
    {
      fireKey: context.fireIdentity?.key,
      userEmail: schedule.ownerEmail,
      scheduleId: schedule.scheduleId,
      scheduleName,
      sessionId,
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: Date.now() - startTime,
      status,
      errorMessage: failure.errorMessage,
      failure: {
        severity: failure.severity,
        context: { phase: failure.phase },
      },
    },
    log,
  );
  // A guard failure never reaches the agent, so it never reached the notice
  // either — yet its `error` row counts in both streak readers and makes
  // `psd-schedules list` report the schedule as failing. A schedule whose
  // workspace lock is wedged would therefore be marked broken with its owner
  // told nothing, indefinitely. `skipped` (a coalesced fire that never ran) is
  // excluded, as everywhere else.
  //
  // A retryable guard failure records this row before throwing for Lambda's
  // async retry, so a streak already two long can be pushed to three by a
  // contention that the retry then clears. That costs one slightly-early
  // message about a schedule which had in fact just failed twice — the
  // trade is deliberate, and the other way round is the silence above.
  if (status === 'error' && missedTheOwner(failure)) {
    await notifyOwnerIfScheduleFailing(
      noticeTargetFromContext(context),
      {
        errorMessage: failure.errorMessage,
        fullErrorMessage: failure.errorMessage,
      },
      log,
    );
  }
  return { status, scheduleId: schedule.scheduleId };
}

type OwnedScheduleFireClaim = Extract<
  ScheduleFireClaim,
  { claimed: true }
>;

async function acquireScheduleFireClaim(
  identity: ReturnType<typeof scheduleFireIdentity>,
  context: LockedScheduleContext,
): Promise<OwnedScheduleFireClaim | HandlerResult | null> {
  if (!identity) {
    context.log.warn(
      'Schedule target has no scheduled-time identity; contention will retry',
    );
    return null;
  }
  const claim = await claimScheduleFire(
    identity,
    SESSION_LOCKS_TABLE,
    scheduleFireDynamoClient,
    context.log,
  );
  if (claim.claimed) return claim;

  if (claim.failure.phase === 'fire-completed') {
    context.log.info('Completed duplicate schedule fire suppressed', {
      scheduleId: context.schedule.scheduleId,
    });
    return {
      status: 'skipped',
      scheduleId: context.schedule.scheduleId,
    };
  }
  if (!claim.failure.recordRun) {
    context.log.warn(
      'In-progress duplicate schedule fire will retry without run telemetry',
      {
        scheduleId: context.schedule.scheduleId,
        phase: claim.failure.phase,
      },
    );
    throw new Error(claim.failure.errorMessage);
  }
  const status = claim.failure.retryable ? 'error' : 'skipped';
  const result = await recordScheduleGuardFailure(
    context,
    claim.failure,
    status,
  );
  if (claim.failure.retryable) {
    throw new Error(claim.failure.errorMessage);
  }
  return result;
}

function isHandlerResult(
  value: OwnedScheduleFireClaim | HandlerResult | null,
): value is HandlerResult {
  return value !== null && 'status' in value;
}

async function runLockedScheduleTurn(
  context: LockedScheduleContext,
  fireClaim: OwnedScheduleFireClaim | null,
  onFireExecutionStarted: () => void,
): Promise<LockedJobResult<HandlerResult>> {
  try {
    return await runWithJobLock(
      context.workspaceLockId,
      SESSION_LOCKS_TABLE,
      jobLockDynamoClient,
      context.log,
      {
        execute: async (lockToken) => {
          if (fireClaim) {
            await beginScheduleFireExecution(
              fireClaim,
              SESSION_LOCKS_TABLE,
              scheduleFireDynamoClient,
              context.log,
            );
            onFireExecutionStarted();
          }
          return executeLockedScheduledTurn(context, lockToken);
        },
        fireKey: fireClaim?.identity.key,
      },
    );
  } catch (error) {
    if (error instanceof JobLockAcquisitionError) {
      await recordScheduleGuardFailure(
        context,
        error.failure,
        'error',
      );
    }
    if (
      error instanceof ScheduleFireExecutionError
      && error.failure.recordRun
    ) {
      await recordScheduleGuardFailure(
        context,
        error.failure,
        'error',
      );
    }
    throw error;
  }
}

async function finalizeScheduleFire(
  context: LockedScheduleContext,
  fireClaim: OwnedScheduleFireClaim,
): Promise<void> {
  const completion = await completeScheduleFire(
    fireClaim,
    SESSION_LOCKS_TABLE,
    scheduleFireDynamoClient,
    context.log,
  );
  if (completion.persisted) return;

  // The scheduled turn has already reached a terminal external outcome. Make
  // the durability gap visible, but never release/retry the claim here: doing
  // so would replay AgentCore tools and Chat delivery after successful work.
  await recordFireCompletionGap(context, completion.errorMessage);
}

/**
 * A failure record ONLY, never a run row — which is why `telemetry` is typed to
 * offer nothing else.
 *
 * The run row for this fire already holds its real outcome under the same
 * `fire_key`, and a run write would upsert over it: a brief the owner just
 * received would become an `error` that both streak readers count, that
 * `list` reports as failing, and that a later genuine failure would cite in
 * "has not reached you for N runs" (#1890).
 */
async function recordFireCompletionGap(
  context: Omit<LockedScheduleContext, 'lambdaContext'>,
  errorMessage: string,
  telemetry: Pick<RunTelemetry, 'recordCronFailure'> = runTelemetry,
): Promise<void> {
  const { schedule, scheduleName, sessionId, log } = context;
  await telemetry.recordCronFailure(
    {
      userEmail: schedule.ownerEmail,
      scheduleId: schedule.scheduleId,
      fireKey: context.fireIdentity?.key,
      scheduleName,
      sessionId,
      errorMessage,
      severity: 'error',
      context: { phase: 'fire-completion' },
    },
    log,
  );
}

async function handleScheduleLockContention(
  context: LockedScheduleContext,
  failure: JobLockFailure,
  fireClaim: OwnedScheduleFireClaim | null,
): Promise<HandlerResult> {
  const resolution = resolveScheduleLockContention(
    failure,
    fireClaim,
  );
  if (resolution.action === 'retry') {
    if (resolution.fireClaim) {
      await releaseScheduleFire(
        resolution.fireClaim,
        SESSION_LOCKS_TABLE,
        scheduleFireDynamoClient,
        context.log,
      );
    }
    await recordScheduleGuardFailure(context, resolution.failure, 'error');
    throw new JobLockAcquisitionError(resolution.failure);
  }
  let result: HandlerResult;
  try {
    result = await recordScheduleGuardFailure(
      context,
      resolution.failure,
      'skipped',
      'strict',
    );
  } catch (error) {
    await releaseScheduleFire(
      resolution.fireClaim,
      SESSION_LOCKS_TABLE,
      scheduleFireDynamoClient,
      context.log,
    );
    throw error;
  }
  // This is an intentional coalesce, not an unobserved success: the skipped
  // run/failure is durable before the distinct fire is marked complete.
  await finalizeScheduleFire(context, resolution.fireClaim);
  return result;
}

// Every schedule for one owner shares the workspace lock, so schedules that
// fire close together contend by design. The problem was never the contention —
// it was the budget. EventBridge Scheduler spends its 5 retries in ~3 minutes
// (observed: +59s, +115s, then nothing), while an agent turn runs 4-15. A fire
// that loses the lock therefore burned its whole budget before the holder could
// possibly have finished, and was dropped to the DLQ: 247 dead fires by
// 2026-09-12, ~192/day from one owner's three co-scheduled jobs, plus the
// superintendent's Weekly Brief on 2026-09-11, which vanished with no error to
// the user at all.
//
// So wait for the holder instead of racing it. The invocation is already alive
// and holds nothing while it polls — it just re-attempts the lock until the
// owner's workspace frees up. If the budget runs out we fall through to exactly
// the previous behaviour, so this can only convert drops into runs.
const OWNER_CONTENTION_WAIT_BUDGET_MS = 5 * 60_000;
const OWNER_CONTENTION_POLL_MS = 15_000;
// Leave enough Lambda wall time for the turn this wait exists to enable, plus
// its reply and workspace flush. Waiting a fire to death inside the Lambda
// would be a worse failure than the DLQ, because it consumes the fire.
const OWNER_CONTENTION_REMAINING_RESERVE_MS = 10 * 60_000;

/**
 * Whether the owner's workspace is busy with something else that will finish: a
 * DIFFERENT schedule of the same owner, or one of their chats.
 *
 * Those are the only cases worth waiting out, and the exclusions all matter:
 *
 * - A phase other than `lock-contention` is a config or renewal fault. No
 *   amount of waiting fixes it, and waiting would burn the Lambda instead.
 * - A holder that is gone again, or one carrying THIS fire's own key, is the first
 *   branch of `resolveScheduleLockContention`: one fire meeting its own lock, a
 *   duplicate delivery. Waiting for that to finish and then proceeding would
 *   run the same occurrence twice — the replay marker exists to stop exactly
 *   that, so the fire must fall through to it.
 * - A different fire of the SAME schedule resolves to `coalesce`, which must
 *   happen immediately so a high-frequency schedule does not burst stale
 *   prompts behind its own predecessor.
 */
export function isOwnerWorkspaceContention(
  failure: JobLockFailure,
  fireClaim: OwnedScheduleFireClaim | null,
): boolean {
  if (!fireClaim) return false;
  if (failure.phase !== 'lock-contention') return false;
  if (failure.heldByChat) return true;
  const holder = failure.ownerFireKey;
  if (typeof holder !== 'string') return false;
  if (holder === fireClaim.identity.key) return false;
  return resolveScheduleLockContention(failure, fireClaim).action === 'retry';
}

/**
 * Run the locked turn, waiting out another schedule or a chat of the same owner.
 *
 * Re-attempts on the SAME fire claim, so the replay marker and coalescing rules
 * are unchanged — this only stops the fire being abandoned while the workspace
 * is legitimately busy. Falls through to the caller's contention handling once
 * the budget or the Lambda's remaining time runs out, which is exactly the
 * behaviour that existed before the wait.
 */
async function runLockedScheduleTurnAwaitingOwner(
  context: LockedScheduleContext,
  fireClaim: OwnedScheduleFireClaim | null,
  onFireExecutionStarted: () => void,
): Promise<LockedJobResult<HandlerResult>> {
  let locked = await runLockedScheduleTurn(
    context,
    fireClaim,
    onFireExecutionStarted,
  );
  const waitUntil = Date.now() + OWNER_CONTENTION_WAIT_BUDGET_MS;
  let waitedMs = 0;
  while (
    !locked.executed
    && isOwnerWorkspaceContention(locked.lock, fireClaim)
    && Date.now() < waitUntil
    && context.lambdaContext.getRemainingTimeInMillis()
      > OWNER_CONTENTION_REMAINING_RESERVE_MS
  ) {
    await new Promise((resolve) =>
      setTimeout(resolve, OWNER_CONTENTION_POLL_MS),
    );
    waitedMs += OWNER_CONTENTION_POLL_MS;
    locked = await runLockedScheduleTurn(
      context,
      fireClaim,
      onFireExecutionStarted,
    );
  }
  if (waitedMs > 0) {
    const detail = {
      scheduleId: context.schedule.scheduleId,
      scheduleName: context.scheduleName,
      waitedMs,
    };
    if (locked.executed) {
      context.log.info(
        'Scheduled fire ran after waiting out the owner workspace',
        detail,
      );
    } else {
      context.log.warn(
        'Owner workspace stayed busy for the whole contention wait',
        detail,
      );
    }
  }
  return locked;
}

async function runGuardedScheduleTurn(
  context: LockedScheduleContext,
  fireClaim: OwnedScheduleFireClaim | null,
): Promise<HandlerResult> {
  let locked: LockedJobResult<HandlerResult>;
  let fireExecutionStarted = false;
  try {
    locked = await runLockedScheduleTurnAwaitingOwner(
      context,
      fireClaim,
      () => {
        fireExecutionStarted = true;
      },
    );
  } catch (error) {
    if (fireClaim && !fireExecutionStarted) {
      await releaseScheduleFire(
        fireClaim,
        SESSION_LOCKS_TABLE,
        scheduleFireDynamoClient,
        context.log,
      );
    }
    // Once beginScheduleFireExecution succeeds, AgentCore tools or Chat
    // delivery may already have produced external effects. Retain the
    // replay-blocking fire marker on every later exception; Lambda retries
    // observe it as executing instead of replaying the same occurrence.
    throw error;
  }
  if (!locked.executed) {
    return handleScheduleLockContention(
      context,
      locked.lock,
      fireClaim,
    );
  }
  if (fireClaim) await finalizeScheduleFire(context, fireClaim);
  return locked.value;
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

function noticeTargetFromJob(
  run: ScheduledRunRecord,
  target: ScheduledJobNoticeTarget,
): ScheduleNoticeTarget {
  return {
    ownerEmail: run.userEmail,
    scheduleId: run.scheduleId,
    scheduleName: run.scheduleName ?? run.scheduleId,
    dmSpaceName: target.dmSpaceName,
    workspacePrefix: target.workspacePrefix,
    sessionId: run.sessionId,
    ...(run.fireKey ? { fireKey: run.fireKey } : {}),
    ...(run.latencyMs > 0 ? { turnStartedAt: Date.now() - run.latencyMs } : {}),
  };
}

async function handleJobRunnerStopped(
  event: JobRunnerStoppedEvent,
  log: Logger,
): Promise<HandlerResult> {
  return monitorStoppedJob(
    event,
    JOB_CONTAINER_NAME,
    {
      describeTask: async (clusterArn, taskArn) => {
        const result = await ecsClient.send(
          new DescribeTasksCommand({
            cluster: clusterArn,
            tasks: [taskArn],
          }),
        );
        if (result.failures && result.failures.length > 0) {
          throw new Error(
            `DescribeTasks failures: ${result.failures
              .map((failure) => failure.reason ?? failure.arn ?? 'unknown')
              .join('; ')}`,
          );
        }
        const task = result.tasks?.[0];
        if (!task) {
          throw new Error(`Stopped ECS task not found: ${taskArn}`);
        }
        return task;
      },
      writeRun: (record) =>
        updatePromotedRunTerminal(
          {
            databaseResourceArn: DATABASE_RESOURCE_ARN,
            databaseSecretArn: DATABASE_SECRET_ARN,
            databaseName: DATABASE_NAME,
          },
          runTelemetryRdsClient,
          record,
        ),
      recordFailure: (record) =>
        runTelemetry.recordCronFailureStrict(record, log),
      // Closes the promoted path (#1890). This supervisor is invoked for every
      // stopped job task, whichever side wrote the terminal row, so it is the
      // one hook that covers a normal job-runner failure, a hard task failure,
      // and a reconciliation repair alike — and the JOB_PAYLOAD it reads
      // already carries the owner's DM space, so no second read of the
      // authoritative schedule record is needed.
      notifyOwner: (run, target) =>
        notifyOwnerIfScheduleFailing(
          noticeTargetFromJob(run, target),
          {
            errorMessage: run.errorMessage ?? null,
            fullErrorMessage: run.errorMessage ?? null,
          },
          log,
        ),
      settleSignIn: async (run, target) => {
        const notice = noticeTargetFromJob(run, target);
        await settleSignInAfterSuccess(
          notice,
          (await scheduleSignIns.read(notice, log))?.existing ?? null,
          log,
          scheduledDeliveryDependencies,
        );
      },
    },
    log,
  );
}

function isSqsEvent(event: unknown): event is SQSEvent {
  if (!event || typeof event !== 'object') return false;
  const records = (event as { Records?: unknown }).Records;
  return Array.isArray(records)
    && records.length > 0
    && records.every(
      (record) =>
        !!record
        && typeof record === 'object'
        && (record as { eventSource?: unknown }).eventSource === 'aws:sqs',
    );
}

async function handleScheduledRunReconciliation(
  message: ScheduledRunReconciliationMessage,
  log: Logger,
): Promise<HandlerResult> {
  const clusterArn = process.env.JOB_CLUSTER_ARN || '';
  if (!clusterArn) {
    throw new Error(
      'JOB_CLUSTER_ARN is not configured for scheduled-run reconciliation',
    );
  }

  const reconciliation = await reconcileScheduledRun(message, {
    isPending: (pendingMessage) =>
      isPromotedRunPending(
        {
          databaseResourceArn: DATABASE_RESOURCE_ARN,
          databaseSecretArn: DATABASE_SECRET_ARN,
          databaseName: DATABASE_NAME,
        },
        runTelemetryRdsClient,
        {
          scheduledRunId: pendingMessage.scheduledRunId,
          userEmail: pendingMessage.userEmail,
          scheduleId: pendingMessage.scheduleId,
          sessionId: pendingMessage.sessionId,
        },
      ),
    findTask: (startedBy) =>
      findRunTaskByStartedBy(
        ecsTaskLookupDependencies(clusterArn, startedBy),
      ),
    terminalize: (record) =>
      updatePromotedRunTerminal(
        {
          databaseResourceArn: DATABASE_RESOURCE_ARN,
          databaseSecretArn: DATABASE_SECRET_ARN,
          databaseName: DATABASE_NAME,
        },
        runTelemetryRdsClient,
        record,
      ),
    recordFailure: (record) =>
      runTelemetry.recordCronFailureStrict(record, log),
  });
  if (reconciliation.status === 'task-found') {
    log.info('Delayed promotion reconciliation found the ECS task', {
      scheduledRunId: message.scheduledRunId,
      scheduleId: message.scheduleId,
      startedBy: message.startedBy,
      taskArn: reconciliation.taskArn,
    });
    return { status: 'success', scheduleId: message.scheduleId };
  }
  if (reconciliation.status === 'no-pending-run') {
    log.info('Delayed promotion reconciliation found no pending run row', {
      scheduledRunId: message.scheduledRunId,
      scheduleId: message.scheduleId,
    });
    return { status: 'success', scheduleId: message.scheduleId };
  }

  log.error('Delayed promotion reconciliation terminalized ambiguity', {
    scheduledRunId: message.scheduledRunId,
    scheduleId: message.scheduleId,
    startedBy: message.startedBy,
  });
  // The third and last path that writes a promoted run's terminal error row,
  // after the job runner itself and the stopped-task supervisor. All three now
  // reach the notice, so a schedule that only ever fails via promotion is no
  // longer silent (#1890).
  if (message.dmSpaceName) {
    await notifyOwnerIfScheduleFailing(
      {
        ownerEmail: message.userEmail,
        scheduleId: message.scheduleId,
        scheduleName: message.scheduleName,
        dmSpaceName: message.dmSpaceName,
        workspacePrefix: message.workspacePrefix ?? '',
        sessionId: message.sessionId,
        fireKey: message.fireKey,
      },
      {
        errorMessage: reconciliation.errorMessage,
        fullErrorMessage: reconciliation.errorMessage,
      },
      log,
    );
  }
  return { status: 'error', scheduleId: message.scheduleId };
}

async function handleScheduledRunReconciliationEvent(
  event: SQSEvent,
  requestId: string,
): Promise<HandlerResult> {
  let result: HandlerResult | null = null;
  for (const record of event.Records) {
    const message = parseScheduledRunReconciliationMessage(record.body);
    const log = createLogger({
      requestId,
      environment: ENVIRONMENT,
      scheduleId: message.scheduleId,
      scheduledRunId: message.scheduledRunId,
      reconciliationMessageId: record.messageId,
    });
    result = await handleScheduledRunReconciliation(message, log);
  }
  if (!result) {
    throw new Error('Scheduled-run reconciliation event had no records');
  }
  return result;
}

export const agentCronTestHelpers = {
  buildScheduledChatDeliveryEnvelope,
  scheduledChatCreateRequest,
  prepareScheduledChatMessage,
  invokeFailure,
  toInvokeResult,
  shouldRetainScheduledTurnLock,
  deliverScheduledResult,
  deliverScheduledResultWithDependencies,
  scheduledDeliveryDependencies,
  guardFailureMissedTheOwner: missedTheOwner,
  recordFireCompletionGap,
  notifyOwnerIfScheduleFailing,
  tryPromoteScheduledResult,
};

/** Whether this fire may start the agent. Always, for an ordinary schedule. */
async function goalMayRun(
  schedule: AuthorizedSchedule,
  fire: {
    requestId: string;
    handlerStartedAt: number;
    fireIdentity: ScheduleFireIdentity | null;
    log: Logger;
  },
): Promise<boolean> {
  const { log } = fire;
  const decision = await goalAllowsRun(
    schedule,
    goalStore,
    async (text) =>
      sendChatMessage(
        schedule.dmSpaceName,
        text,
        log,
        undefined,
        (await findScheduleChatSession(schedule, log))?.threadName,
      ),
    log,
  );
  // Only the admin switch is worth a history row. A goal that is not due yet
  // would add one every hour.
  if (!decision.run && decision.off) {
    await runTelemetry.recordPreflightRun(
      {
        fireKey: fire.fireIdentity?.key,
        userEmail: schedule.ownerEmail,
        scheduleId: schedule.scheduleId,
        scheduleName: schedule.name,
        sessionId: `${fire.requestId}-goals-off`,
        inputTokens: 0,
        outputTokens: 0,
        latencyMs: Date.now() - fire.handlerStartedAt,
        status: 'skipped',
        errorMessage: 'Goals are turned off',
      },
      log,
    );
  }
  return decision.run;
}

export async function handler(
  event: ScheduleReferenceEvent | JobRunnerStoppedEvent | SQSEvent,
  context: LambdaContext,
): Promise<HandlerResult> {
  const handlerStartedAt = Date.now();
  const requestId = generateRequestId();
  if (isSqsEvent(event)) {
    return handleScheduledRunReconciliationEvent(event, requestId);
  }
  if (isJobRunnerStoppedEvent(event)) {
    const log = createLogger({
      requestId,
      environment: ENVIRONMENT,
      taskArn: event.detail.taskArn,
    });
    return handleJobRunnerStopped(event, log);
  }
  const log = createLogger({
    requestId,
    environment: ENVIRONMENT,
    scheduleId:
      typeof event?.scheduleId === 'string' ? event.scheduleId : 'unknown',
  });
  const fireIdentity = scheduleFireIdentity(event);
  const { loaded, referencedScheduleId } = await runSchedulePreflight(event, {
    requestId,
    startedAt: handlerStartedAt,
    fireKey: fireIdentity?.key,
    load: () =>
      loadAuthorizedSchedule(event, scheduleRecordDynamoClient, SCHEDULES_TABLE),
    telemetry: runTelemetry,
    log,
  });
  if (!loaded.authorized) {
    return { status: 'skipped', scheduleId: referencedScheduleId };
  }
  const schedule = loaded.schedule;
  const scheduleName = schedule.name;
  const startTime = Date.now();

  if (!(await goalMayRun(schedule, { requestId, handlerStartedAt, fireIdentity, log }))) {
    return { status: 'skipped', scheduleId: schedule.scheduleId };
  }

  const signIn = await signInAllowsRun(
    schedule,
    schedule.signInNeeded,
    scheduleSignIns,
    log,
  );
  if (!signIn.run) {
    const service = signInServiceLabel(signIn.state);
    log.info('Schedule is paused until its owner signs in', {
      scheduleId: schedule.scheduleId,
      service: signIn.state.kind,
    });
    await runTelemetry.recordPreflightRun(
      {
        fireKey: fireIdentity?.key,
        userEmail: schedule.ownerEmail,
        scheduleId: schedule.scheduleId,
        scheduleName,
        sessionId: `${requestId}-sign-in-needed`,
        inputTokens: 0,
        outputTokens: 0,
        latencyMs: Date.now() - handlerStartedAt,
        status: 'skipped',
        errorMessage: `Paused until the owner signs in to ${service}`,
      },
      log,
    );
    return { status: 'skipped', scheduleId: schedule.scheduleId };
  }

  log.info('Scheduled task started', {
    scheduleId: schedule.scheduleId,
    version: schedule.version,
    scheduleName,
    email: sanitizeEmailForLog(schedule.ownerEmail),
  });

  // Three deliberately separate identities:
  // - conversation: one schedule/day transcript;
  // - runtime: owner-wide AgentCore affinity, rotated with each deployment;
  // - workspace lock: stable across sources and deploy overlap.
  const dateKey =
    fireIdentity?.scheduledTime.slice(0, 10)
    ?? new Date().toISOString().split('T')[0];
  const sessionId = scheduledConversationSessionId(
    schedule.workspacePrefix,
    schedule.scheduleId,
    dateKey,
  );
  const runtimeSessionId = ownerRuntimeSessionId(
    schedule.workspacePrefix,
    process.env.AGENT_BUILD_TAG || 'unset',
  );
  const workspaceLockId = ownerWorkspaceLockId(schedule.workspacePrefix);

  const lockedContext = {
    schedule,
    scheduleName,
    sessionId,
    runtimeSessionId,
    workspaceLockId,
    startTime,
    fireIdentity,
    weeklyTry: signIn.weeklyTry,
    lambdaContext: context,
    log,
  };

  const fireClaim = await acquireScheduleFireClaim(
    fireIdentity,
    lockedContext,
  );
  if (isHandlerResult(fireClaim)) return fireClaim;
  return runGuardedScheduleTurn(lockedContext, fireClaim);
}
