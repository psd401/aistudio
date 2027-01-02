import { describe, expect, mock, test } from 'bun:test';
import { agentCronTestHelpers } from './index';
import {
  GOAL_PAUSED_TEXT,
  buildGoalCheckPrompt,
  createGoalStore,
  decideGoalCheck,
  goalAllowsRun,
  type GoalStore,
  type StoredGoal,
} from './goal-check';
import { createScheduledInvocationContextToken } from './invocation-context';
import { loadAuthorizedSchedule } from './schedule-record';

const NOW = Date.parse('2027-01-04T17:00:00Z');
const GOAL_ID = '36bb0456-1c51-4fb8-97d1-4e87d02765ce';
const log = { info() {}, warn() {}, error() {}, debug() {} };
const KEY = { ownerEmail: 'owner@psd401.net', scheduleId: GOAL_ID };

const goal = (overrides: Partial<StoredGoal> = {}): StoredGoal => ({
  outcome: 'All five have replied',
  doneWhen: 'Five replies',
  status: 'active',
  endsAt: '2027-01-20T17:00:00Z',
  ...overrides,
});

describe('whether a fire starts a goal check', () => {
  const decide = (
    overrides: Partial<StoredGoal> = {},
    enabled = true,
    goalStopped?: unknown,
  ) => decideGoalCheck({ goal: goal(overrides), goalStopped }, enabled, NOW);

  test('only a goal that is due', () => {
    expect(decide()).toEqual({ action: 'check' });
    expect(decide({ nextCheckAt: '2027-01-04T17:00:00Z' })).toEqual({ action: 'check' });
    expect(decide({ nextCheckAt: '2027-01-04T18:00:00Z' })).toEqual({
      action: 'wait',
      reason: 'not-due',
    });
  });

  test('not when it is done, stopped, or goals are off', () => {
    expect(decide({ status: 'completed' })).toMatchObject({ reason: 'completed' });
    expect(decide({}, true, { reason: 'failing' })).toMatchObject({ reason: 'stopped' });
    expect(decide({}, false)).toMatchObject({ reason: 'off' });
  });

  test('a goal past its end date ends, whatever its next check was', () => {
    expect(
      decide({ endsAt: '2027-01-04T16:00:00Z', nextCheckAt: '2027-01-04T18:00:00Z' }),
    ).toEqual({ action: 'expire' });
  });

  test('an ordinary schedule never reads the switch', async () => {
    const enabled = mock(async () => false);
    const store = { enabled, stop: async () => {} };
    expect(
      await goalAllowsRun({ ...KEY, name: 'Brief' }, store, async () => {}, log, NOW),
    ).toEqual({ run: true });
    expect(enabled).not.toHaveBeenCalled();
  });
});

function store(records: unknown, failUpdate = false) {
  const updates: string[] = [];
  return {
    updates,
    goals: createGoalStore({
      database: {
        databaseResourceArn: 'arn:db',
        databaseSecretArn: 'arn:secret',
        databaseName: 'aistudio',
      },
      rds: {
        execute: async () => {
          if (records instanceof Error) throw records;
          return { records };
        },
      },
      dynamo: {
        update: async (input) => {
          if (failUpdate) throw new Error('denied');
          updates.push(String(input.UpdateExpression));
        },
      },
      schedulesTable: 'schedules',
    }),
  };
}

describe('the admin switch', () => {
  test('is on only for exactly "true", and off when it cannot be read', async () => {
    expect(await store([[{ stringValue: 'true' }]]).goals.enabled(log)).toBe(true);
    for (const value of [[], [[{ stringValue: 'false' }]], [[{ isNull: true }]], new Error('x')]) {
      expect(await store(value).goals.enabled(log)).toBe(false);
    }
  });
});

describe('a goal that reaches its end date', () => {
  const schedule = {
    ...KEY,
    name: 'Budget replies',
    goal: goal({ endsAt: '2027-01-04T16:00:00Z', progress: '3 of 5 have replied' }),
  };
  const on = [[{ stringValue: 'true' }]];

  test('stops and tells its owner where it stands', async () => {
    const { goals, updates } = store(on);
    const texts: string[] = [];
    const result = await goalAllowsRun(
      schedule, goals, async (text) => texts.push(text), log, NOW,
    );
    expect(result).toEqual({ run: false, off: false });
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain('3 of 5 have replied');
    expect(updates).toEqual(['SET goalStopped = :stopped']);
  });

  test('is not left stopped when the message does not go out', async () => {
    const { goals, updates } = store(on);
    await expect(
      goalAllowsRun(
        schedule, goals, async () => { throw new Error('Chat is down'); }, log, NOW,
      ),
    ).rejects.toThrow('Chat is down');
    expect(updates).toEqual(['SET goalStopped = :stopped', 'REMOVE goalStopped']);
  });

  test('sends nothing when it cannot be saved as stopped', async () => {
    const tell = mock(async () => {});
    await expect(
      goalAllowsRun(schedule, store(on, true).goals, tell, log, NOW),
    ).rejects.toThrow('denied');
    expect(tell).not.toHaveBeenCalled();
  });
});

describe('three failed checks in a row', () => {
  async function fail(options: {
    isGoal: boolean;
    consecutiveFailures: number;
    alreadyNotified?: boolean;
  }) {
    const sent: string[] = [];
    const stopped: string[] = [];
    const goals: GoalStore = {
      enabled: async () => true,
      stop: async (_key, reason, tell) => {
        stopped.push(reason);
        await tell();
      },
    };
    await agentCronTestHelpers.notifyOwnerIfScheduleFailing(
      {
        ...KEY,
        scheduleName: 'Budget replies',
        dmSpaceName: 'spaces/owner-dm',
        workspacePrefix: 'owner',
        sessionId: 'session-1',
        isGoal: options.isGoal,
      },
      { errorMessage: 'It broke', fullErrorMessage: 'It broke' },
      log as never,
      {
        ...agentCronTestHelpers.scheduledDeliveryDependencies,
        failureStreak: async () => ({
          consecutiveFailures: options.consecutiveFailures,
          alreadyNotified: options.alreadyNotified ?? false,
          newestErrorMessage: 'It broke',
        }),
        findScheduleChatSession: async () => null,
        sendChatMessage: async (_space: string, text: string) => {
          sent.push(text);
          return null;
        },
        markOwnerNotified: async () => {},
        goals,
      } as never,
    );
    return { sent, stopped };
  }

  test('pause the goal and say so', async () => {
    const { sent, stopped } = await fail({ isGoal: true, consecutiveFailures: 3 });
    expect(stopped).toEqual(['failing']);
    expect(sent[0]).toContain(GOAL_PAUSED_TEXT);
  });

  test('pause it again, and say so again, if it fails after being resumed', async () => {
    const { sent, stopped } = await fail({
      isGoal: true,
      consecutiveFailures: 4,
      alreadyNotified: true,
    });
    expect(stopped).toEqual(['failing']);
    expect(sent).toHaveLength(1);
  });

  test('two failures pause nothing, and an ordinary schedule is never paused', async () => {
    expect(await fail({ isGoal: true, consecutiveFailures: 2 })).toEqual({
      sent: [],
      stopped: [],
    });
    const ordinary = await fail({ isGoal: false, consecutiveFailures: 3 });
    expect(ordinary.stopped).toEqual([]);
    expect(ordinary.sent[0]).not.toContain(GOAL_PAUSED_TEXT);
  });
});

describe('what a check is allowed and asked to do', () => {
  test('its token is a goal token for that goal; a schedule\'s is not', () => {
    const claims = (goalId?: string) =>
      JSON.parse(
        Buffer.from(
          createScheduledInvocationContextToken('s'.repeat(32), {
            ownerEmail: KEY.ownerEmail,
            sessionId: 'session-1',
            workspacePrefix: 'owner',
            goalId,
          }).split('.')[1],
          'base64url',
        ).toString('utf8'),
      );
    expect(claims(GOAL_ID)).toMatchObject({ mode: 'goal', goalId: GOAL_ID });
    expect(claims().mode).toBe('scheduled');
    expect(claims()).not.toHaveProperty('goalId');
  });

  test('a check that ran out of time is not handed to the job runner', async () => {
    const lines: string[] = [];
    const spy = { ...log, error: (line: string) => lines.push(line), warn: (line: string) => lines.push(line) };
    const promote = (isGoal: boolean) =>
      agentCronTestHelpers.tryPromoteScheduledResult(
        {
          schedule: { ...KEY, ...(isGoal ? { goal: goal() } : {}) },
          scheduleName: 'Budget replies',
          result: { errorClass: 'ChatDeadlineExpired' },
          log: spy,
        } as never,
        'lock',
      );
    expect(await promote(true)).toBe(false);
    // An ordinary schedule gets past the guard, to the missing runtime id.
    expect(lines).toEqual([]);
    await promote(false);
    expect(lines.length).toBeGreaterThan(0);
  });

  test('a goal that cannot be read never runs as an ordinary schedule', async () => {
    const load = (stored: unknown) =>
      loadAuthorizedSchedule(
        { ...KEY, version: 1 },
        {
          get: async () => ({
            Item: {
              ...KEY,
              userId: KEY.ownerEmail,
              version: 1,
              name: 'Budget replies',
              prompt: 'Goal',
              enabled: true,
              dmSpaceName: 'spaces/owner-dm',
              workspacePrefix: 'owner',
              goal: stored,
            },
          }),
        },
        'schedules',
      );
    expect((await load(goal())).authorized).toBe(true);
    expect(await load({ outcome: 'x' })).toEqual({
      authorized: false,
      reason: 'invalid-record',
    });
    expect((await load(null)).authorized).toBe(false);
  });

  test('the prompt carries the goal and the last note as data', () => {
    const prompt = buildGoalCheckPrompt(
      'Budget replies',
      goal({ progress: '3 of 5 "so far"', nextStep: 'Look again' }),
    );
    expect(prompt).toContain('All five have replied');
    expect(prompt).toContain('3 of 5 \\"so far\\"');
    expect(prompt).toContain('psd-goals/goals.js check');
    expect(prompt).toContain('NO_REPLY');
  });
});
