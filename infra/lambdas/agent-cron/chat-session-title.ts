/**
 * The title of the Chat session a scheduled post opens: the schedule's name, plus
 * the day where every run opens its own session, so they can be told apart.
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
  /** Null when all runs share one session. */
  now: Date | null,
): { url: string; body: Record<string, unknown> } {
  const name = Array.from(scheduleName.replace(/\s+/g, ' ').trim())
    .slice(0, MAX_NAME_CHARS)
    .join('');
  return {
    url: `https://chat.googleapis.com/v1/${threadName}?updateMask=thread_metadata`,
    body: {
      threadMetadata: {
        title: [name || 'Scheduled update', now && DAY.format(now)]
          .filter(Boolean)
          .join(' · '),
        icon: { materialIcon: { name: 'calendar_month' } },
      },
    },
  };
}
