'use strict';
const { validatedFs } = require('../../../validated-fs.cjs');

const { test, expect, beforeEach, afterEach } = require('bun:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');

const { run } = require('./search.js');

const CALLER = '[caller: Owner <owner@example.com>]\n[now: Monday]';
const SPACE = '\n[audience: shared Google Chat space — public to all space members]';
const CONSULT =
  '[agent-owner: Owner <owner@example.com>]\n[now: Monday]\n[cross-user-invocation: Colleague <colleague@example.com> is consulting you]';

let root;
let db;
let options;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'past-chats-'));
  const agentDir = path.join(root, 'agents/main/agent');
  validatedFs.mkdirSync(agentDir, { recursive: true });
  db = new DatabaseSync(path.join(agentDir, 'openclaw-agent.sqlite'));
  db.exec(`
    CREATE TABLE session_windows (session_id TEXT PRIMARY KEY, session_key TEXT, created_at INTEGER);
    CREATE TABLE session_transcript_cold_archives (session_id TEXT, archive_name TEXT, archive_blob BLOB);
    CREATE TABLE session_transcript_cold_archive_chunks (session_id TEXT, chunk_index INTEGER, archive_name TEXT, archive_blob BLOB);
    CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT, event_zstd BLOB, created_at INTEGER);
  `);
  options = { agentsDir: path.join(root, 'agents'), privateTurnsPath: path.join(root, 'private.json') };
  privateTurns(['agent-chat-now']);
});

afterEach(() => {
  db.close();
  validatedFs.rmSync(root, { recursive: true, force: true });
});

function privateTurns(conversations) {
  validatedFs.writeFileSync(options.privateTurnsPath, JSON.stringify({ conversations }));
}

/** Each message is [role, text]; one minute apart. */
function addChat(name, date, messages, { zstd = false } = {}) {
  const start = Date.parse(date);
  const session = `${name}-${start}`;
  db.prepare('INSERT INTO session_windows VALUES (?, ?, ?)').run(session, `agent:main:${name}`, start);
  for (const [seq, [role, text]] of messages.entries()) {
    const timestamp = start + seq * 60_000;
    const json = JSON.stringify({
      type: 'message',
      message: { role, content: [{ type: 'text', text }], timestamp },
    });
    db.prepare('INSERT INTO transcript_events VALUES (?, ?, ?, ?, ?)').run(
      session,
      seq,
      zstd ? null : json,
      zstd ? zlib.zstdCompressSync(json) : null,
      timestamp
    );
  }
}

const find = (query, ...more) => run(['--query', query, ...more], options);
const titles = result => result.results.map(({ title }) => title);

test('finds a chat by its words and reopens it around the match', () => {
  addChat('agent-chat-bus', '2026-11-02T18:00:00Z', [
    ['user', `[new-chat: end your final reply]\n${CALLER}\n\nHelp with the winter bus schedules`],
    ['assistant', 'Route 12 leaves at 7:40.\n<<<CHAT_TITLE>>> Winter bus schedule | school'],
    ['user', `${CALLER}\n\nLet's go with 7:35 instead`],
  ]);
  addChat('agent-chat-other', '2026-11-03T18:00:00Z', [['user', `${CALLER}\n\nDraft a lunch menu`]]);

  const result = find('the bus schedule');
  expect(titles(result)).toEqual(['Winter bus schedule']);
  expect(result.chatsSearched).toBe(2);
  const [chat] = result.results;
  expect(chat.wordsMatched).toBe('2 of 2');
  expect(chat.matches[0].text).toBe('Help with the winter bus schedules');

  const opened = run(['--open', chat.chat, '--at', '0'], options);
  expect(opened.messages.map(({ who, text }) => [who, text])).toEqual([
    ['you', 'Help with the winter bus schedules'],
    ['agent', 'Route 12 leaves at 7:40.'],
    ['you', "Let's go with 7:35 instead"],
  ]);
});

test('puts the chat that matches more words first, then the newer one', () => {
  addChat('a', '2026-10-01T18:00:00Z', [['user', `${CALLER}\n\nbudget for the library`]]);
  addChat('b', '2026-11-01T18:00:00Z', [['user', `${CALLER}\n\nbudget`]]);
  addChat('c', '2026-12-01T18:00:00Z', [['user', `${CALLER}\n\nbudget`]]);
  expect(titles(find('library budget'))).toEqual(['budget for the library', 'budget', 'budget']);
  expect(find('library budget').results[1].lastActive).toContain('Dec 1');
  expect(find('library budget', '--limit', '1').results).toHaveLength(1);
  expect(find('budget', '--since', '2026-11-15').results).toHaveLength(1);
});

test('never returns a shared space or a consultation, even for its unmarked messages', () => {
  addChat('space', '2026-11-02T18:00:00Z', [
    ['user', `${CALLER}\n\nsecret plan`],
    ['user', `${CALLER}${SPACE}\n\nsecret plan`],
  ]);
  addChat('consult', '2026-11-02T18:00:00Z', [
    ['user', `${CALLER}\n\nsecret plan`],
    ['user', `${CONSULT}\n\nsecret plan`],
  ]);
  const result = find('secret plan');
  expect(result.results).toEqual([]);
  expect(result.chatsSearched).toBe(0);
});

test('a chat reset does not hide that its thread is in a shared space', () => {
  addChat('space', '2026-11-02T18:00:00Z', [['user', `${CALLER}${SPACE}\n\nhello`]]);
  addChat('space', '2026-11-05T18:00:00Z', [['assistant', 'secret plan']]);
  expect(find('secret plan').chatsSearched).toBe(0);
});

test('leaves out chats from before shared spaces were marked', () => {
  addChat('old', '2026-07-01T18:00:00Z', [['user', `${CALLER}\n\nsecret plan`]]);
  expect(find('secret plan').chatsSearched).toBe(0);
  // The same chat, used again later without the marker, is a direct message.
  addChat('old', '2026-09-01T18:00:00Z', [['user', `${CALLER}\n\nstill here`]]);
  expect(find('secret plan').results).toHaveLength(1);
});

test('leaves out the chats that are running now', () => {
  addChat('agent-chat-now', '2026-11-02T18:00:00Z', [['user', `${CALLER}\n\nfind the plan`]]);
  addChat('agent-chat-then', '2026-11-02T18:00:00Z', [['user', `${CALLER}\n\nmake the plan`]]);
  expect(titles(find('plan'))).toEqual(['make the plan']);
});

test('refuses unless every running turn is private', () => {
  addChat('a', '2026-11-02T18:00:00Z', [['user', `${CALLER}\n\nplan`]]);
  const { results } = find('plan');
  validatedFs.rmSync(options.privateTurnsPath);
  expect(() => find('plan')).toThrow('direct message');
  expect(() => run(['--open', results[0].chat], options)).toThrow('direct message');
  validatedFs.writeFileSync(options.privateTurnsPath, 'not json');
  expect(() => find('plan')).toThrow('direct message');
});

test('reads compressed messages', () => {
  addChat('z', '2026-11-02T18:00:00Z', [['user', `${CALLER}\n\ncompressed plan`]], { zstd: true });
  expect(titles(find('compressed'))).toEqual(['compressed plan']);
});

test('rejects bad arguments', () => {
  expect(() => run([], options)).toThrow('--query');
  expect(() => run(['--query', 'x', '--open', 'y'], options)).toThrow('--query');
  expect(() => find('plan', '--since', 'May')).toThrow('YYYY-MM-DD');
  expect(() => find('plan', '--limit', '99')).toThrow('--limit');
  expect(() => find('???')).toThrow('at least one word');
  expect(() => run(['--open', 'nope'], options)).toThrow('Search again');
});

/** Move a chat to archives, as OpenClaw does after a month. Each part is [first, end, where]. */
function archive(name, parts) {
  const { session_id: session } = db
    .prepare('SELECT session_id FROM session_windows WHERE session_key = ?')
    .get(`agent:main:${name}`);
  const rows = db
    .prepare('SELECT seq, created_at, event_json FROM transcript_events WHERE session_id = ? ORDER BY seq')
    .all(session);
  const folder = path.join(root, 'agents/main/sessions/cold');
  validatedFs.mkdirSync(folder, { recursive: true });
  const store = ([first, end, where], index) => {
    const lines = [{ kind: 'header', version: 1 }, ...rows.slice(first, end).map(row => ({ kind: 'event', row }))];
    const bytes = zlib.zstdCompressSync(lines.map(line => `${JSON.stringify(line)}\n`).join(''));
    const file = `${String(index).repeat(64)}.jsonl.zst`;
    if (where === 'file') validatedFs.writeFileSync(path.join(folder, file), bytes);
    return [file, where === 'database' ? bytes : null];
  };
  const stored = parts.map(store);
  db.prepare('INSERT INTO session_transcript_cold_archives VALUES (?, ?, ?)').run(session, ...stored[0]);
  if (parts.length > 1) {
    for (const [index, part] of stored.entries()) {
      db.prepare('INSERT INTO session_transcript_cold_archive_chunks VALUES (?, ?, ?, ?)').run(session, index, ...part);
    }
  }
  // Rows that OpenClaw still needs for their place in the chat stay, without text.
  db.prepare('DELETE FROM transcript_events WHERE session_id = ? AND seq > 0').run(session);
  db.prepare('UPDATE transcript_events SET event_json = NULL WHERE session_id = ?').run(session);
}

const OLD_CHAT = [
  ['user', `${CALLER}\n\nPlan the science fair`],
  ['assistant', 'The science fair is on May 4.'],
];

test.each([
  ['the database', [[0, 2, 'database']]],
  ['a file', [[0, 2, 'file']]],
  ['parts', [[0, 1, 'database'], [1, 2, 'file']]],
])('finds an old chat that OpenClaw moved to %s', (_where, parts) => {
  addChat('agent-chat-old', '2026-10-02T18:00:00Z', OLD_CHAT);
  archive('agent-chat-old', parts);
  const result = find('science fair May');
  expect(result.results[0].wordsMatched).toBe('3 of 3');
  expect(result.olderChatsNotReadable).toBeUndefined();
});

test('still searches everything else when an archive is gone, and says so', () => {
  addChat('agent-chat-old', '2026-10-02T18:00:00Z', OLD_CHAT);
  archive('agent-chat-old', [[0, 2, 'nowhere']]);
  addChat('agent-chat-new', '2026-12-02T18:00:00Z', [['user', `${CALLER}\n\nScience fair prizes`]]);
  const result = find('science fair');
  expect(result.chatsFound).toBe(1);
  expect(result.olderChatsNotReadable).toBe(1);
});

test('a moved chat from a shared space stays out', () => {
  addChat('agent-chat-space', '2026-10-02T18:00:00Z', [['user', `${CALLER}${SPACE}\n\nScience fair`]]);
  archive('agent-chat-space', [[0, 1, 'database']]);
  const result = find('science fair');
  expect(result.chatsFound).toBe(0);
  expect(result.olderChatsNotReadable).toBeUndefined();
});
