/**
 * whats-new.ts — a one-time "New:" line under a person's next answer.
 *
 * Each person sees it once per version, in their own direct message only. The
 * full list is in the psd-whats-new skill, which answers "what's new?". To
 * announce something, add a dated section there and change both values here.
 */

import { RICH_ENVELOPE_OPEN } from './rich-envelope';

/** The newest date in agent-image/skills/psd-whats-new/SKILL.md. */
export const WHATS_NEW_VERSION = '2026-12-22';

const WHATS_NEW_NOTE =
  'you can run up to three chats at once, and there are three new commands: ' +
  '`/schedules`, `/ideas` and `/wish`. Ask me "what\'s new?" for more.';

/** Leaves room for the note, which a cut-off reply would lose. */
const MAX_REPLY_CHARS = 8_000;

export interface WhatsNewReader {
  createdAt?: string;
  whatsNewSeen?: string;
}

/**
 * The reply with the note under it, or unchanged. `claim` records that this
 * person has seen this version and returns false if another chat was first.
 */
export async function withWhatsNew(
  reply: string,
  reader: WhatsNewReader,
  markdown: boolean,
  claim: (version: string) => Promise<boolean>
): Promise<string> {
  const isCard = reply.includes(RICH_ENVELOPE_OPEN);
  // To somebody who started that day or later, nothing here is new.
  const isNewPerson = (reader.createdAt ?? '') > WHATS_NEW_VERSION;
  if (
    !reply.trim() ||
    isCard ||
    isNewPerson ||
    reply.length > MAX_REPLY_CHARS ||
    (reader.whatsNewSeen ?? '') >= WHATS_NEW_VERSION ||
    !(await claim(WHATS_NEW_VERSION))
  ) {
    return reply;
  }
  const label = markdown ? '**New:**' : '*New:*';
  return `${reply.trimEnd()}\n\n${label} ${WHATS_NEW_NOTE}`;
}
