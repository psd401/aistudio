'use strict';

/**
 * The owner's goals as a Google Chat card. A click comes back to the agent as
 * `[button] intent=goal_pause goal_id=...`; SKILL.md says what to do with it.
 */

const {
  escapeHtml,
  formatTime,
  shorten,
} = require('../psd-schedules/card');

const MAX_GOALS = 10;
const MAX_NAME_CHARS = 100;
const MAX_TEXT_CHARS = 300;

/** What the goal is doing, and whether checks are running. */
function goalState({ enabled, goal, signInNeeded, timezone, nextRuns }) {
  if (goal.status === 'completed') return { running: false, text: 'Done' };
  if (enabled === false) return { running: false, text: 'Paused' };
  if (goal.stopped === 'expired') {
    return { running: false, text: 'Stopped: it reached its end date' };
  }
  if (goal.stopped === 'failing') {
    return { running: false, text: 'Paused: checks keep failing' };
  }
  if (signInNeeded?.paused) {
    return {
      running: false,
      text: `Waiting for you to sign in to ${escapeHtml(signInNeeded.service)}`,
    };
  }
  // The check starts at the first timer fire after the time the agent picked,
  // and only the next few fires are known here. So the later of the two.
  const next = [goal.nextCheckAt, nextRuns?.[0]]
    .filter((time) => !Number.isNaN(Date.parse(time ?? '')))
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
  const time = next ? formatTime(next, timezone) : null;
  return { running: true, text: time ? `Next check: ${time} or soon after` : 'Active' };
}

function button(text, intent, goalId) {
  return {
    text,
    onClick: {
      action: {
        function: 'psd-agent',
        parameters: [
          { key: 'intent', value: intent },
          { key: 'goal_id', value: String(goalId) },
        ],
      },
    },
  };
}

function goalSection(schedule) {
  const { goal, scheduleId: id } = schedule;
  const state = goalState(schedule);
  const ends = formatTime(goal.endsAt, schedule.timezone);
  const lines = [
    `<b>${state.text}</b>`,
    ...(goal.progress ? [shorten(goal.progress, MAX_TEXT_CHARS)] : []),
    ...(state.running && goal.nextStep
      ? [`Next: ${shorten(goal.nextStep, MAX_TEXT_CHARS)}`]
      : []),
    ...(state.running && ends ? [`Ends ${ends}`] : []),
  ];
  const buttons = [
    ...(goal.status === 'completed'
      ? []
      : [
          state.running
            ? button('Pause', 'goal_pause', id)
            : button('Resume', 'goal_resume', id),
        ]),
    button(goal.status === 'completed' ? 'Remove' : 'Stop', 'goal_stop', id),
  ];
  return {
    widgets: [
      {
        decoratedText: {
          text: `<b>${shorten(schedule.name || 'Untitled', MAX_NAME_CHARS)}</b>`,
          bottomLabel: shorten(`Done when: ${goal.doneWhen}`, MAX_TEXT_CHARS),
          wrapText: true,
        },
      },
      { textParagraph: { text: lines.join('<br>') } },
      { buttonList: { buttons } },
    ],
  };
}

function renderGoalCard(goals) {
  const order = (schedule) =>
    schedule.goal.status === 'completed' ? 2 : goalState(schedule).running ? 1 : 0;
  const ordered = [...goals].sort((a, b) => order(a) - order(b));
  const sections = ordered.slice(0, MAX_GOALS).map(goalSection);
  const hidden = ordered.length - sections.length;
  if (hidden > 0) {
    sections.push({
      widgets: [
        { textParagraph: { text: `${hidden} more not shown. Ask me for the rest.` } },
      ],
    });
  }
  const count = `${goals.length} ${goals.length === 1 ? 'goal' : 'goals'}`;
  return {
    cardsV2: [
      {
        cardId: 'psd-goals',
        card: { header: { title: 'Your goals', subtitle: count }, sections },
      },
    ],
    textFallback: `You have ${count}.`,
  };
}

module.exports = { renderGoalCard };
