'use strict';

/**
 * The owner's schedules as a Google Chat card, with buttons to act on each one.
 * The card is saved to a file and the agent prints only its marker line, which
 * chat_cards.py swaps for the card.
 *
 * A click comes back to the agent as `[button] intent=schedule_pause
 * schedule_id=...`; SKILL.md says what to do with it.
 */

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

/** Keeps the card well inside Chat's limits on size and widgets. */
const MAX_SCHEDULES = 15;
const MAX_NAME_CHARS = 100;
const MAX_DESCRIPTION_CHARS = 200;

const LAST_RUN = {
  success: 'worked',
  error: 'failed',
  deferred: 'ran, but the message is still waiting to be delivered',
  skipped: 'was skipped',
  promoted: 'moved to a background job',
};

/** Chat reads card text as HTML. */
function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function shorten(text, limit) {
  const characters = Array.from(String(text));
  return escapeHtml(
    characters.length > limit
      ? `${characters.slice(0, limit - 1).join('')}…`
      : characters.join(''),
  );
}

function formatTime(iso, timeZone) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const options = {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  };
  try {
    return date.toLocaleString('en-US', { ...options, timeZone });
  } catch {
    return date.toLocaleString('en-US', {
      ...options,
      timeZone: 'America/Los_Angeles',
    });
  }
}

function nextRunText(schedule) {
  if (schedule.enabled === false) return 'Paused';
  const next = Array.isArray(schedule.nextRuns) ? schedule.nextRuns[0] : null;
  const time = next ? formatTime(next, schedule.timezone) : null;
  return time ? `Next: ${time}` : 'Next run not known';
}

function lastRunText(schedule) {
  if (schedule.lastRunStatus === 'never run') return 'Has not run yet';
  const outcome = LAST_RUN[schedule.lastRunStatus];
  const time = schedule.lastRunAt
    ? formatTime(schedule.lastRunAt, schedule.timezone)
    : null;
  if (!outcome || !time) return 'Last run not known';
  const text = `Last run ${outcome}, ${time}`;
  return schedule.failing ? `<b>Keeps failing.</b> ${text}` : text;
}

function button(text, intent, scheduleId) {
  return {
    text,
    onClick: {
      action: {
        function: 'psd-agent',
        parameters: [
          { key: 'intent', value: intent },
          { key: 'schedule_id', value: String(scheduleId) },
        ],
      },
    },
  };
}

function scheduleSection(schedule) {
  const id = schedule.scheduleId;
  const paused = schedule.enabled === false;
  return {
    widgets: [
      {
        decoratedText: {
          text: `<b>${shorten(schedule.name || 'Untitled', MAX_NAME_CHARS)}</b>`,
          bottomLabel: shorten(schedule.description || '', MAX_DESCRIPTION_CHARS),
          wrapText: true,
        },
      },
      {
        textParagraph: {
          text: `${nextRunText(schedule)}<br>${lastRunText(schedule)}`,
        },
      },
      {
        buttonList: {
          buttons: [
            button('Run now', 'schedule_run_now', id),
            paused
              ? button('Resume', 'schedule_resume', id)
              : button('Pause', 'schedule_pause', id),
            button('Change', 'schedule_change', id),
          ],
        },
      },
    ],
  };
}

/** `schedules` is what list.js prints: already through renderLastRunStatus. */
function renderScheduleCard(schedules) {
  // What needs attention first, then what runs, then what is paused.
  const rank = (schedule) =>
    schedule.enabled === false ? 2 : schedule.failing ? 0 : 1;
  const nextTime = (schedule) => {
    const time = Date.parse(schedule.nextRuns?.[0] ?? '');
    return Number.isNaN(time) ? Number.MAX_SAFE_INTEGER : time;
  };
  const ordered = [...schedules].sort(
    (a, b) => rank(a) - rank(b) || nextTime(a) - nextTime(b),
  );
  const shown = ordered.slice(0, MAX_SCHEDULES);
  const hidden = ordered.length - shown.length;
  const paused = ordered.filter(({ enabled }) => enabled === false).length;
  const count = `${ordered.length} ${ordered.length === 1 ? 'schedule' : 'schedules'}`;
  const sections = shown.map(scheduleSection);
  if (hidden > 0) {
    sections.push({
      widgets: [
        { textParagraph: { text: `${hidden} more not shown. Ask me for the rest.` } },
      ],
    });
  }
  return {
    cardsV2: [
      {
        cardId: 'psd-schedules',
        card: {
          header: {
            title: 'Your schedules',
            subtitle: paused > 0 ? `${count}, ${paused} paused` : count,
          },
          sections,
        },
      },
    ],
    textFallback: `You have ${count}.`,
  };
}

/** Save the card for chat_cards.py and return the line that stands for it. */
function saveCard(payload, directory = '/tmp') {
  const id = randomUUID();
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed folder and a random UUID
  fs.writeFileSync(
    path.join(directory, `psd-card-${id}.json`),
    JSON.stringify(payload),
    { flag: 'wx', mode: 0o600 },
  );
  return `<<<CHAT_CARD>>> ${id}`;
}

module.exports = { MAX_SCHEDULES, renderScheduleCard, saveCard };
