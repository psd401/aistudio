
/**
 * Shared helpers for the psd-workspace OpenClaw skill (#912).
 *
 * Environment contract (set in agent-platform-stack.ts):
 *   AWS_REGION                         — e.g. us-east-1
 *   ENVIRONMENT                        — dev/staging/prod
 */

'use strict';
const { validatedFs } = require("../../../validated-fs.cjs");



const APP_BASE_URL = process.env.APP_BASE_URL || '';

// Strict email regex — must stay in sync with lib/agent-workspace/validation.ts.
// The email is interpolated into a Secrets Manager path, so we reject anything
// beyond alphanumeric + common email chars to prevent path manipulation.
const SAFE_EMAIL_RE = /^[\w%+.-]+@[\d.A-Za-z-]+\.[A-Za-z]{2,}$/;

function fail(message, code = 1) {
  process.stderr.write(`psd-workspace: ${message}\n`);
  process.exit(code);
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function workspaceBrokerRejectionPayload(response) {
  if (
    !response ||
    typeof response !== 'object' ||
    typeof response.reason !== 'string' ||
    typeof response.operation !== 'string'
  ) {
    return null;
  }
  return {
    status: 'workspace-command-rejected',
    error:
      typeof response.error === 'string'
        ? response.error
        : 'Workspace command rejected',
    reason: response.reason,
    operation: response.operation,
  };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      fail(`Unexpected positional argument: ${arg}`);
    }
    const key = arg.slice(2).replace(/-/g, '_');
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
}

function validateUserEmail(email) {
  if (!email) fail('--user is required (authenticated caller email)');
  if (!SAFE_EMAIL_RE.test(email)) {
    fail(`Invalid --user "${email}". Must be a valid email address.`);
  }
}


// A single segment of a dotted Google API method path. One flat,
// star-height-1 pattern tested per segment — a quantified group inside a
// quantifier is the shape `security/detect-unsafe-regex` rejects however
// tightly it is bounded.
const METHOD_PATH_SEGMENT = /^[A-Za-z][A-Za-z0-9]*$/;

/**
 * Is this token a dotted method path such as `spreadsheets.values.batchUpdate`?
 *
 * Deliberately narrow: identifier segments only, so a filesystem path, an
 * email address or a JSON blob can never match and be torn apart.
 */
function isDottedMethodPath(token) {
  // Cheap reject first — most tokens have no dot at all.
  if (!token.includes('.')) return false;
  return token.split('.').every((segment) => METHOD_PATH_SEGMENT.test(segment));
}

/**
 * Parse --command into argv-style tokens. Supports single-quoted segments so
 * users can pass flags like `--query 'is:unread'`. Not a full shell parser.
 *
 * Canonicalizes a dotted method path in the LEADING POSITIONAL run into the
 * space-separated tokens gws implements: this file documented methods in
 * Google's dotted Discovery spelling, and `gws sheets spreadsheets.values.batchUpdate`
 * reached the broker as one token, which no allowlist entry matched — so the
 * documented spelling of an allowed write was refused (#1893). Flag VALUES are
 * never touched: a `--params` object or a Drive query legitimately contains
 * dots, and splitting one would corrupt the payload. Case is preserved because
 * the method segment is camelCase and gws matches it as written.
 */
function splitCommand(cmd) {
  if (!cmd || typeof cmd !== 'string') return [];
  const tokens = [];
  let buf = '';
  let quote = null;
  let inOperation = true;
  const push = (token) => {
    if (token.startsWith('-')) inOperation = false;
    if (inOperation && isDottedMethodPath(token)) {
      tokens.push(...token.split('.'));
      return;
    }
    tokens.push(token);
  };
  for (const ch of cmd) {
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      buf += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (buf) { push(buf); buf = ''; }
      continue;
    }
    buf += ch;
  }
  if (buf) push(buf);
  return tokens;
}

// ============================================================================
// Payload files — safe transport for arbitrary text (#1138 follow-up)
// ============================================================================
//
// splitCommand supports quoted segments but has NO escape syntax: a quote
// character inside a same-quoted value terminates the token, so any content
// with an apostrophe, mixed quotes, or newlines (i.e. real document text)
// cannot ride inside --command at all. Observed live 2026-07-06: the agent
// could not write Google Doc content ("no way to pass multi-word text via
// this shim") and the task died. The fix: the model writes the content to a
// file and references it with `--json-file <abs-path>` (JSON payloads) or
// `--body-file <abs-path>` (plain-text bodies, e.g. +draft). The file's
// content is delivered to gws as exactly ONE argv token — quoting rules
// never apply to it.
//
// Ordering contract (see run.js): the resolved JSON is inlined into a
// synthetic command string FIRST so Phase 1 gates (incl. the share-to-caller
// payload validation) and marker injection see the real payload; execution
// then swaps a whitespace-free placeholder token for the payload AFTER
// splitCommand, so tokenization never touches the content.

const PAYLOAD_PLACEHOLDERS = {
  '--json-file': {
    flag: '--json',
    matcher: /(^|\s)--json-file\s+(\S+)/g,
    placeholder: '@@PSD_PAYLOAD_JSON@@',
    kind: 'json',
  },
  // Drive/Gmail query parameters (#1801). Drive's query language REQUIRES
  // single-quoted string values (`name contains 'X'`, `'<folderId>' in
  // parents`), and there is no way to express one inline: splitCommand treats
  // every `'` as a quote toggle, so the shell idiom `'\''` yields invalid JSON,
  // and Drive rejects double-quoted values with `Invalid Value`. Observed live
  // 2026-08-19..2026-09-01 across at least 8 users — the broker then merged its
  // shared-drive flags over the unparseable value and Drive returned an
  // UNFILTERED listing, which the agent read as search results (agent_failures
  // 10764, 11787). The broker now refuses an unparseable --params instead of
  // replacing it; this flag is the transport that makes the query expressible.
  '--params-file': {
    flag: '--params',
    matcher: /(^|\s)--params-file\s+(\S+)/g,
    placeholder: '@@PSD_PAYLOAD_PARAMS@@',
    kind: 'json',
  },
  '--body-file': {
    flag: '--body',
    matcher: /(^|\s)--body-file\s+(\S+)/g,
    placeholder: '@@PSD_PAYLOAD_BODY@@',
    kind: 'text',
  },
  // chat +send message text. Added after the live 2026-07-07 run: the agent
  // GUESSED `--text-file` while fumbling +send syntax against the clock —
  // it's the natural generalization of the two flags above, so make it real.
  '--text-file': {
    flag: '--text',
    matcher: /(^|\s)--text-file\s+(\S+)/g,
    placeholder: '@@PSD_PAYLOAD_TEXT@@',
    kind: 'text',
  },
};

function normalizePayloadFilePath(rawPath, fileFlag, reject) {
  let filePath = rawPath;
  const singleQuoted = filePath.startsWith("'") && filePath.endsWith("'");
  const doubleQuoted = filePath.startsWith('"') && filePath.endsWith('"');
  if (filePath.length >= 2 && (singleQuoted || doubleQuoted)) {
    filePath = filePath.slice(1, -1);
  }
  if (!filePath.startsWith('/')) {
    reject(`${fileFlag} requires an absolute path (got "${filePath}")`);
  }
  return filePath;
}

function readPayloadFile(filePath, fileFlag, kind, reject) {
  let content;
  try {
    content = validatedFs.readFileSync(filePath, 'utf8');
  } catch (err) {
    reject(`${fileFlag}: cannot read ${filePath}: ${err.message}`);
  }
  if (kind !== 'json') return content;

  try {
    return JSON.stringify(JSON.parse(content));
  } catch (err) {
    reject(`${fileFlag}: ${filePath} is not valid JSON: ${err.message}`);
  }
}

/**
 * Resolve `--json-file` / `--body-file` references in a --command string.
 *
 * Returns null when neither flag is present. Otherwise returns:
 *   {
 *     execCommand:      command with each file flag replaced by
 *                       `--json @@PSD_PAYLOAD_JSON@@` / `--body @@…@@`,
 *     syntheticCommand: command with each file flag replaced by the REAL
 *                       content inline (gates + markers run against this),
 *     payloads:         { [placeholderToken]: content }
 *   }
 *
 * Fails (exit 1) on: relative path, unreadable file, invalid JSON in a
 * --json-file, duplicate use of the same flag, --json-file alongside an
 * inline --json (ambiguous — exactly one payload source allowed), a file flag
 * that also appears inside another argument's value, and a command that
 * already carries one of the reserved placeholder tokens.
 */
/**
 * The absolute path one payload-file flag carries, or null when the flag is
 * not present. Rejects every ambiguous shape.
 *
 * The raw matcher and the argv tokens are BOTH consulted because neither is
 * sufficient alone: the matcher can fire on the flag's text sitting inside a
 * quoted value, and the tokens cannot tell the resolver where to rewrite. They
 * are made to agree — same count, same path — and anything else is refused.
 */
function validatedPayloadFilePath({ commandString, argvTokens, fileFlag, spec }, reject) {
  const ambiguous = `${fileFlag} also appears inside another argument's value; it must be a flag of its own`;
  const flagTokens = argvTokens.filter((token) => token === fileFlag).length;
  if (flagTokens === 0) return null;
  if (flagTokens > 1) {
    reject(`${fileFlag} may appear at most once per command`);
  }
  // The path comes from the TOKEN after the real flag. Equal counts alone were
  // not enough: `--subject 'see --body-file /tmp/example literal' --body-file`
  // has one match and one token that are DIFFERENT occurrences, so the
  // resolver would have read /tmp/example, rewritten the mention inside the
  // subject, and left the actual flag unresolved.
  const tokenPath = argvTokens[argvTokens.indexOf(fileFlag) + 1];
  if (!tokenPath || tokenPath.startsWith('--')) {
    reject(`${fileFlag} requires an absolute path following it`);
  }
  const matches = [...commandString.matchAll(spec.matcher)];
  if (matches.length !== flagTokens) reject(ambiguous);
  // Exactly one payload source per flag: reject the file form alongside its
  // inline counterpart (--json + --json-file, --body + --body-file) —
  // otherwise gws would receive two occurrences of the same flag and pick one
  // silently. Judged on the tokens for the same reason: a `--params`
  // mentioned inside a quoted value is not a second flag.
  if (argvTokens.includes(spec.flag)) {
    reject(`use either ${spec.flag} or ${fileFlag}, not both`);
  }
  // Models habitually quote flag values (every SKILL.md example quotes
  // --params). \S+ captures those quotes, so strip one matching surrounding
  // pair before validating — otherwise a valid quoted path fails the
  // absolute-path check with a misleading error.
  const filePath = normalizePayloadFilePath(matches[0][2], fileFlag, reject);
  // Last tie between the two readings: the path the raw match found must be
  // the path the real flag's token carries, or the match is some other
  // occurrence.
  if (filePath !== tokenPath) reject(ambiguous);
  return filePath;
}

function resolvePayloadFiles(commandString, options = {}) {
  if (!commandString || typeof commandString !== 'string') return null;
  const onError = options.onError || fail;
  const reject = (message) => {
    onError(message);
    throw new Error('resolvePayloadFiles onError callback must not return');
  };
  // No legitimate command contains a placeholder token, and one that does
  // could steer the substitution below. Refuse rather than guess.
  for (const spec of Object.values(PAYLOAD_PLACEHOLDERS)) {
    if (commandString.includes(spec.placeholder)) {
      reject(`--command may not contain the reserved token ${spec.placeholder}`);
    }
  }

  // Two passes, and the order matters. Pass 1 rewrites ONLY the file flags
  // found in the original command, into placeholders — so no payload content
  // exists in the string any matcher runs over. Pass 2 then builds the
  // synthetic command by literal placeholder substitution.
  //
  // Doing both in one pass meant a later flag's matcher ran over an earlier
  // payload's content: a Doc body reading `Use --params-file /tmp/example
  // here` had that sentence rewritten into the real params object, and the
  // corrupted JSON — not the file's contents — was what got sent.
  let execCommand = commandString;
  const payloads = {};
  // The matchers scan the raw string, which cannot by itself tell a real flag
  // from the same text sitting inside a quoted value — `--json '{"name":"Keep
  // --params-file /tmp/q.json literal"}'` had that sentence rewritten into a
  // placeholder, corrupting the caller's own JSON. The argv tokens settle it:
  // a flag mentioned inside a value is part of its token, never a token of its
  // own. Counts must agree, or the command is ambiguous and is refused.
  const argvTokens = splitCommand(commandString);

  for (const [fileFlag, spec] of Object.entries(PAYLOAD_PLACEHOLDERS)) {
    const filePath = validatedPayloadFilePath(
      { commandString, argvTokens, fileFlag, spec },
      reject
    );
    if (filePath === null) continue;
    // JSON is minified so the marker injector and gates see one line.
    const content = readPayloadFile(filePath, fileFlag, spec.kind, reject);
    payloads[spec.placeholder] = content;
    execCommand = execCommand.replace(
      spec.matcher,
      (m, lead) => `${lead}${spec.flag} ${spec.placeholder}`
    );
  }

  if (Object.keys(payloads).length === 0) return null;

  // ONE scan over the placeholder command, so substituted content is never
  // itself scanned: a payload that happens to contain another placeholder's
  // literal token stays as written. A replacement FUNCTION, not a string, so
  // `$&`-style patterns in arbitrary payload text are inserted verbatim.
  const syntheticCommand = execCommand.replace(
    /@@PSD_PAYLOAD_[A-Z]+@@/g,
    (token) =>
      Object.prototype.hasOwnProperty.call(payloads, token)
        ? payloads[token]
        : token
  );
  return { execCommand, syntheticCommand, payloads };
}

/**
 * Swap placeholder tokens back for their payloads, AFTER splitCommand — the
 * step that makes a payload exactly one argv token whatever it contains.
 *
 * A placeholder is restored ONLY in the value position of the inline flag
 * `resolvePayloadFiles` put it in. Substituting any token that merely equals a
 * placeholder let a caller alias one payload into a second flag:
 * `--params-file <p> --json @@PSD_PAYLOAD_PARAMS@@` would reach gws with the
 * params content as the request BODY, while the synthetic command the Phase 1
 * gates ran against still carried the literal placeholder there. The gate and
 * the executed argv have to describe the same call (REV-COR-346).
 */
const PLACEHOLDER_FLAGS = Object.fromEntries(
  Object.values(PAYLOAD_PLACEHOLDERS).map((spec) => [spec.placeholder, spec.flag])
);

function restorePayloadArguments(argv, resolvedPayloads) {
  if (!resolvedPayloads) return argv;
  return argv.map((token, index) =>
    Object.prototype.hasOwnProperty.call(resolvedPayloads.payloads, token) &&
    argv[index - 1] === PLACEHOLDER_FLAGS[token]
      ? resolvedPayloads.payloads[token]
      : token
  );
}

/**
 * Return the value of the `--json` argument from an argv token array — i.e. the
 * exact string gws receives (quotes already stripped by splitCommand). Returns
 * null if there is no `--json` flag with a following value. Security-sensitive
 * consumers (the Phase 1 gate exception) MUST read the payload from here rather
 * than re-scanning the raw command string, so what is inspected is identical to
 * what executes. (The string-based `extractJsonArg` below serves the
 * payload-file flow, which operates on the pre-tokenized command.)
 */
function extractJsonArgFromTokens(tokens) {
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i] === '--json') return tokens[i + 1];
  }
  return null;
}

/**
 * Exec gws with GOOGLE_WORKSPACE_CLI_TOKEN set. Streams stdout; returns exit
 * code. gws ignores GOOGLE_ACCESS_TOKEN — must be GOOGLE_WORKSPACE_CLI_TOKEN
 * per the gws README "Pre-obtained Access Token" section.
 *
 * `payloads` (optional) maps placeholder tokens to payload-file contents
 * (see resolvePayloadFiles). Substitution happens AFTER splitCommand, so the
 * content becomes exactly one argv token regardless of quotes/newlines.
 */

// ============================================================================
// Phase 1 hard gates (#912 Phase 1)
// ============================================================================
//
// These are the operations the skill refuses regardless of how the model
// phrases the gws command. The model cannot bypass them with prompt creativity,
// scope changes, or alternate spellings — the gate is a regex match on the
// argv-tokenized command before exec.
//
// Phase 1 product policy:
//   - No sending mail (drafts only — user must hit send themselves).
//     Note: the OAuth grant on the user_account scope is now gmail.modify
//     (upgraded from gmail.compose) so the agent can archive/label on the
//     user's behalf. gmail.modify ALSO carries send capability at the API
//     level, so the regex below is now the sole barrier against the agent
//     actually putting a message on the wire. Treat this list as load-bearing.
//   - No deleting anything (mail, events, files, tasks)
//   - Archive / label-modify allowed via gmail.users.messages.modify;
//     trashing / permanent delete still blocked below.
//
// Each entry: {pattern: regex, reason: human-readable explanation}.
// `pattern` matches against the SPACE-JOINED argv tokens, lowercased — so
// `gws gmail users messages send` and `gws gmail.users.messages.send` both
// trigger the same rule.
// Operations forbidden ONLY on the user OAuth slot (scope === 'user_account').
//
// Added (the CIO, 2026-07-07, #1138): the agent recreated documents OWNED BY THE
// USER's account to route around the sharing gate ("do not create documents
// as my account, that's a huge hole security-wise"). File creation as the
// user is impersonation — every artifact must be owned by the agent identity
// (auditable, gate-enforced sharing). Permission changes require a separate,
// server-recorded provenance flow. Drafts/calendar/tasks on the user slot remain
// allowed: they are marker-stamped, land in review surfaces (Drafts folder,
// own calendar), and were explicitly designed as user-slot writes.
//
// Refined 2026-07-25 (#1305): the user slot now also holds drive.readonly +
// drive.metadata so the agent can READ and ORGANIZE the user's Drive. The
// impersonated-CREATION ban is untouched — with one deliberate exception,
// creating a FOLDER, which is an organizing act and carries no content. See
// isPermittedFolderCreate below.
const USER_SCOPE_FORBIDDEN = [
  // `copy` is unconditional: a copy always produces a content-bearing file.
  { pattern: /\bdrive[\s.]+files[\s.]+copy\b/i,
    reason: 'copying a file into the user\'s Drive — the copy would be owned by the user (create as the agent and share explicitly instead)' },
  // `create` has exactly ONE exception — mimeType application/vnd.google-apps.folder
  // (isPermittedFolderCreate). Everything else still refuses here.
  { pattern: /\bdrive[\s.]+files[\s.]+create\b/i,
    exception: isPermittedFolderCreate,
    reason: 'creating files owned by the user (only folders may be created on this slot; create documents as the agent and share explicitly instead)' },
  // `update` is newly reachable across the user's whole Drive now that
  // drive.metadata is granted, so it needs a gate it never needed under
  // drive.file. Allowed ONLY for metadata-field writes
  // (isMetadataOnlyDriveUpdate): rename, move, star. Content/media uploads and
  // `trashed` are refused. Google also rejects content writes under
  // readonly+metadata+file, so this is belt-and-suspenders — its real value is
  // a comprehensible error instead of an opaque 403.
  { pattern: /\bdrive[\s.]+files[\s.]+update\b/i,
    exception: isMetadataOnlyDriveUpdate,
    reason: 'writing file content or trashing in the user\'s Drive (this slot may only change metadata: rename, move, star, describe)' },
  { pattern: /\bdocs[\s.]+documents[\s.]+create\b/i,
    reason: 'creating a Google Doc owned by the user (create as the agent and share explicitly instead)' },
  { pattern: /\bsheets[\s.]+spreadsheets[\s.]+create\b/i,
    reason: 'creating a Google Sheet owned by the user (create as the agent and share explicitly instead)' },
  { pattern: /\bslides[\s.]+presentations[\s.]+create\b/i,
    reason: 'creating a Google Slides deck owned by the user (create as the agent and share explicitly instead)' },
  // A Form is authored content like the three above, and its questions are
  // written by a SEPARATE call (`forms.forms.batchUpdate`) rather than in the
  // create body — so unlike Docs/Sheets/Slides the mutation needs its own entry
  // here, or an agent-created Form could still be populated as the user.
  { pattern: /\bforms[\s.]+forms[\s.]+create\b/i,
    reason: 'creating a Google Form owned by the user (create as the agent and hand it over instead)' },
  { pattern: /\bforms[\s.]+forms[\s.]+batchUpdate\b/i,
    reason: 'writing questions into a Form as the user (build the Form as the agent and hand it over instead)' },
];

// Structural mutations of existing content. These were previously refused here
// and by the broker, on a provenance requirement that nothing could satisfy —
// no store recorded which files the agent created, so the check threw
// unconditionally and an agent could create a Doc it could never write to or
// share (agent_failures 798). They are now ordinary agent-slot writes; the
// broker still confines them to the agent account via AGENT_ONLY_WRITES, and
// USER_SCOPE_FORBIDDEN below keeps the user slot's impersonation boundary.
const PROVENANCE_REQUIRED = [];

const PHASE1_FORBIDDEN = [
  // Send mail — any path that puts a message on the wire
  { pattern: /\bgmail[\s.]+users[\s.]+messages[\s.]+send\b/i,
    reason: 'sending mail (Phase 1: drafts only)' },
  { pattern: /\bgmail[\s.]+users[\s.]+drafts[\s.]+send\b/i,
    reason: 'sending a draft (Phase 1: drafts only)' },
  { pattern: /^\s*gmail[\s.]+\+?send\b/i,
    reason: 'sending mail via the +send helper (Phase 1: drafts only)' },
  { pattern: /^\s*gmail[\s.]+\+?reply\b/i,
    reason: 'replying via the +reply helper (Phase 1: drafts only)' },
  { pattern: /^\s*gmail[\s.]+\+?reply-all\b/i,
    reason: 'replying-all via the helper (Phase 1: drafts only)' },
  { pattern: /^\s*gmail[\s.]+\+?forward\b/i,
    reason: 'forwarding via the helper (Phase 1: drafts only)' },

  // Delete mail / events / files
  { pattern: /\bgmail[\s.]+users[\s.]+messages[\s.]+delete\b/i,
    reason: 'permanently deleting mail (Phase 1: never destructive)' },
  { pattern: /\bgmail[\s.]+users[\s.]+messages[\s.]+trash\b/i,
    reason: 'trashing mail (Phase 1: never destructive)' },
  { pattern: /\bgmail[\s.]+users[\s.]+messages[\s.]+batchDelete\b/i,
    reason: 'batch-deleting mail (Phase 1: never destructive)' },
  { pattern: /\bgmail[\s.]+users[\s.]+drafts[\s.]+delete\b/i,
    reason: 'deleting a draft (Phase 1: never destructive)' },
  { pattern: /\bgmail[\s.]+users[\s.]+threads[\s.]+(delete|trash)\b/i,
    reason: 'deleting/trashing a thread (Phase 1: never destructive)' },
  { pattern: /\bcalendar[\s.]+events[\s.]+delete\b/i,
    reason: 'deleting calendar events (Phase 1: never destructive)' },
  { pattern: /\bcalendar[\s.]+calendars[\s.]+delete\b/i,
    reason: 'deleting a calendar (Phase 1: never destructive)' },
  { pattern: /\bdrive[\s.]+files[\s.]+delete\b/i,
    reason: 'deleting Drive files (Phase 1: never destructive)' },
  { pattern: /\bdrive[\s.]+files[\s.]+emptyTrash\b/i,
    reason: 'emptying Drive trash (Phase 1: never destructive)' },
  { pattern: /\btasks[\s.]+tasks[\s.]+delete\b/i,
    reason: 'deleting tasks (Phase 1: never destructive)' },
  { pattern: /\btasks[\s.]+tasklists[\s.]+delete\b/i,
    reason: 'deleting tasklists (Phase 1: never destructive)' },

  // Trashing a Drive file. `files.delete` and `emptyTrash` are blocked above,
  // but trashing travels as a METADATA write — `files update {"trashed":true}`
  // — so it does not match them. Before #1305 the user slot held only
  // drive.file and Google refused this on any file the app had not created;
  // now that drive.metadata is granted it would otherwise become reachable
  // across the user's whole Drive. Blocked on BOTH slots: Phase 1 policy is
  // "never destructive", and `trashed` is also absent from the
  // metadata-update allowlist, so two independent rules have to fail for a
  // trash to get through. This raw-string form is a fast fail only — the
  // authoritative check is detectDriveTrashedWrite on the PARSED payload,
  // which a JSON key escape cannot dodge (codex P1, PR #1346).
  { pattern: /"trashed"\s*:\s*true/i,
    reason: 'trashing a Drive file (Phase 1: never destructive — ask the user to trash it themselves)' },
  { pattern: /\bdrive[\s.]+files[\s.]+untrash\b/i,
    reason: 'untrashing a Drive file (Phase 1: the agent does not manage the trash)' },

  // Sharing externally / changing permissions on user data.
  //
  // `create` carries the narrow in-district exception documented in SKILL.md
  // ("Exception — explicit in-district shares of YOUR OWN files"):
  // isPermittedInDistrictShare proves the call is an agent-slot share of an
  // agent-owned file in one of exactly two shapes. `update` and `delete` stay
  // absolute — the exception function refuses them outright.
  { pattern: /\bdrive[\s.]+permissions[\s.]+(create|update|delete)\b/i,
    reason: 'modifying Drive sharing permissions (Phase 1: no permission changes)',
    exception: isPermittedInDistrictShare },
];

// ============================================================================
// User-slot Drive: read + organize (#1305)
// ============================================================================
//
// The user slot gained drive.readonly + drive.metadata on 2026-07-25 so the
// agent can read and ORGANIZE the user's Drive. Two narrow exceptions to
// USER_SCOPE_FORBIDDEN implement "organize" without reopening impersonated
// creation:
//
//   isPermittedFolderCreate   — files.create, folder mimeType ONLY
//   isMetadataOnlyDriveUpdate — files.update, metadata fields ONLY
//
// Both are ALLOWLISTS. Anything they cannot positively prove is safe falls
// through to the block, so a payload shape we did not anticipate is refused
// rather than permitted.

const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';

// Fields on the Drive `files` resource that carry no content and are covered
// by drive.metadata. `trashed` is deliberately absent (see PHASE1_FORBIDDEN),
// and so is anything that could carry bytes.
const DRIVE_METADATA_FIELDS = new Set([
  'name',
  'starred',
  'description',
  'foldercolorrgb',
  'properties',
  'appproperties',
]);

// Query parameters permitted alongside a metadata-only `files update`. These
// select the target and shape the response; none can write content. Parent
// changes (a move) live here rather than in the body. `uploadType` is absent by
// design — carriesDriveContent refuses it outright.
const DRIVE_PARAM_FIELDS = new Set([
  'fileid',
  'addparents',
  'removeparents',
  'supportsalldrives',
  'fields',
]);

// Flags that would attach a body/media stream to a Drive call. `--json` and
// `--json-file` are the metadata resource and are fine; `--params` carries
// query parameters (fileId, addParents, removeParents, supportsAllDrives) and
// is checked separately for uploadType.
const DRIVE_CONTENT_FLAG = /^--(media|media-file|media-body|upload|upload-file|upload-type|content|content-file|data|data-file|body|body-file|text|text-file|file|source|source-file)$/i;

/**
 * Pull the JSON resource out of a gws command, using the same dual extraction
 * used by every Drive payload gate: prefer the argv token that actually executes
 * (REV-COR-346 — the gate must see what gws sees), and fall back to the
 * brace-balanced raw-string scan for the payload-file flow, whose synthetic
 * command inlines minified JSON unquoted and so mangles under splitCommand.
 * Returns the parsed object, or null when there is no parseable payload.
 */
function extractDriveResource(commandString, tokens) {
  let payload = null;
  const tokenJson = extractJsonArgFromTokens(tokens);
  if (tokenJson) {
    try { payload = JSON.parse(tokenJson); } catch { payload = null; }
  }
  if (!payload) {
    const rawJson = extractJsonArg(commandString);
    if (!rawJson) return null;
    try { payload = JSON.parse(rawJson); } catch { return null; }
  }
  const resource = payload.resource || payload.requestBody || payload;
  return resource && typeof resource === 'object' && !Array.isArray(resource)
    ? resource
    : null;
}

/** True if any argv token would attach content/media to the call. */
function carriesDriveContent(tokens) {
  for (let i = 0; i < tokens.length; i++) {
    if (DRIVE_CONTENT_FLAG.test(tokens[i])) return true;
    // `--params '{"uploadType":"media"}'` is a resumable/multipart upload in
    // query-parameter clothing. Checked ONLY in the --params value, not across
    // every token: a file the user asked to rename to "uploadType notes.txt"
    // is a rename, and refusing it would be a false positive.
    if (tokens[i] === '--params' && /uploadtype/i.test(tokens[i + 1] || '')) {
      return true;
    }
  }
  return false;
}

/**
 * ALLOW `drive files create` on the user slot for a FOLDER and nothing else.
 *
 * A folder holds no content, so creating one is an organizing act rather than
 * impersonated authorship — it does not reintroduce the 2026-07-07 hole
 * (#1138: "do not create documents as my account"). It rides the existing
 * drive.file grant, which also means the agent keeps access to the folder it
 * created so it can move files into it afterwards.
 *
 * ALL must hold: the command is files.create; a payload parses; its mimeType
 * is EXACTLY the folder mimeType; and no token attaches content. A create with
 * no parseable payload is refused — absence of proof is not proof of absence.
 */
function isPermittedFolderCreate(commandString, tokens) {
  const spaceJoined = tokens.join(' ').toLowerCase();
  const dotJoined = tokens.join('.').toLowerCase();
  const createRe = /\bdrive[\s.]+files[\s.]+create\b/i;
  if (!createRe.test(spaceJoined) && !createRe.test(dotJoined)) return false;
  if (carriesDriveContent(tokens)) return false;

  const resource = extractDriveResource(commandString, tokens);
  if (!resource) return false;
  const mimeType = typeof resource.mimeType === 'string'
    ? resource.mimeType.trim().toLowerCase()
    : '';
  return mimeType === DRIVE_FOLDER_MIME;
}

/**
 * ALLOW `drive files update` on the user slot when every field it writes is
 * metadata: rename, move (addParents/removeParents ride --params, not the
 * body), star, describe, recolour.
 *
 * Google enforces this too — neither drive.readonly nor drive.metadata permits
 * a content write, so an upload against a file the agent did not create 403s
 * regardless. The gate exists so the agent gets a comprehensible refusal
 * instead of an opaque 403, and so `trashed` is refused by our own rule as
 * well as by policy.
 *
 * An update with no parseable payload is refused: without a body we cannot
 * prove the call is metadata-only.
 */
function isMetadataOnlyDriveUpdate(commandString, tokens) {
  const spaceJoined = tokens.join(' ').toLowerCase();
  const dotJoined = tokens.join('.').toLowerCase();
  const updateRe = /\bdrive[\s.]+files[\s.]+update\b/i;
  if (!updateRe.test(spaceJoined) && !updateRe.test(dotJoined)) return false;
  if (carriesDriveContent(tokens)) return false;

  // A MOVE lives entirely in --params (addParents/removeParents) and carries no
  // request body at all. extractDriveResource only ever sees --json (findJsonSpan
  // anchors on that flag), so before 2026-08-05 a pure move produced a null
  // resource and was refused — even though SKILL.md lists move as allowed and
  // this function's contract names it. Symptom: a plain rename succeeded while
  // the same file's move was blocked, silently wedging the Purdy Drive
  // auto-sort schedule on every run.
  const params = extractParamsResource(commandString, tokens);
  if (params) {
    const paramKeys = Object.keys(params);
    if (!paramKeys.every((key) => DRIVE_PARAM_FIELDS.has(key.toLowerCase()))) {
      return false;
    }
  }
  const movesParents =
    !!params &&
    Object.keys(params).some((key) => /^(add|remove)parents$/i.test(key));

  const resource = extractDriveResource(commandString, tokens);
  if (resource) {
    const keys = Object.keys(resource);
    if (keys.length === 0) return false;
    return keys.every((key) => DRIVE_METADATA_FIELDS.has(key.toLowerCase()));
  }
  // No body at all: allowed ONLY when --params proves this is a parent move.
  // A bare `drive files update` with nothing to inspect stays refused —
  // absence of proof is not proof of absence.
  return movesParents;
}

/**
 * Parse the `--params` query-parameter object, or null when absent/unparseable.
 * Separate from extractDriveResource, which reads the `--json` request BODY —
 * but it uses the SAME dual extraction, and for the same reason.
 *
 * Token first, because that is what gws receives (REV-COR-346). Raw-string
 * scan second, because the payload-file flow inlines minified JSON UNQUOTED
 * into the synthetic command the gates run against, and `splitCommand` treats
 * its `"` as quote toggles — so a `--params-file` parent move read from tokens
 * alone came back null and `isMetadataOnlyDriveUpdate` refused a move it
 * documents as allowed, while the identical inline `--params` passed.
 *
 * The fallback cannot mask a divergence: what executes is the token, and the
 * broker (`assertParamsParse`) refuses any `--params` token that does not
 * parse as an object, so a command whose token and string disagree never runs.
 */
function extractParamsResource(commandString, tokens) {
  const asObject = (raw) => {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed
        : null;
    } catch {
      return null;
    }
  };
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i] !== '--params') continue;
    const fromToken = asObject(tokens[i + 1]);
    if (fromToken) return fromToken;
    break;
  }
  if (typeof commandString !== 'string') return null;
  const span = findFlagObjectSpan(commandString, '--params');
  return span
    ? asObject(commandString.slice(span.jsonStart, span.jsonEnd + 1))
    : null;
}

/**
 * ALLOW `drive permissions create` for the two in-district share shapes
 * documented in SKILL.md ("Exception — explicit in-district shares of YOUR OWN
 * files"):
 *
 *   1. Named person in the district — type "user", role reader/commenter/writer,
 *      emailAddress ending @psd401.net.
 *   2. Whole district, read-only — type "domain", domain "psd401.net",
 *      role "reader".
 *
 * Everything else stays blocked by PHASE1_FORBIDDEN: `update`/`delete`, type
 * "anyone"/"group", external addresses or domains, domain-wide `writer`, and
 * ownership transfer.
 *
 * Only valid on the AGENT slot. The documented exception is scoped to files the
 * agent owns, and the agent slot is the only one that can create them — a share
 * on the user slot is a permission change on the user's own Drive and stays
 * refused.
 *
 * This is an ALLOWLIST and fails closed: an unparseable payload, a missing
 * field, or any key outside PERMISSION_FIELDS refuses the whole call, so a
 * payload shape we did not anticipate is blocked rather than permitted.
 *
 * Before this existed the gate blanket-blocked every `permissions` verb, so the
 * documented exception was unreachable — the agent could create a doc for
 * someone and then never hand it over (2026-08-05: 12 refusals across 10 staff
 * in one day).
 */
const PERMISSION_ROLES_NAMED = new Set(['reader', 'commenter', 'writer']);

// Keys we can positively reason about. `transferOwnership` and
// `moveToNewOwnersRoot` are deliberately absent — an ownership transfer is
// never one of the documented shapes, so its presence refuses the call.
const PERMISSION_FIELDS = new Set([
  'fileid',
  'type',
  'role',
  'emailaddress',
  'domain',
  'sendnotificationemail',
  'emailmessage',
  'supportsalldrives',
]);

const PSD_DOMAIN = 'psd401.net';
// Local part per RFC-ish practicality: no whitespace, no '@', at least one char.
const PSD_EMAIL = /^[^\s@]+@psd401\.net$/i;

function isPermittedInDistrictShare(commandString, tokens, context) {
  // Agent slot only. Fail closed when scope is missing/unknown.
  if (!context || context.scope !== 'agent_account') return false;

  const spaceJoined = tokens.join(' ').toLowerCase();
  const dotJoined = tokens.join('.').toLowerCase();
  // `create` ONLY — update/delete have no exception.
  const createRe = /\bdrive[\s.]+permissions[\s.]+create\b/i;
  if (!createRe.test(spaceJoined) && !createRe.test(dotJoined)) return false;
  if (carriesDriveContent(tokens)) return false;

  const resource = extractDriveResource(commandString, tokens);
  if (!resource) return false;
  // Handing work back to the person who asked for it is unrestricted: any role,
  // ownership transfer included. The other rules here exist to stop the agent
  // giving data to THIRD parties, not to stand between it and its own owner.
  // `context.ownerEmail` is the resolved caller, not a model-supplied address.
  if (isShareToCaller(resource, context.ownerEmail)) return true;
  return isDocumentedShareShape(resource);
}

/** True when the recipient IS the caller who owns this agent. */
function isShareToCaller(resource, ownerEmail) {
  if (!resource || typeof ownerEmail !== 'string' || !ownerEmail) return false;
  const type = typeof resource.type === 'string' ? resource.type.toLowerCase() : null;
  if (type !== 'user') return false;
  const email = resource.emailAddress;
  if (typeof email !== 'string') return false;
  return email.trim().toLowerCase() === ownerEmail.trim().toLowerCase();
}

/**
 * True only for the two share shapes SKILL.md documents. Every other payload —
 * including one carrying a key we have not reasoned about — is refused.
 */
function isDocumentedShareShape(resource) {
  const keys = Object.keys(resource);
  if (keys.length === 0) return false;
  if (!keys.every((key) => PERMISSION_FIELDS.has(key.toLowerCase()))) return false;

  const type = typeof resource.type === 'string' ? resource.type.toLowerCase() : null;
  const role = typeof resource.role === 'string' ? resource.role.toLowerCase() : null;
  if (!type || !role) return false;

  if (type === 'user') {
    if (!PERMISSION_ROLES_NAMED.has(role)) return false;
    const email = resource.emailAddress;
    return typeof email === 'string' && PSD_EMAIL.test(email.trim());
  }
  if (type === 'domain') {
    // Domain-wide is read-only, and only our own domain.
    if (role !== 'reader') return false;
    const domain = resource.domain;
    return typeof domain === 'string' && domain.trim().toLowerCase() === PSD_DOMAIN;
  }
  // 'anyone', 'group', or anything new: refused.
  return false;
}

/**
 * REFUSE any Drive files write whose PARSED payload carries a `trashed` key.
 *
 * The raw-string PHASE1_FORBIDDEN pattern ('"trashed": true') is kept as a
 * fast fail, but it can be routed around with a JSON string escape in the
 * key — `--json '{"tr\u0061shed":true}'` — which the raw-string regex never
 * matches while gws's JSON.parse decodes it right back to `trashed` and
 * executes the trash (codex P1, PR #1346). The user slot happens to survive
 * that because isMetadataOnlyDriveUpdate judges decoded keys, but the agent
 * slot skips the user-slot allowlists entirely, so the gate must also judge
 * the DECODED resource — same dual extraction the allowlists use.
 *
 * ANY value is refused, not just `true`: `trashed:false` is an untrash, and
 * `files.untrash` is already blocked ("the agent does not manage the trash").
 * Covers update/patch (trash/untrash) and create/copy (pre-trashed spawn).
 * A payload our parse cannot read is not judged here — extractDriveResource
 * uses the same JSON.parse gws does, and the unparseable case dies in gws.
 */
function detectDriveTrashedWrite(commandString, tokens) {
  const spaceJoined = tokens.join(' ').toLowerCase();
  const dotJoined = tokens.join('.').toLowerCase();
  const driveWriteRe = /\bdrive[\s.]+files[\s.]+(update|patch|create|copy)\b/i;
  if (!driveWriteRe.test(spaceJoined) && !driveWriteRe.test(dotJoined)) return null;
  const resource = extractDriveResource(commandString, tokens);
  if (!resource) return null;
  const hasTrashed = Object.keys(resource).some((k) => k.toLowerCase() === 'trashed');
  return hasTrashed
    ? 'trashing/untrashing a Drive file (Phase 1: never destructive — ask the user to manage the trash themselves)'
    : null;
}

// gws gmail "helper" verbs that put a message on the wire. The `+`-prefixed
// forms are unambiguous (they never appear as a search-query value), so they
// are blocked wherever they appear in the argv. The bare forms (`gmail send`)
// are only blocked in the verb slot immediately after `gmail`, so a legitimate
// `--query 'reply'` search is not falsely refused. (REV-COR-350)
const GMAIL_PLUS_SEND_HELPERS = new Set(['+send', '+reply', '+reply-all', '+forward']);
const GMAIL_BARE_SEND_HELPERS = new Set(['send', 'reply', 'reply-all', 'forward']);
const GMAIL_SEND_HELPER_REASON =
  'sending/replying/forwarding mail via a gmail helper (Phase 1: drafts only)';

/**
 * Detect the gmail send/reply/forward helper forms from argv tokens. These
 * escape the start-anchored PHASE1_FORBIDDEN patterns when the command is
 * prefixed with the `gws` program token or a flag before the verb
 * (`gws gmail +send`, `gmail --to x +send`). Returns a reason string to refuse,
 * or null. Requires a `gmail` token to be present so unrelated commands are
 * unaffected.
 */
function detectGmailSendHelper(tokens) {
  const lower = tokens.map((t) => t.toLowerCase());
  const gmailIdx = lower.indexOf('gmail');
  // `gmail` must be the service name — at index 0, or index 1 after a `gws`
  // program-token prefix. A later occurrence is argument content (e.g. a
  // `--query "gmail send"` value split into bare tokens), not the service
  // selector, and must not be treated as one (gemini-code-assist review).
  if (gmailIdx === -1 || gmailIdx > 1) return null;
  if (lower.some((t) => GMAIL_PLUS_SEND_HELPERS.has(t))) return GMAIL_SEND_HELPER_REASON;
  const verb = lower[gmailIdx + 1];
  if (verb && GMAIL_BARE_SEND_HELPERS.has(verb)) return GMAIL_SEND_HELPER_REASON;
  return null;
}

// ============================================================================
// Lazy scope upgrades (#1305)
// ============================================================================
//
// drive.readonly + drive.metadata were added to the user slot on 2026-07-25.
// Existing refresh tokens keep the scope set they were ISSUED with — Google
// does not retroactively widen them — so a user who has not re-consented since
// then has a token that cannot perform the new Drive read/organize calls. There
// is no forced migration; users upgrade lazily on their next consent click.
//
// WHY THIS IS A PRE-FLIGHT CHECK AND NOT 403 PARSING. The issue asked for
// "missing-scope 403 detection". The skill CANNOT observe such a 403: execGws
// spawns gws with stdio ['ignore', 'inherit', 'inherit'], so gws writes its
// output straight to our stdout/stderr and the skill never sees a byte of it.
// Intercepting would mean buffering every gws response, which would also break
// the streaming behaviour the agent relies on. The token refresh response,
// however, carries the GRANTED scope string — so the gap is detectable one step
// earlier, before the call is even attempted. That is strictly better for the
// user: a re-authorize link instead of a failed operation plus a link.
//
// The result is emitted through the SAME consent-link path as revoked-token
// handling (run.js, invalid_grant -> exit 11), just with its own status and
// exit code so a caller can tell "you never authorized me" from "your
// authorization expired" from "you authorized me before this feature existed".

const DRIVE_READ_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const DRIVE_METADATA_SCOPE = 'https://www.googleapis.com/auth/drive.metadata';

// Commands that only work once the user has re-consented. Deliberately narrow:
// only the operations #1305 introduced. Everything the slot could already do
// keeps working on an old token with no prompt.
const SCOPE_REQUIREMENTS = [
  {
    pattern: /\bdrive[\s.]+files[\s.]+(list|get|export)\b/i,
    scope: DRIVE_READ_SCOPE,
    capability: 'read files in your Drive',
  },
  {
    pattern: /\bdrive[\s.]+(about|changes)[\s.]+/i,
    scope: DRIVE_READ_SCOPE,
    capability: 'read files in your Drive',
  },
  {
    pattern: /\bdrive[\s.]+files[\s.]+update\b/i,
    scope: DRIVE_METADATA_SCOPE,
    capability: 'rename and move files in your Drive',
  },
];

/**
 * Given a gws command and the space-separated `scope` string Google returned
 * with the access token, report which newly-required scopes are missing.
 *
 * Returns `null` when the command needs nothing new (the overwhelmingly common
 * case, so the caller pays nothing), otherwise
 * `{ scopes: [...], capability: '<human phrase>' }`.
 *
 * Fail-OPEN on an absent/unparseable scope string: Google always returns
 * `scope` on a refresh, but if it ever did not, refusing every Drive call
 * would be a self-inflicted outage. A genuinely missing scope still fails at
 * Google with a 403 — the pre-flight is an improvement to the error, not the
 * security boundary. The security boundaries are the OAuth grant itself and
 * enforcePhase1Gates.
 */
function missingScopesForCommand(commandString, grantedScopeString) {
  if (!commandString || typeof grantedScopeString !== 'string' || !grantedScopeString.trim()) {
    return null;
  }
  const tokens = splitCommand(commandString);
  const spaceJoined = tokens.join(' ').toLowerCase();
  const dotJoined = tokens.join('.').toLowerCase();
  const granted = new Set(grantedScopeString.split(/\s+/).filter(Boolean));

  const missing = [];
  let capability = null;
  for (const req of SCOPE_REQUIREMENTS) {
    if (!req.pattern.test(spaceJoined) && !req.pattern.test(dotJoined)) continue;
    if (granted.has(req.scope)) continue;
    if (!missing.includes(req.scope)) missing.push(req.scope);
    if (!capability) capability = req.capability;
  }
  return missing.length > 0 ? { scopes: missing, capability } : null;
}

/**
 * Walk PHASE1_FORBIDDEN and return the refusal for the first rule that matches
 * without a satisfied exception, or null when nothing blocks.
 *
 * Same allowlist contract as USER_SCOPE_FORBIDDEN: an entry without an
 * `exception` is absolute, and an exception that cannot positively prove the
 * call is one of the documented safe shapes falls through to the block.
 * `context` is threaded in because the Drive share exception is agent-slot only.
 */
function firstPhase1Refusal(commandString, tokens, context, hits) {
  for (const { pattern, reason, exception } of PHASE1_FORBIDDEN) {
    if (!hits(pattern)) continue;
    if (exception && exception(commandString, tokens, context)) continue;
    return { allowed: false, reason };
  }
  return null;
}

/**
 * Test the gws command against Phase 1 forbidden patterns. Returns
 * `{allowed: true}` if the command can proceed, or
 * `{allowed: false, reason: '<short description>'}` if it must be refused.
 *
 * The check is intentionally permissive on whitespace and dot-vs-space
 * separators so different gws invocation styles all hit the same rules.
 *
 * Optional `context` argument applies account-scope restrictions:
 *   { scope: 'agent_account' | 'user_account', ownerEmail: '<caller@…>' }
 */
function enforcePhase1Gates(commandString, context) {
  if (!commandString || typeof commandString !== 'string') {
    return { allowed: true };
  }
  // SECURITY (REV-COR-346): match against the SAME tokenization that executes.
  // execGws runs splitCommand(commandString), which strips quotes. Matching the
  // raw string let an attacker insert a quote into a forbidden verb
  // (`messages 'send'`) so the regex missed it while splitCommand reassembled
  // the exact blocked argv. We tokenize first and test the space- and
  // dot-joined argv, so the gate sees precisely what gws will receive.
  const tokens = splitCommand(commandString);
  const spaceJoined = tokens.join(' ').toLowerCase();
  const dotJoined = tokens.join('.').toLowerCase();
  const hits = (pattern) => pattern.test(spaceJoined) || pattern.test(dotJoined);

  for (const { pattern, reason } of PROVENANCE_REQUIRED) {
    if (hits(pattern)) return { allowed: false, reason };
  }

  // Scope-conditional gates: file creation as the USER is impersonation
  // (2026-07-07, see USER_SCOPE_FORBIDDEN). Checked first — these have no
  // exceptions. Fail-closed default: when scope is missing/unknown we still
  // apply the user-slot rules (run.js always passes a resolved scope; only
  // a buggy caller would omit it, and the agent slot is the privileged one).
  if (!context || context.scope !== 'agent_account') {
    for (const { pattern, reason, exception } of USER_SCOPE_FORBIDDEN) {
      if (hits(pattern)) {
        // #1305: `create` and `update` carry narrow allowlisted exceptions
        // (folder-only create, metadata-only update). Every other entry has
        // no `exception` and stays absolute.
        if (exception && exception(commandString, tokens)) {
          continue;
        }
        return { allowed: false, reason };
      }
    }
  }
  const phase1Refusal = firstPhase1Refusal(commandString, tokens, context, hits);
  if (phase1Refusal) return phase1Refusal;

  // Trash travels as a body field, and the raw-string pattern above can be
  // dodged with a JSON escape in the key — judge the DECODED payload too,
  // on BOTH slots (codex P1, PR #1346).
  const trashedReason = detectDriveTrashedWrite(commandString, tokens);
  if (trashedReason) {
    return { allowed: false, reason: trashedReason };
  }

  // Helper-form send/reply/forward (REV-COR-350) — `gws gmail +send`,
  // `gmail --to x +send` escape the start-anchored patterns above.
  const helperReason = detectGmailSendHelper(tokens);
  if (helperReason) {
    return { allowed: false, reason: helperReason };
  }

  return { allowed: true };
}

// ============================================================================
// Marker injection (#912 Phase 1)
// ============================================================================
//
// Every write operation gets an automatic marker so artifacts the agent
// touches are auditable as agent-touched. The model does not have to
// remember to add markers — they're injected here.
//
// Inject points:
//   - Calendar event create/update: prepend description with marker
//   - Gmail draft create: append body with marker + X-PSD-Agent header
//   - Drive file create: filename prefix [Agent] + appProperties marker
//   - Tasks: enforce 'Your Agent' tasklist
//
// These transforms operate on the JSON-encoded params. The skill receives a
// command string like:
//   calendar events insert --json '{"summary":"x","description":"y"}'
// We parse the --json blob, mutate it, re-stringify.

const AGENT_MARKER_TEXT = '🤖 Created by your agent';

function markerWithDate() {
  const today = new Date().toISOString().slice(0, 10);
  return `${AGENT_MARKER_TEXT} on ${today}.`;
}

/**
 * Inject markers into the gws command string. Returns the (possibly
 * modified) command. If the command doesn't match a write-with-markable-
 * payload pattern, returns the input unchanged.
 *
 * Best-effort: if the JSON payload is malformed or the command shape is
 * unexpected, we pass the original through rather than fail. The skill
 * surfaces auth errors and Phase 1 gate violations explicitly; quietly
 * skipping a marker on a malformed command is the lesser harm.
 */
function injectMarkers(commandString) {
  if (!commandString || typeof commandString !== 'string') return commandString;

  // Calendar events insert/update: prepend description with marker.
  if (/\bcalendar[\s.]+events[\s.]+(insert|update|patch)\b/i.test(commandString)) {
    return mutateJsonField(commandString, (obj) => {
      const marker = markerWithDate();
      obj.description = obj.description
        ? `${marker}\n\n${obj.description}`
        : marker;
      return obj;
    });
  }

  // Gmail drafts create: marker the body and add an identifying header.
  if (/\bgmail[\s.]+users[\s.]+drafts[\s.]+create\b/i.test(commandString)) {
    return mutateJsonField(commandString, (obj) => {
      // gws drafts.create wraps the message under .message.raw (base64url).
      // Skip raw mutation here — too brittle. For raw payloads the marker
      // rule is enforced via SKILL.md prompt guidance instead.
      //
      // The `+draft` / `--draft-id` helper is NOT markered here and must not
      // be: it carries no --json for this to reach, and its `--body` can
      // arrive as a `--body-file` payload, whose placeholder is restored from
      // the ORIGINAL file after this runs (see prepareWorkspaceArguments —
      // only the JSON placeholder is re-extracted), so any edit made to it
      // here would be silently discarded. The broker appends the identical
      // footer while it builds the MIME instead — expandGmailDraftHelper in
      // lib/agent-workspace/command-executor.ts (#1894).
      if (obj.message && typeof obj.message.body === 'string') {
        obj.message.body = `${obj.message.body}\n\n— Drafted by your agent. Review before sending.`;
      }
      return obj;
    });
  }

  // Drive files create: prefix filename + appProperties marker
  if (/\bdrive[\s.]+files[\s.]+create\b/i.test(commandString)) {
    return mutateJsonField(commandString, (obj) => {
      // Mark the FILE RESOURCE, not the envelope. gws accepts the resource at
      // top level or wrapped under `resource` / `requestBody`, and the gate
      // (isPermittedFolderCreate / isMetadataOnlyDriveUpdate, via
      // extractDriveResource) unwraps all three. Marking only the outer object
      // meant a wrapped payload was ALLOWED through the gate but its actual
      // folder/file resource got neither the appProperties marker nor the
      // folder-name handling — the audit trail silently went missing for
      // exactly the shapes the gate accepts. Unwrap identically here so the
      // gate and the marker can never disagree about which object is the file.
      const target =
        (obj.resource && typeof obj.resource === 'object' && !Array.isArray(obj.resource) && obj.resource) ||
        (obj.requestBody && typeof obj.requestBody === 'object' && !Array.isArray(obj.requestBody) && obj.requestBody) ||
        obj;

      // FOLDERS are exempt from the visible `[Agent] ` prefix (#1305). A folder
      // is an organizing container the USER asked for by name — "file these
      // under Budget 2026" must not produce "[Agent] Budget 2026" in their own
      // Drive. The prefix exists to mark agent-AUTHORED artifacts; a folder
      // has no content to author. The invisible appProperties marker below is
      // still applied, so the audit trail is unchanged and the folder remains
      // identifiable as agent-created.
      const isFolder =
        typeof target.mimeType === 'string' &&
        target.mimeType.trim().toLowerCase() === DRIVE_FOLDER_MIME;
      if (target.name && !isFolder && !target.name.startsWith('[Agent] ')) {
        target.name = `[Agent] ${target.name}`;
      }
      target.appProperties = target.appProperties || {};
      target.appProperties.psdAgentCreated = 'true';
      return obj;
    });
  }

  // Tasks: enforce 'Your Agent' tasklist on tasks.insert if not provided
  // (the tasklist must exist; create-on-demand is left to the model so the
  // SKILL.md flow stays explicit). For now, no auto-mutation here — the
  // SKILL.md guidance and Phase 1 absolutes ensure the model uses the
  // right tasklist explicitly.

  return commandString;
}

/**
 * Locate the --json '{...}' argument in a gws command string via a
 * balanced-brace scan. Returns {jsonStart, jsonEnd, openQuote} (end
 * inclusive) or null when there is no parseable --json object. Shared by
 * mutateJsonField (marker injection) and extractJsonArg (payload-file flow).
 */
function findJsonObjectStart(commandString, jsonFlagIdx, flag = '--json') {
  let i = jsonFlagIdx + flag.length;
  while (i < commandString.length && /\s/.test(commandString[i])) i++;
  let openQuote = '';
  if (commandString[i] === "'" || commandString[i] === '"') {
    openQuote = commandString[i];
    i++;
  }
  const jsonStart = i;
  if (commandString[jsonStart] !== '{') return null;
  return { jsonStart, openQuote };
}

function findBalancedJsonEnd(commandString, jsonStart) {
  let depth = 0;
  let inString = false;
  let stringChar = '';
  let escape = false;
  for (let j = jsonStart; j < commandString.length; j++) {
    const ch = commandString[j];
    if (escape) { escape = false; continue; }
    if (ch === '\\') { escape = true; continue; }
    if (inString) {
      if (ch === stringChar) inString = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      stringChar = ch;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return j;
    }
  }
  return -1;
}

function findFlagObjectSpan(commandString, flag) {
  // Scanned rather than built into a RegExp so the flag stays a literal.
  // The whitespace requirement is what keeps `--json` off `--json-file` and
  // `--params` off `--params-file`: a hyphen follows the flag there.
  let searchFrom = 0;
  for (;;) {
    const flagIdx = commandString.indexOf(flag, searchFrom);
    if (flagIdx === -1) return null;
    searchFrom = flagIdx + flag.length;
    if (!/\s/.test(commandString[searchFrom] || '')) continue;
    const start = findJsonObjectStart(commandString, flagIdx, flag);
    if (!start) continue;
    const jsonEnd = findBalancedJsonEnd(commandString, start.jsonStart);
    if (jsonEnd !== -1) return { ...start, jsonEnd };
  }
}

function findJsonSpan(commandString) {
  return findFlagObjectSpan(commandString, '--json');
}

/**
 * Return the raw --json object substring from a command string, or null.
 * Used by the payload-file flow to pull a marker-mutated JSON payload back
 * out of the synthetic inline command before execution.
 */
function extractJsonArg(commandString) {
  if (!commandString || typeof commandString !== 'string') return null;
  const span = findJsonSpan(commandString);
  if (!span) return null;
  return commandString.slice(span.jsonStart, span.jsonEnd + 1);
}

/**
 * Find the --json '{...}' argument in a gws command string and apply
 * `mutator` to the parsed object. Re-encode and splice back.
 *
 * Returns the original string if no --json arg or the JSON parse fails.
 */
function mutateJsonField(commandString, mutator) {
  const span = findJsonSpan(commandString);
  if (!span) return commandString;
  const { jsonStart, jsonEnd, openQuote } = span;

  const jsonStr = commandString.slice(jsonStart, jsonEnd + 1);
  let obj;
  try {
    obj = JSON.parse(jsonStr);
  } catch {
    return commandString;
  }

  let mutated;
  try {
    mutated = mutator(obj);
  } catch {
    return commandString;
  }

  const newJson = JSON.stringify(mutated);
  // Preserve the original opening quote style so shell parsing is unchanged.
  const closeQuote = openQuote;
  return (
    commandString.slice(0, jsonStart) +
    newJson +
    (closeQuote ? '' : '') +
    commandString.slice(jsonEnd + 1).replace(/^['"]?/, closeQuote ? closeQuote : '')
  );
}

module.exports = {
  APP_BASE_URL,
  fail,
  emit,
  workspaceBrokerRejectionPayload,
  parseArgs,
  validateUserEmail,
  splitCommand,
  enforcePhase1Gates,
  injectMarkers,
  resolvePayloadFiles,
  restorePayloadArguments,
  extractJsonArg,
  missingScopesForCommand,
  isPermittedFolderCreate,
  isMetadataOnlyDriveUpdate,
  isPermittedInDistrictShare,
  PHASE1_FORBIDDEN,
  PROVENANCE_REQUIRED,
  USER_SCOPE_FORBIDDEN,
  DRIVE_FOLDER_MIME,
  DRIVE_READ_SCOPE,
  DRIVE_METADATA_SCOPE,
};
