import * as crypto from 'node:crypto';
import {
  GetCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';

/**
 * The line of turns waiting for one workspace.
 *
 * Only one turn at a time may use a workspace. The others go back to SQS and
 * each retries on its own timer, so whichever happened to wake first used to go
 * next. Each waiting turn is now recorded here, and one that wakes while an
 * older one is still waiting goes back to wait.
 *
 * The line only decides order. The session lock still decides who may run, so
 * any failure here falls back to the old behaviour.
 */

/**
 * How long a turn keeps its place without retrying. It has to outlast the
 * longest retry delay (60 seconds). It also bounds how long a turn that never
 * comes back can hold up the ones behind it.
 */
export const TURN_LINE_PLACE_SECONDS = 90;

const TURN_LINE_ROW_TTL_SECONDS = 60 * 60;
const PLACE_PREFIX = 'turn_';

export interface WaitingTurn {
  messageName: string;
  /** RFC 3339 time the person sent the message. */
  sentAt: string;
  /** Its chat (`conversationKey`), when it may run beside others. */
  conversation?: string;
}

interface Place {
  sentAtMs: number;
  /** Epoch seconds. */
  heldUntil: number;
  conversation?: string;
}

interface TurnLineLog {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface TurnLineOptions {
  tableName: string | undefined;
  client: Pick<DynamoDBDocumentClient, 'send'>;
  log: TurnLineLog;
  nowSeconds?: () => number;
}

/** Real lock keys start with `agent-workspace-`, so this can't collide. */
function lineKey(workspaceLockId: string): string {
  return `turn-line#${workspaceLockId}`;
}

function placeName(messageName: string): string {
  const hash = crypto.createHash('sha256').update(messageName).digest('hex');
  return `${PLACE_PREFIX}${hash.slice(0, 32)}`;
}

function readPlaces(item: Record<string, unknown> | undefined): Map<string, Place> {
  const places = new Map<string, Place>();
  for (const [name, value] of Object.entries(item ?? {})) {
    if (!name.startsWith(PLACE_PREFIX)) continue;
    const place = value as Partial<Place> | null;
    if (
      typeof place?.sentAtMs === 'number' &&
      typeof place.heldUntil === 'number'
    ) {
      places.set(name, {
        sentAtMs: place.sentAtMs,
        heldUntil: place.heldUntil,
        ...(typeof place.conversation === 'string'
          ? { conversation: place.conversation }
          : {}),
      });
    }
  }
  return places;
}

/**
 * True when an older turn is waiting and has not lost its place.
 *
 * A turn that may run beside others passes the chats that are `running`. An
 * older message in one of those waits for its own chat, not for the workspace,
 * so it does not hold up another chat.
 */
export async function olderTurnIsWaiting(
  workspaceLockId: string,
  turn: WaitingTurn,
  { tableName, client, log, nowSeconds = epochSeconds }: TurnLineOptions,
  running?: ReadonlySet<string>
): Promise<boolean> {
  const sentAtMs = Date.parse(turn.sentAt);
  if (!tableName || Number.isNaN(sentAtMs)) return false;
  try {
    const { Item } = await client.send(
      new GetCommand({
        TableName: tableName,
        Key: { sessionId: lineKey(workspaceLockId) },
        ConsistentRead: true,
      })
    );
    const own = placeName(turn.messageName);
    const now = nowSeconds();
    return [...readPlaces(Item)].some(
      ([name, place]) =>
        name !== own &&
        place.heldUntil > now &&
        !(place.conversation && running?.has(place.conversation)) &&
        (place.sentAtMs < sentAtMs ||
          (place.sentAtMs === sentAtMs && name < own))
    );
  } catch (error) {
    log.warn('Turn line could not be read; running without it', {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Take a place in the line, or keep it for another retry. */
export async function waitInLine(
  workspaceLockId: string,
  turn: WaitingTurn,
  { tableName, client, log, nowSeconds = epochSeconds }: TurnLineOptions
): Promise<void> {
  const sentAtMs = Date.parse(turn.sentAt);
  if (!tableName || Number.isNaN(sentAtMs)) return;
  const now = nowSeconds();
  try {
    await client.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { sessionId: lineKey(workspaceLockId) },
        UpdateExpression: 'SET #place = :place, expiresAt = :rowExpiry',
        ExpressionAttributeNames: { '#place': placeName(turn.messageName) },
        ExpressionAttributeValues: {
          ':place': {
            sentAtMs,
            heldUntil: now + TURN_LINE_PLACE_SECONDS,
            ...(turn.conversation ? { conversation: turn.conversation } : {}),
          },
          ':rowExpiry': now + TURN_LINE_ROW_TTL_SECONDS,
        },
      })
    );
  } catch (error) {
    log.warn('Turn could not take its place in the line', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Give up the place of a turn that is about to run. */
export async function leaveLine(
  workspaceLockId: string,
  turn: WaitingTurn,
  { tableName, client, log }: TurnLineOptions
): Promise<void> {
  if (!tableName) return;
  try {
    await client.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { sessionId: lineKey(workspaceLockId) },
        UpdateExpression: 'REMOVE #place',
        // A turn that never waited has no place, and must not create a row.
        ConditionExpression: 'attribute_exists(#place)',
        ExpressionAttributeNames: { '#place': placeName(turn.messageName) },
      })
    );
  } catch (error) {
    if (
      (error as { name?: string } | null)?.name ===
      'ConditionalCheckFailedException'
    ) {
      return;
    }
    log.warn('Turn could not leave the line; its place will lapse', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function epochSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
