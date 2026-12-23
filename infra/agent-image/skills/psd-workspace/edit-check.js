#!/usr/bin/env node
/**
 * edit-check.js — can the agent edit this file, and if not, what should the
 * user do about it?
 *
 * Usage: node edit-check.js --user <email> --file <Drive/Docs link or file id>
 *
 * The agent account can edit any Google file that is shared with it as Editor.
 * This answers the questions the agent used to guess at: is the file shared
 * with the right account, with the right role, who owns it, and is it a type
 * the editing calls work on. Read-only: it changes nothing.
 *
 * Exit codes match run.js. A file the agent can't edit yet is an answer, not a
 * failure, so it exits 0 with a `status` that says so.
 */

'use strict';

const { emit, fail, parseArgs, validateUserEmail } = require('./common');
const { requestAgentBroker } = require('../_shared/agent-broker');

const FIELDS =
  'id,name,mimeType,webViewLink,version,modifiedTime,' +
  'owners(emailAddress,displayName),driveId,capabilities(canEdit)';

const EDITABLE_TYPES = new Map([
  ['application/vnd.google-apps.document', 'docs documents batchUpdate'],
  ['application/vnd.google-apps.spreadsheet', 'sheets spreadsheets batchUpdate / values update'],
  ['application/vnd.google-apps.presentation', 'slides presentations batchUpdate'],
  ['application/vnd.google-apps.form', 'forms forms batchUpdate'],
]);

/** The file id from a Drive, Docs, Sheets, Slides or Forms link, or a bare id. */
function fileIdFrom(value) {
  const text = String(value || '').trim();
  if (/^[\w-]{10,}$/.test(text)) return text;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!/^(?:docs|drive)\.google\.com$/.test(url.hostname)) return null;
  // A published Form (/forms/d/e/<public id>/viewform) carries no file id.
  if (/\/d\/e\//.test(url.pathname)) return null;
  const inPath = /\/d\/([\w-]{10,})/.exec(url.pathname);
  if (inPath) return inPath[1];
  const inQuery = url.searchParams.get('id') || '';
  return /^[\w-]{10,}$/.test(inQuery) ? inQuery : null;
}

function agentAddress(userEmail) {
  return `agnt_${userEmail}`;
}

function fileFacts(file, userEmail) {
  const owner = file.owners?.[0]?.emailAddress ?? null;
  return {
    file_id: file.id,
    name: file.name,
    type: file.mimeType,
    link: file.webViewLink,
    owner: owner ?? (file.driveId ? 'shared drive' : null),
    owned_by_user: owner?.toLowerCase() === userEmail.toLowerCase(),
    owned_by_agent: owner?.toLowerCase() === agentAddress(userEmail).toLowerCase(),
  };
}

/**
 * Turn what each account can see into one answer.
 * `asAgent` / `asUser` are Drive file resources, or null when not visible.
 */
function describeAccess({ asAgent, asUser, userEmail }) {
  const file = asAgent || asUser;
  const shareWith = agentAddress(userEmail);
  if (!file) {
    return {
      status: 'not-found',
      share_with: shareWith,
      message:
        `Neither the user nor the agent account can open this file. Check the link, ` +
        `or ask its owner to share it with ${shareWith} as Editor.`,
    };
  }
  const facts = fileFacts(file, userEmail);
  if (!EDITABLE_TYPES.has(file.mimeType)) {
    return {
      status: 'unsupported-type',
      ...facts,
      message:
        'Only Google Docs, Sheets, Slides and Forms can be edited in place. For a Word, ' +
        'Excel or PowerPoint file, ask the user to open it and choose File > Save as ' +
        'Google Docs/Sheets/Slides, or offer to make an edited copy.',
    };
  }
  if (asAgent?.capabilities?.canEdit !== true) {
    return {
      status: asAgent ? 'view-only' : 'not-shared',
      ...facts,
      share_with: shareWith,
      message:
        `Ask the user to open the file, choose Share, add ${shareWith} as Editor, ` +
        `and turn off "Notify people". Then run this check again.`,
    };
  }
  return {
    status: 'can-edit',
    ...facts,
    edit_with: `${EDITABLE_TYPES.get(file.mimeType)} --scope agent`,
    // The user's way back. The agent can't restore a version for them.
    version_before: file.version,
    modified_before: file.modifiedTime,
    needs_confirmation: !(facts.owned_by_user || facts.owned_by_agent),
  };
}

function isNotVisible(error) {
  const text = `${error.message} ${JSON.stringify(error.responseBody ?? '')}`;
  return /file not found|notFound|insufficientFilePermissions/i.test(text);
}

/** The user hasn't connected Google, or has to connect it again. */
function needsConsent(error) {
  return ['needs-auth', 'token-revoked', 'scope-upgrade-required'].includes(
    error.responseBody?.status,
  );
}

async function lookup(scope, fileId, request) {
  try {
    const result = await request('/api/agent/workspace-execute', {
      scope,
      argv: [
        'drive', 'files', 'get', '--params',
        JSON.stringify({ fileId, fields: FIELDS, supportsAllDrives: true }),
      ],
    });
    return JSON.parse(result.stdout);
  } catch (error) {
    if (isNotVisible(error)) return null;
    throw error;
  }
}

async function checkFile({ fileId, userEmail }, request = requestAgentBroker) {
  const asAgent = await lookup('agent', fileId, request);
  // The user's view only adds something when the agent has none: the file's
  // name and owner, so the request to share it can name it.
  let asUser = null;
  if (!asAgent) {
    try {
      asUser = await lookup('user', fileId, request);
    } catch (error) {
      if (!needsConsent(error)) throw error;
      // The sharing steps still apply without the user's own view.
      return {
        status: 'not-shared',
        file_id: fileId,
        share_with: agentAddress(userEmail),
        message:
          `The agent account can't open this file. Ask the user to share it with ` +
          `${agentAddress(userEmail)} as Editor, then run this check again.`,
      };
    }
  }
  return describeAccess({ asAgent, asUser, userEmail });
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    process.stdout.write('Usage: edit-check.js --user <email> --file <link or file id>\n');
    return;
  }
  validateUserEmail(args.user);
  const fileId = fileIdFrom(args.file);
  if (!fileId) fail('--file must be a Google Drive, Docs, Sheets, Slides or Forms link, or a file id');
  try {
    emit(await checkFile({ fileId, userEmail: args.user }));
  } catch (error) {
    if (error.responseBody?.status === 'account-not-provisioned') {
      emit({
        status: 'account-provisioning',
        kind: 'agent_account',
        message:
          'Your agent Workspace account is being set up automatically. Try again in about 30 minutes.',
      });
      process.exit(14);
    }
    fail(`Workspace broker failed: ${error.message}`, 12);
  }
}

if (require.main === module) {
  main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
}

module.exports = { checkFile, describeAccess, fileIdFrom };
