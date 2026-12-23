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

/** One transcript row's event. Null when its text has moved to an archive. */
function rowEvent(row) {
  try {
    if (row.event_json) return JSON.parse(row.event_json);
    return row.event_zstd ? JSON.parse(unpack(row.event_zstd)) : null;
  } catch {
    return null;
  }
}

const unpack = bytes => zlib.zstdDecompressSync(bytes).toString('utf8');

function openDatabase(file) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

/** The message in one transcript row, or null when it holds no words. */
function readMessage(row) {
  const event = rowEvent(row);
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

const ARCHIVE_NAME = /^[a-f0-9]{64}\.jsonl\.zst$/;

/**
 * OpenClaw moves a chat that has been idle for a month out of transcript_events
 * into compressed archives: first inside the database, later in files. Returns a
 * function that gives a moved session's rows, or undefined for any other session.
 * It throws when an archive is gone.
 */
function archiveReader(db, databaseFile) {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
  if (!table.get('session_transcript_cold_archives')) return () => undefined;
  const whole = db.prepare(
    'SELECT archive_name, archive_blob FROM session_transcript_cold_archives WHERE session_id = ?'
  );
  // A long chat is split, and then only its parts hold the text.
  const parts = table.get('session_transcript_cold_archive_chunks')
    ? db.prepare(
        `SELECT archive_name, archive_blob FROM session_transcript_cold_archive_chunks
          WHERE session_id = ? ORDER BY chunk_index`
      )
    : undefined;
  const folder = path.join(databaseFile, '../../sessions/cold');
  const bytes = archive => {
    if (archive.archive_blob) return archive.archive_blob;
    if (!ARCHIVE_NAME.test(archive.archive_name)) throw new Error('unexpected archive name');
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- the name is a checked hash
    return fs.readFileSync(path.join(folder, archive.archive_name));
  };
  return sessionId => {
    const archive = whole.get(sessionId);
    if (!archive) return undefined;
    const split = parts?.all(sessionId) ?? [];
    return (split.length > 0 ? split : [archive])
      .flatMap(part => unpack(bytes(part)).split('\n'))
      .filter(Boolean)
      .map(line => JSON.parse(line))
      .filter(record => record.kind === 'event')
      .map(record => record.row);
  };
}

/** Every private chat in one database, with its messages in order. */
function readChats(file, running) {
  const db = openDatabase(file);
  const chats = new Map();
  let unreadable = 0;
  try {
    const archived = archiveReader(db, file);
    const current = db.prepare(
      'SELECT created_at, event_json, event_zstd FROM transcript_events WHERE session_id = ? ORDER BY seq'
    );
    const sessions = db
      .prepare('SELECT session_id, session_key FROM session_windows ORDER BY created_at, session_id')
      .all();
    for (const { session_id: id, session_key: key } of sessions) {
      let rows;
      try {
        rows = archived(id) ?? current.iterate(id);
      } catch {
        unreadable += 1;
        continue;
      }
      if (!chats.has(key)) {
        chats.set(key, { key, messages: [], title: undefined, shared: false, confirmed: false });
      }
      for (const row of rows) {
        const message = readMessage(row);
        if (message) addMessage(chats.get(key), message);
      }
    }
  } finally {
    db.close();
  }
  const found = [...chats.values()].filter(
    chat =>
      chat.confirmed &&
      !chat.shared &&
      chat.messages.length > 0 &&
      !running.some(id => chat.key === id || chat.key.endsWith(`:${id}`))
  );
  return { found, unreadable };
}

function privateChats(options) {
  const running = runningConversations(options.privateTurnsPath ?? PRIVATE_TURNS_PATH);
  const read = databases(options.agentsDir ?? AGENTS_DIR).map(file => readChats(file, running));
  const chats = read
    .flatMap(({ found }) => found)
    .map(chat => ({
      ...chat,
      id: crypto.createHash('sha256').update(chat.key).digest('hex').slice(0, 12),
      started: chat.messages[0].at,
      lastActive: chat.messages[chat.messages.length - 1].at,
    }));
  return { chats, unreadable: read.reduce((sum, { unreadable }) => sum + unreadable, 0) };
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
  const { chats, unreadable } = privateChats(options);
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
    ...(unreadable > 0 ? { olderChatsNotReadable: unreadable } : {}),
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
  const chat = privateChats(options).chats.find(candidate => candidate.id === id);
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
