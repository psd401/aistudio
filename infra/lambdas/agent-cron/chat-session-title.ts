/**
 * The title of the Chat session a scheduled post opens: the schedule's name and
 * the day, so each run of the same brief can be told apart in the list.
 *
 * https://developers.google.com/workspace/chat/sessions
 */

const MAX_NAME_CHARS = 60;

const DAY = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  month: 'short',
  day: 'numeric',
});

export function scheduledSessionTitle(
  threadName: string,
  scheduleName: string,
  now: Date = new Date(),
): { url: string; body: Record<string, unknown> } {
  const name = Array.from(scheduleName.replace(/\s+/g, ' ').trim())
    .slice(0, MAX_NAME_CHARS)
    .join('');
  return {
    url: `https://chat.googleapis.com/v1/${threadName}?updateMask=thread_metadata`,
    body: {
      threadMetadata: {
        title: `${name || 'Scheduled update'} · ${DAY.format(now)}`,
        icon: { materialIcon: { name: 'calendar_month' } },
      },
    },
  };
}
