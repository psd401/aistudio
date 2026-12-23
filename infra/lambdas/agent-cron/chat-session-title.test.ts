import { describe, expect, test } from 'bun:test';
import { scheduledSessionTitle } from './chat-session-title';

const THREAD = 'spaces/dm/threads/t1';

describe('scheduledSessionTitle', () => {
  test('names the schedule and the Pacific day', () => {
    // 6 AM UTC on the 23rd is still the evening of the 22nd in Gig Harbor.
    const update = scheduledSessionTitle(
      THREAD,
      ' Morning  brief ',
      new Date('2026-12-23T06:00:00Z'),
    );
    expect(update.url).toBe(
      `https://chat.googleapis.com/v1/${THREAD}?updateMask=thread_metadata`,
    );
    expect(update.body).toEqual({
      threadMetadata: {
        title: 'Morning brief · Dec 22',
        icon: { materialIcon: { name: 'calendar_month' } },
      },
    });
  });

  test('leaves the day out when every run shares the session', () => {
    const { body } = scheduledSessionTitle(THREAD, 'Morning brief', null);
    expect(body).toMatchObject({ threadMetadata: { title: 'Morning brief' } });
  });

  test('has a title even when the schedule has no name', () => {
    const { body } = scheduledSessionTitle(
      THREAD,
      '  ',
      new Date('2026-12-22T20:00:00Z'),
    );
    expect(JSON.stringify(body)).toContain('Scheduled update · Dec 22');
  });
});
