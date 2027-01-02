/**
 * Replaces an agent's container when it breaks, and before it gets old.
 *
 * AgentCore ends every session's container 8 hours after it started, even in
 * the middle of a turn, and the turn it cuts off leaves the workspace lock held
 * for 30 minutes (prod, 2026-12-24). Long before that, the container can lose
 * the ability to read its own program files: of about 30 that lasted 4 hours,
 * 9 then failed every turn with `EIO: i/o error, read`, and only a new container
 * helped (prod, 2026-12-25 to 2026-12-31).
 *
 * So a turn that leaves an old container behind stops its session, while it
 * still holds the lock and after the workspace is saved. The next turn uses the
 * same session id and gets a new container.
 *
 * agent-router has a copy, because the two Lambdas are bundled separately.
 */

/** AWS allows 8 hours. Disk reads have failed from 4 hours on. */
const SAFE_SESSION_AGE_S = 4 * 60 * 60;
/** Prod's `microVmIdleTimeoutMinutes`: the next turn can start this much later. */
const LONGEST_IDLE_S = 60 * 60;
/** One Lambda's worth of turn after that. */
const LONGEST_TURN_S = 15 * 60;

export const REPLACE_SESSION_AFTER_S =
  SAFE_SESSION_AGE_S - LONGEST_IDLE_S - LONGEST_TURN_S;

/** The wrapper's error class when OpenClaw did not start, so no turn ran. */
const START_FAILED = 'OpenClawStartupFailed';

/**
 * AWS says an ending container takes up to 15 seconds, and a call to the same
 * session meanwhile gets a 409. The caller keeps the lock for this long.
 */
export const SESSION_STOP_SETTLE_MS = 20_000;
const STOP_REQUEST_TIMEOUT_MS = 10_000;
/** Below this, leave the session alone rather than lose the lock release. */
const MIN_REMAINING_MS = SESSION_STOP_SETTLE_MS + STOP_REQUEST_TIMEOUT_MS + 15_000;
/** Room for the stop, a slow start and a full 550-second turn. */
export const MIN_RETRY_MS = 12 * 60 * 1000;

export function readContainerAge(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

export interface SessionTurn {
  /**
   * Reported by the container, and only when no other turn was using it.
   * Undefined from an image that does not send it.
   */
  containerAgeSeconds?: number;
  workspaceFinalizationConfirmed: boolean;
  errorClass?: string;
}

interface SessionReplacementDependencies {
  /** Sends StopRuntimeSession and returns its HTTP status. */
  stopSession(signal: AbortSignal): Promise<number>;
  remainingMs(): number;
  /** False when another turn may have entered the container since. */
  mayStop?(): Promise<boolean>;
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
  wait?: (ms: number) => Promise<unknown>;
}

/** True when the container is gone. Never throws: the turn has its answer. */
export async function replaceSessionIfNeeded(
  turn: SessionTurn,
  {
    stopSession,
    remainingMs,
    mayStop = async () => true,
    log,
    wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  }: SessionReplacementDependencies,
): Promise<boolean> {
  const { containerAgeSeconds, errorClass } = turn;
  const startFailed = errorClass === START_FAILED;
  if (
    !turn.workspaceFinalizationConfirmed
    || containerAgeSeconds === undefined
    || (!startFailed && containerAgeSeconds < REPLACE_SESSION_AFTER_S)
  ) return false;
  const about = { containerAgeSeconds, startFailed };
  if (remainingMs() < MIN_REMAINING_MS) {
    log.info('No time left to replace the agent session', about);
    return false;
  }
  try {
    if (!(await mayStop())) return false;
    const status = await stopSession(AbortSignal.timeout(STOP_REQUEST_TIMEOUT_MS));
    if (status < 200 || status >= 300) {
      log.warn('Could not stop the agent session', { ...about, status });
      return false;
    }
  } catch (error) {
    // The stop may have arrived all the same, so wait below as if it had.
    log.warn('Stopping the agent session did not finish', {
      ...about,
      error: error instanceof Error ? error.message : String(error),
    });
    await wait(SESSION_STOP_SETTLE_MS);
    return false;
  }
  await wait(SESSION_STOP_SETTLE_MS);
  log.info('Stopped the agent session; the next turn gets a new one', about);
  return true;
}

/**
 * Run a turn. If OpenClaw could not start, run it once more in a new container:
 * nothing of the turn had happened yet, so nothing can happen twice.
 */
export async function runWithStartRetry<T extends SessionTurn>(
  run: () => Promise<T>,
  dependencies: SessionReplacementDependencies,
): Promise<T> {
  const first = await run();
  if (
    first.errorClass !== START_FAILED
    || dependencies.remainingMs() < MIN_RETRY_MS
    || !(await replaceSessionIfNeeded(first, dependencies))
  ) return first;
  dependencies.log.info('Retrying the turn in a new agent session');
  return run();
}
