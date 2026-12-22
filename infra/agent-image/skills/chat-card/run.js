#!/usr/bin/env node
/**
 * run.js — chat-card
 *
 * Emits a PSD_AGENT_RICH_V1 envelope wrapping a Google Chat cardsV2 entry.
 * The Router Lambda (and Cron Lambda) detect the envelope in the agent's
 * final reply and lift the structured payload into the Chat messages.create
 * request — so this skill never touches the Chat API itself.
 *
 * The interface is intentionally layered:
 *   - High-level flags (--title, --paragraph, --kv, --button, ...) build
 *     widgets in declaration order. Covers ~90% of card layouts agents
 *     will reach for.
 *   - --question lays out a decision for the user: the options with an
 *     explanation and a button each, and a box for a different answer.
 *   - --card-json is the escape hatch for widget types the high-level
 *     interface doesn't expose (selectionInput, columns, etc).
 *
 * stdout: the envelope, exactly one block. Designed to be included
 *         verbatim in the agent's reply.
 * stderr: human-readable diagnostics.
 */

'use strict';

const { randomUUID } = require('node:crypto');

const RICH_ENVELOPE_OPEN = '<<<PSD_AGENT_RICH_V1>>>';
const RICH_ENVELOPE_CLOSE = '<<<END_PSD_AGENT_RICH_V1>>>';

/**
 * Parse process.argv into a flag map. Supports repeated flags by collecting
 * values into arrays. Flags without an explicit value (e.g. --divider) get
 * the literal `true`. Unknown flags raise — agents typo flags fairly often
 * and silent acceptance hides the bug.
 */
function parseArgs(argv) {
  const known = new Set([
    '--title',
    '--subtitle',
    '--paragraph',
    '--kv',
    '--divider',
    '--image',
    '--button',
    '--question',
    '--option',
    '--multi',
    '--card-json',
    '--text-fallback',
    '--card-id',
    '--help',
    '-h',
  ]);
  const args = { _order: [] };
  for (let i = 2; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith('--') && !(tok === '-h')) {
      throw new Error(`unexpected positional argument: ${tok}`);
    }
    if (!known.has(tok)) {
      throw new Error(`unknown flag: ${tok}`);
    }
    // Flags with no value.
    if (tok === '--divider' || tok === '--multi' || tok === '--help' || tok === '-h') {
      args[tok] = true;
      args._order.push({ flag: tok, value: true });
      continue;
    }
    const val = argv[i + 1];
    if (val === undefined || val.startsWith('--')) {
      throw new Error(`flag ${tok} requires a value`);
    }
    if (Array.isArray(args[tok])) {
      args[tok].push(val);
    } else if (args[tok] !== undefined) {
      args[tok] = [args[tok], val];
    } else {
      // First occurrence — store scalar; subsequent occurrences upgrade to array.
      args[tok] = val;
    }
    args._order.push({ flag: tok, value: val });
    i++;
  }
  return args;
}

/** Parse a `--button` spec: "label::intent[::k=v;k=v...]" */
function parseButtonSpec(spec) {
  const parts = spec.split('::');
  if (parts.length < 2) {
    throw new Error(
      `invalid --button "${spec}" — expected "label::intent[::k=v;k=v...]"`,
    );
  }
  const [label, intent, paramStr] = parts;
  if (!label.trim() || !intent.trim()) {
    throw new Error(`--button "${spec}" — label and intent must be non-empty`);
  }
  const parameters = [
    { key: 'intent', value: intent.trim() },
  ];
  if (paramStr) {
    for (const pair of paramStr.split(';')) {
      if (!pair.trim()) continue;
      const eqIdx = pair.indexOf('=');
      if (eqIdx === -1) {
        throw new Error(
          `--button "${spec}" param "${pair}" missing '=' separator`,
        );
      }
      parameters.push({
        key: pair.slice(0, eqIdx).trim(),
        value: pair.slice(eqIdx + 1),
      });
    }
  }
  return {
    text: label,
    onClick: {
      action: {
        function: 'psd-agent',
        parameters,
      },
    },
  };
}

const MAX_OPTIONS = 10;

function escapeText(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Parse an `--option` spec: "Label[::What it means]" */
function parseOptionSpec(spec) {
  const [rawLabel, ...rest] = spec.split('::');
  const label = rawLabel.replace(/\s+/g, ' ').trim();
  if (!label) {
    throw new Error(`invalid --option "${spec}" — expected "Label::What it means"`);
  }
  return { label, detail: rest.join('::').trim() };
}

/** A button that answers the question. `choice` is left out when the answer is typed or ticked. */
function answerButton(text, choice) {
  const parameters = [{ key: 'intent', value: 'answer' }];
  if (choice) parameters.push({ key: 'choice', value: choice });
  return { text, onClick: { action: { function: 'psd-agent', parameters } } };
}

/**
 * A decision for the user. One row per option with its explanation underneath
 * and its own button, or checkboxes when several can apply, then a box for an
 * answer that is not listed.
 */
function buildQuestionCard(args) {
  const question = args['--question'];
  if (Array.isArray(question)) {
    throw new TypeError('ask one --question per card');
  }
  if (args['--button'] || args['--card-json']) {
    throw new Error('--question makes its own buttons; use --option instead of --button or --card-json');
  }
  const options = args._order
    .filter(({ flag }) => flag === '--option')
    .map(({ value }) => parseOptionSpec(value));
  if (options.length < 2 || options.length > MAX_OPTIONS) {
    throw new Error(`--question needs 2 to ${MAX_OPTIONS} --option flags`);
  }
  if (new Set(options.map(({ label }) => label)).size !== options.length) {
    throw new Error('each --option needs a different label');
  }

  const multi = args['--multi'] === true;
  const { sections } = buildHighLevelCard(args);
  const intro = [
    { textParagraph: { text: `<b>${escapeText(question)}</b>` } },
    ...(sections ? sections[0].widgets : []),
  ];
  const rows = options
    .filter(({ detail }) => !multi || detail)
    .map(({ label, detail }) => ({
      decoratedText: {
        text: `<b>${escapeText(label)}</b>`,
        wrapText: true,
        ...(detail ? { bottomLabel: escapeText(detail) } : {}),
        ...(multi ? {} : { button: answerButton('Choose', label) }),
      },
    }));
  if (multi) {
    rows.push({
      selectionInput: {
        name: 'choices',
        label: 'Pick any that apply',
        type: 'CHECK_BOX',
        items: options.map(({ label }) => ({ text: label, value: label, selected: false })),
      },
    });
  }
  const other = [
    { textInput: { name: 'other', label: multi ? 'Anything else' : 'Or type a different answer' } },
    { buttonList: { buttons: [answerButton('Send')] } },
  ];
  return {
    header: { title: args['--title'] || 'Question for you' },
    sections: [{ widgets: intro }, { widgets: rows }, { widgets: other }],
  };
}

/** Parse a `--kv` spec: "topLabel::text" */
function parseKvSpec(spec) {
  const sepIdx = spec.indexOf('::');
  if (sepIdx === -1) {
    throw new Error(`invalid --kv "${spec}" — expected "topLabel::text"`);
  }
  const topLabel = spec.slice(0, sepIdx).trim();
  const text = spec.slice(sepIdx + 2);
  if (!topLabel) {
    throw new Error(`--kv "${spec}" — topLabel must be non-empty`);
  }
  return {
    decoratedText: {
      topLabel,
      text,
    },
  };
}

/**
 * Build the cardsV2 entry from the high-level flags, preserving the order
 * the agent declared them in (--paragraph, --kv, --divider, --image can
 * interleave). Buttons collect into a single buttonList widget appended at
 * the end of the section.
 */
function buildHighLevelCard(args) {
  const widgets = [];
  const buttons = [];

  for (const { flag, value } of args._order) {
    if (flag === '--paragraph') {
      widgets.push({ textParagraph: { text: value } });
    } else if (flag === '--kv') {
      widgets.push(parseKvSpec(value));
    } else if (flag === '--divider') {
      widgets.push({ divider: {} });
    } else if (flag === '--image') {
      widgets.push({ image: { imageUrl: value } });
    } else if (flag === '--button') {
      buttons.push(parseButtonSpec(value));
    }
    // Other flags (--title, --subtitle, --text-fallback, --card-id, --card-json)
    // are handled outside the widget loop.
  }

  if (buttons.length > 0) {
    widgets.push({ buttonList: { buttons } });
  }

  const card = {};
  const title = args['--title'];
  const subtitle = args['--subtitle'];
  if (title || subtitle) {
    card.header = {};
    if (title) card.header.title = title;
    if (subtitle) card.header.subtitle = subtitle;
  }
  if (widgets.length > 0) {
    card.sections = [{ widgets }];
  }
  return card;
}

function parseCardJson(json) {
  let card;
  try {
    card = JSON.parse(json);
  } catch (err) {
    throw new Error(`--card-json is not valid JSON: ${err.message}`, { cause: err });
  }
  if (typeof card !== 'object' || card === null || Array.isArray(card)) {
    throw new TypeError(
      '--card-json must be a JSON object (the "card" field of a cardsV2 entry)',
    );
  }
  return card;
}

function buildCard(args) {
  if (args['--question']) return buildQuestionCard(args);
  if (args['--option'] || args['--multi']) {
    throw new Error('--option and --multi need a --question');
  }
  if (args['--card-json']) return parseCardJson(args['--card-json']);
  const card = buildHighLevelCard(args);
  if (Object.keys(card).length === 0) {
    throw new Error(
      'nothing to render — pass at least --title, --paragraph, --kv, --image, or --card-json',
    );
  }
  return card;
}

/** The router settles a card whose id starts with `ask-` once it is answered. */
function cardIdFor(args) {
  if (args['--question']) return `ask-${randomUUID()}`;
  return args['--card-id'] || `c-${randomUUID()}`;
}

/**
 * What Chat uses for notification previews and text-only renderings. Always
 * set, so the Router never falls back to its generic "Rich response"
 * placeholder.
 */
function textFallbackFor(args, card) {
  return args['--text-fallback'] || args['--question'] || card.header?.title || 'Card';
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv);
  } catch (err) {
    process.stderr.write(`chat-card: ${err.message}\n`);
    process.exit(2);
  }

  if (args['--help'] || args['-h']) {
    process.stdout.write(
      'Usage: chat-card --title T [--paragraph P]... [--kv K::V]... ' +
        '[--divider] [--image URL]... [--button "label::intent[::k=v;k=v]"]... ' +
        '[--text-fallback F] [--card-json JSON]\n' +
        '       chat-card --question Q --option "Label::What it means"... [--multi] ' +
        '[--title T] [--paragraph P]...\n',
    );
    process.exit(0);
  }

  let card;
  try {
    card = buildCard(args);
  } catch (err) {
    process.stderr.write(`chat-card: ${err.message}\n`);
    process.exit(2);
  }

  const envelope = {
    cardsV2: [{ cardId: cardIdFor(args), card }],
  };
  envelope.textFallback = textFallbackFor(args, card);

  process.stdout.write(
    `${RICH_ENVELOPE_OPEN}\n${JSON.stringify(envelope)}\n${RICH_ENVELOPE_CLOSE}\n`,
  );
}

if (require.main === module) main();

module.exports = { parseArgs, buildQuestionCard };
