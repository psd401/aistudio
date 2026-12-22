'use strict';
// Run: node --test   (from infra/agent-image/skills/chat-card/)

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function run(...args) {
  return spawnSync(process.execPath, [path.join(__dirname, 'run.js'), ...args], {
    encoding: 'utf8',
  });
}

function build(...args) {
  const result = run(...args);
  assert.equal(result.status, 0, result.stderr);
  const envelope = JSON.parse(result.stdout.split('\n')[1]);
  return { envelope, sections: envelope.cardsV2[0].card.sections };
}

const QUESTION = [
  '--question', 'Which draft, A & B?',
  '--option', 'Short::Five bullets::recommended',
  '--option', 'Full::One page',
];

test('a question card explains each option and takes a typed answer', () => {
  const { envelope, sections } = build(...QUESTION, '--paragraph', 'Both are ready.');
  assert.deepEqual(
    sections[0].widgets.map((widget) => widget.textParagraph.text),
    ['<b>Which draft, A &amp; B?</b>', 'Both are ready.'],
  );
  const [short, full] = sections[1].widgets.map((widget) => widget.decoratedText);
  assert.equal(short.text, '<b>Short</b> <i>(recommended)</i>');
  assert.equal(short.bottomLabel, 'Five bullets');
  assert.equal(short.button.type, 'FILLED');
  assert.equal(full.button.type, 'OUTLINED');
  assert.deepEqual(full.button.onClick.action.parameters, [
    { key: 'intent', value: 'answer' },
    { key: 'answer', value: 'Full' },
  ]);
  const [input, send] = sections[2].widgets;
  assert.equal(input.textInput.name, 'typed_answer');
  assert.deepEqual(send.buttonList.buttons[0].onClick.action, {
    function: 'psd-agent',
    parameters: [{ key: 'intent', value: 'answer' }],
    requiredWidgets: ['typed_answer'],
  });
  assert.doesNotMatch(envelope.textFallback, /Which draft/);
});

test('--multiple offers checkboxes and does not require typed text', () => {
  const { sections } = build(...QUESTION, '--multiple');
  const { selectionInput } = sections[1].widgets[0];
  assert.equal(selectionInput.type, 'CHECK_BOX');
  assert.deepEqual(selectionInput.items.map(({ value }) => value), ['Short', 'Full']);
  const send = sections[2].widgets[1].buttonList.buttons[0];
  assert.equal(send.onClick.action.requiredWidgets, undefined);
});

test('a question that would confuse the reader is refused', () => {
  for (const args of [
    ['--question', 'Only one?', '--option', 'Yes::Go'],
    ['--option', 'Yes::Go', '--option', 'No::Stop'],
    ['--question', 'Why?', '--option', 'Yes', '--option', 'No::Stop'],
    ['--question', 'Same?', '--option', 'Yes::Go', '--option', 'Yes::Stop'],
    ['--question', 'Typo?', '--option', 'Yes::Go::best', '--option', 'No::Stop'],
    ['--question', 'Both?', '--option', 'Yes::Go::recommended', '--option', 'No::Stop::recommended'],
    [...QUESTION, '--button', 'Go::go'],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 2, args.join(' '));
    assert.equal(result.stdout, '');
  }
});

test('an ordinary card with buttons is unchanged', () => {
  const { envelope, sections } = build('--title', 'Ticket', '--button', 'View::view::id=1');
  assert.equal(envelope.textFallback, 'Ticket');
  assert.equal(sections[0].widgets[0].buttonList.buttons[0].text, 'View');
});
