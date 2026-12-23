'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, expect, it } = require('bun:test');
const { MAX_SCHEDULES, renderScheduleCard, saveCard } = require('./card');

const schedule = (overrides) => ({
  scheduleId: 'one',
  name: 'Morning brief',
  description: 'At 6:30 AM, Monday through Friday',
  timezone: 'America/Los_Angeles',
  enabled: true,
  nextRuns: ['2026-12-23T06:30:00-08:00'],
  lastRunAt: '2026-12-22T14:30:00.000Z',
  lastRunStatus: 'success',
  failing: false,
  ...overrides,
});
const card = (schedules) => renderScheduleCard(schedules).cardsV2[0].card;
const titles = (value) =>
  value.sections.map(({ widgets }) => widgets[0].decoratedText?.text);

describe('schedules card', () => {
  it('shows when a schedule runs, how it went, and what can be done', () => {
    const [{ widgets }] = card([schedule()]).sections;
    expect(widgets[0].decoratedText.text).toBe('<b>Morning brief</b>');
    expect(widgets[1].textParagraph.text).toBe(
      'Next: Wed, Dec 23, 6:30 AM<br>Last run worked, Tue, Dec 22, 6:30 AM',
    );
    const { buttons } = widgets[2].buttonList;
    expect(buttons.map(({ text }) => text)).toEqual(['Run now', 'Pause', 'Change']);
    expect(buttons[1].onClick.action).toEqual({
      function: 'psd-agent',
      parameters: [
        { key: 'intent', value: 'schedule_pause' },
        { key: 'schedule_id', value: 'one' },
      ],
    });
  });

  it('puts failing schedules first and paused ones last', () => {
    const value = card([
      schedule({ name: 'Paused', enabled: false, nextRuns: [], failing: true }),
      schedule({ name: 'Later', nextRuns: ['2026-12-24T06:30:00-08:00'] }),
      schedule({ name: 'Sooner' }),
      schedule({ name: 'Broken', failing: true, lastRunStatus: 'error' }),
    ]);
    expect(titles(value)).toEqual(
      ['Broken', 'Sooner', 'Later', 'Paused'].map((name) => `<b>${name}</b>`),
    );
    expect(value.header.subtitle).toBe('4 schedules, 1 paused');
    expect(value.sections[0].widgets[1].textParagraph.text).toContain('Keeps failing');
    expect(value.sections[3].widgets[2].buttonList.buttons[1].text).toBe('Resume');
  });

  it('puts a schedule that waits for a sign-in first and offers to resume it', () => {
    const value = card([
      schedule({ name: 'Fine' }),
      schedule({
        name: 'Waiting',
        nextRuns: [],
        signInNeeded: { service: 'Plaud', paused: true },
      }),
      schedule({ name: 'Partial', signInNeeded: { service: 'Canva', paused: false } }),
    ]);
    expect(titles(value)[0]).toBe('<b>Waiting</b>');
    expect(value.header.subtitle).toBe('3 schedules, 1 paused');
    expect(value.sections[0].widgets[1].textParagraph.text).toContain(
      'Paused until you sign in to Plaud',
    );
    expect(value.sections[0].widgets[2].buttonList.buttons[1].text).toBe('Resume');
  });

  it('says so when a run is missing or unreadable', () => {
    const text = (overrides) =>
      card([schedule(overrides)]).sections[0].widgets[1].textParagraph.text;
    expect(text({ lastRunAt: null, lastRunStatus: 'never run' })).toContain(
      'Has not run yet',
    );
    expect(text({ lastRunStatus: 'unknown', nextRuns: [] })).toBe(
      'Next run not known<br>Last run not known',
    );
  });

  it('leaves out one-time schedules that are finished, and says so', () => {
    const once = (overrides) =>
      schedule({ schedulerExpression: 'at(2026-07-10T15:00:00)', nextRuns: [], ...overrides });
    const value = card([
      once({ name: 'Finished' }),
      once({ name: 'Failed', lastRunStatus: 'error' }),
      once({ name: 'Upcoming', nextRuns: ['2026-12-24T06:30:00-08:00'] }),
      schedule({ name: 'Daily' }),
    ]);
    expect(titles(value)).toEqual([
      '<b>Daily</b>',
      '<b>Upcoming</b>',
      '<b>Failed</b>',
      undefined,
    ]);
    expect(value.header.subtitle).toBe('3 schedules');
    expect(value.sections.at(-1).widgets[0].textParagraph.text).toBe(
      '1 finished one-time schedule not shown.',
    );
  });

  it('escapes names and stays within the size of one message', () => {
    const many = Array.from({ length: 40 }, () =>
      schedule({
        scheduleId: 'a'.repeat(64),
        name: `<a href="https://example.test">${'é'.repeat(256)}`,
        description: 'x'.repeat(2_000),
      }),
    );
    const payload = renderScheduleCard(many);
    const { sections } = payload.cardsV2[0].card;
    expect(sections).toHaveLength(MAX_SCHEDULES + 1);
    expect(sections[0].widgets[0].decoratedText.text).toContain('&lt;a href');
    expect(sections.at(-1).widgets[0].textParagraph.text).toContain('25 more');
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThan(28_000);
  });

  it('saves the card where chat_cards.py looks for it', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'card-test-'));
    try {
      const line = saveCard({ cardsV2: [1] }, directory);
      const [, id] = /^<<<CHAT_CARD>>> ([0-9a-f-]{36})$/.exec(line);
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- the test's own temp folder
      const saved = fs.readFileSync(path.join(directory, `psd-card-${id}.json`), 'utf8');
      expect(JSON.parse(saved)).toEqual({ cardsV2: [1] });
    } finally {
      fs.rmSync(directory, { recursive: true });
    }
  });
});
