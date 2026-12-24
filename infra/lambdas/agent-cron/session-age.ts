/**
 * Replaces an agent's container before AgentCore ends it at a random moment.
 *
 * AgentCore ends every session's container 8 hours after it started, even in
 * the middle of a turn. An owner with a job every 15 minutes never leaves the
 * container idle, so it always reaches that age, and the turn it cuts off also
 * leaves the workspace lock held for 30 minutes (prod, 2026-12-24).
 *
 * So the last scheduled turn before that point stops the session itself, while
 * it still holds the lock and after the workspace is saved. The next turn uses
 * the same session id and gets a new container.
 */

/** AgentCore's maximum, and what a runtime without `maxLifetime` gets. */
const MAX_SESSION_AGE_S = 8 * 60 * 60;
/** Prod's `microVmIdleTimeoutMinutes`: the next turn can start this much later. */
const LONGEST_IDLE_S = 60 * 60;
/** One Lambda's worth of turn after that. */
const LONGEST_TURN_S = 15 * 60;

export const REPLACE_SESSION_AFTER_S =
  MAX_SESSION_AGE_S - LONGEST_IDLE_S - LONGEST_TURN_S;

/**
 * AWS says an ending container takes up to 15 seconds, and a call to the same
 * session meanwhile gets a 409. The caller keeps the lock for this long.
 */
export const SESSION_STOP_SETTLE_MS = 20_000;
const STOP_REQUEST_TIMEOUT_MS = 10_000;
/** Below this, leave the session alone rather than lose the lock release. */
const MIN_REMAINING_MS = SESSION_STOP_SETTLE_MS + STOP_REQUEST_TIMEOUT_MS + 15_000;

export function readContainerAge(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

export interface AgedSession {
  /** Reported by the container. Undefined from an image that does not send it. */
  containerAgeSeconds: number | undefined;
  workspaceSaved: boolean;
  remainingMs: () => number;
}

interface SessionAgeDependencies {
  /** Sends StopRuntimeSession and returns its HTTP status. */
  stopSession(signal: AbortSignal): Promise<number>;
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
  wait?: (ms: number) => Promise<unknown>;
}

/** Never throws: the turn it follows has already been delivered. */
export async function replaceAgedSession(
  { containerAgeSeconds, workspaceSaved, remainingMs }: AgedSession,
  {
    stopSession,
    log,
    wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  }: SessionAgeDependencies,
): Promise<boolean> {
  if (
    !workspaceSaved
    || containerAgeSeconds === undefined
    || containerAgeSeconds < REPLACE_SESSION_AFTER_S
  ) return false;
  if (remainingMs() < MIN_REMAINING_MS) {
    log.info('Agent session is old, but there is no time left to replace it', {
      containerAgeSeconds,
    });
    return false;
  }
  try {
    const status = await stopSession(AbortSignal.timeout(STOP_REQUEST_TIMEOUT_MS));
    if (status < 200 || status >= 300) {
      log.warn('Could not stop the old agent session', {
        containerAgeSeconds,
        status,
      });
      return false;
    }
  } catch (error) {
    // The stop may have arrived all the same, so wait below as if it had.
    log.warn('Stopping the old agent session did not finish', {
      containerAgeSeconds,
      error: error instanceof Error ? error.message : String(error),
    });
    await wait(SESSION_STOP_SETTLE_MS);
    return false;
  }
  await wait(SESSION_STOP_SETTLE_MS);
  log.info('Stopped the old agent session; the next turn gets a new one', {
    containerAgeSeconds,
  });
  return true;
}
