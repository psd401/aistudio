'use strict';

const { describe, expect, test } = require('bun:test');
const { checkFile, fileIdFrom } = require('./edit-check');

const USER = 'teacher@psd401.net';
const ID = '1AbCdEfGhIjKlMnOp';
const doc = (overrides = {}) => ({
  id: ID,
  name: 'Syllabus',
  mimeType: 'application/vnd.google-apps.document',
  webViewLink: `https://docs.google.com/document/d/${ID}/edit`,
  version: '42',
  owners: [{ emailAddress: USER }],
  capabilities: { canEdit: true },
  ...overrides,
});

/** A broker where each account sees the given file, a 404, or an error. */
function broker(views) {
  return async (_route, { scope }) => {
    const view = views[scope];
    if (view instanceof Error) throw view;
    if (!view) throw new Error(`Workspace CLI failed: error[api]: File not found: ${ID}`);
    return { stdout: JSON.stringify(view) };
  };
}
const check = (views) => checkFile({ fileId: ID, userEmail: USER }, broker(views));

describe('fileIdFrom', () => {
  test.each([
    [ID, ID],
    [`https://docs.google.com/document/d/${ID}/edit?tab=t.0`, ID],
    [`https://docs.google.com/spreadsheets/u/1/d/${ID}/edit#gid=0`, ID],
    [`https://drive.google.com/open?id=${ID}`, ID],
    [`https://docs.google.com/forms/d/e/${ID}/viewform`, null],
    [`https://docs.google.com.evil.example/document/d/${ID}/edit`, null],
    ['my syllabus', null],
  ])('%s', (input, expected) => expect(fileIdFrom(input)).toBe(expected));
});

describe('checkFile', () => {
  test('the user\'s own file, shared as Editor, can be edited without another question', async () => {
    expect(await check({ agent: doc() })).toMatchObject({
      status: 'can-edit',
      owned_by_user: true,
      needs_confirmation: false,
      version_before: '42',
    });
  });

  test('someone else\'s file needs a confirmation even when the agent can edit it', async () => {
    const view = doc({ owners: [{ emailAddress: 'colleague@psd401.net' }] });
    expect(await check({ agent: view })).toMatchObject({
      status: 'can-edit',
      needs_confirmation: true,
    });
  });

  test('a shared-drive file has no owner and needs a confirmation', async () => {
    const view = doc({ owners: undefined, driveId: '0Adrive' });
    expect(await check({ agent: view })).toMatchObject({
      owner: 'shared drive',
      needs_confirmation: true,
    });
  });

  test('viewer access names the account and role to change', async () => {
    const result = await check({ agent: doc({ capabilities: { canEdit: false } }) });
    expect(result).toMatchObject({ status: 'view-only', share_with: `agnt_${USER}` });
    expect(result.message).toContain('Editor');
  });

  test('a file only the user can see is not-shared, with its name', async () => {
    expect(await check({ user: doc() })).toMatchObject({
      status: 'not-shared',
      name: 'Syllabus',
      share_with: `agnt_${USER}`,
    });
  });

  test('the user\'s edit rights are not mistaken for the agent\'s', async () => {
    expect((await check({ user: doc() })).status).not.toBe('can-edit');
  });

  test('a file nobody can see is not-found', async () => {
    expect((await check({})).status).toBe('not-found');
  });

  test('sharing steps still come back when the user has not connected Google', async () => {
    const needsAuth = Object.assign(new Error('Workspace authorization is required'), {
      responseBody: { status: 'needs-auth' },
    });
    expect(await check({ user: needsAuth })).toMatchObject({ status: 'not-shared' });
  });

  test('a Word file is refused with a way forward', async () => {
    const view = doc({
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    expect((await check({ agent: view })).status).toBe('unsupported-type');
  });

  test('an outage is an error, not "not shared"', async () => {
    const outage = new Error('Agent broker rejected the request (HTTP 502): upstream');
    await expect(check({ agent: outage })).rejects.toThrow('502');
    await expect(check({ user: outage })).rejects.toThrow('502');
  });
});
