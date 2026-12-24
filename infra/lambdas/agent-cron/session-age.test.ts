import { describe, expect, test } from 'bun:test';
import {
  REPLACE_SESSION_AFTER_S,
  SESSION_STOP_SETTLE_MS,
  replaceAgedSession,
} from './session-age';

function setup(stopSession: () => Promise<number> = async () => 200) {
  const calls: string[] = [];
  return {
    calls,
    dependencies: {
      stopSession: () => {
        calls.push('stop');
        return stopSession();
      },
      wait: async (ms: number) => {
        calls.push(`wait ${ms}`);
      },
      log: { info: () => {}, warn: () => {} },
    },
  };
}

const old = {
  containerAgeSeconds: REPLACE_SESSION_AFTER_S,
  workspaceSaved: true,
  remainingMs: () => 600_000,
};

describe('replaceAgedSession', () => {
  test('leaves room for an idle hour and a full turn before 8 hours', () => {
    expect(REPLACE_SESSION_AFTER_S).toBe(6.75 * 60 * 60);
  });

  test('stops an old session, then waits until its container is gone', async () => {
    const { calls, dependencies } = setup();
    expect(await replaceAgedSession(old, dependencies)).toBe(true);
    expect(calls).toEqual(['stop', `wait ${SESSION_STOP_SETTLE_MS}`]);
  });

  test.each([
    ['younger', { containerAgeSeconds: REPLACE_SESSION_AFTER_S - 1 }],
    ['of unknown age', { containerAgeSeconds: undefined }],
    ['with an unsaved workspace', { workspaceSaved: false }],
    ['with no time left', { remainingMs: () => 40_000 }],
  ])('leaves a session alone when it is %s', async (_name, change) => {
    const { calls, dependencies } = setup();
    expect(await replaceAgedSession({ ...old, ...change }, dependencies)).toBe(false);
    expect(calls).toEqual([]);
  });

  test('a refused stop does not wait', async () => {
    const { calls, dependencies } = setup(async () => 403);
    expect(await replaceAgedSession(old, dependencies)).toBe(false);
    expect(calls).toEqual(['stop']);
  });

  test('a stop with no answer may have worked, so it waits', async () => {
    const { calls, dependencies } = setup(async () => {
      throw new Error('timed out');
    });
    expect(await replaceAgedSession(old, dependencies)).toBe(false);
    expect(calls).toEqual(['stop', `wait ${SESSION_STOP_SETTLE_MS}`]);
  });
});
