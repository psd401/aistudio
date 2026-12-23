/**
 * The Chat session each schedule posts into, so every run of one schedule lands
 * in the same place instead of opening a new session each day.
 *
 * Only the Chat side is shared. The agent still starts each run with a fresh
 * transcript (`scheduledConversationSessionId`), so nothing grows from day to
 * day; `recordThreadSession` repoints the shared thread at the newest run.
 *
 * Rows live in the thread-session table under their own key prefix, which no
 * `space:…\nthread:…` key can equal.
 *
 * https://developers.google.com/workspace/chat/sessions
 */
import type { GetCommandInput, PutCommandInput } from '@aws-sdk/lib-dynamodb';

/** Refreshed by every run. Longer than the gap in a yearly schedule. */
export const SCHEDULE_CHAT_SESSION_TTL_SECONDS = 400 * 24 * 60 * 60;

export interface ScheduleChatSession {
  threadName: string;
  /** The schedule name the session was last titled with. */
  title: string;
}

export interface ScheduleChatSessionOwner {
  tableName: string;
  workspacePrefix: string;
  scheduleId: string;
  spaceName: string;
}

interface SessionLogger {
  warn: (message: string, metadata?: Record<string, unknown>) => void;
}

export function scheduleChatSessionKey(
  workspacePrefix: string,
  scheduleId: string,
): string {
  return `schedule-session:${workspacePrefix}\nschedule:${scheduleId}`;
}

function detail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Null for no row, an expired row, a row for another space, or a failed read.
 * Every one of those means "open a new session", which is always safe.
 */
export async function lookupScheduleChatSession(
  client: {
    get(input: GetCommandInput): Promise<{ Item?: Record<string, unknown> }>;
  },
  owner: ScheduleChatSessionOwner,
  log: SessionLogger,
  nowMs: number = Date.now(),
): Promise<ScheduleChatSession | null> {
  if (!owner.tableName) return null;
  try {
    const { Item } = await client.get({
      TableName: owner.tableName,
      Key: {
        threadKey: scheduleChatSessionKey(
          owner.workspacePrefix,
          owner.scheduleId,
        ),
      },
    });
    if (!Item) return null;
    const { threadName, title, spaceName, expiresAt } = Item;
    if (
      typeof threadName !== 'string' ||
      !threadName.startsWith(`${owner.spaceName}/threads/`) ||
      spaceName !== owner.spaceName ||
      typeof expiresAt !== 'number' ||
      expiresAt <= Math.floor(nowMs / 1000)
    ) {
      return null;
    }
    return { threadName, title: typeof title === 'string' ? title : '' };
  } catch (error) {
    log.warn('Schedule Chat session could not be read; opening a new one', {
      scheduleId: owner.scheduleId,
      error: detail(error),
    });
    return null;
  }
}

/** Best effort: the post is already delivered by the time this runs. */
export async function saveScheduleChatSession(
  client: { put(input: PutCommandInput): Promise<unknown> },
  owner: ScheduleChatSessionOwner,
  session: ScheduleChatSession,
  log: SessionLogger,
  nowMs: number = Date.now(),
): Promise<void> {
  if (!owner.tableName) return;
  try {
    await client.put({
      TableName: owner.tableName,
      Item: {
        threadKey: scheduleChatSessionKey(
          owner.workspacePrefix,
          owner.scheduleId,
        ),
        spaceName: owner.spaceName,
        threadName: session.threadName,
        title: session.title,
        updatedAt: new Date(nowMs).toISOString(),
        expiresAt:
          Math.floor(nowMs / 1000) + SCHEDULE_CHAT_SESSION_TTL_SECONDS,
      },
    });
  } catch (error) {
    log.warn('Schedule Chat session could not be saved', {
      scheduleId: owner.scheduleId,
      error: detail(error),
    });
  }
}
