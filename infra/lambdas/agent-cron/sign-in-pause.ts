/**
 * Stop a schedule whose sign-in to a service has expired, tell its owner the
 * first time, and start it again once they have signed in.
 *
 * Every skill that meets a missing or expired sign-in asks the web app for a
 * link that fixes it (`/api/agent/consent-link`), and that request is a row in
 * `psd_agent_workspace_consent_nonces`. So one query answers "did this run need
 * a sign-in, and to what?" for every service, without reading the model's
 * prose. The same row records when the link was used, which is how a paused
 * schedule learns that its owner has signed in.
 *
 * The state is one attribute on the schedule's own record. The EventBridge
 * schedule keeps firing while the job is paused: each fire checks for the
 * sign-in and stops before any agent turn. That needs no permission to change
 * schedules, and nothing in the six sign-in pages has to know about schedules.
 */

import type {
  GetCommandInput,
  UpdateCommandInput,
} from '@aws-sdk/lib-dynamodb';
import type { ExecuteStatementCommandInput } from '@aws-sdk/client-rds-data';
import { sanitizeDiagnostic } from './diagnostic-sanitization';
import type { RunTelemetryConfig, RunTelemetryRdsClient } from './run-telemetry';

export const SIGN_IN_KINDS = [
  'user_account',
  'cognito_data',
  'plaud',
  'canva',
  'aistudio',
  'credential_entry',
] as const;
export type SignInKind = (typeof SIGN_IN_KINDS)[number];

/** `detail` of a Google request that only adds a permission. */
export const SCOPE_UPGRADE_DETAIL = 'scope-upgrade';

export interface SignInNeed {
  kind: SignInKind;
  /** The saved key's name for `credential_entry`, or `scope-upgrade`. */
  detail?: string;
}

/** Stored as `signInNeeded` on the schedule record. */
export interface ScheduleSignInState extends SignInNeed {
  /** ISO time. A sign-in after this clears the state. */
  since: string;
  paused: boolean;
  /** ISO time of the latest weekly try, however that run ended. */
  triedAt?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * A paused job still tries once a week. Access can come back without a link
 * being used (an ordinary AI Studio sign-in renews PSD Data), and a job must
 * not stay stopped forever because nobody saw that. If it still cannot sign in,
 * its owner is told again.
 */
export const PAUSED_RETRY_MS = 7 * DAY_MS;
/** How long an owner who was told, and whose job kept running, is left alone. */
export const TOLD_AGAIN_MS = 30 * DAY_MS;

const CREDENTIAL_LABELS: ReadonlyMap<string, string> = new Map([
  ['prr_pat', 'PSD Public Records'],
  ['freshservice_api_key', 'Freshservice'],
]);

export function signInServiceLabel(need: SignInNeed): string {
  switch (need.kind) {
    case 'user_account':
      return 'Google';
    case 'cognito_data':
      return 'PSD Data';
    case 'plaud':
      return 'Plaud';
    case 'canva':
      return 'Canva';
    case 'aistudio':
      return 'AI Studio';
    case 'credential_entry':
      return (
        CREDENTIAL_LABELS.get(need.detail ?? '')
        ?? `the service that uses your saved key "${need.detail ?? 'unknown'}"`
      );
  }
}

function sameNeed(left: SignInNeed, right: SignInNeed): boolean {
  return left.kind === right.kind && left.detail === right.detail;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isSignInKind(value: unknown): value is SignInKind {
  return (SIGN_IN_KINDS as readonly unknown[]).includes(value);
}

/** The stored state, or `null` for a schedule that has none (or a bad one). */
export function parseSignInState(value: unknown): ScheduleSignInState | null {
  if (
    !isObject(value)
    || !isSignInKind(value.kind)
    || typeof value.since !== 'string'
    || Number.isNaN(Date.parse(value.since))
    || typeof value.paused !== 'boolean'
  ) {
    return null;
  }
  return {
    kind: value.kind,
    since: value.since,
    paused: value.paused,
    ...(typeof value.detail === 'string' ? { detail: value.detail } : {}),
    ...(typeof value.triedAt === 'string' ? { triedAt: value.triedAt } : {}),
  };
}

/** Whether a paused job has gone a week without a run. */
function weeklyTryIsDue(state: ScheduleSignInState, nowMs: number): boolean {
  const triedAtMs = Date.parse(state.triedAt ?? '') || 0;
  return nowMs - Math.max(Date.parse(state.since), triedAtMs) >= PAUSED_RETRY_MS;
}

/**
 * Whether the job is worth running without this service.
 *
 * Google is always essential: mail, calendar and files are what nearly every
 * job reads. A brief gathers from many places and is still useful without one
 * of the others, so it keeps running. A permission Google has not granted yet
 * is one missing feature, not lost access.
 */
export function pausesSchedule(
  need: SignInNeed,
  schedule: { name: string; prompt: string },
): boolean {
  if (need.kind === 'user_account') return need.detail !== SCOPE_UPGRADE_DETAIL;
  return !/\bbrief(?:ing)?\b/i.test(`${schedule.name}\n${schedule.prompt}`);
}

export type SignInDecision =
  | { action: 'none' }
  | { action: 'tell'; need: SignInNeed; paused: boolean };

/**
 * Decide what a finished run's sign-in requests mean for its schedule.
 *
 * One service is handled at a time, a pausing one first: once that is fixed,
 * the next run reports whatever is still missing.
 */
export function decideSignIn(input: {
  needs: readonly SignInNeed[];
  existing: ScheduleSignInState | null;
  schedule: { name: string; prompt: string };
  nowMs: number;
}): SignInDecision {
  const { needs, existing, schedule, nowMs } = input;
  const ranked = needs
    .map((need) => ({ need, paused: pausesSchedule(need, schedule) }))
    .sort((left, right) => Number(right.paused) - Number(left.paused));
  const told = existing
    && ranked.find(({ need }) => sameNeed(need, existing));
  if (told && existing) {
    const quietMs = existing.paused ? PAUSED_RETRY_MS : TOLD_AGAIN_MS;
    // An owner who resumed the job without signing in chose to run it anyway.
    if (nowMs - Date.parse(existing.since) < quietMs) {
      const other = ranked.find(
        ({ need, paused }) => paused && !sameNeed(need, existing),
      );
      if (!other || existing.paused) return { action: 'none' };
      return { action: 'tell', ...other };
    }
    return { action: 'tell', ...told };
  }
  const first = ranked[0];
  return first ? { action: 'tell', ...first } : { action: 'none' };
}

/**
 * The owner's sign-in requests since the turn started. The turn holds the
 * owner-wide workspace lock, so no other turn of theirs can add one.
 * `chat_cleanup` is left out: only a typed command asks for it.
 */
export const SIGN_IN_NEEDS_SQL = `SELECT DISTINCT token_kind, request_detail
          FROM psd_agent_workspace_consent_nonces
          WHERE owner_email = :owner_email
            AND created_at >= CAST(:since AS timestamptz)
            AND token_kind IN ('${SIGN_IN_KINDS.join("', '")}')
          ORDER BY token_kind, request_detail`;

/** A link for this service that was USED since then, whichever turn made it. */
export const SIGN_IN_COMPLETED_SQL = `SELECT 1
          FROM psd_agent_workspace_consent_nonces
          WHERE owner_email = :owner_email
            AND token_kind = :token_kind
            AND consumed_at > CAST(:since AS timestamptz)
            AND (
              token_kind <> 'credential_entry'
              OR request_detail = :request_detail
            )
          LIMIT 1`;

interface DataApiField {
  stringValue?: unknown;
}

function resultRows(result: unknown): DataApiField[][] {
  const records = isObject(result) ? result.records : undefined;
  return Array.isArray(records) ? (records as DataApiField[][]) : [];
}

function toSignInNeed(row: DataApiField[]): SignInNeed | null {
  const kind = row[0]?.stringValue;
  if (!isSignInKind(kind)) return null;
  const detail = row[1]?.stringValue;
  // A key request that does not say which key (a web app from before the
  // column) cannot be matched to its sign-in or linked to again.
  if (kind === 'credential_entry' && typeof detail !== 'string') return null;
  return { kind, ...(typeof detail === 'string' ? { detail } : {}) };
}

interface ScheduleKey {
  ownerEmail: string;
  scheduleId: string;
}

interface SignInLogger {
  info: (message: string, metadata?: Record<string, unknown>) => void;
  warn: (message: string, metadata?: Record<string, unknown>) => void;
}

export interface ScheduleSignInRecord {
  name: string;
  prompt: string;
  /** An `at(...)` schedule has no next run to resume. */
  oneTime: boolean;
  existing: ScheduleSignInState | null;
}

/** Everything the notifier and the preflight need. All best-effort. */
export interface ScheduleSignIns {
  needsSince(owner: string, sinceMs: number, log: SignInLogger): Promise<SignInNeed[]>;
  /** `null` when it cannot be read. */
  completedSince(
    owner: string,
    state: ScheduleSignInState,
    log: SignInLogger,
  ): Promise<boolean | null>;
  /** `null` when it cannot be read, or the owner turned the schedule off. */
  read(key: ScheduleKey, log: SignInLogger): Promise<ScheduleSignInRecord | null>;
  /** `false` when nothing was stored. */
  save(key: ScheduleKey, state: ScheduleSignInState, log: SignInLogger): Promise<boolean>;
  /** Start the next week of a paused job's wait. */
  markTried(
    key: ScheduleKey,
    state: ScheduleSignInState,
    triedAtMs: number,
    log: SignInLogger,
  ): Promise<void>;
  clear(key: ScheduleKey, state: ScheduleSignInState, log: SignInLogger): Promise<void>;
}

export interface SignInDynamoClient {
  get(input: GetCommandInput): Promise<{ Item?: Record<string, unknown> }>;
  update(input: UpdateCommandInput): Promise<unknown>;
}

function errorText(error: unknown): string {
  return sanitizeDiagnostic(
    error instanceof Error ? error.message : String(error),
  );
}

export function createScheduleSignIns(options: {
  database: RunTelemetryConfig;
  rds: RunTelemetryRdsClient;
  dynamo: SignInDynamoClient;
  schedulesTable: string;
}): ScheduleSignIns {
  const { database, rds, dynamo, schedulesTable } = options;

  async function query(
    sql: string,
    parameters: NonNullable<ExecuteStatementCommandInput['parameters']>,
  ): Promise<DataApiField[][]> {
    if (!database.databaseResourceArn || !database.databaseSecretArn) {
      throw new Error('Sign-in database is not configured');
    }
    return resultRows(
      await rds.execute({
        resourceArn: database.databaseResourceArn,
        secretArn: database.databaseSecretArn,
        database: database.databaseName,
        sql,
        parameters,
      }),
    );
  }

  const tableKey = ({ ownerEmail, scheduleId }: ScheduleKey) => ({
    TableName: schedulesTable,
    Key: { userId: ownerEmail, scheduleId },
  });

  return {
    async needsSince(owner, sinceMs, log) {
      try {
        const rows = await query(SIGN_IN_NEEDS_SQL, [
          { name: 'owner_email', value: { stringValue: owner } },
          {
            name: 'since',
            value: { stringValue: new Date(sinceMs).toISOString() },
          },
        ]);
        return rows
          .map((row) => toSignInNeed(row))
          .filter((need): need is SignInNeed => need !== null);
      } catch (error) {
        log.warn('Could not read the sign-ins a scheduled run needed', {
          error: errorText(error),
        });
        return [];
      }
    },

    async completedSince(owner, state, log) {
      try {
        const rows = await query(SIGN_IN_COMPLETED_SQL, [
          { name: 'owner_email', value: { stringValue: owner } },
          { name: 'token_kind', value: { stringValue: state.kind } },
          { name: 'since', value: { stringValue: state.since } },
          { name: 'request_detail', value: { stringValue: state.detail ?? '' } },
        ]);
        return rows.length > 0;
      } catch (error) {
        log.warn('Could not check for a completed sign-in', {
          error: errorText(error),
        });
        return null;
      }
    },

    async read(key, log) {
      try {
        const { Item: item } = await dynamo.get({
          ...tableKey(key),
          ConsistentRead: true,
        });
        if (!item || item.enabled !== true) return null;
        return {
          name: typeof item.name === 'string' ? item.name : '',
          prompt: typeof item.prompt === 'string' ? item.prompt : '',
          oneTime:
            typeof item.schedulerExpression === 'string'
            && item.schedulerExpression.startsWith('at('),
          existing: parseSignInState(item.signInNeeded),
        };
      } catch (error) {
        log.warn('Could not read a schedule for its sign-in state', {
          scheduleId: key.scheduleId,
          error: errorText(error),
        });
        return null;
      }
    },

    async save(key, state, log) {
      try {
        await dynamo.update({
          ...tableKey(key),
          UpdateExpression: 'SET signInNeeded = :state',
          // Never recreates a deleted schedule. `read` skips one turned off;
          // naming `enabled` here would need permission to write it.
          ConditionExpression: 'attribute_exists(scheduleId)',
          ExpressionAttributeValues: { ':state': state },
        });
        return true;
      } catch (error) {
        log.warn('Could not save a schedule\'s sign-in state', {
          scheduleId: key.scheduleId,
          error: errorText(error),
        });
        return false;
      }
    },

    async markTried(key, state, triedAtMs, log) {
      try {
        await dynamo.update({
          ...tableKey(key),
          UpdateExpression: 'SET signInNeeded.triedAt = :triedAt',
          ConditionExpression: 'signInNeeded.since = :since',
          ExpressionAttributeValues: {
            ':triedAt': new Date(triedAtMs).toISOString(),
            ':since': state.since,
          },
        });
      } catch (error) {
        log.warn('Could not record a paused schedule\'s weekly try', {
          scheduleId: key.scheduleId,
          error: errorText(error),
        });
      }
    },

    async clear(key, state, log) {
      try {
        await dynamo.update({
          ...tableKey(key),
          UpdateExpression: 'REMOVE signInNeeded',
          ConditionExpression: 'signInNeeded.since = :since',
          ExpressionAttributeValues: { ':since': state.since },
        });
      } catch (error) {
        log.warn('Could not clear a schedule\'s sign-in state', {
          scheduleId: key.scheduleId,
          error: errorText(error),
        });
      }
    },
  };
}

/**
 * Whether a schedule with a stored sign-in state may run now. Clears the state
 * once the owner has signed in.
 */
export async function signInAllowsRun(
  key: ScheduleKey,
  rawState: unknown,
  signIns: ScheduleSignIns,
  log: SignInLogger,
  nowMs = Date.now(),
): Promise<
  | { run: true; weeklyTry?: ScheduleSignInState }
  | { run: false; state: ScheduleSignInState }
> {
  const state = parseSignInState(rawState);
  if (!state) return { run: true };
  const completed = await signIns.completedSince(key.ownerEmail, state, log);
  if (completed) {
    await signIns.clear(key, state, log);
    log.info('Schedule resumed after its owner signed in', {
      scheduleId: key.scheduleId,
      service: state.kind,
    });
    return { run: true };
  }
  if (!state.paused) return { run: true };
  // Marked when the turn starts, not here: a fire that finds the workspace
  // busy is retried, and must not use up the week's try.
  if (weeklyTryIsDue(state, nowMs)) return { run: true, weeklyTry: state };
  // Unreadable: a run that cannot sign in is a smaller harm than a job that
  // stays stopped after its owner fixed it.
  if (completed === null) return { run: true };
  return { run: false, state };
}

export function buildSignInNoticeText(input: {
  scheduleName: string;
  need: SignInNeed;
  paused: boolean;
  oneTime: boolean;
  url: string | null;
}): string {
  const { scheduleName, need, paused, oneTime, url } = input;
  const service = signInServiceLabel(need);
  const isKey = need.kind === 'credential_entry';
  const upgrade = need.detail === SCOPE_UPGRADE_DETAIL;

  let problem = `my sign-in to ${service} has expired or was never set up`;
  if (isKey) problem = `your saved key for ${service} is missing or no longer works`;
  if (upgrade) problem = 'I need one more Google permission for part of it';
  const headline = paused && !oneTime
    ? `⏸️ I've paused *${scheduleName}*: ${problem}.`
    : `⚠️ *${scheduleName}* could not do everything: ${problem}.`;

  const action = isKey ? `Save your new ${service} key` : `Sign in to ${service}`;
  // Single-asterisk bold: this text never passes through the Markdown
  // converter, so it is already in Google Chat's own dialect.
  const fix = url
    ? `*Fix it:* <${url}|${upgrade ? 'Allow the permission' : action}>`
      + (isKey
        ? '. Paste the key there, not in this chat. The link works once and expires in 15 minutes; after that, reply here and ask me for a new one.'
        : '. If the link has expired, reply here and ask me for a new one.')
    : `*Fix it:* reply here and ask me for a link to ${isKey ? `save a new ${service} key` : `sign in to ${service}`}.`;

  let next = 'It will keep running on schedule in the meantime, without that part.';
  if (paused) {
    next = 'It starts again by itself at its next scheduled time after that. '
      + 'To run it without this, reply "resume it anyway".';
  }
  if (oneTime) next = 'This was a one-time job, so ask me to run it again after that.';

  return [
    headline,
    ...(need.detail === 'prr_pat'
      ? ['Create a new token at https://prr.psd401.net/agent-access (tokens last at most 90 days).']
      : []),
    ...(need.detail === 'freshservice_api_key'
      ? ['Your key is on your Freshservice profile page: https://psd401.freshservice.com/agent/profile']
      : []),
    fix,
    next,
  ].join('\n\n');
}
