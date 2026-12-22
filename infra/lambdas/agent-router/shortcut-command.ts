/**
 * shortcut-command.ts — slash commands that stand for a request to the agent.
 *
 * `/schedules`, `/wish` and `/ideas` start an ordinary turn. The router only
 * swaps the command for the words it stands for. To add another, give it an id
 * here and register the same id in the Google Cloud console
 * (docs/operations/agent-platform-setup.md).
 */

interface ShortcutMessage {
  text?: string;
  argumentText?: string;
  slashCommand?: { commandId: string };
}

interface Shortcut {
  name: string;
  /** `details` is what the person typed after the command, often nothing. */
  prompt: (details: string) => string;
}

function withDetails(request: string, details: string): string {
  return details ? `${request}\n\n${details}` : request;
}

const SHORTCUTS = new Map<string, Shortcut>([
  [
    '5',
    {
      name: '/schedules',
      prompt: details =>
        withDetails(
          'Show me my schedules as a card (psd-schedules skill, `list.js --card`).',
          details
        ),
    },
  ],
  [
    '6',
    {
      name: '/wish',
      prompt: details =>
        details
          ? 'I have a wish for something you could do. Handle it with the ' +
            `psd-wishes skill. My wish: ${details}`
          : 'I want to make a wish for something you could do. Ask me, in one ' +
            'short sentence, what I wish you could do. When I answer, handle ' +
            'it with the psd-wishes skill.',
    },
  ],
  [
    '7',
    {
      name: '/ideas',
      prompt: details =>
        withDetails(
          'Look at my week and show me 3 new ways you can help me (psd-ideas skill).',
          details
        ),
    },
  ],
]);

function findShortcut(message: ShortcutMessage, text: string): Shortcut | undefined {
  // Google's command id decides. The typed name is for a command that is not
  // registered yet, which arrives as plain text.
  if (message.slashCommand) return SHORTCUTS.get(message.slashCommand.commandId);
  const typed = text.split(/\s/, 1)[0].toLowerCase();
  return [...SHORTCUTS.values()].find(({ name }) => name === typed);
}

/** The request a command stands for, or null when the message is not one. */
export function shortcutPrompt(message: ShortcutMessage): string | null {
  const text = (message.text ?? '').trim();
  const argument = (message.argumentText ?? '').trim();
  const shortcut = findShortcut(message, argument || text);
  if (!shortcut) return null;
  // `argumentText` leaves a registered command's name out, `text` never does.
  const typed = argument || text;
  const details = typed.toLowerCase().startsWith(shortcut.name)
    ? typed.slice(shortcut.name.length).trim()
    : typed;
  return shortcut.prompt(details);
}
