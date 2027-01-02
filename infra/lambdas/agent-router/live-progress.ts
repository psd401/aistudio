/**
 * The live message Google Chat shows while a turn runs: what the agent is doing
 * now, the steps so far, and Chat's own Stop button.
 *
 * Built on `spaces.streamMessages` (preview at the time of writing), called over
 * REST because the pinned @googleapis/chat client does not have it.
 *
 * Everything here is best effort. The reply itself must never depend on it: any
 * failure closes the live message and the caller posts the reply the ordinary
 * way, with its durable retry.
 *
 * Limits this file is written around:
 *   - every append or patch must carry the token the previous call returned, so
 *     calls run strictly one at a time, and a call whose outcome is unknown
 *     ends the stream (its token is lost);
 *   - about one append or patch per second per stream;
 *   - a stream idle for 10 minutes is finalised by Chat, so heartbeats refresh it;
 *   - status text is at most 250 characters.
 */

import { cutToByteBudget } from './chat-text-budget';

const CHAT_API = 'https://chat.googleapis.com/v1';
const MIN_UPDATE_INTERVAL_MS = 1_100;
const STOP_POLL_INTERVAL_MS = 2_000;
const MAX_STATUS_CHARS = 250;
const MAX_STEPS = 40;
// The runtime already shortens a label to 120 characters. This only bounds what
// a faulty one could send, so it allows four bytes for each.
const MAX_LABEL_BYTES = 480;
const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_STOP_ATTEMPTS = 3;

export interface StreamRequest {
  method: 'POST' | 'PATCH' | 'DELETE';
  url: string;
  body?: Record<string, unknown>;
}

export interface LiveProgressLog {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

/** A live message another invocation started, with its latest token. */
export interface SavedStream {
  streamName: string;
  token: string;
}

export interface LiveProgressDependencies {
  /** The live message shown while this turn waited, if there was one. */
  resume?(): Promise<SavedStream | undefined>;
  /** Rejects on a non-2xx answer, with the HTTP status on the error. */
  request(input: StreamRequest): Promise<Record<string, unknown>>;
  /** Whether the person who sent the message has pressed Stop. */
  isStopRequested(streamName: string): Promise<boolean>;
  /** Ends the running turn. False when there was no such turn to end. */
  stopTurn(): Promise<boolean>;
  /** Only the person who asked can read this conversation. */
  isPrivate?: boolean;
  /** Whether the reply will be Markdown for Chat to render itself. */
  markdown?: boolean;
  log: LiveProgressLog;
  now?: () => number;
}

/** One event from the agent runtime's response stream. */
export type AgentStreamEvent = Record<string, unknown>;

const SKILL_STEPS: Readonly<Record<string, string>> = {
  'chat-card': 'Building a card',
  'chat-chart': 'Drawing a chart',
  'psd-aistudio': 'Using AI Studio',
  'psd-atrium': 'Working in Atrium',
  'psd-canva': 'Working in Canva',
  'psd-data': 'Looking up district data',
  'psd-deep-research': 'Researching',
  'psd-directory': 'Checking the staff directory',
  'psd-email-triage': 'Going through email',
  'psd-freshservice': 'Checking Freshservice',
  'psd-github': 'Working in GitHub',
  'psd-goals': 'Checking goals',
  'psd-html-artifact': 'Building a page',
  'psd-image-gen': 'Making an image',
  'psd-iready-report': 'Building an i-Ready report',
  'psd-last30days': 'Researching recent news',
  'psd-learning-simulation': 'Building a simulation',
  'psd-past-chats': 'Looking through past chats',
  'psd-pdf-to-markdown': 'Reading a PDF',
  'psd-print-pdf': 'Making a PDF',
  'psd-publish-file': 'Preparing a file',
  'psd-schedules': 'Checking schedules',
  'psd-summarize': 'Summarizing',
  'psd-transcribe': 'Transcribing audio',
  'psd-tts': 'Recording audio',
  'psd-workspace': 'Working in Google Workspace',
  'quartile-growth-report': 'Building a growth report',
};

const TOOL_STEPS: Readonly<Record<string, string>> = {
  apply_patch: 'Editing a file',
  deep_research: 'Researching',
  edit: 'Editing a file',
  image: 'Looking at an image',
  memory_get: 'Checking notes',
  memory_search: 'Checking notes',
  pdf: 'Reading a PDF',
  read: 'Reading a file',
  sessions_spawn: 'Starting a helper',
  web_fetch: 'Reading a web page',
  web_search: 'Searching the web',
  write: 'Writing a file',
};

function lookup(
  table: Readonly<Record<string, string>>,
  key: unknown
): string | undefined {
  return typeof key === 'string' && Object.hasOwn(table, key)
    ? table[key]
    : undefined;
}

/**
 * Plain words for a tool start. In a private conversation the agent's own label
 * is used when it sent one. Everywhere else it is only ever fixed text: every
 * member can read the steps, so nothing the model or a file supplied goes in.
 * Undefined for work that has no words, which is not worth a step of its own.
 */
export function progressStepTitle(
  event: AgentStreamEvent,
  isPrivate = false
): string | undefined {
  const label =
    isPrivate && typeof event.label === 'string' ? event.label.trim() : '';
  if (label) return cutToByteBudget(label, MAX_LABEL_BYTES);
  return (
    lookup(SKILL_STEPS, event.skill) ??
    lookup(TOOL_STEPS, event.tool)
  );
}

function elapsedStatus(status: string, elapsedSeconds: number): string {
  const minutes = Math.floor(elapsedSeconds / 60);
  return minutes < 1 ? status : `${status} (${minutes} min so far)`;
}

function httpStatus(error: unknown): number | undefined {
  const candidate = error as {
    status?: unknown;
    code?: unknown;
    response?: { status?: unknown };
  } | null;
  for (const value of [
    candidate?.response?.status,
    candidate?.status,
    candidate?.code,
  ]) {
    const status = Number(value);
    if (Number.isInteger(status) && status >= 100) return status;
  }
  return undefined;
}

const CHAT_MESSAGE_NAME = /^spaces\/[^/]+\/messages\/[^/]+$/;

/** A card click is given a made-up message name, which Chat cannot reply to. */
export function isRealChatMessageName(name: string | undefined): boolean {
  return CHAT_MESSAGE_NAME.test(name ?? '');
}

export class LiveProgress {
  /** Fixed for the life of the stream. */
  readonly markdown: boolean;
  private streamName: string | undefined;
  private token: string | undefined;
  private ended = false;
  private broken = false;
  private readonly started: Promise<void>;
  private sending: Promise<void> | undefined;
  private sendTimer: NodeJS.Timeout | undefined;
  private stopTimer: NodeJS.Timeout | undefined;
  private lastSentAt: number;
  private rateLimited = 0;

  private status = 'Getting ready…';
  private sentStatus = this.status;
  // Chat was seen to offer Stop only after a message's first updates, so it gets
  // a step at the start.
  private pendingSteps: string[] = ['Getting ready'];
  private lastStep: string | undefined;
  private stepCount = 0;

  private stoppable = false;
  private stopSeen = false;
  private stopAccepted = false;
  private stopAttempts = 0;

  constructor(
    private readonly spaceName: string,
    referencedMessage: string,
    private readonly dependencies: LiveProgressDependencies
  ) {
    this.markdown = dependencies.markdown === true;
    this.lastSentAt = this.now();
    this.started = this.create(referencedMessage);
  }

  /** Never throws: it runs inside the loop that reads the agent's reply. */
  onAgentEvent(event: AgentStreamEvent): void {
    if (this.ended) return;
    if (event.type === 'start') {
      this.stoppable = event.stoppable === true;
      this.setStatus('Thinking…');
    } else if (event.type === 'progress') {
      const title = progressStepTitle(event, this.dependencies.isPrivate);
      if (title) this.addStep(title);
    } else if (event.type === 'heartbeat') {
      this.setStatus(
        elapsedStatus(
          this.lastStep ? `${this.lastStep}…` : 'Thinking…',
          Number(event.elapsed_s) || 0
        )
      );
    }
  }

  /**
   * Turn the live message into the finished reply. `extras` are the chunks for
   * whatever goes with the text, such as cards. False means nothing was
   * posted, or nothing we can be sure of, and the caller must post it.
   */
  async finish(
    text: string,
    extras: ReadonlyArray<Record<string, unknown>> = []
  ): Promise<boolean> {
    if (!(await this.settle())) return false;
    const body = {
      chunkToken: this.token,
      streamContentChunks: [
        ...this.takeSteps(),
        { text },
        ...extras,
      ],
    };
    try {
      await this.commit(body);
      return true;
    } catch (error) {
      // Possibly posted, if only the answer was lost. Posting again risks a
      // duplicate; not posting risks silence, which is worse.
      this.dependencies.log.warn('Live message could not be finished', {
        status: httpStatus(error),
        error: error instanceof Error ? error.message : String(error),
      });
      await this.remove();
      return false;
    }
  }

  /** Take the live message away. Does nothing once it was finished. */
  async discard(): Promise<void> {
    if (this.ended) return;
    if ((await this.settle()) || this.streamName) await this.remove();
  }

  private now(): number {
    return (this.dependencies.now ?? Date.now)();
  }

  private streamUrl(suffix = ''): string {
    return `${CHAT_API}/${this.streamName}${suffix}`;
  }

  private async create(referencedMessage: string): Promise<void> {
    try {
      const saved = await this.dependencies.resume?.();
      if (saved && (await this.takeOver(saved))) return;
      const stream = await this.dependencies.request({
        method: 'POST',
        url: `${CHAT_API}/${this.spaceName}/streamMessages`,
        body: {
          referencedMessage,
          progressText: this.sentStatus,
          // Always said outright: left out, Chat uses the app's own setting.
          markupSyntax: this.markdown
            ? 'MARKUP_SYNTAX_MARKDOWN'
            : 'MARKUP_SYNTAX_CHAT',
        },
      });
      if (typeof stream.name !== 'string') {
        throw new TypeError('stream has no name');
      }
      this.opened(stream.name, stream);
    } catch (error) {
      this.broken = true;
      this.dependencies.log.warn('Live message could not be started', {
        space: this.spaceName,
        status: httpStatus(error),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private opened(streamName: string, response: Record<string, unknown>): void {
    this.streamName = streamName;
    this.takeToken(response);
    this.lastSentAt = this.now();
    this.watchForStop();
    this.scheduleSend();
  }

  /** Continue a message shown while waiting. False means start a new one. */
  private async takeOver(saved: SavedStream): Promise<boolean> {
    const url = `${CHAT_API}/${saved.streamName}`;
    try {
      const response = await this.dependencies.request({
        method: 'PATCH',
        url: `${url}?updateMask=progressText`,
        body: { nextChunkToken: saved.token, progressText: this.sentStatus },
      });
      this.opened(saved.streamName, response);
      return true;
    } catch (error) {
      this.dependencies.log.warn('Waiting message could not be continued', {
        status: httpStatus(error),
        error: error instanceof Error ? error.message : String(error),
      });
      // Left alone it would sit above the answer saying it is still waiting.
      await this.dependencies
        .request({ method: 'DELETE', url })
        .catch(() => undefined);
      return false;
    }
  }

  private takeToken(response: Record<string, unknown>): void {
    if (typeof response.nextChunkToken !== 'string') {
      throw new TypeError('stream response has no nextChunkToken');
    }
    this.token = response.nextChunkToken;
  }

  private setStatus(status: string): void {
    // Once the person pressed Stop, that is the only news they want.
    this.status = (this.stopSeen ? 'Stopping…' : status).slice(
      0,
      MAX_STATUS_CHARS
    );
    this.scheduleSend();
  }

  private addStep(title: string): void {
    if (title !== this.lastStep && this.stepCount < MAX_STEPS) {
      this.pendingSteps.push(title);
      this.stepCount += 1;
    }
    this.lastStep = title;
    this.setStatus(`${title}…`);
  }

  private takeSteps(): Array<{ step: { title: string } }> {
    return this.pendingSteps.splice(0).map(title => ({ step: { title } }));
  }

  private get dirty(): boolean {
    return this.pendingSteps.length > 0 || this.status !== this.sentStatus;
  }

  private scheduleSend(): void {
    if (
      !this.token ||
      this.ended ||
      this.broken ||
      this.sending ||
      this.sendTimer ||
      !this.dirty
    ) {
      return;
    }
    const wait = this.lastSentAt + MIN_UPDATE_INTERVAL_MS - this.now();
    this.sendTimer = setTimeout(() => {
      this.sendTimer = undefined;
      this.sending = this.send().finally(() => {
        this.sending = undefined;
        this.scheduleSend();
      });
    }, Math.max(0, wait));
  }

  private async send(): Promise<void> {
    const steps = this.takeSteps();
    const status = this.status;
    try {
      const response = await this.dependencies.request(
        steps.length > 0
          ? {
              method: 'POST',
              url: this.streamUrl(':appendStreamMessageContent'),
              body: {
                chunkToken: this.token,
                progressText: status,
                streamContentChunks: steps,
              },
            }
          : {
              method: 'PATCH',
              url: this.streamUrl('?updateMask=progressText'),
              body: { nextChunkToken: this.token, progressText: status },
            }
      );
      this.takeToken(response);
      this.sentStatus = status;
      this.rateLimited = 0;
    } catch (error) {
      const code = httpStatus(error);
      if (code === 429 && this.rateLimited < MAX_RATE_LIMIT_RETRIES) {
        // Refused before it was applied, so the token is still good.
        this.rateLimited += 1;
        this.pendingSteps.unshift(...steps.map(({ step }) => step.title));
      } else {
        this.broken = true;
        this.dependencies.log.warn('Live message stopped updating', {
          status: code,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      this.lastSentAt = this.now();
    }
  }

  private async commit(body: Record<string, unknown>): Promise<void> {
    const request = {
      method: 'POST' as const,
      url: this.streamUrl(':commit'),
      body,
    };
    try {
      await this.dependencies.request(request);
    } catch (error) {
      if (httpStatus(error) !== 429) throw error;
      await new Promise(resolve => setTimeout(resolve, MIN_UPDATE_INTERVAL_MS));
      await this.dependencies.request(request);
    }
  }

  /** Stop all updates. True when the stream is healthy enough to commit. */
  private async settle(): Promise<boolean> {
    if (this.ended) return false;
    this.ended = true;
    clearTimeout(this.sendTimer);
    await this.started;
    clearTimeout(this.sendTimer);
    clearTimeout(this.stopTimer);
    await this.sending;
    if (!this.broken) return true;
    await this.remove();
    return false;
  }

  private async remove(): Promise<void> {
    if (!this.streamName) return;
    const url = this.streamUrl();
    this.streamName = undefined;
    try {
      await this.dependencies.request({ method: 'DELETE', url });
    } catch (error) {
      this.dependencies.log.warn('Live message could not be removed', {
        status: httpStatus(error),
      });
    }
  }

  private watchForStop(): void {
    if (this.ended || this.stopAccepted) return;
    this.stopTimer = setTimeout(() => {
      void this.checkForStop().finally(() => this.watchForStop());
    }, STOP_POLL_INTERVAL_MS);
  }

  private async checkForStop(): Promise<void> {
    try {
      if (!this.stopSeen) {
        if (!(await this.dependencies.isStopRequested(this.streamName ?? ''))) {
          return;
        }
        this.stopSeen = true;
        this.setStatus('Stopping…');
      }
      // Before the runtime says it understands a stop, asking would only queue
      // an empty message behind the turn.
      if (
        !this.stoppable ||
        this.ended ||
        this.stopAttempts >= MAX_STOP_ATTEMPTS
      ) {
        return;
      }
      this.stopAttempts += 1;
      this.stopAccepted = await this.dependencies.stopTurn();
      this.dependencies.log.info('Stop sent to the running turn', {
        accepted: this.stopAccepted,
        attempt: this.stopAttempts,
      });
    } catch (error) {
      this.dependencies.log.warn('Stop check failed; will retry', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

// ---------------------------------------------------------------------------
// The Stop button's event
// ---------------------------------------------------------------------------

export interface StopRequest {
  streamName: string;
  userEmail: string;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {};
}

const STREAM_NAME = /^spaces\/[^/]+\/streamMessages\/[^/]+$/;

/**
 * Read a press of Stop from either event shape: the add-on one
 * (`chat.systemCommandPayload`) or the Chat API one (`type: SYSTEM_COMMAND`).
 */
export function readStopRequest(raw: Record<string, unknown>): StopRequest | null {
  const chat = record(raw.chat);
  const metadata =
    raw.type === 'SYSTEM_COMMAND'
      ? raw.systemCommandMetadata
      : record(chat.systemCommandPayload).systemCommandMetadata;
  const streamName = record(record(metadata).cancelStream).streamMessage;
  const userEmail = record(raw.user ?? chat.user).email;
  if (typeof streamName !== 'string' || !STREAM_NAME.test(streamName)) {
    return null;
  }
  if (typeof userEmail !== 'string' || !userEmail) return null;
  return { streamName, userEmail: userEmail.trim().toLowerCase() };
}
