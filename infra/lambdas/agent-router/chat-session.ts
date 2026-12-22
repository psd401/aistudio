/**
 * chat-session.ts — titles for Google Chat sessions.
 *
 * With Agentic features on, each thread in a person's direct message is a
 * session with a title and an icon in Chat's Recent list. Left alone, the title
 * is the whole first message. The agent writes a short one with its first reply
 * (see infra/agent-image/chat_title.py) and the router sets it here.
 *
 * https://developers.google.com/workspace/chat/sessions
 */

const MAX_TITLE_CHARS = 80;

/** Chat draws only some Material icons and shows `notes` for the rest. */
const SESSION_ICONS: ReadonlySet<string> = new Set([
  'bar_chart',
  'calendar_month',
  'checklist',
  'code',
  'description',
  'group',
  'image',
  'lightbulb',
  'mail',
  'notes',
  'school',
  'search',
]);

export interface ChatSessionTitle {
  title: string;
  icon: string;
}

export interface SessionThreadUpdate {
  method: 'PATCH';
  url: string;
  body: Record<string, unknown>;
}

/** Read what the agent image reported. Undefined when it wrote no usable title. */
export function readChatSessionTitle(value: unknown): ChatSessionTitle | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const { title, icon } = value as Record<string, unknown>;
  if (typeof title !== 'string') return undefined;
  const words = title.replace(/\s+/g, ' ').trim();
  if (!words) return undefined;
  return {
    title: Array.from(words).slice(0, MAX_TITLE_CHARS).join(''),
    icon: typeof icon === 'string' && SESSION_ICONS.has(icon) ? icon : 'notes',
  };
}

/**
 * Whether this message opened its thread. Chat names a message
 * `<thread id>.<message id>`, and the two are equal for the first one.
 */
export function startsThread(
  messageName: string | undefined,
  threadName: string | undefined
): boolean {
  const thread = threadName?.split('/').pop();
  const message = messageName?.split('/').pop();
  return Boolean(thread) && message === `${thread}.${thread}`;
}

/** Updating `thread_metadata` replaces both fields, so both are always sent. */
export function sessionTitleUpdate(
  threadName: string,
  { title, icon }: ChatSessionTitle
): SessionThreadUpdate {
  return {
    method: 'PATCH',
    url: `https://chat.googleapis.com/v1/${threadName}?updateMask=thread_metadata`,
    body: {
      threadMetadata: { title, icon: { materialIcon: { name: icon } } },
    },
  };
}
