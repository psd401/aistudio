#!/usr/bin/env node
/**
 * run.js — chat-card
 *
 * Emits a PSD_AGENT_RICH_V1 envelope wrapping a Google Chat cardsV2 entry.
 * The Router Lambda (and Cron Lambda) detect the envelope in the agent's
 * final reply and lift the structured payload into the Chat messages.create
 * request — so this skill never touches the Chat API itself.
 *
 * The interface is intentionally two-layered:
 *   - High-level flags (--title, --paragraph, --kv, --button, ...) build
 *     widgets in declaration order. Covers ~90% of card layouts agents
 *     will reach for.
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
    '--multiple',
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
    if (tok === '--divider' || tok === '--multiple' || tok === '--help' || tok === '-h') {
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

/** Card text accepts simple HTML, so plain text has to be escaped. */
function escapeCardText(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Parse an `--option` spec: "Label::explanation[::recommended]" */
function parseOptionSpec(spec) {
  const [label = '', explanation = '', flag, ...rest] = spec
    .split('::')
    .map((part) => part.trim());
  if (!label || !explanation) {
    throw new Error(
      `invalid --option "${spec}" — expected "Label::explanation[::recommended]"`,
    );
  }
  if (rest.length > 0 || (flag !== undefined && flag !== 'recommended')) {
    throw new Error(
      `--option "${spec}" — the only third part allowed is "recommended"`,
    );
  }
  return { label, explanation, recommended: flag === 'recommended' };
}

/** `intent=answer` tells the router to swap the options for the answer. */
function answerAction(answer, extra = {}) {
  return {
    action: {
      function: 'psd-agent',
      parameters: [
        { key: 'intent', value: 'answer' },
        ...(answer ? [{ key: 'answer', value: answer }] : []),
      ],
      ...extra,
    },
  };
}

/** One question, options that each explain themselves, and room to type. */
function buildQuestionCard(args) {
  const values = (flag) =>
    args._order.filter((entry) => entry.flag === flag).map((entry) => entry.value);
  if (values('--question').length !== 1) {
    throw new Error('ask one --question per card');
  }
  const mixed = args._order.find(({ flag }) =>
    ['--button', '--kv', '--divider', '--image', '--card-json'].includes(flag),
  );
  if (mixed) {
    throw new Error(`${mixed.flag} cannot be used with --question`);
  }
  const options = values('--option').map(parseOptionSpec);
  if (options.length < 2 || options.length > 6) {
    throw new Error('--question needs 2 to 6 --option flags');
  }
  if (new Set(options.map(({ label }) => label)).size !== options.length) {
    throw new Error('--option labels must differ');
  }
  if (options.filter(({ recommended }) => recommended).length > 1) {
    throw new Error('recommend at most one --option');
  }

  const multiple = args['--multiple'] === true;
  const optionWidgets = multiple
    ? [
        {
          selectionInput: {
            name: 'choices',
            label: 'Choose any that apply',
            type: 'CHECK_BOX',
            items: options.map(({ label, explanation, recommended }) => ({
              text: `${label}${recommended ? ' (recommended)' : ''}: ${explanation}`,
              value: label,
              selected: false,
            })),
          },
        },
      ]
    : options.map(({ label, explanation, recommended }) => ({
        decoratedText: {
          text:
            `<b>${escapeCardText(label)}</b>` +
            (recommended ? ' <i>(recommended)</i>' : ''),
          bottomLabel: explanation,
          wrapText: true,
          button: {
            text: 'Choose',
            type: recommended ? 'FILLED' : 'OUTLINED',
            onClick: answerAction(label),
          },
        },
      }));

  return {
    ...(args['--title'] ? { header: { title: args['--title'] } } : {}),
    sections: [
      {
        widgets: [
          {
            textParagraph: {
              text: `<b>${escapeCardText(args['--question'])}</b>`,
            },
          },
          ...values('--paragraph').map((text) => ({ textParagraph: { text } })),
        ],
      },
      { widgets: optionWidgets },
      {
        widgets: [
          {
            textInput: {
              name: 'typed_answer',
              label: multiple ? 'Anything to add?' : 'Or type your own answer',
              type: 'MULTIPLE_LINE',
            },
          },
          {
            buttonList: {
              buttons: [
                {
                  text: 'Send',
                  onClick: answerAction(
                    undefined,
                    multiple ? {} : { requiredWidgets: ['typed_answer'] },
                  ),
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

/** A card from --card-json, or from the high-level flags. */
function buildPlainCard(args) {
  if (!args['--card-json']) {
    const card = buildHighLevelCard(args);
    if (Object.keys(card).length === 0) {
      throw new Error(
        'nothing to render — pass at least --title, --paragraph, --kv, --image, or --card-json',
      );
    }
    return card;
  }
  let card;
  try {
    card = JSON.parse(args['--card-json']);
  } catch (err) {
    throw new Error(`--card-json is not valid JSON: ${err.message}`, {
      cause: err,
    });
  }
  if (typeof card !== 'object' || card === null || Array.isArray(card)) {
    throw new Error(
      '--card-json must be a JSON object (the "card" field of a cardsV2 entry)',
    );
  }
  return card;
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
        '       chat-card --question Q --option "Label::explanation[::recommended]"... ' +
        '[--multiple] [--title T] [--paragraph P]...\n',
    );
    process.exit(0);
  }

  const isQuestion = args._order.some(({ flag }) =>
    ['--question', '--option', '--multiple'].includes(flag),
  );
  let card;
  try {
    card = isQuestion ? buildQuestionCard(args) : buildPlainCard(args);
  } catch (err) {
    process.stderr.write(`chat-card: ${err.message}\n`);
    process.exit(2);
  }

  const cardId = args['--card-id'] || `c-${randomUUID()}`;
  const envelope = {
    cardsV2: [{ cardId, card }],
  };
  // textFallback is what Chat uses for notification previews and
  // text-only renderings. Always populate it so the Router never falls
  // back to its generic "Rich response" placeholder. Prefer the agent's
  // explicit fallback, then the card title, then a generic last resort.
  envelope.textFallback =
    args['--text-fallback'] ||
    // The question itself is on the card right below this text.
    (isQuestion && 'I need one answer from you:') ||
    (card.header && card.header.title) || 'Card';

  process.stdout.write(
    `${RICH_ENVELOPE_OPEN}\n${JSON.stringify(envelope)}\n${RICH_ENVELOPE_CLOSE}\n`,
  );
}

main();
