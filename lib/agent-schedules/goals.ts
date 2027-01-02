/**
 * Goals: an outcome an owner hands over, which the agent checks on until it is
 * done.
 *
 * A goal is a schedule record with a `goal` on it. The schedule's cadence says
 * how often a check MAY run; agent-cron starts the agent only when the goal is
 * due. Checks run in the `goal` invocation mode, which can read and can reply
 * to the owner, and nothing else.
 *
 * Keep this file free of the AWS SDK, like `validation.ts`.
 */

import { AgentScheduleInputError } from "./validation";

/** The admin switch. Goals are off, and no check runs, unless it is `true`. */
export const AGENT_GOALS_SETTING = "AGENT_GOALS_ENABLED";
export const MAX_ACTIVE_GOALS_PER_OWNER = 5;
export const MAX_GOAL_DAYS = 30;
/** Every hour of the working day; the agent picks which hours it needs. */
export const DEFAULT_GOAL_CRON = "0 8-16 * * MON-FRI";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_OUTCOME_LENGTH = 500;
const MAX_NOTE_LENGTH = 1_000;
/** `Date.parse` checks the rest; on its own it would accept a local time. */
const ISO_WITH_ZONE_RE =
  /^\d{4}-\d{2}-\d{2}T[\d.:]{5,12}(?:Z|[+-]\d{2}:\d{2})$/;

export interface AgentGoal {
  outcome: string;
  /** How the agent can tell that the outcome has been reached. */
  doneWhen: string;
  status: "active" | "completed";
  /** What the last check found. */
  progress?: string;
  nextStep?: string;
  /** No check runs before this time. */
  nextCheckAt?: string;
  /** No check runs after this time unless the owner renews the goal. */
  endsAt: string;
}

/** Written only by agent-cron: why it stopped checking on this goal. */
export interface AgentGoalStopped {
  reason: "expired" | "failing";
  at: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function boundedText(value: unknown, field: string, maximum: number): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new AgentScheduleInputError(`${field} is required`);
  }
  const text = value.trim();
  if (text.length > maximum) {
    throw new AgentScheduleInputError(
      `${field} must be ${maximum} characters or fewer`,
    );
  }
  return text;
}

function goalEnd(days: unknown, nowMs: number): string {
  const count = days === undefined ? MAX_GOAL_DAYS : days;
  if (
    typeof count !== "number" ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > MAX_GOAL_DAYS
  ) {
    throw new AgentScheduleInputError(
      `goal days must be a whole number from 1 to ${MAX_GOAL_DAYS}`,
    );
  }
  return new Date(nowMs + count * DAY_MS).toISOString();
}

export function createGoal(input: unknown, nowMs: number): AgentGoal {
  if (!isObject(input)) {
    throw new AgentScheduleInputError("goal must be an object");
  }
  return {
    outcome: boundedText(input.outcome, "goal outcome", MAX_OUTCOME_LENGTH),
    doneWhen: boundedText(input.doneWhen, "goal doneWhen", MAX_OUTCOME_LENGTH),
    status: "active",
    endsAt: goalEnd(input.days, nowMs),
  };
}

/**
 * The goal after its owner edits it or turns it back on. Turning on a goal that
 * has ended is a renewal, so it gets a new end date.
 */
export function updateGoal(
  current: AgentGoal,
  input: unknown,
  resumed: boolean,
  nowMs: number,
): AgentGoal {
  if (input !== undefined && !isObject(input)) {
    throw new AgentScheduleInputError("goal must be an object");
  }
  const changes = input ?? {};
  const next = { ...current };
  if (changes.outcome !== undefined) {
    next.outcome = boundedText(
      changes.outcome,
      "goal outcome",
      MAX_OUTCOME_LENGTH,
    );
  }
  if (changes.doneWhen !== undefined) {
    next.doneWhen = boundedText(
      changes.doneWhen,
      "goal doneWhen",
      MAX_OUTCOME_LENGTH,
    );
  }
  if (
    changes.days !== undefined ||
    (resumed && Date.parse(current.endsAt) <= nowMs)
  ) {
    next.endsAt = goalEnd(changes.days, nowMs);
  }
  if (resumed || input !== undefined) {
    next.status = "active";
    // What the agent was waiting for may no longer be the right thing.
    delete next.nextCheckAt;
  }
  return next;
}

/** What one check learned. The agent sends this, so every field is checked. */
export function recordGoalCheck(
  current: AgentGoal,
  input: Record<string, unknown>,
  nowMs: number,
): AgentGoal {
  const progress = boundedText(input.progress, "progress", MAX_NOTE_LENGTH);
  if (input.done !== undefined && typeof input.done !== "boolean") {
    throw new AgentScheduleInputError("done must be a boolean");
  }
  if (input.done === true) {
    const completed: AgentGoal = { ...current, status: "completed", progress };
    delete completed.nextStep;
    delete completed.nextCheckAt;
    return completed;
  }
  const nextStep = boundedText(input.nextStep, "nextStep", MAX_NOTE_LENGTH);
  if (
    typeof input.nextCheckAt !== "string" ||
    !ISO_WITH_ZONE_RE.test(input.nextCheckAt) ||
    Number.isNaN(Date.parse(input.nextCheckAt))
  ) {
    throw new AgentScheduleInputError(
      "nextCheckAt must be a date and time with a UTC offset, such as " +
        "2027-01-05T09:00:00-08:00",
    );
  }
  const nextMs = Date.parse(input.nextCheckAt);
  if (nextMs <= nowMs) {
    throw new AgentScheduleInputError("nextCheckAt must be in the future");
  }
  return {
    ...current,
    progress,
    nextStep,
    // Never past the end, so the owner still hears that the goal ended.
    nextCheckAt: new Date(
      Math.min(nextMs, Date.parse(current.endsAt)),
    ).toISOString(),
  };
}

const MAX_RATE: Record<string, number> = { hour: 168, day: 7 };

/** True when the expression fires at least once in every eight days. */
function firesWeekly(schedulerExpression: string): boolean {
  const rate = /^rate\((\d+) (hour|day)s?\)$/.exec(schedulerExpression);
  if (rate) return Number(rate[1]) <= MAX_RATE[rate[2]];
  const fields = /^cron\((.+)\)$/.exec(schedulerExpression)?.[1].split(" ");
  if (fields?.length !== 6) return false;
  const [, , dayOfMonth, month, dayOfWeek, year] = fields;
  return (
    /^[*?]$/.test(dayOfMonth) &&
    month === "*" &&
    year === "*" &&
    // `FRIL` is once a month. `validation.ts` already refuses `MON#1` and `6L`.
    !/[A-Z]{3}L/i.test(dayOfWeek)
  );
}

/**
 * Refuse a cadence that could start more than one check an hour, or that fires
 * less than weekly: the fire after the end date is what tells the owner that
 * the goal has ended, and `goalSchedulerEndDate` leaves only a week for it.
 */
export function assertGoalCadence(schedulerExpression: string): void {
  const cronMinute = /^cron\((\S+) /.exec(schedulerExpression)?.[1];
  const hourly = cronMinute
    ? /^\d{1,2}$/.test(cronMinute)
    : /^rate\(\d+ (hour|hours|day|days)\)$/.test(schedulerExpression);
  if (!hourly || !firesWeekly(schedulerExpression)) {
    throw new AgentScheduleInputError(
      "A goal needs a repeating cadence of at most one check an hour and at " +
        `least one a week, such as "${DEFAULT_GOAL_CRON}"`,
    );
  }
}

/** The record's `prompt`, for the lists and the duplicate check. */
export function goalPrompt(goal: AgentGoal): string {
  return `Goal: ${goal.outcome}\nDone when: ${goal.doneWhen}`;
}

export function isStoredGoal(value: unknown): value is AgentGoal {
  return (
    isObject(value) &&
    typeof value.outcome === "string" &&
    typeof value.doneWhen === "string" &&
    (value.status === "active" || value.status === "completed") &&
    typeof value.endsAt === "string" &&
    !Number.isNaN(Date.parse(value.endsAt))
  );
}

/**
 * When EventBridge itself stops firing for this goal. A week after the end
 * date, so that a weekly goal still gets the fire that tells its owner it has
 * ended. EventBridge refuses a date in the past, so a goal that ended long ago
 * has none.
 */
export function goalSchedulerEndDate(
  goal: AgentGoal | undefined,
  nowMs: number,
): { EndDate?: Date } {
  if (!goal) return {};
  const end = Date.parse(goal.endsAt) + 8 * DAY_MS;
  return end > nowMs ? { EndDate: new Date(end) } : {};
}
