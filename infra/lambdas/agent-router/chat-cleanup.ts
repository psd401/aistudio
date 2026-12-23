/**
 * chat-cleanup.ts — `/cleanup`: pick old sessions on a card and delete them.
 *
 * The router does all of it. No agent turn runs, so the agent never decides what
 * gets deleted and never holds the permission. Three steps, on one card:
 *
 *   1. `/cleanup` lists the person's sessions with checkboxes;
 *   2. "Delete checked" shows what was picked and asks again;
 *   3. "Delete N sessions" deletes them.
 *
 * The web app holds the person's permission and deletes as them
 * (app/api/agent/chat-cleanup). The app's own messages it can't delete come back
 * here. Sessions are threads: https://developers.google.com/workspace/chat/sessions
 */

import type { CardClickAction, CardFormInput } from './card-click';
import { cutToByteBudget } from './chat-text-budget';

export const CLEANUP_COMMAND_ID = '8';
const CLEANUP_COMMAND = '/cleanup';
const CLEANUP_INTENT = 'session-cleanup';
const SESSIONS_INPUT = 'sessions';

const MAX_LISTED = 50;
const MAX_CONFIRM_TITLES = 10;
/** Keeps a full list well inside Chat's 32,000 bytes: each label is sent twice. */
const MAX_LABEL_BYTES = 80;
const HOUR_MS = 60 * 60 * 1000;
/** A session used this recently may still have a turn running. */
const RECENT_MS = HOUR_MS;
/** Untouched for this long, a session starts out checked. */
const OLD_MS = 7 * 24 * HOUR_MS;
const APP_DELETE_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];

type JsonRecord = Record<string, unknown>;

export interface CleanupSession {
  thread: string;
  lastActive: string;
  firstText: string;
}

export type CleanupStep =
  | { step: 'list' }
  | { step: 'confirm'; asOf: string; picked: PickedSession[] }
  | { step: 'delete'; asOf: string; threadIds: string[] }
  | { step: 'cancel' };

interface PickedSession {
  id: string;
  label: string;
}

export interface CleanupDependencies {
  /** One signed call to /api/agent/chat-cleanup for this person. */
  callApp: (body: JsonRecord) => Promise<JsonRecord>;
  /** A Chat API call as the app. */
  request: (input: {
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    url: string;
    body?: JsonRecord;
  }) => Promise<JsonRecord>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  warn: (message: string, error: unknown) => void;
}

export interface CleanupTarget {
  space: string;
  /** The thread the command or the card is in. Never offered or deleted. */
  thread?: string;
  /** The card to change. Absent for the command, which posts a new one. */
  cardMessage?: string;
}

/** Whether a message is `/cleanup`, registered in Google's console or typed. */
export function isCleanupCommand(message: {
  text?: string;
  argumentText?: string;
  slashCommand?: { commandId: string };
}): boolean {
  if (message.slashCommand) {
    return message.slashCommand.commandId === CLEANUP_COMMAND_ID;
  }
  const typed = (message.argumentText ?? message.text ?? '').trim();
  return typed.toLowerCase() === CLEANUP_COMMAND;
}

/** The step a button stands for, or undefined when it is some other button. */
export function readCleanupClick(
  action: CardClickAction | undefined,
  formInputs: CardFormInput[] = []
): CleanupStep | undefined {
  const values = new Map(
    (action?.parameters ?? []).map(({ key, value }) => [key, value])
  );
  if (values.get('intent') !== CLEANUP_INTENT) return undefined;
  const asOf = values.get('asOf') ?? '';
  switch (values.get('step')) {
    case 'confirm':
      return {
        step: 'confirm',
        asOf,
        picked: formInputs
          .filter(({ name }) => name === SESSIONS_INPUT)
          .flatMap(({ values: chosen }) => chosen)
          .map(readPicked),
      };
    case 'delete':
      return {
        step: 'delete',
        asOf,
        threadIds: (values.get('threads') ?? '').split(',').filter(Boolean),
      };
    case 'cancel':
      return { step: 'cancel' };
    default:
      return { step: 'list' };
  }
}

/** A checkbox carries `<thread id> <label>`, so step 2 can name what was picked. */
function readPicked(value: string): PickedSession {
  const space = value.indexOf(' ');
  return space < 0
    ? { id: value, label: 'Untitled session' }
    : { id: value.slice(0, space), label: value.slice(space + 1) };
}

function escapeCardText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function count(sessions: number): string {
  return sessions === 1 ? '1 session' : `${sessions} sessions`;
}

function button(
  text: string,
  parameters: Record<string, string>,
  type?: 'FILLED'
): JsonRecord {
  return {
    text,
    ...(type ? { type } : {}),
    onClick: {
      action: {
        function: 'psd-agent',
        parameters: Object.entries({
          intent: CLEANUP_INTENT,
          ...parameters,
        }).map(([key, value]) => ({ key, value })),
      },
    },
  };
}

function card(text: string, widgets: JsonRecord[] = []): JsonRecord {
  return {
    cardsV2: [
      {
        cardId: 'session-cleanup',
        card: {
          header: { title: 'Clean up old sessions' },
          sections: [{ widgets: [{ textParagraph: { text } }, ...widgets] }],
        },
      },
    ],
  };
}

function buttons(...list: JsonRecord[]): JsonRecord {
  return { buttonList: { buttons: list } };
}

function consentCard(url: string): JsonRecord {
  return card(
    'Google Chat lets only you delete the messages you wrote. Allow it once, ' +
      'then send <b>/cleanup</b> again.',
    [buttons({ text: 'Allow', type: 'FILLED', onClick: { openLink: { url } } })]
  );
}

function sessionLabel(title: string, lastActive: string): string {
  const words = title.replace(/\s+/g, ' ').trim() || 'Untitled session';
  const cut = cutToByteBudget(words, MAX_LABEL_BYTES);
  const short = cut === words ? words : `${cut}…`;
  const date = new Date(lastActive).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'America/Los_Angeles',
  });
  return `${short} (${date})`;
}

function threadId(thread: string): string {
  return thread.split('/').pop() ?? '';
}

/** Session titles by thread. Empty when Chat can't say: the list still works. */
async function sessionTitles(
  space: string,
  { request, warn }: CleanupDependencies
): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  let pageToken = '';
  try {
    do {
      const query = new URLSearchParams({
        pageSize: '1000',
        ...(pageToken ? { pageToken } : {}),
      });
      const page = await request({
        method: 'GET',
        url: `https://chat.googleapis.com/v1/${space}/threads?${query}`,
      });
      const threads = Array.isArray(page.threads) ? page.threads : [];
      for (const { name, threadMetadata } of threads as Array<{
        name?: string;
        threadMetadata?: { title?: string };
      }>) {
        if (name && threadMetadata?.title) titles.set(name, threadMetadata.title);
      }
      pageToken =
        typeof page.nextPageToken === 'string' ? page.nextPageToken : '';
    } while (pageToken);
  } catch (error) {
    warn('Session titles could not be read for cleanup', error);
  }
  return titles;
}

async function listCard(
  target: CleanupTarget,
  dependencies: CleanupDependencies
): Promise<JsonRecord> {
  const answer = await dependencies.callApp({
    action: 'list',
    space: target.space,
  });
  if (typeof answer.url === 'string') return consentCard(answer.url);
  const now = dependencies.now();
  const sessions = (answer.sessions as CleanupSession[]).filter(
    ({ thread, lastActive }) =>
      thread !== target.thread && now - Date.parse(lastActive) > RECENT_MS
  );
  if (sessions.length === 0) {
    return card(
      'There is nothing to clean up. Sessions used in the last hour are not listed.'
    );
  }
  const titles = await sessionTitles(target.space, dependencies);
  const listed = sessions.slice(0, MAX_LISTED);
  const more =
    sessions.length > listed.length
      ? ` These are the ${listed.length} oldest of ${sessions.length}.`
      : '';
  return card(
    'Check the sessions to delete. The ones you have not used for a week are ' +
      `already checked.${more}`,
    [
      {
        selectionInput: {
          name: SESSIONS_INPUT,
          label: 'Sessions',
          type: 'CHECK_BOX',
          items: listed.map(({ thread, lastActive, firstText }) => {
            const label = sessionLabel(
              titles.get(thread) ?? firstText,
              lastActive
            );
            return {
              text: label,
              value: `${threadId(thread)} ${label}`,
              selected: now - Date.parse(lastActive) > OLD_MS,
            };
          }),
        },
      },
      buttons(
        button(
          'Delete checked',
          { step: 'confirm', asOf: new Date(now).toISOString() },
          'FILLED'
        ),
        button('Cancel', { step: 'cancel' })
      ),
    ]
  );
}

function confirmCard(asOf: string, picked: PickedSession[]): JsonRecord {
  if (picked.length === 0) {
    return card('No sessions were checked, so nothing was deleted.', [
      buttons(button('Show the list again', { step: 'list' })),
    ]);
  }
  const titles = picked
    .slice(0, MAX_CONFIRM_TITLES)
    .map(({ label }) => `• ${escapeCardText(label)}`);
  const rest = picked.length - titles.length;
  if (rest > 0) titles.push(`• and ${rest} more`);
  return card(
    `<b>Delete ${count(picked.length)}?</b> You can't undo this.<br><br>` +
      `${titles.join('<br>')}<br><br>` +
      'This removes them from Google Chat. Your agent keeps its own notes of ' +
      'past chats, so it may still remember them.',
    [
      buttons(
        button(
          `Delete ${count(picked.length)}`,
          { step: 'delete', asOf, threads: picked.map(({ id }) => id).join(',') },
          'FILLED'
        ),
        button('Cancel', { step: 'cancel' })
      ),
    ]
  );
}

function statusOf(error: unknown): number | undefined {
  const { status, code, response } = (error ?? {}) as {
    status?: unknown;
    code?: unknown;
    response?: { status?: unknown };
  };
  const value = Number(response?.status ?? status ?? code);
  return Number.isInteger(value) ? value : undefined;
}

async function deleteAppMessage(
  name: string,
  { request, sleep }: CleanupDependencies
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await request({
        method: 'DELETE',
        url: `https://chat.googleapis.com/v1/${name}`,
      });
      return;
    } catch (error) {
      const status = statusOf(error);
      if (status === 404) return;
      const delay = APP_DELETE_RETRY_DELAYS_MS[attempt];
      if (status !== 429 || delay === undefined) throw error;
      await sleep(delay);
    }
  }
}

type DeletionOutcome = 'deleted' | 'in-use' | 'failed' | 'needs-consent';

async function deleteSession(
  target: CleanupTarget,
  asOf: string,
  id: string,
  dependencies: CleanupDependencies
): Promise<DeletionOutcome> {
  const thread = `${target.space}/threads/${id}`;
  if (thread === target.thread) return 'in-use';
  try {
    const result = await dependencies.callApp({
      action: 'delete',
      space: target.space,
      thread,
      unchangedSince: asOf,
    });
    if (result.status === 'needs-consent') return 'needs-consent';
    if (result.status === 'in-use') return 'in-use';
    for (const name of result.appMessages as string[]) {
      await deleteAppMessage(name, dependencies);
    }
    return result.status === 'deleted' ? 'deleted' : 'failed';
  } catch (error) {
    dependencies.warn('A session could not be deleted', error);
    return 'failed';
  }
}

async function deleteSessions(
  target: CleanupTarget,
  asOf: string,
  threadIds: string[],
  dependencies: CleanupDependencies
): Promise<JsonRecord> {
  const outcomes: DeletionOutcome[] = [];
  // One at a time: Google allows about one write a second in a space.
  for (const id of threadIds) {
    const outcome = await deleteSession(target, asOf, id, dependencies);
    if (outcome === 'needs-consent') return listCard(target, dependencies);
    outcomes.push(outcome);
  }
  const total = (outcome: DeletionOutcome) =>
    outcomes.filter(item => item === outcome).length;
  const lines = [`Deleted ${count(total('deleted'))}.`];
  if (total('in-use') > 0) {
    lines.push(`Kept ${count(total('in-use'))} used since you opened the list.`);
  }
  if (total('failed') > 0) {
    lines.push(
      `${count(total('failed'))} could not be fully deleted. Try again later.`
    );
  }
  return card(lines.join('<br>'), [
    buttons(button('Look for more', { step: 'list' })),
  ]);
}

async function showCard(
  target: CleanupTarget,
  body: JsonRecord,
  { request }: CleanupDependencies
): Promise<void> {
  if (target.cardMessage) {
    await request({
      method: 'PATCH',
      url: `https://chat.googleapis.com/v1/${target.cardMessage}?updateMask=cardsV2`,
      body,
    });
    return;
  }
  await request({
    method: 'POST',
    url:
      `https://chat.googleapis.com/v1/${target.space}/messages` +
      '?messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD',
    body: {
      ...body,
      ...(target.thread ? { thread: { name: target.thread } } : {}),
    },
  });
}

/** Do one step and show the result on the card. Says so when the step fails. */
export async function runCleanupStep(
  target: CleanupTarget,
  step: CleanupStep,
  dependencies: CleanupDependencies
): Promise<void> {
  let body: JsonRecord;
  try {
    switch (step.step) {
      case 'cancel':
        body = card('Nothing was deleted.');
        break;
      case 'confirm':
        body = confirmCard(step.asOf, step.picked);
        break;
      case 'delete':
        await showCard(
          target,
          card(`Deleting ${count(step.threadIds.length)}…`),
          dependencies
        );
        body = await deleteSessions(
          target,
          step.asOf,
          step.threadIds,
          dependencies
        );
        break;
      default:
        body = await listCard(target, dependencies);
    }
  } catch (error) {
    dependencies.warn('Session cleanup step failed', error);
    body = card('Something went wrong, so I stopped. Send /cleanup to try again.');
  }
  await showCard(target, body, dependencies);
}
