/**
 * card-ack.ts — show on the card itself that a button press arrived.
 *
 * The agent can take half a minute to answer a press, and Chat shows nothing in
 * the meantime, so without this a working button looks dead.
 */

import type { CardClickAction, CardFormInput } from './card-click';
import { cutToByteBudget } from './chat-text-budget';

type Json = Record<string, unknown>;

/** chat-card gives a question this id prefix. It is answered once. */
const QUESTION_CARD_PREFIX = 'ask-';
const NOTE_PREFIX = '<b>✓ ';
const MAX_CHOICE_BYTES = 300;

function asRecord(value: unknown): Json | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

function asRecords(value: unknown): Json[] {
  return Array.isArray(value)
    ? value.map(asRecord).filter(item => item !== undefined)
    : [];
}

function parameterKey(parameters: unknown): string {
  return JSON.stringify(
    asRecords(parameters)
      .map(({ key, value }) => [String(key), String(value)])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  );
}

/** The label of the button that carries exactly these parameters. */
function findButtonLabel(node: unknown, wanted: string): string | undefined {
  if (Array.isArray(node)) {
    for (const item of node) {
      const label = findButtonLabel(item, wanted);
      if (label) return label;
    }
    return undefined;
  }
  const record = asRecord(node);
  if (!record) return undefined;
  const action = asRecord(asRecord(record.onClick)?.action);
  if (
    action &&
    typeof record.text === 'string' &&
    parameterKey(action.parameters) === wanted
  ) {
    return record.text;
  }
  return findButtonLabel(Object.values(record), wanted);
}

/** What the person picked, in the words they saw. */
export function describeChoice(
  cards: unknown,
  action: CardClickAction,
  formInputs: CardFormInput[] = []
): string {
  const parameters = action.parameters ?? [];
  const value = (key: string) =>
    parameters.find(parameter => parameter.key === key)?.value;
  const typed = formInputs.flatMap(input => input.values).join(', ');
  const choice =
    value('choice') ??
    (value('intent') === 'answer' && typed ? typed : undefined) ??
    findButtonLabel(cards, parameterKey(parameters)) ??
    value('intent') ??
    'an option';
  const line = choice.replace(/\s+/g, ' ').trim();
  const short = cutToByteBudget(line, MAX_CHOICE_BYTES);
  return short === line ? short : `${short}…`;
}

function escapeCardText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function noteSection(note: string): Json {
  return {
    widgets: [
      { textParagraph: { text: `${NOTE_PREFIX}${escapeCardText(note)}</b>` } },
    ],
  };
}

function isNoteSection(section: Json): boolean {
  return asRecords(section.widgets).some(({ textParagraph }) => {
    const text = asRecord(textParagraph)?.text;
    return typeof text === 'string' && text.startsWith(NOTE_PREFIX);
  });
}

/** A question's options without their buttons, and without its input widgets. */
function withoutControls(section: Json): Json {
  const widgets = asRecords(section.widgets).flatMap(widget => {
    if (widget.buttonList || widget.textInput || widget.selectionInput) return [];
    const row = asRecord(widget.decoratedText);
    if (!row) return [widget];
    const { button: _button, onClick: _onClick, ...rest } = row;
    return [{ ...widget, decoratedText: rest }];
  });
  return { ...section, widgets };
}

/**
 * The same cards with the press shown underneath. Buttons stay usable, because
 * many cards hold several separate actions. A question is the exception: once
 * `settle` is true its buttons go, so it cannot be answered twice.
 */
export function acknowledgeCards(
  cards: unknown,
  note: string,
  settle: boolean
): Json[] | undefined {
  const entries = asRecords(cards);
  const last = entries.length - 1;
  if (last < 0) return undefined;
  return entries.map((entry, index) => {
    const card = asRecord(entry.card) ?? {};
    const isQuestion =
      settle && String(entry.cardId ?? '').startsWith(QUESTION_CARD_PREFIX);
    const sections = asRecords(card.sections)
      .filter(section => !isNoteSection(section))
      .map(section => (isQuestion ? withoutControls(section) : section))
      .filter(section => asRecords(section.widgets).length > 0);
    if (index === last) sections.push(noteSection(note));
    return { ...entry, card: { ...card, sections } };
  });
}
