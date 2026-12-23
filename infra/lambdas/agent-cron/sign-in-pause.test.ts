import { describe, expect, test } from 'bun:test';
import { agentCronTestHelpers } from './index';
import {
  PAUSED_RETRY_MS,
  SIGN_IN_KINDS,
  TOLD_AGAIN_MS,
  buildSignInNoticeText,
  createScheduleSignIns,
  decideSignIn,
  parseSignInState,
  pausesSchedule,
  signInAllowsRun,
  signInServiceLabel,
  type ScheduleSignInState,
  type SignInNeed,
} from './sign-in-pause';

const { deliverScheduledResultWithDependencies, toInvokeResult } =
  agentCronTestHelpers;

const NOW = Date.parse('2026-12-23T14:00:00Z');
const PLAUD: SignInNeed = { kind: 'plaud' };
const GOOGLE: SignInNeed = { kind: 'user_account' };
const UPGRADE: SignInNeed = { kind: 'user_account', detail: 'scope-upgrade' };
const FRESHSERVICE: SignInNeed = {
  kind: 'credential_entry',
  detail: 'freshservice_api_key',
};
const DIGEST = { name: 'Recordings', prompt: 'Summarize my new recordings.' };
const BRIEF = { name: 'Morning brief', prompt: 'Run my brief.' };
const log = { info: () => {}, warn: () => {}, error: () => {} };

const stored = (
  need: SignInNeed,
  ageMs: number,
  paused = true,
): ScheduleSignInState => ({
  ...need,
  since: new Date(NOW - ageMs).toISOString(),
  paused,
});

describe('which missing sign-ins stop a job', () => {
  test('every service stops an ordinary job', () => {
    for (const kind of SIGN_IN_KINDS) {
      expect(pausesSchedule({ kind }, DIGEST)).toBe(true);
    }
  });

  test('a brief keeps running without one source, but not without Google', () => {
    expect(pausesSchedule(FRESHSERVICE, BRIEF)).toBe(false);
    expect(pausesSchedule(PLAUD, BRIEF)).toBe(false);
    expect(pausesSchedule(GOOGLE, BRIEF)).toBe(true);
  });

  test('one more Google permission is not lost access', () => {
    expect(pausesSchedule(UPGRADE, DIGEST)).toBe(false);
  });
});

describe('decideSignIn', () => {
  const decide = (
    needs: SignInNeed[],
    existing: ScheduleSignInState | null = null,
    schedule = DIGEST,
  ) => decideSignIn({ needs, existing, schedule, nowMs: NOW });

  test('speaks the first time and then stays quiet', () => {
    expect(decide([PLAUD])).toEqual({ action: 'tell', need: PLAUD, paused: true });
    expect(decide([PLAUD], stored(PLAUD, 1000))).toEqual({ action: 'none' });
    expect(decide([])).toEqual({ action: 'none' });
  });

  test('reports the service that stops the job before one that does not', () => {
    expect(decide([FRESHSERVICE, GOOGLE], null, BRIEF)).toEqual({
      action: 'tell',
      need: GOOGLE,
      paused: true,
    });
  });

  test('an earlier notice about a side source does not hide lost Google access', () => {
    expect(
      decide([FRESHSERVICE, GOOGLE], stored(FRESHSERVICE, 1000, false), BRIEF),
    ).toEqual({ action: 'tell', need: GOOGLE, paused: true });
  });

  test('speaks again after the weekly try, or after a month of running without', () => {
    expect(decide([PLAUD], stored(PLAUD, PAUSED_RETRY_MS)).action).toBe('tell');
    expect(decide([PLAUD], stored(PLAUD, PAUSED_RETRY_MS, false)).action).toBe('none');
    expect(decide([PLAUD], stored(PLAUD, TOLD_AGAIN_MS, false)).action).toBe('tell');
  });

  test('two saved keys are two different sign-ins', () => {
    const prr: SignInNeed = { kind: 'credential_entry', detail: 'prr_pat' };
    expect(decide([prr], stored(FRESHSERVICE, 1000)).action).toBe('tell');
  });
});

describe('the stored state', () => {
  test('a malformed one is ignored, so it can never stop a job', () => {
    for (const value of [
      undefined,
      null,
      'plaud',
      { kind: 'plaud' },
      { kind: 'other', since: '2026-12-23T00:00:00Z', paused: true },
      { kind: 'plaud', since: 'yesterday', paused: true },
    ]) {
      expect(parseSignInState(value)).toBeNull();
    }
  });
});

function fakeSignIns(options: {
  needs?: SignInNeed[];
  completed?: boolean | null;
  existing?: ScheduleSignInState | null;
  schedule?: { name: string; prompt: string };
  oneTime?: boolean;
  saves?: boolean;
} = {}) {
  const calls: { saved: ScheduleSignInState[]; cleared: number; since: number[] } = {
    saved: [],
    cleared: 0,
    since: [],
  };
  return {
    calls,
    signIns: {
      needsSince: async (_owner: string, since: number) => {
        calls.since.push(since);
        return options.needs ?? [];
      },
      completedSince: async () =>
        options.completed === undefined ? false : options.completed,
      read: async () => ({
        ...(options.schedule ?? DIGEST),
        oneTime: options.oneTime ?? false,
        existing: options.existing ?? null,
      }),
      save: async (_key: unknown, state: ScheduleSignInState) => {
        calls.saved.push(state);
        return options.saves ?? true;
      },
      markTried: async () => {},
      clear: async () => {
        calls.cleared += 1;
      },
    },
  };
}

describe('a fire of a schedule that waits for a sign-in', () => {
  const key = { ownerEmail: 'owner@psd401.net', scheduleId: 's1' };
  const allows = async (
    state: unknown,
    options: Parameters<typeof fakeSignIns>[0] = {},
  ) => {
    const { signIns, calls } = fakeSignIns(options);
    const result = await signInAllowsRun(key, state, signIns, log, NOW);
    return { run: result.run, cleared: calls.cleared };
  };

  test('does not run until the owner signs in, then clears itself', async () => {
    const state = stored(PLAUD, 1000);
    expect(await allows(state)).toEqual({ run: false, cleared: 0 });
    expect(await allows(state, { completed: true })).toEqual({ run: true, cleared: 1 });
  });

  test('runs when nothing is stored, when only told, and once a week', async () => {
    expect((await allows(undefined)).run).toBe(true);
    expect((await allows(stored(PLAUD, 1000, false))).run).toBe(true);
    expect((await allows(stored(PLAUD, PAUSED_RETRY_MS))).run).toBe(true);
  });

  test('a weekly try that failed for any reason waits another week', async () => {
    const tried = (agoMs: number) => ({
      ...stored(PLAUD, 3 * PAUSED_RETRY_MS),
      triedAt: new Date(NOW - agoMs).toISOString(),
    });
    expect((await allows(tried(1000))).run).toBe(false);
    expect((await allows(tried(PAUSED_RETRY_MS))).run).toBe(true);
    // Its owner is still told again when the try does meet the missing sign-in.
    expect(
      decideSignIn({ needs: [PLAUD], existing: tried(1000), schedule: DIGEST, nowMs: NOW }).action,
    ).toBe('tell');
  });

  test('marks only the weekly try, not an ordinary or resumed run', async () => {
    const weeklyTry = async (state: unknown, completed: boolean | null = false) => {
      const result = await signInAllowsRun(
        key, state, fakeSignIns({ completed }).signIns, log, NOW,
      );
      return result.run && result.weeklyTry !== undefined;
    };
    expect(await weeklyTry(stored(PLAUD, PAUSED_RETRY_MS))).toBe(true);
    expect(await weeklyTry(stored(PLAUD, PAUSED_RETRY_MS), true)).toBe(false);
    expect(await weeklyTry(stored(PLAUD, PAUSED_RETRY_MS, false))).toBe(false);
    expect(await weeklyTry(undefined)).toBe(false);
  });

  test('runs when the sign-in cannot be checked', async () => {
    expect(await allows(stored(PLAUD, 1000), { completed: null })).toEqual({
      run: true,
      cleared: 0,
    });
  });
});

describe('after a scheduled turn', () => {
  const turnStartedAt = Date.now() - 60_000;

  async function deliver(
    options: Parameters<typeof fakeSignIns>[0] & {
      ok?: boolean;
      response?: string;
      state?: ScheduleSignInState;
      chatFails?: boolean;
    } = {},
  ) {
    const { signIns, calls } = fakeSignIns(options);
    const dms: string[] = [];
    const links: unknown[] = [];
    let streakReads = 0;
    await deliverScheduledResultWithDependencies(
      {
        schedule: {
          scheduleId: 's1',
          ownerEmail: 'owner@psd401.net',
          dmSpaceName: 'spaces/dm',
          workspacePrefix: 'owner',
          signInNeeded: options.state,
        },
        scheduleName: 'Recordings',
        startTime: turnStartedAt - 30_000,
        turnStartedAt,
        sessionId: 'session',
        fireIdentity: null,
        result: toInvokeResult({
          result: options.response ?? 'I need you to sign in.',
          metadata: options.ok === false ? { failed: true } : {},
        }),
        log,
      } as never,
      {
        sendPreparedChatMessage: async () => 'spaces/dm/threads/t',
        recordThreadSession: async () => true,
        titleScheduledSession: async () => true,
        findScheduleChatSession: async () => null,
        keepScheduleChatSession: async () => {},
        enqueueScheduledChatDelivery: async () => {},
        recordRun: async () => {},
        failureStreak: async () => {
          streakReads += 1;
          return {
            consecutiveFailures: 3,
            alreadyNotified: false,
            newestErrorMessage: null,
          };
        },
        markOwnerNotified: async () => {},
        sendChatMessage: async (_space: string, text: string) => {
          if (options.chatFails) throw new Error('Chat unavailable');
          dms.push(text);
          return null;
        },
        mintOwnerConsentLink: async (...args: unknown[]) => {
          links.push(args[3]);
          return 'https://app.test/link';
        },
        signIns,
      } as never,
    );
    return { calls, dms, links, streakReads: () => streakReads };
  }

  test('a run that ended normally still pauses the job and tells the owner', async () => {
    const { calls, dms, links } = await deliver({ needs: [PLAUD] });
    expect(calls.since).toEqual([turnStartedAt]);
    expect(calls.saved).toEqual([
      { kind: 'plaud', since: new Date(turnStartedAt).toISOString(), paused: true },
    ]);
    expect(links).toEqual([{ kind: 'plaud' }]);
    expect(dms).toHaveLength(1);
    expect(dms[0]).toContain("I've paused *Recordings*");
    expect(dms[0]).toContain('<https://app.test/link|Sign in to Plaud>');
  });

  test('asks for the exact key that is missing', async () => {
    const { links } = await deliver({ needs: [FRESHSERVICE] });
    expect(links).toEqual([
      { kind: 'credential_entry', name: 'freshservice_api_key' },
    ]);
  });

  test('a failed run names the sign-in in its error when no link was asked for', async () => {
    const { calls, streakReads } = await deliver({
      ok: false,
      response: 'Workspace authorization was revoked (invalid_grant)',
    });
    expect(calls.saved[0]).toMatchObject({ kind: 'user_account', paused: true });
    // One message, not two.
    expect(streakReads()).toBe(0);
  });

  test('a brief that fails for another reason still gets the general notice', async () => {
    const { dms, streakReads } = await deliver({
      ok: false,
      response: 'Agent temporarily unavailable',
      needs: [FRESHSERVICE],
      schedule: BRIEF,
      existing: { ...FRESHSERVICE, since: new Date().toISOString(), paused: false },
    });
    expect(streakReads()).toBe(1);
    expect(dms).toHaveLength(1);
    expect(dms[0]).toContain('has not reached you for 3 runs');
  });

  test('does not stop a job when the owner could not be told', async () => {
    const { calls } = await deliver({ needs: [PLAUD], chatFails: true });
    expect(calls.cleared).toBe(1);
  });

  test('says nothing when the pause could not be saved', async () => {
    const { dms } = await deliver({ needs: [PLAUD], saves: false });
    expect(dms).toEqual([]);
  });

  test('a one-time job is not called paused', async () => {
    const { calls, dms } = await deliver({ needs: [PLAUD], oneTime: true });
    expect(calls.saved[0]?.paused).toBe(false);
    expect(dms[0]).toContain('one-time job');
    expect(dms[0]).not.toContain('paused');
  });

  test('a weekly try that worked ends the pause', async () => {
    const state = { ...PLAUD, since: new Date(0).toISOString(), paused: true };
    expect((await deliver({ state })).calls.cleared).toBe(1);
    expect((await deliver({})).calls.cleared).toBe(0);
  });
});

describe('the notice', () => {
  const text = (overrides: Partial<Parameters<typeof buildSignInNoticeText>[0]> = {}) =>
    buildSignInNoticeText({
      scheduleName: 'Recordings',
      need: PLAUD,
      paused: true,
      oneTime: false,
      url: 'https://app.test/link',
      ...overrides,
    });

  test('names every service in plain words', () => {
    expect(SIGN_IN_KINDS.map((kind) => signInServiceLabel({ kind, detail: 'prr_pat' })))
      .toEqual(['Google', 'PSD Data', 'Plaud', 'Canva', 'AI Studio', 'PSD Public Records']);
  });

  test('says how it resumes, and how to run it anyway', () => {
    expect(text()).toContain('starts again by itself at its next scheduled time');
    expect(text()).toContain('resume it anyway');
    expect(text({ paused: false })).toContain('keep running on schedule');
  });

  test('keeps a key out of chat and still helps without a link', () => {
    expect(text({ need: FRESHSERVICE })).toContain('not in this chat');
    expect(text({ url: null })).toContain('ask me for a link to sign in to Plaud');
    expect(text({ need: UPGRADE, paused: false })).toContain('one more Google permission');
    expect(text()).not.toContain('**');
  });
});

describe('storage', () => {
  function store(rows: unknown[] = []) {
    const updates: Array<Record<string, unknown>> = [];
    const queries: Array<Record<string, unknown>> = [];
    return {
      updates,
      queries,
      signIns: createScheduleSignIns({
        database: {
          databaseResourceArn: 'arn:db',
          databaseSecretArn: 'arn:secret',
          databaseName: 'aistudio',
        },
        rds: {
          execute: async (input) => {
            queries.push(input as unknown as Record<string, unknown>);
            return { records: rows };
          },
        },
        dynamo: {
          get: async () => ({
            Item: {
              name: 'Once',
              prompt: 'p',
              enabled: true,
              schedulerExpression: 'at(2026-12-24T08:00:00)',
            },
          }),
          update: async (input) => {
            updates.push(input as unknown as Record<string, unknown>);
          },
        },
        schedulesTable: 'schedules',
      }),
    };
  }
  const key = { ownerEmail: 'owner@psd401.net', scheduleId: 's1' };

  test('reads the services, and skips a key request that names no key', async () => {
    const { signIns } = store([
      [{ stringValue: 'plaud' }, { isNull: true }],
      [{ stringValue: 'credential_entry' }, { stringValue: 'prr_pat' }],
      [{ stringValue: 'credential_entry' }, { isNull: true }],
      [{ stringValue: 'chat_cleanup' }, { isNull: true }],
    ]);
    expect(await signIns.needsSince('owner@psd401.net', NOW, log)).toEqual([
      { kind: 'plaud' },
      { kind: 'credential_entry', detail: 'prr_pat' },
    ]);
  });

  test('names only its own attribute and the key', async () => {
    const { signIns, updates } = store();
    expect((await signIns.read(key, log))?.oneTime).toBe(true);
    await signIns.save(key, stored(PLAUD, 0), log);
    await signIns.markTried(key, stored(PLAUD, 0), NOW, log);
    await signIns.clear(key, stored(PLAUD, 0), log);
    expect(updates.map(({ UpdateExpression }) => UpdateExpression)).toEqual([
      'SET signInNeeded = :state',
      'SET signInNeeded.triedAt = :triedAt',
      'REMOVE signInNeeded',
    ]);
    // The role's policy refuses a request that names any other attribute.
    expect(updates.map(({ ConditionExpression }) => ConditionExpression)).toEqual([
      'attribute_exists(scheduleId)',
      'signInNeeded.since = :since',
      'signInNeeded.since = :since',
    ]);
  });
});
