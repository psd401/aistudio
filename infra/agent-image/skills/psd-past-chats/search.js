#!/usr/bin/env node
/**
 * psd-past-chats — finds the owner's earlier direct-message chats.
 *
 *   node search.js --query "<words>" [--since YYYY-MM-DD] [--limit <1-10>]
 *   node search.js --open <chat> [--at <message>]
 *
 * Reads OpenClaw's own transcript database, read-only. Two rules keep it to
 * what the owner alone has read:
 *
 *   - It runs only while every running turn is the owner's own direct message.
 *     agentcore_wrapper.py says so in PRIVATE_TURNS_PATH (see private_turns.py).
 *   - It leaves out any chat that ever carried the shared-space or consultation
 *     header that the wrapper puts above such messages.
 */

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const PRIVATE_TURNS_PATH = '/run/psd-agent-turns/private.json';
const AGENTS_DIR = '/home/node/.openclaw/agents';

// _frame_user_message in agentcore_wrapper.py writes these three.
const CALLER_HEADER = '[caller:';
const NOT_PRIVATE_HEADERS = ['[audience:', '[cross-user-invocation:'];
// Messages from shared spaces carried no header before late July 2026. A chat
// always stays in one place, so one later message settles the whole chat.
const HEADERS_RELIABLE_FROM = Date.parse('2026-08-15T00:00:00-07:00');

const MATCHES_PER_CHAT = 3;
const EXCERPT_CHARS = 300;
const OPEN_BEFORE = 4;
const OPEN_AFTER = 8;
const OPEN_MESSAGE_CHARS = 2000;

const STOP_WORDS = new Set(
  ('a about all an and are as at be but by can chat did do find for from had has have how i in is it ' +
    'me my of on or our talked that the there this to us was we were what when where which who with you')
    .split(' ')
);

class SearchError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function runningConversations(file) {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed path, or a test's own directory
    const { conversations } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(conversations)) return conversations;
  } catch {
    // Missing or unreadable means no.
  }
  throw new SearchError(
    'not_private',
    'Past chats can only be searched from a direct message with your own agent, ' +
      'and not while a message in a shared space is also being answered.'
  );
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n');
}

/** What the person typed, without the lines the platform puts above it. */
function withoutHeaders(text) {
  const caller = text.indexOf(CALLER_HEADER);
  if (caller < 0) return text.trim();
  const body = text.indexOf('\n\n', caller);
  return body < 0 ? '' : text.slice(body + 2).trim();
}

const TITLE_LINE = /^[ \t`*]*<<<CHAT_TITLE>>>(.*)$/m;

function databases(agentsDir) {
  let agents;
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed path, or a test's own directory
    agents = fs.readdirSync(agentsDir);
  } catch {
    return [];
  }
  return agents
    .map(agent => path.join(agentsDir, agent, 'agent', 'openclaw-agent.sqlite'))
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed path, or a test's own directory
    .filter(file => fs.existsSync(file));
}

function eventJson(row) {
  const raw = row.event_json ?? zlib.zstdDecompressSync(row.event_zstd).toString('utf8');
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function openDatabase(file) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

/** The message in one transcript row, or null when it holds no words. */
function readMessage(row) {
  const event = eventJson(row);
  const message = event?.type === 'message' ? event.message : null;
  if (message?.role !== 'user' && message?.role !== 'assistant') return null;
  const text = messageText(message.content);
  if (!text.trim()) return null;
  return {
    at: Number(message.timestamp) || Number(row.created_at),
    who: message.role === 'user' ? 'you' : 'agent',
    text,
  };
}

/** Keep the words of a message, and what it says about the chat it is in. */
function addMessage(chat, { at, who, text }) {
  let shown = text;
  if (who === 'you') {
    if (NOT_PRIVATE_HEADERS.some(header => text.includes(header))) chat.shared = true;
    if (text.includes(CALLER_HEADER) && at >= HEADERS_RELIABLE_FROM) chat.confirmed = true;
    shown = withoutHeaders(text);
  } else {
    const title = TITLE_LINE.exec(text);
    if (title) {
      chat.title = title[1].split('|')[0].trim() || chat.title;
      shown = text.replace(TITLE_LINE, '').trim();
    }
  }
  if (shown) chat.messages.push({ at, who, text: shown });
}

/** Every private chat in one database, with its messages in order. */
function readChats(file, running) {
  const db = openDatabase(file);
  const chats = new Map();
  try {
    const rows = db
      .prepare(
        `SELECT w.session_key, e.session_id, e.seq, e.created_at, e.event_json, e.event_zstd
           FROM transcript_events e JOIN session_windows w ON w.session_id = e.session_id
          ORDER BY w.created_at, e.session_id, e.seq`
      )
      .iterate();
    for (const row of rows) {
      const message = readMessage(row);
      if (!message) continue;
      const key = row.session_key;
      if (!chats.has(key)) {
        chats.set(key, { key, messages: [], title: undefined, shared: false, confirmed: false });
      }
      addMessage(chats.get(key), message);
    }
  } finally {
    db.close();
  }
  return [...chats.values()].filter(
    chat =>
      chat.confirmed &&
      !chat.shared &&
      chat.messages.length > 0 &&
      !running.some(id => chat.key === id || chat.key.endsWith(`:${id}`))
  );
}

function privateChats(options) {
  const running = runningConversations(options.privateTurnsPath ?? PRIVATE_TURNS_PATH);
  return databases(options.agentsDir ?? AGENTS_DIR)
    .flatMap(file => readChats(file, running))
    .map(chat => ({
      ...chat,
      id: crypto.createHash('sha256').update(chat.key).digest('hex').slice(0, 12),
      started: chat.messages[0].at,
      lastActive: chat.messages[chat.messages.length - 1].at,
    }));
}

const pacific = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  dateStyle: 'medium',
  timeStyle: 'short',
});
const when = time => pacific.format(new Date(time));

function words(text) {
  return (
    text
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

/** "routes" also finds "route", and "schedul" finds "schedule". */
function stem(word) {
  return word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word;
}

function queryStems(query) {
  const all = [...new Set(words(query))];
  const useful = all.filter(word => !STOP_WORDS.has(word));
  return [...new Set((useful.length > 0 ? useful : all).map(stem))];
}

function found(stems, text) {
  const present = [...new Set(words(text))];
  return stems.filter(wanted => present.some(word => word.startsWith(wanted)));
}

function excerpt(text, stems) {
  const flat = text.replace(/\s+/g, ' ');
  const lower = flat.toLowerCase();
  const first = stems.map(wanted => lower.indexOf(wanted)).filter(index => index >= 0);
  const start = Math.max(0, (first.length > 0 ? Math.min(...first) : 0) - 80);
  const cut = flat.slice(start, start + EXCERPT_CHARS).toWellFormed();
  return `${start > 0 ? '…' : ''}${cut}${start + EXCERPT_CHARS < flat.length ? '…' : ''}`;
}

const describe = chat => ({
  chat: chat.id,
  title: chat.title ?? excerpt(chat.messages[0].text, []).slice(0, 80).toWellFormed(),
  started: when(chat.started),
  lastActive: when(chat.lastActive),
});

function search({ query, since, limit = 5, ...options }) {
  const stems = queryStems(query);
  if (stems.length === 0) throw new SearchError('usage', '--query needs at least one word');
  const chats = privateChats(options);
  const results = [];
  for (const chat of chats) {
    if (since !== undefined && chat.lastActive < since) continue;
    const covered = new Set(found(stems, chat.title ?? ''));
    const matches = [];
    for (const [index, message] of chat.messages.entries()) {
      const hits = found(stems, message.text);
      for (const hit of hits) covered.add(hit);
      if (hits.length > 0) matches.push({ index, hits: hits.length, message });
    }
    if (covered.size === 0) continue;
    const best = Math.max(0, ...matches.map(match => match.hits));
    results.push({ chat, covered: covered.size, best, matches });
  }
  results.sort(
    (a, b) => b.covered - a.covered || b.best - a.best || b.chat.lastActive - a.chat.lastActive
  );
  return {
    chatsSearched: chats.length,
    chatsFound: results.length,
    results: results.slice(0, limit).map(({ chat, covered, matches }) => ({
      ...describe(chat),
      wordsMatched: `${covered} of ${stems.length}`,
      matches: matches
        .sort((a, b) => b.hits - a.hits || a.index - b.index)
        .slice(0, MATCHES_PER_CHAT)
        .map(({ index, message }) => ({
          at: index,
          when: when(message.at),
          who: message.who,
          text: excerpt(message.text, stems),
        })),
    })),
  };
}

function open({ chat: id, at, ...options }) {
  const chat = privateChats(options).find(candidate => candidate.id === id);
  if (!chat) throw new SearchError('not_found', `No past chat ${id}. Search again for its id.`);
  const last = chat.messages.length - 1;
  const from = Math.max(0, at === undefined ? last - OPEN_BEFORE - OPEN_AFTER : at - OPEN_BEFORE);
  const to = Math.min(last, from + OPEN_BEFORE + OPEN_AFTER);
  return {
    ...describe(chat),
    messageCount: chat.messages.length,
    messages: chat.messages.slice(from, to + 1).map((message, offset) => ({
      at: from + offset,
      when: when(message.at),
      who: message.who,
      text:
        message.text.length > OPEN_MESSAGE_CHARS
          ? `${message.text.slice(0, OPEN_MESSAGE_CHARS).toWellFormed()}… (cut)`
          : message.text,
    })),
  };
}

function wholeNumber(value, flag, min, max) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new SearchError('usage', `${flag} must be a whole number from ${min} to ${max}`);
  }
  return number;
}

function parseArgs(argv) {
  const args = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    if (!['--query', '--since', '--limit', '--open', '--at'].includes(argv[i])) {
      throw new SearchError('usage', `Unknown argument: ${argv[i]}`);
    }
    if (argv[i + 1] === undefined) throw new SearchError('usage', `${argv[i]} needs a value`);
    args.set(argv[i], argv[i + 1]);
  }
  if (args.has('--open') === args.has('--query')) {
    throw new SearchError('usage', 'Give either --query "<words>" or --open <chat>');
  }
  return args;
}

function run(argv, options = {}) {
  const args = parseArgs(argv);
  if (args.has('--open')) {
    return open({
      ...options,
      chat: args.get('--open'),
      ...(args.has('--at')
        ? { at: wholeNumber(args.get('--at'), '--at', 0, Number.MAX_SAFE_INTEGER) }
        : {}),
    });
  }
  let since;
  if (args.has('--since')) {
    since = /^\d{4}-\d{2}-\d{2}$/.test(args.get('--since'))
      ? Date.parse(`${args.get('--since')}T00:00:00-08:00`)
      : Number.NaN;
    if (Number.isNaN(since)) throw new SearchError('usage', '--since must be YYYY-MM-DD');
  }
  return search({
    ...options,
    query: args.get('--query'),
    since,
    ...(args.has('--limit') ? { limit: wholeNumber(args.get('--limit'), '--limit', 1, 10) } : {}),
  });
}

module.exports = { run };

if (require.main === module) {
  try {
    process.stdout.write(`${JSON.stringify(run(process.argv.slice(2)), null, 2)}\n`);
  } catch (error) {
    const code = error instanceof SearchError ? error.code : 'read_failed';
    process.stdout.write(`${JSON.stringify({ error: code, message: error.message })}\n`);
    process.exitCode = 1;
  }
}
