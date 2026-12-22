#!/usr/bin/env node

'use strict';

const { parseArgs } = require('node:util');
const { requestAgentBroker } = require('../_shared/agent-broker');

const USAGE =
  'Usage: save.js --wish TEXT [--already-possible] [--note TEXT]\n';

/** Read the flags into the broker's request. Throws on a missing wish. */
function readWish(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      wish: { type: 'string' },
      'already-possible': { type: 'boolean', default: false },
      note: { type: 'string' },
    },
  });
  const wish = values.wish?.trim();
  if (!wish) throw new Error('--wish is required');
  const note = values.note?.trim();
  return {
    wish,
    alreadyPossible: values['already-possible'],
    ...(note ? { note } : {}),
  };
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help')) {
    process.stdout.write(USAGE);
    return;
  }
  let request;
  try {
    request = readWish(argv);
  } catch (error) {
    process.stderr.write(`Error: ${error.message}\n${USAGE}`);
    process.exitCode = 1;
    return;
  }
  try {
    const { saved } = await requestAgentBroker('/api/agent/wishes', request);
    process.stdout.write(`${JSON.stringify({ saved: saved === true })}\n`);
  } catch (error) {
    process.stderr.write(`Wish not saved: ${error.message}\n`);
    process.stdout.write(`${JSON.stringify({ saved: false })}\n`);
    process.exitCode = 1;
  }
}

module.exports = { readWish };

if (require.main === module) main();
