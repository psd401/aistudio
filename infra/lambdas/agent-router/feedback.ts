/**
 * feedback.ts — thumbs up and down under an answer.
 *
 * The buttons are accessory widgets, so they sit below the message and work with
 * or without a card. Each carries the id its answer will have in
 * `agent_messages`, which the router reserves before it posts. A press is
 * recorded in `agent_feedback` by the router alone: it never starts a turn.
 *
 * https://developers.google.com/workspace/chat/create-messages#add-accessory-widgets
 */

import type { CardClickAction } from './card-click';
import { extractRichEnvelope, recomposeRichText } from './rich-envelope';

const FEEDBACK_INTENT = 'answer-feedback';

export interface FeedbackVote {
  /** The answer's `agent_messages.id`. A bigint, so kept as text. */
  messageId: string;
  thumbsUp: boolean;
}

function voteButton(
  messageId: string,
  thumbsUp: boolean,
  chosen: boolean
): Record<string, unknown> {
  const label = thumbsUp ? 'Good answer' : 'Bad answer';
  return {
    icon: {
      materialIcon: { name: thumbsUp ? 'thumb_up' : 'thumb_down', fill: chosen },
      altText: chosen ? `${label} (your vote)` : label,
    },
    altText: chosen ? `${label} (your vote)` : label,
    onClick: {
      action: {
        function: 'psd-agent',
        parameters: [
          { key: 'intent', value: FEEDBACK_INTENT },
          { key: 'message', value: messageId },
          { key: 'vote', value: thumbsUp ? 'up' : 'down' },
        ],
      },
    },
  };
}

/** The two buttons, with the person's vote filled in once there is one. */
export function feedbackWidgets(messageId: string, vote?: boolean): unknown[] {
  return [
    {
      buttonList: {
        buttons: [
          voteButton(messageId, true, vote === true),
          voteButton(messageId, false, vote === false),
        ],
      },
    },
  ];
}

/**
 * Add the buttons to a reply. They travel inside its rich envelope, so a retry
 * from the delivery queue still carries them. A reply that brought its own
 * buttons, or a broken envelope, is left alone.
 */
export function withFeedbackButtons(reply: string, messageId: string): string {
  const { envelope, remaining, malformed } = extractRichEnvelope(reply);
  if (!reply.trim() || malformed || envelope?.accessoryWidgets || envelope?.actionResponse) {
    return reply;
  }
  return recomposeRichText(remaining, {
    ...envelope,
    accessoryWidgets: feedbackWidgets(messageId),
  });
}

/** The vote a click carries, or undefined when it was some other button. */
export function readFeedbackVote(
  action: CardClickAction | undefined
): FeedbackVote | undefined {
  const values = new Map(
    (action?.parameters ?? []).map(({ key, value }) => [key, value])
  );
  const messageId = values.get('message') ?? '';
  const vote = values.get('vote');
  if (
    values.get('intent') !== FEEDBACK_INTENT ||
    !/^\d{1,18}$/.test(messageId) ||
    (vote !== 'up' && vote !== 'down')
  ) {
    return undefined;
  }
  return { messageId, thumbsUp: vote === 'up' };
}
