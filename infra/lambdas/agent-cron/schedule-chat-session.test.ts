import { describe, expect, test } from 'bun:test';
import {
  lookupScheduleChatSession,
  saveScheduleChatSession,
  SCHEDULE_CHAT_SESSION_TTL_SECONDS,
  scheduleChatSessionKey,
} from './schedule-chat-session';
import { agentCronTestHelpers } from './index';

const NOW = Date.parse('2026-12-23T14:00:00Z');
const THREAD = 'spaces/owner-dm/threads/brief';
const owner = {
  tableName: 'threads',
  workspacePrefix: 'owner-a1b2c3d4',
  scheduleId: 'sched-morning',
  spaceName: 'spaces/owner-dm',
};

function logger() {
  const warnings: string[] = [];
  const log = {
    info: () => {},
    warn: (message: string) => warnings.push(message),
    error: () => {},
    debug: () => {},
  };
  return { log, warnings };
}

describe('the stored Chat session of a schedule', () => {
  test('is read back as it was saved, until it expires', async () => {
    const { log } = logger();
    let item: Record<string, unknown> | undefined;
    await saveScheduleChatSession(
      { put: async (input) => { item = input.Item; } },
      owner,
      { threadName: THREAD, title: 'Morning brief' },
      log,
      NOW,
    );
    expect(item?.threadKey).toBe(
      scheduleChatSessionKey(owner.workspacePrefix, owner.scheduleId),
    );
    const client = { get: async () => ({ Item: item }) };
    expect(await lookupScheduleChatSession(client, owner, log, NOW)).toEqual({
      threadName: THREAD,
      title: 'Morning brief',
    });
    expect(
      await lookupScheduleChatSession(
        client,
        owner,
        log,
        NOW + SCHEDULE_CHAT_SESSION_TTL_SECONDS * 1000,
      ),
    ).toBeNull();
  });

  test('is ignored when it belongs to another space', async () => {
    const { log } = logger();
    const Item = {
      spaceName: 'spaces/other',
      threadName: 'spaces/other/threads/x',
      title: 'Morning brief',
      expiresAt: NOW,
    };
    expect(
      await lookupScheduleChatSession(
        { get: async () => ({ Item }) }, owner, log, NOW,
      ),
    ).toBeNull();
  });

  test('a storage failure is logged and never thrown', async () => {
    const { log, warnings } = logger();
    const fail = async () => {
      throw new Error('throttled');
    };
    expect(
      await lookupScheduleChatSession({ get: fail }, owner, log, NOW),
    ).toBeNull();
    await saveScheduleChatSession(
      { put: fail }, owner, { threadName: THREAD, title: 'x' }, log, NOW,
    );
    expect(warnings).toHaveLength(2);
  });
});

describe('scheduled posts share the schedule\'s Chat session', () => {
  const {
    deliverScheduledResultWithDependencies,
    scheduledDeliveryDependencies,
    buildScheduledChatDeliveryEnvelope,
    scheduledChatCreateRequest,
    toInvokeResult,
  } = agentCronTestHelpers;

  async function deliver(
    chatSession: { threadName: string; title: string } | null,
    postsTo: string | Error,
    { titles = true, answered = true } = {},
  ) {
    const seen = {
      sentTo: [] as unknown[],
      queued: [] as unknown[],
      titled: [] as string[],
      kept: [] as unknown[],
      mapped: [] as Array<Record<string, unknown>>,
    };
    await deliverScheduledResultWithDependencies(
      {
        schedule: {
          scheduleId: owner.scheduleId,
          ownerEmail: 'owner@example.com',
          dmSpaceName: owner.spaceName,
          workspacePrefix: owner.workspacePrefix,
        },
        scheduleName: 'Morning brief',
        startTime: Date.now(),
        sessionId: 'run-today',
        runtimeSessionId: 'rt',
        workspaceLockId: 'lock',
        fireIdentity: null,
        result: toInvokeResult({
          result: 'Your brief.',
          metadata: answered ? {} : { failed: true, error_class: 'Boom' },
        }),
        log: logger().log,
        chatSession,
      } as never,
      {
        ...scheduledDeliveryDependencies,
        sendPreparedChatMessage: (async (...args: unknown[]) => {
          seen.sentTo.push(args[4]);
          if (postsTo instanceof Error) throw postsTo;
          return postsTo;
        }) as never,
        enqueueScheduledChatDelivery: (async (...args: unknown[]) => {
          seen.queued.push(args[4]);
        }) as never,
        recordRun: (async () => {}) as never,
        failureStreak: (async () => null) as never,
        recordThreadSession: (async (
          _client: unknown,
          input: Record<string, unknown>,
        ) => {
          seen.mapped.push(input);
          return true;
        }) as never,
        titleScheduledSession: async (threadName) => {
          seen.titled.push(threadName);
          return titles;
        },
        keepScheduleChatSession: async (_schedule, session) => {
          seen.kept.push(session);
        },
      },
    );
    return seen;
  }

  const session = { threadName: THREAD, title: 'Morning brief' };

  test('the first run opens, titles and keeps a session', async () => {
    const seen = await deliver(null, THREAD);
    expect(seen.sentTo).toEqual([undefined]);
    expect(seen.titled).toEqual([THREAD]);
    expect(seen.kept).toEqual([session]);
  });

  test('the next run posts there and replies reach the newest run', async () => {
    const seen = await deliver(session, THREAD);
    expect(seen.sentTo).toEqual([THREAD]);
    expect(seen.titled).toEqual([]);
    expect(seen.mapped).toMatchObject([
      { threadName: THREAD, conversationSessionId: 'run-today' },
    ]);
  });

  test('a renamed schedule renames its session', async () => {
    const seen = await deliver({ ...session, title: 'Old name' }, THREAD);
    expect(seen.titled).toEqual([THREAD]);
  });

  test('a title Chat refused is tried again by the next run', async () => {
    const seen = await deliver(null, THREAD, { titles: false });
    expect(seen.kept).toEqual([{ threadName: THREAD, title: '' }]);
  });

  test('a queued failure message is mapped to the run that failed', async () => {
    const seen = await deliver(session, new Error('Chat unavailable'), {
      answered: false,
    });
    expect(seen.mapped).toMatchObject([
      { threadName: THREAD, conversationSessionId: 'run-today' },
    ]);
  });

  test('Chat is asked to open a new thread if the session is gone', () => {
    expect(
      scheduledChatCreateRequest(owner.spaceName, { text: 'x' }, 'id', THREAD),
    ).toEqual({
      parent: owner.spaceName,
      requestId: 'id',
      messageReplyOption: 'REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD',
      requestBody: { text: 'x', thread: { name: THREAD } },
    });
    expect(
      scheduledChatCreateRequest(owner.spaceName, { text: 'x' }),
    ).toEqual({ parent: owner.spaceName, requestBody: { text: 'x' } });
  });

  test('a deleted session is replaced by the one Chat opened', async () => {
    const opened = 'spaces/owner-dm/threads/new';
    const seen = await deliver(session, opened);
    expect(seen.titled).toEqual([opened]);
    expect(seen.kept).toEqual([{ ...session, threadName: opened }]);
  });

  test('a queued retry goes to the same session', async () => {
    const seen = await deliver(session, new Error('Chat unavailable'));
    expect(seen.queued).toEqual([{ fireKey: undefined, threadName: THREAD }]);
    expect(seen.mapped).toMatchObject([{ threadName: THREAD }]);
    expect(
      JSON.parse(
        buildScheduledChatDeliveryEnvelope(
          owner.spaceName, 'text', 'request', undefined, THREAD,
        ),
      ),
    ).toMatchObject({ threadName: THREAD });
  });
});
