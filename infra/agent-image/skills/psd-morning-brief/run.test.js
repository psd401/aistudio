'use strict';

const { afterEach, describe, expect, test } = require('bun:test');
const { spawn } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const { validatedFs } = require('../../../validated-fs.cjs');

const {
  BriefError,
  applyRetention,
  composeBrief,
  computeLeadStory,
  createPrivateAtriumArtifact,
  dayWindow,
  deterministicSynthesis,
  gatherSnapshot,
  main,
  makeSynthesisRequest,
  normalizeConfig,
  reportFailure,
  runProcess,
  selfCheck,
  validateSynthesis,
  writeSnapshot,
} = require('./run');
const {
  DEFAULT_EMPTY_MESSAGES,
  escapeHtml,
  renderNewspaper,
  safeUrl,
} = require('./newspaper');

const scratch = [];

function makeTempDir() {
  const dir = validatedFs.mkdtempSync(
    path.join(os.tmpdir(), 'brief-test-'),
  );
  scratch.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.PSD_MORNING_BRIEF_STATE_DIR;
  for (const dir of scratch.splice(0)) {
    validatedFs.rmSync(dir, { recursive: true, force: true });
  }
});

function snapshotFixture() {
  return {
    schemaVersion: 1,
    generatedAt: '2026-07-29T14:00:00.000Z',
    localDate: '2026-07-29',
    displayDate: 'Wednesday, July 29, 2026',
    timezone: 'America/Los_Angeles',
    title: 'Morning Brief — 2026-07-29',
    people: [],
    omittedSections: [],
    sections: [
      {
        id: 'calendar',
        title: "Today's calendar",
        status: 'ok',
        emptyMessage: DEFAULT_EMPTY_MESSAGES.calendar,
        data: {
          events: [
            {
              title: 'Planning meeting',
              start: '2026-07-29T09:00:00-07:00',
            },
          ],
        },
      },
      {
        id: 'custom-focus',
        title: 'Strategic focus',
        custom: true,
        status: 'awaiting-synthesis',
        emptyMessage: 'No strategic update was gathered.',
        data: {
          instructions: 'Summarize changes.',
          sources: ['psd-data'],
        },
      },
    ],
  };
}

function synthesisFixture() {
  return {
    headline: 'A focused day ahead',
    subheadline: 'One scheduled decision anchors the day.',
    leadStory: {
      sectionId: 'calendar',
      headline: 'Planning meeting leads the agenda',
      summary: 'Prepare the decision packet before 9:00.',
    },
    sections: [
      {
        id: 'calendar',
        title: "Today's calendar",
        summary: 'One meeting.',
        items: [
          {
            headline: 'Planning meeting',
            body: 'Review the decision packet.',
          },
        ],
      },
      {
        id: 'custom-focus',
        title: 'Strategic focus',
        summary: 'The custom desk is current.',
        items: [{ headline: 'Initiative update', body: 'On track.' }],
      },
    ],
    inboxDecisions: [],
    podcastScript:
      'Good morning. Here is the complete spoken edition for today.',
  };
}

describe('configuration and self-check', () => {
  test('no config input produces complete safe defaults', () => {
    const config = normalizeConfig();
    expect(config.enabledSections).toHaveLength(8);
    expect(config.podcast.enabled).toBe(true);
    expect(config.retainDays).toBe(30);
    expect(config.news.topics.length).toBeGreaterThan(0);
  });

  test('a saved copy of the old default voice moves to the current one', () => {
    const saved = (engine) => normalizeConfig({ podcast: { engine } }).podcast.engine;
    expect(saved('long-form')).toBe('generative');
    expect(saved('neural')).toBe('neural');
  });

  test('custom sections are normalized into first-class stable ids', () => {
    const config = normalizeConfig({
      customSections: [
        {
          title: 'Project pulse',
          instructions: 'Gather decisions and blockers.',
          sources: ['psd-data', 'psd-plaud'],
        },
      ],
    });
    expect(config.customSections).toEqual([
      {
        id: 'custom-project-pulse',
        title: 'Project pulse',
        instructions: 'Gather decisions and blockers.',
        sources: ['psd-data', 'psd-plaud'],
      },
    ]);
  });

  test('an explicit empty enabled-section list supports custom-only briefs', () => {
    expect(normalizeConfig({ enabledSections: [] }).enabledSections).toEqual(
      [],
    );
  });

  test('calendar bounds follow the configured timezone across DST', () => {
    expect(dayWindow('2026-07-29', 'America/Los_Angeles')).toEqual({
      timeMin: '2026-07-29T07:00:00.000Z',
      timeMax: '2026-07-30T07:00:00.000Z',
    });
    expect(dayWindow('2026-01-29', 'America/Los_Angeles')).toEqual({
      timeMin: '2026-01-29T08:00:00.000Z',
      timeMax: '2026-01-30T08:00:00.000Z',
    });
  });

  test('--test self-check is offline and passes', () => {
    expect(selfCheck()).toMatchObject({
      status: 'ok',
      mode: 'test',
      offline: true,
    });
  });

  test('authority selector flags are rejected', async () => {
    await expect(
      main(
        [
          'node',
          'run.js',
          '--owner-email',
          'alternate@example.net',
          '--data-only',
        ],
        {},
      ),
    ).rejects.toMatchObject({
      code: 'bad_args',
      phase: 'arguments',
    });
  });

  test('ambiguous mode combinations are rejected', async () => {
    await expect(
      main(
        [
          'node',
          'run.js',
          '--user',
          'owner@example.net',
          '--data-only',
          '--both',
        ],
        {},
      ),
    ).rejects.toMatchObject({
      code: 'bad_args',
      phase: 'arguments',
    });
  });

  test('no config file still completes a private newspaper run', async () => {
    const dir = makeTempDir();
    process.env.PSD_MORNING_BRIEF_STATE_DIR = dir;
    const emitted = [];
    const result = await main(
      [
        'node',
        'run.js',
        '--user',
        'owner@example.net',
        '--both',
      ],
      {
        now: new Date('2026-07-29T14:00:00.000Z'),
        emit: (value) => emitted.push(value),
        registry: [
          {
            id: 'calendar',
            title: "Today's calendar",
            available: async () => true,
            fetch: async () => ({ events: [] }),
          },
        ],
        runExternal: () => ({
          code: 0,
          stdout: JSON.stringify({
            status: 'ok',
            url: 'https://example.net/audio/default.mp3',
            voice: 'Ruth',
            engine: 'generative',
          }),
          stderr: '',
        }),
        broker: async () => ({
          httpStatus: 201,
          payload: {
            data: {
              id: 'default-brief',
              slug: 'morning-brief-2026-07-29',
              title: 'Morning Brief — 2026-07-29',
              visibilityLevel: 'private',
              url: 'https://example.net/c/morning-brief-2026-07-29',
            },
          },
        }),
      },
    );
    expect(result.artifact.visibility).toBe('private');
    expect(result.podcast.enabled).toBe(true);
    expect(result.deliveryMessage).toContain(
      'https://example.net/c/morning-brief-2026-07-29',
    );
    expect(emitted).toEqual([result]);
  });
});

describe('section availability and synthesis request', () => {
  test('unavailable core sections are omitted from snapshot and request', async () => {
    const registry = [
      {
        id: 'calendar',
        title: 'Calendar',
        available: async () => true,
        fetch: async () => ({ events: [] }),
      },
      {
        id: 'inbox',
        title: 'Inbox',
        available: async () => false,
        fetch: async () => {
          throw new Error('must not run');
        },
      },
    ];
    const config = normalizeConfig({
      enabledSections: ['calendar', 'inbox'],
      customSections: [
        {
          title: 'Project pulse',
          instructions: 'Gather changes.',
          sources: ['psd-data'],
        },
      ],
      people: [],
    });
    const snapshot = await gatherSnapshot(
      {
        user: 'owner@example.net',
        config,
        now: new Date('2026-07-29T14:00:00.000Z'),
      },
      {
        registry,
        broker: async () => {
          throw new Error('unexpected broker call');
        },
      },
    );
    expect(snapshot.sections.map((section) => section.id)).toEqual([
      'calendar',
      'custom-project-pulse',
    ]);
    expect(snapshot.omittedSections).toContainEqual(
      expect.objectContaining({ id: 'inbox' }),
    );
    expect(
      makeSynthesisRequest(snapshot).availableSections.map(
        (section) => section.id,
      ),
    ).not.toContain('inbox');
  });

  test('configured people are resolved only through the directory broker', async () => {
    const calls = [];
    const snapshot = await gatherSnapshot(
      {
        user: 'owner@example.net',
        config: normalizeConfig({
          enabledSections: ['calendar'],
          people: [{ email: 'person@example.net', note: 'Collaborator' }],
        }),
        now: new Date('2026-07-29T14:00:00.000Z'),
      },
      {
        registry: [
          {
            id: 'calendar',
            title: 'Calendar',
            available: async () => true,
            fetch: async () => ({ events: [] }),
          },
        ],
        broker: async (route, payload) => {
          calls.push({ route, payload });
          return {
            found: true,
            displayName: 'Directory Person',
            email: payload.email,
          };
        },
      },
    );
    expect(calls).toEqual([
      {
        route: '/api/agent/directory-lookup',
        payload: { email: 'person@example.net' },
      },
    ]);
    expect(snapshot.people[0].displayName).toBe('Directory Person');
  });

  test('snapshot writer returns a usable data path', () => {
    const dir = makeTempDir();
    const snapshot = snapshotFixture();
    const result = writeSnapshot(
      snapshot,
      makeSynthesisRequest(snapshot),
      dir,
    );
    expect(result.dataFile).toBe(path.join(dir, 'data.json'));
    expect(
      JSON.parse(validatedFs.readFileSync(result.dataFile, 'utf8')).title,
    ).toBe(snapshot.title);
    expect(result.synthesisRequest.dataFile).toBe(result.dataFile);
    expect(result.synthesisFile).toBe(path.join(dir, 'synthesis.json'));
    expect(result.synthesisRequest.synthesisFile).toBe(result.synthesisFile);
  });

  test('snapshot writer drops an earlier synthesis from a reused folder', () => {
    const dir = makeTempDir();
    const stale = path.join(dir, 'synthesis.json');
    validatedFs.writeFileSync(stale, '{}');
    const snapshot = snapshotFixture();
    writeSnapshot(snapshot, makeSynthesisRequest(snapshot), dir);
    expect(validatedFs.existsSync(stale)).toBe(false);
  });
});

describe('compose finds the synthesis', () => {
  function gathered() {
    const snapshot = snapshotFixture();
    return writeSnapshot(
      snapshot,
      makeSynthesisRequest(snapshot),
      makeTempDir(),
    );
  }
  const compose = ({ dataFile }, given) =>
    main([
      'node',
      'run.js',
      '--user',
      'person@example.net',
      '--compose',
      '--data-file',
      dataFile,
      ...(given ? ['--synthesis-file', given] : []),
    ]);

  test('beside the snapshot when the given path is wrong or left out', async () => {
    const written = gathered();
    // Not an object, so compose stops right after reading it.
    validatedFs.writeFileSync(written.synthesisFile, '[]');
    const wrong = path.join(makeTempDir(), 'brief-synthesis.json');
    for (const given of [wrong, undefined]) {
      await expect(compose(written, given)).rejects.toMatchObject({
        code: 'bad_synthesis',
      });
    }
  });

  test('says where to write it when there is none', async () => {
    const written = gathered();
    await expect(compose(written)).rejects.toMatchObject({
      code: 'synthesis_missing',
      message: expect.stringContaining(written.synthesisFile),
    });
  });
});

describe('synthesis and newspaper', () => {
  test('podcast-enabled synthesis requires a complete script', () => {
    const snapshot = snapshotFixture();
    expect(() =>
      validateSynthesis(
        { ...synthesisFixture(), podcastScript: '' },
        snapshot,
        normalizeConfig(),
      ),
    ).toThrow(BriefError);
  });

  test('configured custom sections cannot be silently dropped', () => {
    const snapshot = snapshotFixture();
    const missingCustom = {
      ...synthesisFixture(),
      sections: synthesisFixture().sections.filter(
        (section) => section.id !== 'custom-focus',
      ),
    };
    expect(() =>
      validateSynthesis(
        missingCustom,
        snapshot,
        normalizeConfig(),
      ),
    ).toThrow(/missing configured custom section/);
  });

  test('every gathered inbox item receives a valid decision', () => {
    const snapshot = snapshotFixture();
    snapshot.sections.push({
      id: 'inbox',
      title: 'Inbox triage',
      status: 'ok',
      data: { emails: [{ id: 'message-1', subject: 'A decision' }] },
    });
    expect(() =>
      validateSynthesis(
        synthesisFixture(),
        snapshot,
        normalizeConfig(),
      ),
    ).toThrow(/decision for every inbox item/);
    const deterministic = deterministicSynthesis(
      snapshot,
      normalizeConfig(),
    );
    expect(
      validateSynthesis(deterministic, snapshot, normalizeConfig())
        .inboxDecisions,
    ).toEqual([
      {
        messageId: 'message-1',
        decision: 'review',
        rationale: 'Review this message in the inbox.',
      },
    ]);
  });

  test('custom source instructions are not rendered as fallback content', () => {
    const snapshot = snapshotFixture();
    const html = renderNewspaper({
      snapshot,
      synthesis: {
        ...synthesisFixture(),
        sections: [],
      },
      podcast: { enabled: false },
    });
    expect(html).not.toContain('Summarize changes.');
  });

  test('custom sections render as newspaper desks and empty core states are clean', () => {
    const snapshot = snapshotFixture();
    snapshot.sections[0] = {
      ...snapshot.sections[0],
      status: 'empty',
      data: { events: [] },
    };
    const synthesis = {
      ...synthesisFixture(),
      sections: synthesisFixture().sections.filter(
        (section) => section.id === 'custom-focus',
      ),
    };
    const html = renderNewspaper({
      snapshot,
      synthesis,
      podcast: { enabled: false },
    });
    expect(html).toContain('Custom desk');
    expect(html).toContain('Strategic focus');
    expect(html).toContain(DEFAULT_EMPTY_MESSAGES.calendar);
  });

  // #2034: the recording is a private Drive file, so the page links to it
  // rather than embedding a player whose source would have to be public.
  test('the podcast renders as a link to the private Drive file', () => {
    const html = renderNewspaper({
      snapshot: snapshotFixture(),
      synthesis: synthesisFixture(),
      podcast: { enabled: true, url: 'https://drive.example.net/file/d/abc/view' },
    });
    expect(html).toContain('href="https://drive.example.net/file/d/abc/view"');
    expect(html).toContain('private file shared with you only');
    expect(html).not.toContain('<audio');
  });

  test('an unexplained missing URL still reads as unavailable', () => {
    const html = renderNewspaper({
      snapshot: snapshotFixture(),
      synthesis: synthesisFixture(),
      podcast: { enabled: true, url: null },
    });
    expect(html).toContain('Audio was disabled or unavailable');
  });

  test('HTML and unsafe URLs are escaped instead of executed', () => {
    expect(escapeHtml('<script>alert(1)</script>')).toBe(
      '&lt;script&gt;alert(1)&lt;/script&gt;',
    );
    expect(safeUrl('javascript:alert(1)')).toBeNull();
  });

  test('lead story scoring generalizes across enabled sections', () => {
    const snapshot = snapshotFixture();
    snapshot.sections.push({
      id: 'freshservice',
      title: 'Service desk',
      data: {
        tickets: [
          { subject: 'Critical overdue approval' },
          { subject: 'Urgent incident' },
        ],
      },
    });
    expect(
      computeLeadStory(snapshot, {
        calendar: 1,
        freshservice: 6,
      }).sectionId,
    ).toBe('freshservice');
  });
});

describe('Atrium delivery and podcast', () => {
  test('Atrium create is explicit private create with no authority selector or publish', async () => {
    const calls = [];
    const created = await createPrivateAtriumArtifact(
      snapshotFixture(),
      '<!doctype html><p>brief</p>',
      async (route, payload) => {
        calls.push({ route, payload });
        return {
          httpStatus: 201,
          payload: {
            data: {
              id: 'brief-id',
              slug: 'morning-brief-2026-07-29',
              title: 'Morning Brief — 2026-07-29',
              visibilityLevel: 'private',
              url: 'https://example.net/c/morning-brief-2026-07-29',
            },
          },
        };
      },
    );
    expect(created.id).toBe('brief-id');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      route: '/api/agent/atrium',
      payload: {
        method: 'POST',
        path: '',
        body: {
          kind: 'artifact',
          bodyFormat: 'html',
          codeEncoding: 'base64',
          visibility: { level: 'private' },
        },
      },
    });
    expect(JSON.stringify(calls[0].payload)).not.toMatch(
      /ownerEmail|userEmail|userId|publish/,
    );
  });

  test('missing Atrium capability is a hard failure with no fallback', async () => {
    await expect(
      createPrivateAtriumArtifact(
        snapshotFixture(),
        '<!doctype html>',
        async () => ({
          httpStatus: 403,
          payload: {
            error: {
              code: 'FORBIDDEN',
              message: 'Atrium authoring capability is required',
            },
          },
        }),
      ),
    ).rejects.toMatchObject({
      code: 'atrium_delivery_failed',
      phase: 'atrium',
    });
  });

  test('compose generates podcast by default and returns both DM links', async () => {
    const dir = makeTempDir();
    process.env.PSD_MORNING_BRIEF_STATE_DIR = dir;
    const externalCalls = [];
    const brokerCalls = [];
    const result = await composeBrief(
      {
        user: 'owner@example.net',
        config: normalizeConfig(),
        snapshot: snapshotFixture(),
        synthesis: synthesisFixture(),
      },
      {
        runExternal: (spec) => {
          externalCalls.push(spec);
          return {
            code: 0,
            stdout: JSON.stringify({
              status: 'ok',
              url: 'https://example.net/audio/today.mp3',
              voice: 'Ruth',
              engine: 'generative',
            }),
            stderr: '',
          };
        },
        broker: async (route, payload) => {
          brokerCalls.push({ route, payload });
          return {
            httpStatus: 201,
            payload: {
              data: {
                id: 'brief-id',
                slug: 'morning-brief-2026-07-29',
                title: 'Morning Brief — 2026-07-29',
                visibilityLevel: 'private',
                url: 'https://example.net/c/morning-brief-2026-07-29',
              },
            },
          };
        },
      },
    );
    // Copied before toMatchObject, which (under Bun) leaves the asymmetric
    // matcher in place of the matched property.
    const ttsArgs = [...externalCalls[0].args];
    expect(externalCalls[0]).toMatchObject({
      skill: 'tts',
      args: expect.arrayContaining([
        '--engine',
        'generative',
        '--name',
        'Morning Brief 2026-07-29',
      ]),
    });
    // #2034: the podcast narrates the owner's inbox and calendar. It is
    // always private — the brief never asks psd-tts for a public link.
    for (const flag of ['--to', 'public', '--public-confirmed']) {
      expect(ttsArgs.includes(flag)).toBe(false);
    }
    expect(result.deliveryMessage).toContain(
      'https://example.net/c/morning-brief-2026-07-29',
    );
    expect(result.deliveryMessage).toContain(
      'https://example.net/audio/today.mp3',
    );
    expect(result.deliveryMessage).toContain('shared with you only');
    expect(brokerCalls).toHaveLength(1);
  });
});

describe('podcast settings and failures', () => {
  test('per-user config can disable podcast generation', async () => {
    const dir = makeTempDir();
    process.env.PSD_MORNING_BRIEF_STATE_DIR = dir;
    const config = normalizeConfig({ podcast: { enabled: false } });
    const result = await composeBrief(
      {
        user: 'owner@example.net',
        config,
        snapshot: snapshotFixture(),
        synthesis: { ...synthesisFixture(), podcastScript: '' },
      },
      {
        runExternal: () => {
          throw new Error('TTS must not run');
        },
        broker: async () => ({
          httpStatus: 201,
          payload: {
            data: {
              id: 'brief-id',
              slug: 'brief',
              title: 'Morning Brief — 2026-07-29',
              visibilityLevel: 'private',
              url: 'https://example.net/c/brief',
            },
          },
        }),
      },
    );
    expect(result.podcast.enabled).toBe(false);
    expect(result.deliveryMessage).not.toContain('.mp3');
  });

  // Private narration is never content-gated (#2034), so every psd-tts
  // failure is a real one and must stay loud rather than hide an outage
  // behind a missing recording.
  test('any other psd-tts failure still fails the run', async () => {
    const dir = makeTempDir();
    process.env.PSD_MORNING_BRIEF_STATE_DIR = dir;
    await expect(
      composeBrief(
        {
          user: 'owner@example.net',
          config: normalizeConfig(),
          snapshot: snapshotFixture(),
          synthesis: synthesisFixture(),
        },
        {
          runExternal: () => ({
            code: 1,
            stdout: JSON.stringify({
              status: 'error',
              error: 'upstream_error',
              message: 'Polly relay returned HTTP 500',
            }),
            stderr: '',
          }),
          broker: async () => {
            throw new Error('must not reach delivery');
          },
        },
      ),
    ).rejects.toThrow(/upstream_error|Polly/);
  });

});

describe('retention and failures', () => {
  test('retention deletes only ledger-tracked briefs older than retainDays', async () => {
    const dir = makeTempDir();
    process.env.PSD_MORNING_BRIEF_STATE_DIR = dir;
    validatedFs.writeFileSync(
      path.join(dir, 'briefs.json'),
      JSON.stringify([
        {
          id: 'old-owned',
          createdAt: '2026-06-01T12:00:00.000Z',
          localDate: '2026-06-01',
        },
        {
          id: 'recent-owned',
          createdAt: '2026-07-28T12:00:00.000Z',
          localDate: '2026-07-28',
        },
      ]),
    );
    const calls = [];
    const retention = await applyRetention(
      { id: 'today', slug: 'today' },
      snapshotFixture(),
      normalizeConfig({ retainDays: 30 }),
      async (route, payload) => {
        calls.push({ route, payload });
        return { httpStatus: 200, payload: { data: { deleted: true } } };
      },
    );
    expect(calls).toEqual([
      {
        route: '/api/agent/atrium',
        payload: { method: 'DELETE', path: '/old-owned' },
      },
    ]);
    expect(retention.deleted).toEqual(['old-owned']);
    const ledger = JSON.parse(
      validatedFs.readFileSync(path.join(dir, 'briefs.json'), 'utf8'),
    );
    expect(ledger.map((entry) => entry.id)).toEqual([
      'recent-owned',
      'today',
    ]);
  });

  test('fatal failure reporting contains no model-supplied owner selector', async () => {
    const calls = [];
    await reportFailure(
      new BriefError('Delivery failed', 'delivery_failed', 'atrium'),
      {
        broker: async (route, payload) => {
          calls.push({ route, payload });
          return { logged: true };
        },
      },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].route).toBe('/api/agent/failures');
    expect(calls[0].payload.context).toMatchObject({
      skill: 'psd-morning-brief',
      phase: 'atrium',
    });
    expect(JSON.stringify(calls[0].payload)).not.toMatch(
      /ownerEmail|userEmail|userId/,
    );
  });

  // validateSynthesis discards the whole brief over one undecided inbox item,
  // so the request has to hand the model the exact checklist rather than leave
  // it to transcribe opaque ids out of the snapshot file.
  test('synthesis request enumerates every inbox id it will be judged against', () => {
    const snapshot = {
      displayDate: 'Monday, August 17',
      localDate: '2026-08-17',
      sections: [
        {
          id: 'inbox',
          title: 'Inbox',
          status: 'ready',
          data: {
            emails: [
              { id: '1a00a7a08af776d1', subject: 'One' },
              { id: '1a00a47b970cf5e1', subject: 'Two' },
              { id: '', subject: 'Unusable id is not required' },
            ],
          },
        },
      ],
    };
    const request = makeSynthesisRequest(snapshot);

    expect(request.requiredInboxDecisionIds).toEqual([
      '1a00a7a08af776d1',
      '1a00a47b970cf5e1',
    ]);
    // The checklist must match what validateSynthesis actually enforces:
    // deciding exactly these ids has to produce a valid synthesis.
    const accepted = validateSynthesis(
      {
        ...deterministicSynthesis(snapshot, normalizeConfig()),
        inboxDecisions: request.requiredInboxDecisionIds.map((messageId) => ({
          messageId,
          decision: 'archive',
          rationale: 'Handled.',
        })),
      },
      snapshot,
      normalizeConfig(),
    );
    expect(accepted.inboxDecisions.map((d) => d.messageId)).toEqual(
      request.requiredInboxDecisionIds,
    );
    expect(request.rules.join(' ')).toContain('2 total');
  });
});

describe('external processes', () => {
  test('a slow news scan does not time out the calendar request', async () => {
    // The broker is a separate process, as in the agent container: its reply is
    // network I/O, which a blocked event loop reads only after the deadline
    // timer has already fired.
    const server = spawn(process.execPath, [
      '-e',
      `const s = require('node:http').createServer((req, res) =>
         setTimeout(() => res.end(), 50));
       s.listen(0, '127.0.0.1', () => console.log(s.address().port));`,
    ]);
    try {
      const port = await new Promise((resolve) =>
        server.stdout.once('data', (chunk) => resolve(String(chunk).trim())),
      );
      const snapshot = await gatherSnapshot(
        {
          user: 'person@psd401.net',
          config: normalizeConfig({
            enabledSections: ['calendar', 'news'],
            news: { topics: ['schools'] },
          }),
        },
        {
          broker: async () => {
            const response = await fetch(`http://127.0.0.1:${port}/`, {
              signal: AbortSignal.timeout(500),
            });
            await response.text();
            return { stdout: JSON.stringify({ items: [] }) };
          },
          runExternal: () =>
            runProcess(process.execPath, [
              '-e',
              `setTimeout(() => console.log(JSON.stringify({
                total_items: 1, brief_markdown: 'story' })), 1200)`,
            ]),
        },
      );
      expect(snapshot.sections.map((section) => section.id)).toEqual([
        'calendar',
        'news',
      ]);
    } finally {
      server.kill();
    }
  });

  test('passes input and returns output and exit code', async () => {
    const result = await runProcess(
      process.execPath,
      [
        '-e',
        `process.stdin.on('data', (d) => process.stdout.write(d));
         process.stdin.on('end', () => { process.exitCode = 3; });`,
      ],
      { input: 'héllo' },
    );
    expect(result).toEqual({ code: 3, stdout: 'héllo', stderr: '' });
  });

  test('a timeout or a missing command resolves as a failure', async () => {
    const slow = await runProcess(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)'],
      { timeoutMs: 200 },
    );
    expect(slow.code).toBe(1);
    expect(slow.stderr).toContain('timed out after 200 ms');
    const missing = await runProcess('/nonexistent/psd-command', []);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('ENOENT');
  });
});
