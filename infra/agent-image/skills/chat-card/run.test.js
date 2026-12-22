'use strict';
// Tests for chat-card's question layout, run through the real command line.
//
// Run: bun test   (from infra/agent-image/skills/chat-card/)

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function run(...args) {
  const result = spawnSync(process.execPath, [path.join(__dirname, 'run.js'), ...args], {
    encoding: 'utf8',
  });
  const body = result.stdout.split('\n')[1];
  return { status: result.status, stderr: result.stderr, envelope: body && JSON.parse(body) };
}

const OPTIONS = ['--option', 'Fathom::Free & easy: try <it>', '--option', 'Otter'];
const parameters = (button) =>
  Object.fromEntries(button.onClick.action.parameters.map(({ key, value }) => [key, value]));

test('a question gives every option an explanation and a button', () => {
  const { envelope } = run('--question', 'Which one?', '--paragraph', 'Background', ...OPTIONS);
  const [{ cardId, card }] = envelope.cardsV2;
  assert.match(cardId, /^ask-/);
  assert.equal(envelope.textFallback, 'Which one?');
  const [intro, rows, other] = card.sections.map((section) => section.widgets);
  assert.deepEqual(intro, [
    { textParagraph: { text: '<b>Which one?</b>' } },
    { textParagraph: { text: 'Background' } },
  ]);
  assert.equal(rows[0].decoratedText.bottomLabel, 'Free &amp; easy: try &lt;it&gt;');
  assert.deepEqual(parameters(rows[0].decoratedText.button), { intent: 'answer', choice: 'Fathom' });
  assert.equal('bottomLabel' in rows[1].decoratedText, false);
  assert.equal(other[0].textInput.name, 'other');
  assert.deepEqual(parameters(other[1].buttonList.buttons[0]), { intent: 'answer' });
});

test('--multi uses checkboxes and one Send button', () => {
  const { envelope } = run('--question', 'Which?', '--multi', ...OPTIONS);
  const rows = envelope.cardsV2[0].card.sections[1].widgets;
  assert.equal(rows.length, 2); // Otter has no explanation, so only a checkbox.
  assert.equal(JSON.stringify(rows).includes('"button"'), false);
  assert.deepEqual(
    rows[1].selectionInput.items.map(({ value }) => value),
    ['Fathom', 'Otter'],
  );
});

test('a question that cannot be answered properly is refused', () => {
  for (const args of [
    ['--question', 'Which?', '--option', 'Only one'],
    ['--question', 'Which?', '--option', 'Same', '--option', 'Same'],
    ['--question', 'Which?', '--option', '::no label', '--option', 'B'],
    ['--question', 'Which?', ...OPTIONS, '--button', 'Go::go'],
    ['--title', 'T', ...OPTIONS],
    ['--card-json', '[]'],
    ['--card-json', '{'],
    [],
  ]) {
    assert.equal(run(...args).status, 2, args.join(' '));
  }
});

test('other cards are unchanged', () => {
  const { envelope } = run('--title', 'Ticket', '--button', 'View::view::id=1');
  const [{ cardId, card }] = envelope.cardsV2;
  assert.match(cardId, /^c-/);
  assert.deepEqual(card.header, { title: 'Ticket' });
  assert.deepEqual(parameters(card.sections[0].widgets[0].buttonList.buttons[0]), {
    intent: 'view',
    id: '1',
  });
});
