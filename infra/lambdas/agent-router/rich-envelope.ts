/**
 * rich-envelope.ts — extract a PSD_AGENT_RICH_V1 envelope from an agent reply.
 *
 * Agent skills (chat-card, chat-chart) emit a structured JSON block wrapped
 * in deterministic sentinels. This helper lifts that block into a typed
 * object the Lambda can splice into the `spaces.messages.create` request,
 * so the user sees a Google Chat card instead of plain text.
 *
 * Mirrors the Python implementation in infra/agent-image/chat_format.py —
 * if you extend the envelope shape (e.g. add dialog support in Phase 2),
 * keep the two in lockstep.
 */

export const RICH_ENVELOPE_OPEN = '<<<PSD_AGENT_RICH_V1>>>';
export const RICH_ENVELOPE_CLOSE = '<<<END_PSD_AGENT_RICH_V1>>>';

export interface RichEnvelope {
  cardsV2?: unknown[];
  accessoryWidgets?: unknown[];
  actionResponse?: Record<string, unknown>;
  /** Router only: sources made from the reply's footnotes (its sources.ts). */
  elements?: unknown;
  textFallback?: string;
}

export interface ExtractResult {
  envelope: RichEnvelope | null;
  remaining: string;
  /**
   * True when at least one envelope block was malformed (bad JSON, missing
   * close marker, non-object payload). The caller should log this so we can
   * find agent-side bugs in CloudWatch instead of silently dropping content.
   */
  malformed: boolean;
}

/**
 * Pull a rich-output envelope (or the last of several) out of an agent reply.
 *
 * Rules:
 *   - No sentinels present: returns the input unchanged.
 *   - One valid envelope: returns it, with the sentinels stripped from text.
 *   - Multiple envelopes: last wins; all sentinel blocks stripped.
 *   - Malformed JSON or dangling open sentinel: returns text unchanged, sets
 *     malformed=true. We refuse to "guess" what the agent meant — better to
 *     surface a broken envelope as plain text than to silently lose content.
 */
export function extractRichEnvelope(text: string | null | undefined): ExtractResult {
  if (!text || !text.includes(RICH_ENVELOPE_OPEN)) {
    return { envelope: null, remaining: text ?? '', malformed: false };
  }

  let remaining = text;
  let lastEnvelope: RichEnvelope | null = null;
  let sawMalformed = false;


  while (true) {
    const openIdx = remaining.indexOf(RICH_ENVELOPE_OPEN);
    if (openIdx === -1) break;
    const closeIdx = remaining.indexOf(
      RICH_ENVELOPE_CLOSE,
      openIdx + RICH_ENVELOPE_OPEN.length
    );
    if (closeIdx === -1) {
      sawMalformed = true;
      break;
    }
    const payloadStart = openIdx + RICH_ENVELOPE_OPEN.length;
    const payload = remaining.slice(payloadStart, closeIdx).trim();
    try {
      const parsed: unknown = JSON.parse(payload);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        lastEnvelope = parsed as RichEnvelope;
      } else {
        sawMalformed = true;
      }
    } catch {
      sawMalformed = true;
    }
    const before = remaining.slice(0, openIdx).replace(/\n+$/, '');
    const after = remaining
      .slice(closeIdx + RICH_ENVELOPE_CLOSE.length)
      .replace(/^\n+/, '');
    remaining = before && after ? `${before}\n${after}` : before + after;
  }

  if (sawMalformed && lastEnvelope === null) {
    return { envelope: null, remaining: text, malformed: true };
  }
  return {
    envelope: lastEnvelope,
    remaining: remaining.trim(),
    malformed: sawMalformed,
  };
}

/**
 * Re-emit `prose` plus the rich parts of a message as one canonical string that
 * `extractRichEnvelope` parses back into exactly those two pieces.
 *
 * The durable delivery outbox carries a single `text` field and re-runs
 * extraction on retry, so a reply whose cards were lifted out for the first
 * attempt has to be re-wrapped before it goes on the queue — otherwise the
 * retry silently degrades a card into plain prose. `prose` must already be
 * trimmed, which is what `extractRichEnvelope` returns.
 *
 * `richParts` is deliberately the caller's **allow-list** of fields it actually
 * forwarded to Google (`cardsV2` / `accessoryWidgets` / and, for the router
 * only, `actionResponse` and `elements`) — never the parsed envelope. `extractRichEnvelope`
 * casts any JSON object to `RichEnvelope`, so spreading it would carry along
 * whatever else the model emitted, including:
 *
 *   - `textFallback`, which Google never receives and nothing budgets; and
 *   - arbitrary unknown properties.
 *
 * Either one is excluded from the primary request (so it escapes the
 * 32,000-byte budget) and then serialized into the outbox text, where an
 * oversized value trips the 240 KiB guard and the completed response is lost.
 * Recomposing from the forwarded parts alone makes the queued retry
 * byte-for-byte the message the first attempt tried to send.
 */
export function recomposeRichText(
  prose: string,
  richParts: Record<string, unknown>
): string {
  if (Object.keys(richParts).length === 0) return prose;
  const block = `${RICH_ENVELOPE_OPEN}${JSON.stringify(
    richParts
  )}${RICH_ENVELOPE_CLOSE}`;
  return prose ? `${prose}\n${block}` : block;
}

/**
 * Point every button at the Chat app's own Pub/Sub topic.
 *
 * Chat delivers a click by the action's `function`. For an app built as a
 * Workspace add-on that must name the topic; with any other value the click is
 * never sent, and there is nothing in the logs. For a Chat API app the value
 * is free text. The button's meaning is in its parameters, so a card's own
 * function name is kept as `intent` when it has none. Without a topic, nothing
 * changes.
 */
export function withClickTopic<T>(
  value: T,
  topic: string | undefined = process.env.CHAT_CLICK_TOPIC
): T {
  if (!topic) return value;
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit);
    if (node === null || typeof node !== 'object') return node;
    return Object.fromEntries(
      Object.entries(node).map(([key, child]) => [
        key,
        /action$/i.test(key) ? pointAtTopic(visit(child), topic) : visit(child),
      ])
    );
  };
  return visit(value) as T;
}

function pointAtTopic(action: unknown, topic: string): unknown {
  if (action === null || typeof action !== 'object' || Array.isArray(action)) {
    return action;
  }
  const { function: name, parameters, ...rest } = action as Record<string, unknown>;
  if (typeof name !== 'string') return action;
  const given = Array.isArray(parameters) ? parameters : [];
  const named =
    name === 'psd-agent' ||
    name === topic ||
    given.some(parameter => parameter?.key === 'intent');
  return {
    ...rest,
    function: topic,
    parameters: named ? given : [{ key: 'intent', value: name }, ...given],
  };
}
