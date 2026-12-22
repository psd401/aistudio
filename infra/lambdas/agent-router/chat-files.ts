/**
 * chat-files.ts — attach the agent's files to its reply.
 *
 * The agent names files in its workspace's `work/` folder (chat_files.py in the
 * image). They are private, so this runs only in a person's own direct message.
 * Google does not allow buttons on a message with an attachment, so each file is
 * its own message under the answer.
 *
 * Best effort: the agent has already delivered the file to the person's Drive.
 *
 * https://developers.google.com/workspace/chat/upload-media-attachments
 */

import type { Readable } from 'node:stream';

const MAX_FILES = 5;
const MAX_FILE_BYTES = 50 * 1024 * 1024;

/** The types psd-publish-file delivers to Drive. */
const CONTENT_TYPES: ReadonlyMap<string, string> = new Map([
  ['csv', 'text/csv'],
  ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['jpeg', 'image/jpeg'],
  ['jpg', 'image/jpeg'],
  ['md', 'text/markdown'],
  ['mp3', 'audio/mpeg'],
  ['mp4', 'video/mp4'],
  ['pdf', 'application/pdf'],
  ['png', 'image/png'],
  ['pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['txt', 'text/plain'],
  ['webp', 'image/webp'],
  ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
]);

export interface ChatFile {
  path: string;
  name: string;
  contentType: string;
}

export interface ChatFileDependencies {
  open(key: string): Promise<{ body: Readable; bytes: number }>;
  /** Returns the uploaded attachment, as `spaces.messages.create` takes it. */
  upload(
    spaceName: string,
    file: ChatFile,
    body: Readable
  ): Promise<Record<string, unknown>>;
  post(spaceName: string, body: Record<string, unknown>): Promise<void>;
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

/** Read what the image reported, keeping only files that may be attached. */
export function readChatFiles(value: unknown): ChatFile[] {
  if (!Array.isArray(value)) return [];
  return value
    .flatMap((path): ChatFile[] => {
      if (typeof path !== 'string') return [];
      const segments = path.split('/');
      const name = segments.at(-1) ?? '';
      const contentType = CONTENT_TYPES.get(
        name.split('.').pop()?.toLowerCase() ?? ''
      );
      const safe =
        segments.length > 1 &&
        segments[0] === 'work' &&
        segments.every(segment => segment !== '' && !/^\.{1,2}$/.test(segment));
      return safe && contentType ? [{ path, name, contentType }] : [];
    })
    .slice(0, MAX_FILES);
}

/** Office files open in Docs, Sheets or Slides, so their links say so. */
const DELIVERED_LINK =
  /^[ \t]*https:\/\/(?:drive\.google\.com\/file|docs\.google\.com\/(?:document|spreadsheets|presentation))\/d\/([\w-]+)\S*[ \t]*$/gm;

/**
 * Whether Chat already shows the file. It previews a Drive link in the answer,
 * so attaching the same file would show it twice. psd-publish-file has the agent
 * put a delivered file's link bare on its own line; a link inside a sentence or
 * a footnote is something else. Only for one file and one link: with more, it is
 * not certain that every file gets a preview.
 */
export function isShownByDriveLink(files: ChatFile[], reply: string): boolean {
  const ids = [...reply.matchAll(DELIVERED_LINK)].map(([, id]) => id);
  return files.length === 1 && new Set(ids).size === 1;
}

export async function sendChatFiles(
  target: { spaceName: string; threadName?: string; workspacePrefix: string },
  files: ChatFile[],
  { open, upload, post, log }: ChatFileDependencies
): Promise<void> {
  for (const file of files) {
    let body: Readable | undefined;
    try {
      const opened = await open(`${target.workspacePrefix}/${file.path}`);
      body = opened.body;
      if (opened.bytes > MAX_FILE_BYTES) {
        log.warn('File is too large to attach', { bytes: opened.bytes });
        continue;
      }
      const attachment = await upload(target.spaceName, file, body);
      await post(target.spaceName, {
        text: file.name,
        attachment: [attachment],
        ...(target.threadName ? { thread: { name: target.threadName } } : {}),
      });
      // Never the name: it can say what is in the file.
      log.info('File attached to the reply', {
        bytes: opened.bytes,
        contentType: file.contentType,
      });
    } catch (error) {
      log.warn('File could not be attached', {
        contentType: file.contentType,
        error: error instanceof Error ? error.name : 'unknown',
        status: (error as { code?: unknown } | null)?.code,
      });
    } finally {
      body?.destroy();
    }
  }
}
