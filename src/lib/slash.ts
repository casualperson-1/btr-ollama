import { SKILLS } from './skills';

export type SlashScope = 'chat' | 'code';

export interface SlashCommand {
  id: string;
  /** What the user types, for example "/new". */
  label: string;
  /** Argument placeholder, for example "<text>". */
  hint?: string;
  description: string;
  /** Where the command works. */
  scopes: SlashScope[];
  keywords?: string[];
}

export interface SlashItem {
  id: string;
  kind: 'command' | 'skill';
  label: string;
  hint?: string;
  description: string;
}

export const SLASH_COMMANDS: SlashCommand[] = [
  {
    id: 'help',
    label: '/help',
    description: 'Show every command and skill',
    scopes: ['chat', 'code'],
    keywords: ['commands', 'skills', 'list', '?'],
  },
  {
    id: 'skills',
    label: '/skills',
    description: 'Show the built-in skills',
    scopes: ['chat'],
    keywords: ['list'],
  },
  {
    id: 'skill',
    label: '/skill',
    hint: '<name>',
    description: 'Add a skill to the system prompt',
    scopes: ['chat'],
    keywords: ['instruction', 'prompt'],
  },
  {
    id: 'new',
    label: '/new',
    description: 'Start a new chat',
    scopes: ['chat'],
    keywords: ['chat'],
  },
  {
    id: 'clear',
    label: '/clear',
    description: 'Remove all messages from this chat',
    scopes: ['chat'],
    keywords: ['reset', 'context'],
  },
  {
    id: 'system',
    label: '/system',
    hint: '<text>',
    description: 'Replace the system prompt',
    scopes: ['chat'],
    keywords: ['instruction', 'prompt'],
  },
  {
    id: 'export',
    label: '/export',
    description: 'Export this chat as Markdown',
    scopes: ['chat'],
    keywords: ['save', 'download'],
  },
  {
    id: 'agent',
    label: '/agent',
    description: 'Open the Code workspace',
    scopes: ['chat'],
    keywords: ['code', 'project', 'coding'],
  },
  {
    id: 'chat',
    label: '/chat',
    description: 'Open chat mode',
    scopes: ['code'],
    keywords: ['chats', 'conversation'],
  },
  {
    id: 'settings',
    label: '/settings',
    description: 'Open Settings',
    scopes: ['chat', 'code'],
    keywords: ['preferences', 'config', 'model'],
  },
  {
    id: 'theme',
    label: '/theme',
    description: 'Switch between light and dark',
    scopes: ['chat', 'code'],
    keywords: ['appearance', 'dark', 'light'],
  },
];

/** Text after "/" while the user types a single command word. */
export function slashMenuQuery(value: string): string | null {
  if (!value.startsWith('/') || value.includes('\n')) return null;
  const body = value.slice(1);
  if (body.includes(' ')) return null;
  return body;
}

export function slashItems(scope: SlashScope, query: string): SlashItem[] {
  const q = query.trim().toLowerCase();
  const commands: SlashItem[] = SLASH_COMMANDS.filter(
    (command) => command.scopes.includes(scope),
  )
    .filter(
      (command) =>
        !q ||
        command.id.includes(q) ||
        command.description.toLowerCase().includes(q) ||
        (command.keywords ?? []).some((keyword) => keyword.includes(q)),
    )
    .map((command) => ({
      id: command.id,
      kind: 'command' as const,
      label: command.label,
      hint: command.hint,
      description: command.description,
    }));

  if (scope !== 'chat') return commands;

  const skills: SlashItem[] = SKILLS.filter(
    (skill) =>
      !q ||
      skill.id.includes(q) ||
      skill.name.toLowerCase().includes(q) ||
      skill.description.toLowerCase().includes(q),
  ).map((skill) => ({
    id: skill.id,
    kind: 'skill' as const,
    label: `/skill ${skill.id}`,
    description: skill.description,
  }));

  return [...commands, ...skills];
}

export function commandItem(command: SlashCommand): SlashItem {
  return {
    id: command.id,
    kind: 'command',
    label: command.label,
    hint: command.hint,
    description: command.description,
  };
}

export function findCommand(name: string, scope: SlashScope): SlashCommand | undefined {
  const key = name.trim().toLowerCase();
  return SLASH_COMMANDS.find((command) => command.id === key && command.scopes.includes(scope));
}

/** Read a sent message like "/clear" or "/system Be brief" as a command. */
export function parseSlash(text: string): { name: string; arg: string } | null {
  const match = /^\/([a-zA-Z]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) return null;
  const name = match[1].toLowerCase();
  if (!SLASH_COMMANDS.some((command) => command.id === name)) return null;
  return { name, arg: (match[2] ?? '').trim() };
}
