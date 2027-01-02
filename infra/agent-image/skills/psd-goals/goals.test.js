'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { describe, expect, it } = require('bun:test');
const { renderGoalCard } = require('./card');
const { readCommand } = require('./goals');

const request = (...argv) => readCommand(argv).request;

describe('goals.js', () => {
  it('creates a goal with work-hours checks by default', () => {
    expect(
      request(
        'create', '--name', 'Replies', '--outcome', 'All replied',
        '--done-when', 'Five replies', '--days', '14',
      ),
    ).toEqual({
      operation: 'create',
      name: 'Replies',
      cron: '0 8-16 * * MON-FRI',
      timezone: 'America/Los_Angeles',
      goal: { outcome: 'All replied', doneWhen: 'Five replies', days: 14 },
    });
  });

  it('uses the same default cadence as the web app', () => {
    const source = fs.readFileSync(
      path.join(__dirname, '../../../../lib/agent-schedules/goals.ts'),
      'utf8',
    );
    const cron = /DEFAULT_GOAL_CRON = "([^"]+)"/.exec(source)[1];
    expect(
      request('create', '--name', 'n', '--outcome', 'o', '--done-when', 'd').cron,
    ).toBe(cron);
  });

  it('pauses, resumes, renews and stops', () => {
    const id = ['--goal-id', 'g1'];
    expect(request('pause', ...id)).toEqual({
      operation: 'update', scheduleId: 'g1', enabled: false,
    });
    expect(request('resume', ...id, '--days', '7')).toEqual({
      operation: 'update', scheduleId: 'g1', enabled: true, goal: { days: 7 },
    });
    expect(request('stop', ...id)).toEqual({ operation: 'delete', scheduleId: 'g1' });
  });

  it('records a check, and never lets it name a goal', () => {
    expect(
      request(
        'check', '--progress', '3 of 5', '--next-step', 'Look again',
        '--next-check', '2027-01-06T09:00:00-08:00',
      ),
    ).toEqual({
      operation: 'goal-check',
      progress: '3 of 5',
      nextStep: 'Look again',
      nextCheckAt: '2027-01-06T09:00:00-08:00',
    });
    expect(request('check', '--progress', 'Done', '--done').done).toBe(true);
    expect(() => request('check', '--progress', 'x')).toThrow('--next-step');
    expect(() =>
      request('check', '--progress', 'x', '--done', '--goal-id', 'g1'),
    ).toThrow();
  });

  it('refuses an unknown command, a missing flag and an empty update', () => {
    expect(() => request('constructor')).toThrow('Name a command');
    expect(() => request('pause')).toThrow('--goal-id');
    expect(() => request('update', '--goal-id', 'g1')).toThrow('Nothing to update');
  });
});

describe('goals card', () => {
  const schedule = (overrides = {}, goal = {}) => ({
    scheduleId: 'g1',
    name: 'Replies <all>',
    enabled: true,
    timezone: 'America/Los_Angeles',
    nextRuns: ['2027-01-05T09:00:00-08:00'],
    signInNeeded: null,
    ...overrides,
    goal: {
      outcome: 'All replied',
      doneWhen: 'Five replies',
      status: 'active',
      endsAt: '2027-01-18T17:00:00Z',
      stopped: null,
      ...goal,
    },
  });
  const read = (value) => {
    const [{ widgets }] = renderGoalCard([value]).cardsV2[0].card.sections;
    return {
      title: widgets[0].decoratedText.text,
      text: widgets[1].textParagraph.text,
      buttons: widgets[2].buttonList.buttons.map(({ text }) => text),
    };
  };

  it('shows the later of the timer and the time the agent picked', () => {
    const { title, text, buttons } = read(
      schedule({}, { nextCheckAt: '2027-01-07T17:00:00Z', progress: '3 of 5' }),
    );
    expect(title).toBe('<b>Replies &lt;all&gt;</b>');
    expect(text).toContain('Next check: Thu, Jan 7, 9:00 AM');
    expect(text).toContain('3 of 5');
    expect(buttons).toEqual(['Pause', 'Stop']);
    expect(read(schedule()).text).toContain('Next check: Tue, Jan 5, 9:00 AM');
  });

  it.each([
    ['Paused', schedule({ enabled: false }), ['Resume', 'Stop']],
    ['end date', schedule({}, { stopped: 'expired' }), ['Resume', 'Stop']],
    ['keep failing', schedule({}, { stopped: 'failing' }), ['Resume', 'Stop']],
    ['Done', schedule({ enabled: false }, { status: 'completed' }), ['Remove']],
  ])('says "%s" and offers what makes sense', (text, value, buttons) => {
    expect(read(value).text).toContain(text);
    expect(read(value).buttons).toEqual(buttons);
  });
});

describe('SKILL.md', () => {
  it('has the summary that skill search reads', () => {
    const skill = fs.readFileSync(path.join(__dirname, 'SKILL.md'), 'utf8');
    expect(/^summary: (.+)$/m.exec(skill)[1]).toContain('keep an eye on');
  });
});
