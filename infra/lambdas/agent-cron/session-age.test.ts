import { describe, expect, test } from 'bun:test';
import {
  MIN_RETRY_MS,
  REPLACE_SESSION_AFTER_S,
  SESSION_STOP_SETTLE_MS,
  replaceSessionIfNeeded,
  runWithStartRetry,
  type SessionTurn,
} from './session-age';

function setup(
  stopSession: () => Promise<number> = async () => 200,
  overrides: { remainingMs?: () => number; mayStop?: () => Promise<boolean> } = {},
) {
  const calls: string[] = [];
  return {
    calls,
    dependencies: {
      stopSession: () => {
        calls.push('stop');
        return stopSession();
      },
      remainingMs: () => MIN_RETRY_MS,
      wait: async (ms: number) => {
        calls.push(`wait ${ms}`);
      },
      log: { info: () => {}, warn: () => {} },
      ...overrides,
    },
  };
}

const replaced = ['stop', `wait ${SESSION_STOP_SETTLE_MS}`];
const old: SessionTurn = {
  containerAgeSeconds: REPLACE_SESSION_AFTER_S,
  workspaceFinalizationConfirmed: true,
};
const broken: SessionTurn = {
  containerAgeSeconds: 60,
  workspaceFinalizationConfirmed: true,
  errorClass: 'OpenClawStartupFailed',
};

describe('replaceSessionIfNeeded', () => {
  test('leaves room for an idle hour and a full turn before 4 hours', () => {
    expect(REPLACE_SESSION_AFTER_S).toBe(2.75 * 60 * 60);
  });

  test.each([['old', old], ['broken', broken]])(
    'stops a session that is %s, then waits until its container is gone',
    async (_name, turn) => {
      const { calls, dependencies } = setup();
      expect(await replaceSessionIfNeeded(turn, dependencies)).toBe(true);
      expect(calls).toEqual(replaced);
    },
  );

  test.each([
    ['younger', { containerAgeSeconds: REPLACE_SESSION_AFTER_S - 1 }],
    ['of unknown age', { containerAgeSeconds: undefined }],
    ['with an unsaved workspace', { workspaceFinalizationConfirmed: false }],
  ])('leaves a session alone when it is %s', async (_name, change) => {
    const { calls, dependencies } = setup();
    expect(await replaceSessionIfNeeded({ ...old, ...change }, dependencies)).toBe(false);
    expect(calls).toEqual([]);
  });

  test.each([
    ['there is no time left', { remainingMs: () => 40_000 }],
    ['another turn may be in it', { mayStop: async () => false }],
  ])('leaves a session alone when %s', async (_name, overrides) => {
    const { calls, dependencies } = setup(undefined, overrides);
    expect(await replaceSessionIfNeeded(old, dependencies)).toBe(false);
    expect(calls).toEqual([]);
  });

  test('a refused stop does not wait', async () => {
    const { calls, dependencies } = setup(async () => 403);
    expect(await replaceSessionIfNeeded(old, dependencies)).toBe(false);
    expect(calls).toEqual(['stop']);
  });

  test('a stop with no answer may have worked, so it waits', async () => {
    const { calls, dependencies } = setup(async () => {
      throw new Error('timed out');
    });
    expect(await replaceSessionIfNeeded(old, dependencies)).toBe(false);
    expect(calls).toEqual(replaced);
  });
});

describe('runWithStartRetry', () => {
  function runs(...turns: SessionTurn[]) {
    const seen: SessionTurn[] = [];
    return {
      seen,
      run: async () => {
        const turn = turns[seen.length];
        seen.push(turn);
        return turn;
      },
    };
  }
  const good: SessionTurn = { ...broken, errorClass: undefined };

  test('runs the turn again in a new container when the agent did not start', async () => {
    const { calls, dependencies } = setup();
    const { run, seen } = runs(broken, good);
    expect(await runWithStartRetry(run, dependencies)).toBe(good);
    expect(seen).toHaveLength(2);
    expect(calls).toEqual(replaced);
  });

  test('tries only twice', async () => {
    const { dependencies } = setup();
    const { run, seen } = runs(broken, broken);
    expect(await runWithStartRetry(run, dependencies)).toBe(broken);
    expect(seen).toHaveLength(2);
  });

  test('never repeats a turn that started, whatever its error', async () => {
    const { calls, dependencies } = setup();
    const failed = { ...broken, errorClass: 'OpenClawChatError' };
    const { run, seen } = runs(failed);
    expect(await runWithStartRetry(run, dependencies)).toBe(failed);
    expect(seen).toHaveLength(1);
    expect(calls).toEqual([]);
  });

  test.each([
    ['the container could not be stopped', async () => 403, {}],
    ['a full turn no longer fits', undefined, { remainingMs: () => MIN_RETRY_MS - 1 }],
  ])('does not retry when %s', async (_name, stop, overrides) => {
    const { dependencies } = setup(stop, overrides);
    const { run, seen } = runs(broken);
    expect(await runWithStartRetry(run, dependencies)).toBe(broken);
    expect(seen).toHaveLength(1);
  });
});
