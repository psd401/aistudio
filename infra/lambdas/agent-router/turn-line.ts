/**
 * Keeps an owner's waiting messages in the order they were sent.
 *
 * One turn at a time can hold an owner's workspace lock. A message that finds
 * it held goes back to the queue and retries on its own timer, so without this
 * whichever message happened to retry first after the lock was released ran
 * next. Each waiting message records when it was sent, and a message steps
 * aside while an older one is still waiting.
 *
 * The line lives in one extra row of the session-locks table per owner, with
 * one attribute per waiting message. An entry lapses unless its message keeps
 * retrying, so a message that is lost or dead-lettered can't hold up the rest.
 * Ordering is best effort: any DynamoDB error means "go ahead", because the
 * lock, not the line, is what keeps two turns apart.
 */

import crypto from 'node:crypto';

/** Longer than the 60-second maximum retry delay, plus time to be picked up. */
export const TURN_LINE_ENTRY_SECONDS = 180;

const ENTRY_PREFIX = 'w_';

interface LineLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface TurnLineClient {
  get(input: {
    TableName: string;
    Key: Record<string, string>;
    ConsistentRead: boolean;
  }): Promise<{ Item?: Record<string, unknown> }>;
  update(input: {
    TableName: string;
    Key: Record<string, string>;
    UpdateExpression: string;
    ExpressionAttributeNames: Record<string, string>;
    ExpressionAttributeValues?: Record<string, unknown>;
  }): Promise<unknown>;
}

export interface TurnLineTarget {
  tableName: string | undefined;
  workspaceLockId: string;
  /** Chat message name; unique per message and per card click. */
  messageName: string | undefined;
  /** When the person sent it, as an ISO timestamp. */
  sentAt: string | undefined;
}

export interface TurnLinePlace {
  /** No older message is waiting. */
  first: boolean;
  /** This message already has an entry to remove when it starts. */
  waiting: boolean;
  /** Sort key kept across retries, in milliseconds. */
  sentAtMs: number;
}

interface LineEntry {
  key: string;
  sentAtMs: number;
  until: number;
}

function lineKey(target: TurnLineTarget): Record<string, string> {
  return { sessionId: `${target.workspaceLockId}#line` };
}

function entryKey(messageName: string): string {
  const hash = crypto.createHash('sha256').update(messageName).digest('hex');
  return `${ENTRY_PREFIX}${hash.slice(0, 32)}`;
}

function parseEntries(item: Record<string, unknown> | undefined): LineEntry[] {
  return Object.entries(item ?? {}).flatMap(([key, value]) => {
    if (!key.startsWith(ENTRY_PREFIX) || !value || typeof value !== 'object') {
      return [];
    }
    const { sentAtMs, until } = value as Record<string, unknown>;
    return typeof sentAtMs === 'number' && typeof until === 'number'
      ? [{ key, sentAtMs, until }]
      : [];
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Look up whether an older message from the same line is still waiting. */
export async function checkTurnLine(
  client: TurnLineClient,
  target: TurnLineTarget,
  log: LineLogger,
  nowMs: number = Date.now()
): Promise<TurnLinePlace> {
  const parsed = Date.parse(target.sentAt ?? '');
  const sentAtMs = Number.isNaN(parsed) ? nowMs : parsed;
  const goAhead: TurnLinePlace = { first: true, waiting: false, sentAtMs };
  if (!target.tableName || !target.messageName) return goAhead;
  try {
    const { Item } = await client.get({
      TableName: target.tableName,
      Key: lineKey(target),
      ConsistentRead: true,
    });
    const key = entryKey(target.messageName);
    const entries = parseEntries(Item);
    const mine = entries.find(entry => entry.key === key);
    // An entry's time wins, so a message with no usable timestamp keeps its
    // place instead of moving to the back on every retry.
    const place = mine?.sentAtMs ?? sentAtMs;
    const older = entries.filter(
      entry =>
        entry.key !== key &&
        entry.until > Math.floor(nowMs / 1000) &&
        (entry.sentAtMs < place ||
          (entry.sentAtMs === place && entry.key < key))
    );
    if (older.length > 0) {
      log.info('An older message from this person is waiting; stepping aside', {
        olderWaiting: older.length,
      });
    }
    return {
      first: older.length === 0,
      waiting: mine !== undefined,
      sentAtMs: place,
    };
  } catch (error) {
    log.warn('Turn line check failed; continuing without ordering', {
      error: errorText(error),
    });
    return goAhead;
  }
}

/** Join the line, or keep a place in it, before this message is requeued. */
export async function waitInTurnLine(
  client: TurnLineClient,
  target: TurnLineTarget,
  place: TurnLinePlace,
  log: LineLogger,
  nowMs: number = Date.now()
): Promise<void> {
  if (!target.tableName || !target.messageName) return;
  const until = Math.floor(nowMs / 1000) + TURN_LINE_ENTRY_SECONDS;
  try {
    await client.update({
      TableName: target.tableName,
      Key: lineKey(target),
      UpdateExpression: 'SET #entry = :entry, #ttl = :ttl',
      ExpressionAttributeNames: {
        '#entry': entryKey(target.messageName),
        '#ttl': 'expiresAt',
      },
      ExpressionAttributeValues: {
        ':entry': { sentAtMs: place.sentAtMs, until },
        ':ttl': until,
      },
    });
  } catch (error) {
    log.warn('Could not join the turn line; this message may run out of order', {
      error: errorText(error),
    });
  }
}

/** Give up this message's place once its turn has the workspace lock. */
export async function leaveTurnLine(
  client: TurnLineClient,
  target: TurnLineTarget,
  place: TurnLinePlace,
  log: LineLogger
): Promise<void> {
  if (!target.tableName || !target.messageName || !place.waiting) return;
  try {
    await client.update({
      TableName: target.tableName,
      Key: lineKey(target),
      UpdateExpression: 'REMOVE #entry',
      ExpressionAttributeNames: { '#entry': entryKey(target.messageName) },
    });
  } catch (error) {
    log.warn('Could not leave the turn line; the entry will lapse', {
      error: errorText(error),
    });
  }
}
