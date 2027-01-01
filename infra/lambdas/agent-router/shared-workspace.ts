import * as crypto from 'node:crypto';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';

/**
 * Lets one person's chats use their workspace at the same time.
 *
 * The workspace lock is one DynamoDB row per workspace. A chat that may share
 * holds it together with others: the row lists each chat's conversation under
 * `members`. Everything else that takes the lock (a consultation, a scheduled
 * run, a background job) only checks that the row exists and has not expired,
 * so it waits for all of them.
 *
 * All members run in one container, which restores the workspace for the first
 * and saves it after the last (infra/agent-image/turn_group.py).
 */

export const MAX_CHATS_SIDE_BY_SIDE = 3;

/**
 * A chat can join for this long after the first one started. The workspace is
 * saved only when every chat is done, so somebody who always has one running
 * would otherwise never have it saved, and nothing else would get a turn.
 */
export const JOIN_WINDOW_SECONDS = 10 * 60;

const TOKEN_PREFIX = 'shared#';
const RELEASE_ATTEMPTS = 4;

interface SharedWorkspaceLog {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

export interface SharedWorkspaceOptions {
  tableName: string | undefined;
  client: Pick<DynamoDBDocumentClient, 'send'>;
  log: SharedWorkspaceLog;
  /** How long a member that stops renewing still counts. */
  leaseSeconds: number;
  nowSeconds?: () => number;
}

export interface SharingChat {
  /** The chat. Two messages in one chat still run one after the other. */
  conversationId: string;
  /** The container. A deploy changes it, and two containers cannot share. */
  runtimeSessionId: string;
}

/** The chat's name in the lock row and in the line of waiting turns. */
export function conversationKey(conversationId: string): string {
  return crypto
    .createHash('sha256')
    .update(conversationId)
    .digest('hex')
    .slice(0, 32);
}

export function isSharedLockToken(lockToken: string): boolean {
  return lockToken.startsWith(TOKEN_PREFIX);
}

function memberOf(lockToken: string): string {
  return lockToken.slice(TOKEN_PREFIX.length).split('#')[0];
}

function epochSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function isConditionFailure(error: unknown): boolean {
  return (
    (error as { name?: string } | null)?.name ===
    'ConditionalCheckFailedException'
  );
}

function detail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** True when `send` succeeded, false when its condition did not hold. */
async function conditionally(send: () => Promise<unknown>): Promise<boolean> {
  try {
    await send();
    return true;
  } catch (error) {
    if (isConditionFailure(error)) return false;
    throw error;
  }
}

/**
 * Take the workspace, alone or beside the chats that have it. Null when it is
 * not this chat's turn yet, or when DynamoDB cannot prove that it is.
 */
export async function joinWorkspace(
  lockId: string,
  chat: SharingChat,
  { tableName, client, log, leaseSeconds, nowSeconds = epochSeconds }: SharedWorkspaceOptions
): Promise<string | null> {
  const member = conversationKey(chat.conversationId);
  const lockToken = `${TOKEN_PREFIX}${member}#${crypto.randomUUID()}`;
  const now = nowSeconds();
  const expiresAt = now + leaseSeconds;
  try {
    const started = await conditionally(() =>
      client.send(
        new PutCommand({
          TableName: tableName,
          Item: {
            sessionId: lockId,
            expiresAt,
            kind: 'turn',
            claimedAt: new Date(now * 1000).toISOString(),
            openedAt: now,
            runtimeSessionId: chat.runtimeSessionId,
            memberCount: 1,
            members: { [member]: lockToken },
          },
          ConditionExpression:
            'attribute_not_exists(sessionId) OR expiresAt < :now',
          ExpressionAttributeValues: { ':now': now },
        })
      )
    );
    if (started) return lockToken;
    const joined = await conditionally(() =>
      client.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { sessionId: lockId },
          UpdateExpression:
            'SET members.#member = :token, expiresAt = :expiresAt ' +
            'ADD memberCount :one',
          ConditionExpression:
            'attribute_exists(members) ' +
            'AND attribute_not_exists(members.#member) ' +
            'AND attribute_not_exists(joinsClosed) ' +
            'AND memberCount < :max AND openedAt > :oldest ' +
            'AND expiresAt > :now AND runtimeSessionId = :runtime',
          ExpressionAttributeNames: { '#member': member },
          ExpressionAttributeValues: {
            ':token': lockToken,
            ':expiresAt': expiresAt,
            ':one': 1,
            ':max': MAX_CHATS_SIDE_BY_SIDE,
            ':oldest': now - JOIN_WINDOW_SECONDS,
            ':now': now,
            ':runtime': chat.runtimeSessionId,
          },
        })
      )
    );
    if (joined) log.info('Chat runs beside others');
    return joined ? lockToken : null;
  } catch (error) {
    log.error('Session lock acquire failed; refusing unlocked workspace turn', {
      error: detail(error),
    });
    return null;
  }
}

/**
 * True when this chat is the only one in the workspace, and then nobody can
 * join it any more: its container is about to be stopped.
 */
export async function keepWorkspaceToSelf(
  lockId: string,
  lockToken: string,
  { tableName, client, log }: SharedWorkspaceOptions
): Promise<boolean> {
  try {
    return await conditionally(() =>
      client.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { sessionId: lockId },
          UpdateExpression: 'SET joinsClosed = :yes',
          ConditionExpression: 'members.#member = :token AND memberCount = :one',
          ExpressionAttributeNames: { '#member': memberOf(lockToken) },
          ExpressionAttributeValues: { ':yes': true, ':token': lockToken, ':one': 1 },
        })
      )
    );
  } catch (error) {
    log.warn('Could not tell whether other chats use the workspace', {
      error: detail(error),
    });
    return false;
  }
}

/** Extend the lease. Same contract as `renewSessionLock`. */
export async function renewWorkspace(
  lockId: string,
  lockToken: string,
  { tableName, client, log, leaseSeconds, nowSeconds = epochSeconds }: SharedWorkspaceOptions
): Promise<boolean> {
  try {
    const renewed = await conditionally(() =>
      client.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { sessionId: lockId },
          UpdateExpression: 'SET expiresAt = :expiresAt',
          ConditionExpression: 'members.#member = :token',
          ExpressionAttributeNames: { '#member': memberOf(lockToken) },
          ExpressionAttributeValues: {
            ':expiresAt': nowSeconds() + leaseSeconds,
            ':token': lockToken,
          },
        })
      )
    );
    if (!renewed) {
      log.warn('Session lock renewal lost ownership — continuing without lock');
    }
    return renewed;
  } catch (error) {
    log.warn('Session lock renewal failed; will retry on next interval', {
      error: detail(error),
    });
    return true;
  }
}

/** Give up this chat's hold. The last one out removes the row. */
export async function leaveWorkspace(
  lockId: string,
  lockToken: string,
  { tableName, client, log }: SharedWorkspaceOptions
): Promise<void> {
  const own = {
    TableName: tableName,
    Key: { sessionId: lockId },
    ExpressionAttributeNames: { '#member': memberOf(lockToken) },
  };
  try {
    // Another chat can come or go between the two, so try both again.
    for (let attempt = 0; attempt < RELEASE_ATTEMPTS; attempt += 1) {
      const removed = await conditionally(() =>
        client.send(
          new DeleteCommand({
            ...own,
            ConditionExpression: 'members.#member = :token AND memberCount = :one',
            ExpressionAttributeValues: { ':token': lockToken, ':one': 1 },
          })
        )
      );
      if (removed) return;
      const left = await conditionally(() =>
        client.send(
          new UpdateCommand({
            ...own,
            UpdateExpression: 'REMOVE members.#member ADD memberCount :less',
            ConditionExpression: 'members.#member = :token AND memberCount > :one',
            ExpressionAttributeValues: {
              ':token': lockToken,
              ':one': 1,
              ':less': -1,
            },
          })
        )
      );
      if (left) return;
    }
    log.info('Session lock already re-acquired by another holder; skipping release');
  } catch (error) {
    log.warn('Session lock release failed; relying on TTL backstop', {
      error: detail(error),
    });
  }
}

/** The chats that have the workspace now, by `conversationKey`. */
export async function runningConversations(
  lockId: string,
  { tableName, client, log, nowSeconds = epochSeconds }: SharedWorkspaceOptions
): Promise<ReadonlySet<string>> {
  try {
    const { Item } = await client.send(
      new GetCommand({
        TableName: tableName,
        Key: { sessionId: lockId },
        ConsistentRead: true,
      })
    );
    const live = typeof Item?.expiresAt === 'number' && Item.expiresAt > nowSeconds();
    return new Set(live ? Object.keys((Item?.members as object | undefined) ?? {}) : []);
  } catch (error) {
    log.warn('Running chats could not be read', { error: detail(error) });
    return new Set();
  }
}

/**
 * Let no more chats join, so that the workspace comes free. False when chats
 * are not what holds it.
 */
export async function closeWorkspaceToJoins(
  lockId: string,
  { tableName, client, log, nowSeconds = epochSeconds }: SharedWorkspaceOptions
): Promise<boolean> {
  try {
    return await conditionally(() =>
      client.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { sessionId: lockId },
          UpdateExpression: 'SET joinsClosed = :yes',
          ConditionExpression: 'attribute_exists(members) AND expiresAt > :now',
          ExpressionAttributeValues: { ':yes': true, ':now': nowSeconds() },
        })
      )
    );
  } catch (error) {
    log.warn('Workspace could not be closed to more chats', {
      error: detail(error),
    });
    return false;
  }
}
