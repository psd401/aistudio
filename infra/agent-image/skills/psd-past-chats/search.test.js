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
