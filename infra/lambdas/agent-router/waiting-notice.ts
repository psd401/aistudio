/**
 * waiting-notice.ts — the live message for a turn that has to wait.
 *
 * One turn at a time may use a person's workspace. A second chat used to show
 * nothing until its turn came. It now gets its live message at once, and the
 * turn takes that message over when it starts.
 *
 * The two happen in different Lambda invocations, so the stream's name and
 * update token are kept in the session-locks table. Everything is best effort:
 * without a saved stream, the turn starts its own.
 */

import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import type { SavedStream, StreamRequest } from './live-progress';

const CHAT_API = 'https://chat.googleapis.com/v1';
const WAITING_STATUS = 'Finishing your other chat first…';
/** Chat ends a stream that is idle for 10 minutes, so refresh well before. */
const REFRESH_AFTER_SECONDS = 4 * 60;
const USABLE_SECONDS = 9 * 60;
const ROW_TTL_SECONDS = 60 * 60;

export interface WaitingTurnMessage {
  spaceName: string;
  messageName: string;
  markdown: boolean;
}

export interface WaitingNoticeDependencies {
  tableName: string | undefined;
  client: Pick<DynamoDBDocumentClient, 'send'>;
  request(input: StreamRequest): Promise<Record<string, unknown>>;
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
  nowSeconds?: () => number;
}

interface WaitingRow extends SavedStream {
  updatedAt: number;
}

/** A lock key is `agent-workspace-…`, so this cannot collide with one. */
function rowKey(messageName: string): string {
  return `chat-wait#${messageName}`;
}

function now(dependencies: WaitingNoticeDependencies): number {
  return (dependencies.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))();
}

function readRow(item: Record<string, unknown> | undefined): WaitingRow | null {
  const { streamName, token, updatedAt } = item ?? {};
  return typeof streamName === 'string' &&
    typeof token === 'string' &&
    typeof updatedAt === 'number'
    ? { streamName, token, updatedAt }
    : null;
}

function readStream(
  response: Record<string, unknown>,
  streamName: unknown
): SavedStream {
  if (
    typeof streamName !== 'string' ||
    typeof response.nextChunkToken !== 'string'
  ) {
    throw new TypeError('stream response has no name or nextChunkToken');
  }
  return { streamName, token: response.nextChunkToken };
}

/** Show the notice, or keep the one already shown alive. Never throws. */
export async function showWaitingNotice(
  message: WaitingTurnMessage,
  dependencies: WaitingNoticeDependencies
): Promise<void> {
  const { tableName, client, request, log } = dependencies;
  if (!tableName) return;
  const key = { sessionId: rowKey(message.messageName) };
  try {
    const { Item } = await client.send(
      new GetCommand({ TableName: tableName, Key: key, ConsistentRead: true })
    );
    const shown = readRow(Item);
    const seconds = now(dependencies);
    if (shown && seconds - shown.updatedAt < REFRESH_AFTER_SECONDS) return;

    let stream: SavedStream;
    if (shown) {
      const response = await request({
        method: 'PATCH',
        url: `${CHAT_API}/${shown.streamName}?updateMask=progressText`,
        body: { nextChunkToken: shown.token, progressText: WAITING_STATUS },
      });
      stream = readStream(response, shown.streamName);
    } else {
      const response = await request({
        method: 'POST',
        url: `${CHAT_API}/${message.spaceName}/streamMessages`,
        body: {
          referencedMessage: message.messageName,
          progressText: WAITING_STATUS,
          markupSyntax: message.markdown
            ? 'MARKUP_SYNTAX_MARKDOWN'
            : 'MARKUP_SYNTAX_CHAT',
        },
      });
      stream = readStream(response, response.name);
    }
    await client.send(
      new PutCommand({
        TableName: tableName,
        Item: {
          ...key,
          ...stream,
          updatedAt: seconds,
          expiresAt: seconds + ROW_TTL_SECONDS,
        },
      })
    );
    if (!shown) log.info('Waiting notice shown', { stream: stream.streamName });
  } catch (error) {
    log.warn('Waiting notice could not be shown', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Hand the notice to the turn that is starting now. Never throws. */
export async function takeWaitingNotice(
  messageName: string,
  dependencies: WaitingNoticeDependencies
): Promise<SavedStream | undefined> {
  const { tableName, client, log } = dependencies;
  if (!tableName) return undefined;
  try {
    const { Attributes } = await client.send(
      new DeleteCommand({
        TableName: tableName,
        Key: { sessionId: rowKey(messageName) },
        ReturnValues: 'ALL_OLD',
      })
    );
    const shown = readRow(Attributes);
    if (!shown || now(dependencies) - shown.updatedAt > USABLE_SECONDS) {
      return undefined;
    }
    return { streamName: shown.streamName, token: shown.token };
  } catch (error) {
    log.warn('Waiting notice could not be read', {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}
