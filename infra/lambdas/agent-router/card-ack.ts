/**
 * card-ack.ts — change a card the moment one of its buttons is clicked.
 *
 * The agent's answer to a click takes a while to start, and Chat itself shows
 * nothing. So the router edits the card first:
 *
 *   - a question card (chat-card `--question`, whose buttons carry
 *     `intent=answer`) keeps its question and swaps the options for the answer;
 *   - any other card keeps its buttons, which may be meant for reuse, and gains
 *     a "You clicked" line under the part of the card that was clicked.
 */

import type { CardClickAction, CardFormInput } from './card-click';

const ANSWER_INTENT = 'answer';
const CLICKED_LABEL = 'You clicked';
const ANSWERED_LABEL = 'You answered';
const MAX_SHOWN_CHARS = 500;

type JsonRecord = Record<string, unknown>;

export interface ClickedCard {
  messageName: string;
  cardsV2?: unknown;
  action: CardClickAction;
  formInputs?: CardFormInput[];
}

export type CardAckRequest = (input: {
  method: 'GET' | 'PATCH' | 'POST';
  url: string;
  body?: JsonRecord;
}) => Promise<JsonRecord>;

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Card text accepts simple HTML, and an answer can be typed by a person. */
function cardText(value: string): string {
  const characters = Array.from(value);
  const shown =
    characters.length > MAX_SHOWN_CHARS
      ? `${characters.slice(0, MAX_SHOWN_CHARS).join('')}…`
      : value;
  return shown
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function parameterKey(parameters: unknown): string {
  return JSON.stringify(
    list(parameters)
      .map(record)
      .map(({ key, value }) => [String(key), String(value)])
      .sort(([left], [right]) => (left < right ? -1 : 1))
  );
}

/** The label of the button that carries exactly the clicked parameters. */
function findButtonLabel(node: unknown, clicked: string): string | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const label = findButtonLabel(child, clicked);
      if (label) return label;
    }
    return undefined;
  }
  const item = record(node);
  const action = record(record(item.onClick).action);
  if (
    typeof item.text === 'string' &&
    Array.isArray(action.parameters) &&
    parameterKey(action.parameters) === clicked
  ) {
    return item.text;
  }
  return findButtonLabel(Object.values(item), clicked);
}

function statusWidget(topLabel: string, text: string): JsonRecord {
  return {
    decoratedText: {
      startIcon: { materialIcon: { name: 'check_circle' } },
      topLabel,
      text: cardText(text),
      wrapText: true,
    },
  };
}

function answeredCard(card: JsonRecord, answer: string): JsonRecord {
  const question = list(card.sections)
    .flatMap(section => list(record(section).widgets))
    .filter(widget => record(widget).textParagraph !== undefined);
  return {
    ...card,
    sections: [
      { widgets: [...question, statusWidget(ANSWERED_LABEL, answer)] },
    ],
  };
}

function clickedCard(
  card: JsonRecord,
  label: string,
  clicked: string
): JsonRecord {
  const sections = list(card.sections)
    .map(record)
    .map(section => ({
      ...section,
      widgets: list(section.widgets).filter(
        widget =>
          record(record(widget).decoratedText).topLabel !== CLICKED_LABEL
      ),
    }))
    .filter(section => section.widgets.length > 0);
  // A long card has buttons in every section, and its end may be off screen.
  const index = sections.findIndex(section => findButtonLabel(section, clicked));
  const place = index === -1 ? sections.length : index + 1;
  return {
    ...card,
    sections: [
      ...sections.slice(0, place),
      { widgets: [statusWidget(CLICKED_LABEL, label)] },
      ...sections.slice(place),
    ],
  };
}

/** The message's cards after the click, or null when nothing should change. */
export function acknowledgedCards(
  cardsV2: unknown,
  action: CardClickAction,
  formInputs: CardFormInput[] = []
): unknown[] | null {
  const parameters = action.parameters ?? [];
  const clicked = parameterKey(parameters);
  const cards = list(cardsV2).map(record);
  const index = cards.findIndex(entry => findButtonLabel(entry.card, clicked));
  if (index === -1) return null;
  const card = record(cards[index].card);

  let next: JsonRecord;
  if (parameters.some(({ key, value }) => key === 'intent' && value === ANSWER_INTENT)) {
    const answer = [
      parameters.find(({ key }) => key === ANSWER_INTENT)?.value,
      ...formInputs.flatMap(({ values }) => values),
    ]
      .filter(Boolean)
      .join(', ');
    // "Send" with nothing filled in is not an answer; leave the card usable.
    if (!answer) return null;
    next = answeredCard(card, answer);
  } else {
    next = clickedCard(card, findButtonLabel(card, clicked) ?? '', clicked);
  }
  return cards.map((entry, position) =>
    position === index ? { ...entry, card: next } : entry
  );
}

/** Returns whether the card was changed. */
export async function acknowledgeCardClick(
  click: ClickedCard,
  request: CardAckRequest
): Promise<boolean> {
  const url = `https://chat.googleapis.com/v1/${click.messageName}`;
  const cardsV2 =
    list(click.cardsV2).length > 0
      ? click.cardsV2
      : (await request({ method: 'GET', url })).cardsV2;
  const next = acknowledgedCards(cardsV2, click.action, click.formInputs);
  if (!next) return false;
  await request({
    method: 'PATCH',
    url: `${url}?updateMask=cardsV2`,
    body: { cardsV2: next },
  });
  return true;
}
