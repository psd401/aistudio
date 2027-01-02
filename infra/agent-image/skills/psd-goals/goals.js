#!/usr/bin/env node

'use strict';

const { parseArgs } = require('node:util');
const { requestAgentBroker } = require('../_shared/agent-broker');
const { saveCard } = require('../psd-schedules/card');
const { renderGoalCard } = require('./card');

const ROUTE = '/api/agent/schedules';
/** Mirrors DEFAULT_GOAL_CRON in lib/agent-schedules/goals.ts. */
const DEFAULT_CRON = '0 8-16 * * MON-FRI';
const DEFAULT_TIMEZONE = 'America/Los_Angeles';

const USAGE = `Usage:
  goals.js create --name TEXT --outcome TEXT --done-when TEXT [--cron CRON] [--timezone TZ] [--days 1-30]
  goals.js list [--card]
  goals.js update --goal-id ID [--name TEXT] [--outcome TEXT] [--done-when TEXT] [--cron CRON] [--timezone TZ] [--days 1-30]
  goals.js pause --goal-id ID
  goals.js resume --goal-id ID [--days 1-30]
  goals.js stop --goal-id ID
  goals.js check --progress TEXT (--next-step TEXT --next-check TIME | --done)
`;

const FLAGS = {
  create: ['name', 'outcome', 'done-when', 'cron', 'timezone', 'days'],
  list: ['card'],
  update: ['goal-id', 'name', 'outcome', 'done-when', 'cron', 'timezone', 'days'],
  pause: ['goal-id'],
  resume: ['goal-id', 'days'],
  stop: ['goal-id'],
  check: ['progress', 'next-step', 'next-check', 'done'],
};
const REQUIRED = {
  create: ['name', 'outcome', 'done-when'],
  list: [],
  update: ['goal-id'],
  pause: ['goal-id'],
  resume: ['goal-id'],
  stop: ['goal-id'],
  check: ['progress'],
};
const SWITCHES = new Set(['card', 'done']);

/** The goal fields that were given, or undefined when none were. */
function goalFields(values) {
  const goal = {
    ...(values.outcome ? { outcome: values.outcome } : {}),
    ...(values['done-when'] ? { doneWhen: values['done-when'] } : {}),
    ...(values.days ? { days: Number(values.days) } : {}),
  };
  return Object.keys(goal).length > 0 ? goal : undefined;
}

function checkRequest(values) {
  if (values.done) {
    return { operation: 'goal-check', progress: values.progress, done: true };
  }
  if (!values['next-step'] || !values['next-check']) {
    throw new Error('--next-step and --next-check are required unless --done');
  }
  return {
    operation: 'goal-check',
    progress: values.progress,
    nextStep: values['next-step'],
    nextCheckAt: values['next-check'],
  };
}

function updateRequest(values) {
  const goal = goalFields(values);
  const request = {
    operation: 'update',
    scheduleId: values['goal-id'],
    ...(values.name ? { name: values.name } : {}),
    ...(values.cron ? { cron: values.cron } : {}),
    ...(values.timezone ? { timezone: values.timezone } : {}),
    ...(goal ? { goal } : {}),
  };
  if (Object.keys(request).length === 2) throw new Error('Nothing to update');
  return request;
}

/** Turn the command line into the broker's request. Throws on a bad one. */
function readCommand(argv) {
  const [command, ...args] = argv;
  if (!Object.hasOwn(FLAGS, command ?? '')) {
    throw new Error('Name a command: create, list, update, pause, resume, stop or check');
  }
  const { values } = parseArgs({
    args,
    options: Object.fromEntries(
      FLAGS[command].map((flag) => [
        flag,
        { type: SWITCHES.has(flag) ? 'boolean' : 'string' },
      ]),
    ),
  });
  for (const flag of REQUIRED[command]) {
    if (!values[flag]?.trim()) throw new Error(`--${flag} is required`);
  }
  const scheduleId = values['goal-id'];
  const requests = {
    create: () => ({
      operation: 'create',
      name: values.name,
      cron: values.cron ?? DEFAULT_CRON,
      timezone: values.timezone ?? DEFAULT_TIMEZONE,
      goal: goalFields(values),
    }),
    list: () => ({ operation: 'list' }),
    update: () => updateRequest(values),
    pause: () => ({ operation: 'update', scheduleId, enabled: false }),
    resume: () => ({
      operation: 'update',
      scheduleId,
      enabled: true,
      ...(values.days ? { goal: goalFields(values) } : {}),
    }),
    stop: () => ({ operation: 'delete', scheduleId }),
    check: () => checkRequest(values),
  };
  return { card: values.card === true, request: requests[command]() };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help')) {
    process.stdout.write(USAGE);
    return;
  }
  let input;
  try {
    input = readCommand(argv);
  } catch (error) {
    process.stderr.write(`psd-goals: ${error.message}\n${USAGE}`);
    process.exitCode = 1;
    return;
  }
  let result;
  try {
    result = await requestAgentBroker(ROUTE, input.request);
  } catch (error) {
    process.stderr.write(`psd-goals: ${error.message}\n`);
    process.exitCode = 1;
    return;
  }
  if (input.request.operation === 'list') {
    const goals = (result.schedules ?? []).filter(({ goal }) => goal);
    if (input.card && goals.length > 0) {
      process.stdout.write(`${saveCard(renderGoalCard(goals))}\n`);
      return;
    }
    result = { goals };
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

module.exports = { readCommand };

if (require.main === module) main();
