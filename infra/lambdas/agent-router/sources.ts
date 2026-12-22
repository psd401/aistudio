/**
 * sources.ts — turn an answer's footnotes into Google Chat citations.
 *
 * The agent marks a looked-up fact with an ordinary Markdown footnote:
 *
 *     Lunch moves to 11:40.[^1]
 *
 *     [^1]: [Bell schedule](https://example.org/bells) "Lunch 11:40-12:10"
 *
 * Chat has no footnotes, but a Markdown message can carry `citations`, shown as
 * a hover card on tagged words, and `citedSources`, shown as links under the
 * message. A footnote becomes one of each.
 *
 * https://developers.google.com/workspace/chat/format-messages#messages-citations
 */

const MAX_SOURCES = 20;
const MAX_TITLE_CHARS = 200;
/** Google allows 1,000. A short excerpt is all a hover card needs. */
const MAX_SNIPPET_CHARS = 500;

/** The start of a footnote, up to the first space after its address. */
const DEFINITION =
  /^\[\^([\w-]{1,30})\]:\s*\[([^\]\n]+)\]\((https:\/\/\S+)/;
/** A footnote mark, with the end of the word before it. */
const REFERENCE =
  /([\p{L}\p{N}.,;:!?%$'"’”-]{0,40})\[\^([\w-]{1,30})\]/gu;
const INLINE_CODE = /(`[^`\n]+`)/;
const FENCE = /^\s*(?:```|~~~)/;
const CITATION_TAG = /<chat-citation data-id="[^"]*">([^<]*)<\/chat-citation>/g;

interface Source {
  title: string;
  uri: string;
  quote: string;
}

export interface MessageElements {
  citations?: Array<{
    id: string;
    citedSources: Array<{
      title: string;
      uri: string;
      snippet?: { text: string };
    }>;
  }>;
  citedSources: Array<{ title: string; uri: string }>;
}

export interface CitedText {
  text: string;
  elements?: MessageElements;
}

function shorten(text: string, limit: number): string {
  const characters = Array.from(text);
  return characters.length > limit
    ? `${characters.slice(0, limit - 1).join('')}…`
    : text;
}

function parseDefinition(line: string): (Source & { id: string }) | null {
  const match = DEFINITION.exec(line);
  if (!match) return null;
  const [start, id, title, address] = match;
  // The last `)` ends the address, so the address may hold parentheses.
  const end = address.lastIndexOf(')');
  const uri = address.slice(0, end);
  if (end === -1 || uri === 'https://') return null;
  const quote = address.slice(end + 1) + line.slice(start.length);
  return {
    id,
    title: shorten(title.replace(/[*_`]/g, '').trim() || uri, MAX_TITLE_CHARS),
    uri,
    quote: shorten(
      quote.trim().replace(/^["“]|["”]$/g, '').trim(),
      MAX_SNIPPET_CHARS
    ),
  };
}

/** Lift the footnote definitions out, leaving code blocks as they are. */
function takeDefinitions(text: string): {
  lines: Array<{ text: string; code: boolean }>;
  sources: Map<string, Source>;
} {
  const lines: Array<{ text: string; code: boolean }> = [];
  const sources = new Map<string, Source>();
  let inFence = false;
  for (const line of text.split('\n')) {
    const isFence = FENCE.test(line);
    if (isFence) inFence = !inFence;
    const source =
      inFence || isFence || sources.size >= MAX_SOURCES
        ? null
        : parseDefinition(line.trim());
    if (source) {
      const { id, title, uri, quote } = source;
      sources.set(id, { title, uri, quote });
    } else {
      lines.push({ text: line, code: inFence || isFence });
    }
  }
  return { lines, sources };
}

/** Text with no usable footnote comes back unchanged. */
export function citeSources(text: string): CitedText {
  if (!text.includes('[^')) return { text };
  const { lines, sources } = takeDefinitions(text);
  if (sources.size === 0) return { text };

  // Numbered in reading order, whatever the agent called them.
  const numbers = new Map<string, number>();
  // Chat puts an icon after the tagged words, so the word before the mark is
  // tagged. A number shows only where there is no plain word, as after bold.
  const tag = (reference: string, word: string, id: string): string => {
    if (!sources.has(id)) return reference;
    const number = numbers.get(id) ?? numbers.size + 1;
    numbers.set(id, number);
    return `<chat-citation data-id="s${number}">${word || `[${number}]`}</chat-citation>`;
  };
  const body = lines
    .map(line =>
      line.code
        ? line.text
        : line.text
            .split(INLINE_CODE)
            // Odd pieces are inline code.
            .map((piece, index) =>
              index % 2 === 1 ? piece : piece.replace(REFERENCE, tag)
            )
            .join('')
    )
    .join('\n')
    .trim();

  const citations = [...numbers].map(([id, number]) => {
    const { title, uri, quote } = sources.get(id)!;
    return {
      id: `s${number}`,
      citedSources: [{ title, uri, ...(quote ? { snippet: { text: quote } } : {}) }],
    };
  });
  const ordered = [...numbers.keys(), ...sources.keys()];
  const byAddress = new Map<string, { title: string; uri: string }>();
  for (const id of ordered) {
    const { title, uri } = sources.get(id)!;
    if (!byAddress.has(uri)) byAddress.set(uri, { title, uri });
  }
  return {
    text: body,
    elements: {
      ...(citations.length > 0 ? { citations } : {}),
      citedSources: [...byAddress.values()],
    },
  };
}

/**
 * Sources read back from a reply's envelope. The agent writes that text too, so
 * they get the same `https` rule as a footnote.
 */
export function safeElements(elements: unknown): MessageElements | undefined {
  const parsed = elements as Partial<MessageElements> | undefined;
  const citations = Array.isArray(parsed?.citations) ? parsed.citations : [];
  const safe = [parsed, ...citations].every(
    group =>
      Array.isArray(group?.citedSources) &&
      group.citedSources.every(source =>
        String(source?.uri).startsWith('https://')
      )
  );
  return safe ? (parsed as MessageElements) : undefined;
}

/** The same text with plain `[1]` marks, for when the tags can't be sent. */
export function withoutCitationTags(text: string): string {
  return text.replace(CITATION_TAG, '$1');
}
