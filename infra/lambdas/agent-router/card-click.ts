/**
 * card-click.ts — read a Google Chat card click, whatever shape it arrives in.
 *
 * Google sends button data in different places depending on how the app is
 * registered:
 *
 *   - Chat API apps: `action.parameters` (a list) and `common.parameters`
 *     (a map), with input values in `common.formInputs`.
 *   - Workspace add-on apps: `commonEventObject.parameters` and
 *     `commonEventObject.formInputs`. `chat.buttonClickedPayload` carries only
 *     the space, the message and the dialog fields, never an `action`.
 *
 * https://developers.google.com/workspace/chat/api/reference/rest/v1/Event
 * https://developers.google.com/workspace/add-ons/concepts/event-objects
 */

import { createHash } from 'node:crypto';

const CLICK_SEGMENT = '/clicks/';

export interface CardClickAction {
  actionMethodName?: string;
  function?: string;
  parameters?: Array<{ key: string; value: string }>;
}

export interface CardFormInput {
  name: string;
  values: string[];
}

export interface CardClickMessage {
  intent: string;
  text: string;
  paramCount: number;
  formInputCount: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Merge the button's parameters from the list form and the map form. Chat API
 * apps send both with the same content, so a key already in the list wins.
 */
export function readCardClickAction(
  rawAction: unknown,
  common: unknown
): CardClickAction {
  const action = asRecord(rawAction) as CardClickAction | undefined;
  const commonRecord = asRecord(common);
  const parameters = Array.isArray(action?.parameters)
    ? [...action.parameters]
    : [];
  const seen = new Set(parameters.map(parameter => parameter.key));
  for (const [key, value] of Object.entries(
    asRecord(commonRecord?.parameters) ?? {}
  )) {
    if (typeof value === 'string' && !seen.has(key)) {
      parameters.push({ key, value });
    }
  }
  const invokedFunction = commonRecord?.invokedFunction;
  const actionMethodName =
    action?.actionMethodName ??
    (typeof invokedFunction === 'string' ? invokedFunction : undefined);
  return {
    ...(action?.function ? { function: action.function } : {}),
    ...(actionMethodName ? { actionMethodName } : {}),
    parameters,
  };
}

function pad(value: unknown): string {
  return String(typeof value === 'number' ? value : 0).padStart(2, '0');
}

function epochToIso(value: unknown): string | undefined {
  const date = new Date(Number(value));
  return value === undefined || value === null || Number.isNaN(date.getTime())
    ? undefined
    : date.toISOString();
}

/** One input widget's value(s). Google uses a different key per widget type. */
function readInputValues(input: Record<string, unknown>): string[] {
  const strings = asRecord(input.stringInputs)?.value;
  if (Array.isArray(strings)) {
    return strings.filter(
      (value): value is string => typeof value === 'string' && value !== ''
    );
  }
  // Pickers report the chosen wall-clock value as if it were UTC, so the ISO
  // string is cut before the zone rather than converted.
  const dateTime = asRecord(input.dateTimeInput);
  if (dateTime) {
    const iso = epochToIso(dateTime.msSinceEpoch);
    if (!iso) return [];
    if (dateTime.hasDate === false) return [iso.slice(11, 16)];
    if (dateTime.hasTime === false) return [iso.slice(0, 10)];
    return [iso.slice(0, 16)];
  }
  const date = asRecord(input.dateInput);
  if (date) {
    const iso = epochToIso(date.msSinceEpoch);
    return iso ? [iso.slice(0, 10)] : [];
  }
  const time = asRecord(input.timeInput);
  return time ? [`${pad(time.hours)}:${pad(time.minutes)}`] : [];
}

/** Values from the card's input widgets. Widgets left empty are omitted. */
export function readCardFormInputs(common: unknown): CardFormInput[] {
  const formInputs = asRecord(asRecord(common)?.formInputs) ?? {};
  return Object.entries(formInputs).flatMap(([name, rawInput]) => {
    const input = asRecord(rawInput);
    if (!input) return [];
    // Apps Script nests every input under an empty-string key.
    const values = readInputValues(asRecord(input['']) ?? input);
    return values.length > 0 ? [{ name, values }] : [];
  });
}

/**
 * The user message the agent receives for a click. Form values are typed by
 * the user, so they are JSON-encoded on their own lines: a value containing a
 * newline or `intent=` cannot pass for a button parameter.
 */
export function cardClickMessageText(
  action: CardClickAction,
  formInputs: CardFormInput[] = []
): CardClickMessage {
  const parameters = action.parameters ?? [];
  const intent =
    parameters.find(parameter => parameter.key === 'intent')?.value ??
    action.actionMethodName ??
    'unspecified';
  const otherParameters = parameters
    .filter(parameter => parameter.key !== 'intent')
    .map(parameter => ` ${parameter.key}=${parameter.value}`)
    .join('');
  const formLines = formInputs.map(
    ({ name, values }) =>
      `\n[input] ${name}=${JSON.stringify(
        values.length === 1 ? values[0] : values
      )}`
  );
  return {
    intent,
    text: `[button] intent=${intent}${otherParameters}${formLines.join('')}`,
    paramCount: parameters.length,
    formInputCount: formInputs.length,
  };
}

/**
 * A name that identifies this click, not the card it was made on.
 *
 * The router keys deduplication, workspace deferral and job promotion on the
 * message name. Reusing the card's name made every later click on that card
 * look like a redelivery of the first. A Pub/Sub redelivery repeats the event
 * verbatim, so hashing its time, user and content still catches those.
 */
export function cardClickMessageName(
  cardMessageName: string | undefined,
  eventTime: string,
  userName: string,
  text: string
): string {
  const digest = createHash('sha256')
    .update([eventTime, userName, text].join('\0'))
    .digest('hex')
    .slice(0, 32);
  return `${cardMessageName || 'card'}${CLICK_SEGMENT}${digest}`;
}

/** The card's own message name for a click; any other name is unchanged. */
export function clickedCardMessageName(messageName: string): string {
  return messageName.split(CLICK_SEGMENT, 1)[0];
}
