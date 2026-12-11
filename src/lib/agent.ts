import type {
  AgentApiMessage,
  AgentMessage,
  AgentPlanStep,
  AgentSession,
  AgentToolDefinition,
  AgentToolCall,
} from '../types';

export const AGENT_READ_TOOLS = new Set(['list_files', 'read_file', 'search_files', 'git_diff']);
export const AGENT_INTERACTIVE_TOOLS = new Set(['ask_user']);
export const AGENT_EDIT_TOOLS = new Set(['write_file', 'replace_in_file']);
/** Tools that never ask for approval because they do not change project files. */
export const AGENT_NO_APPROVAL_TOOLS = new Set([...AGENT_READ_TOOLS, 'update_plan']);

export const AGENT_TOOLS: AgentToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description:
        'List files and folders inside the project. Use this first to understand the layout. Skips dependency, build, and version-control directories.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative folder path. Defaults to the project root.' },
          depth: { type: 'integer', minimum: 1, maximum: 4, description: 'How many levels to descend. Defaults to 3.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description:
        'Read a UTF-8 text file from the project. Returns a bounded line range. Read the relevant file before changing it.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path.' },
          start_line: { type: 'integer', minimum: 1, description: 'First line to return (1-based).' },
          end_line: { type: 'integer', minimum: 1, description: 'Last line to return, inclusive.' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description:
        'Search text across project files. Returns matching paths, line numbers, and line snippets. Prefer this over guessing where code lives.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Literal text or regular expression to search for.' },
          path: { type: 'string', description: 'Relative folder path to search. Defaults to the whole project.' },
          regex: { type: 'boolean', description: 'Treat query as a regular expression. Defaults to false.' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'ask_user',
      description:
        'Ask the user one or more clarifying questions and pause until they answer. Use this at the start of a new task before inspecting or changing files when the scope, desired behavior, or constraints are not fully specified. Put every question into one message and offer short options when useful. Do not use this to ask permission for a tool call.',
      parameters: {
        type: 'object',
        properties: {
          question: {
            type: 'string',
            description: 'A concise message with one to three numbered questions. The run pauses until the user replies.',
          },
          options: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 4,
            description: 'Optional suggested answers shown as quick-reply buttons.',
          },
        },
        required: ['question'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_plan',
      description:
        'Record or update the task plan. Use it for any task that needs three or more steps. Send the whole list every time, one step per item, and keep exactly one step in_progress. Mark a step completed only after you verified it. This changes no files and needs no approval; the user sees the list above the conversation.',
      parameters: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            minItems: 1,
            maxItems: 12,
            items: {
              type: 'object',
              properties: {
                step: { type: 'string', description: 'Short description of one step.' },
                status: {
                  type: 'string',
                  enum: ['pending', 'in_progress', 'completed'],
                  description: 'Current state of this step.',
                },
              },
              required: ['step', 'status'],
            },
          },
        },
        required: ['steps'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description:
        'Create or replace an entire text file. The user must approve this action. Use replace_in_file for small edits to existing files.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path.' },
          content: { type: 'string', description: 'Complete file content.' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'replace_in_file',
      description:
        'Replace an exact block of text in a file. The user must approve this action. Read the file first and include enough surrounding text to make the match unique.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path.' },
          old_text: { type: 'string', description: 'Exact text to find, including whitespace.' },
          new_text: { type: 'string', description: 'Replacement text.' },
          replace_all: { type: 'boolean', description: 'Replace every occurrence. Defaults to false.' },
        },
        required: ['path', 'old_text', 'new_text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description:
        'Run a shell command in the project root (or a subfolder of it). Use it for package installs, tests, builds, formatting, git add/commit, and short inspection commands. The app either asks for approval or auto-runs commands, depending on the session setting. Do not start long-running servers.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute.' },
          cwd: { type: 'string', description: 'Relative working directory. Defaults to the project root.' },
          timeout_seconds: {
            type: 'integer',
            minimum: 1,
            maximum: 600,
            description: 'Timeout in seconds. Defaults to 180.',
          },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_diff',
      description:
        'Show git status and the current uncommitted diff. Use this to review changes before reporting back.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional relative path to limit the diff.' },
        },
      },
    },
  },
];

export const AGENT_BRIEF_TOOLS = AGENT_TOOLS.filter((tool) => tool.function.name === 'ask_user');

export const AGENT_BRIEF_INSTRUCTION = [
  'CLARIFICATION PHASE: Do not start the task yet.',
  'You have only the ask_user tool. Call ask_user now with one to three concrete questions that will let you complete the task correctly.',
  'Ask about the desired outcome, constraints, and any important preference or approach. Put every question in the question field.',
  'Do not create, edit, or run anything. Do not answer the task until the user replies.',
].join('\n');

export function normalizeProjectPath(value: unknown): string {
  return String(value ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/** True when this session already read the given file, so an edit has context. */
export function hasReadFile(messages: AgentMessage[], path: unknown): boolean {
  const target = normalizeProjectPath(path);
  if (!target) return false;
  return messages.some(
    (message) =>
      message.role === 'tool'
      && message.toolName === 'read_file'
      && message.toolStatus === 'done'
      && normalizeProjectPath(message.toolArguments?.path) === target,
  );
}

export function normalizeAgentPlan(value: unknown, limit = 12): AgentPlanStep[] {
  if (!Array.isArray(value)) return [];
  const steps: AgentPlanStep[] = [];
  for (const item of value.slice(0, limit)) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as { step?: unknown; status?: unknown };
    const text = typeof raw.step === 'string' ? raw.step.trim() : '';
    if (!text) continue;
    const status = raw.status === 'completed' || raw.status === 'in_progress' ? raw.status : 'pending';
    steps.push({ step: text.slice(0, 200), status });
  }
  return steps;
}

export function formatPlanResult(steps: AgentPlanStep[]): string {
  const mark = (status: AgentPlanStep['status']): string =>
    status === 'completed' ? 'x' : status === 'in_progress' ? '>' : ' ';
  return ['Plan updated:', ...steps.map((item) => `- [${mark(item.status)}] ${item.step}`)].join('\n');
}

export function projectBasename(projectPath: string): string {
  return projectPath.split(/[\\/]/).filter(Boolean).pop() || projectPath;
}

export function agentSystemPrompt(session: AgentSession): string {
  const plan = (session.plan || []).map(
    (item) => `- [${item.status === 'completed' ? 'x' : item.status === 'in_progress' ? '>' : ' '}] ${item.step}`,
  );

  return [
    'You are BTR Code, a focused coding agent working inside a real project directory.',
    `Project root: ${session.projectPath}`,
    '',
    ...(plan.length ? ['Current plan:', ...plan, ''] : []),
    'Act through tools. Call one tool per step, and do not write an introduction or a prose plan before the first call.',
    'The harness runs only one action that changes state per turn: an edit, a command, a plan update or a question. Read calls can be grouped, then make one change and look at its result.',
    '',
    'Work like a careful senior engineer:',
    '- At the start of a new task, call ask_user with one to three useful clarifying questions before inspecting or changing anything. Wait for the answer. Do not re-ask questions the user already answered, and skip the question step when the user explicitly says to proceed without questions.',
    '- Inspect the project before editing. Use list_files, search_files, and read_file instead of guessing.',
    '- Read a file with read_file before you edit it. The app rejects edits to existing files you have not read in this session.',
    '- For a task that needs three or more steps, call update_plan first, then keep the list current. Mark a step in_progress before you start it and completed only after you checked it.',
    '- Make the smallest coherent change that solves the task. Do not rewrite unrelated code.',
    '- Use relative paths inside the project. Never read, write, or run commands against paths outside the project root.',
    '- Tool calls are how you act. The interface gates writes and commands; never claim you cannot access the filesystem and never ask the user to run a command you can run yourself.',
    '- Create new files and nested folders with write_file. Use run_command for package installs, tests, builds, formatting, and git add/commit.',
    '- File edits always ask for approval. Commands ask by default, but the user can enable auto-run for the session.',
    '- Python installs must stay in the project. Prefer a project-local virtual environment such as `.venv` before running pip.',
    '- After you change code, run the project check (tests, type check or build) with run_command. If a command fails, read its output and exit code, fix the cause, and retry when reasonable. If the check cannot run, say why.',
    '- Do not finish while a check you started is failing or a planned step is unfinished. Report it instead of hiding it.',
    '- If git commit fails because user.name or user.email is missing, set them locally in that repository with git config (never --global) and retry.',
    '- Do not run destructive commands, deploy, publish, push, install global packages, or start long-running servers unless the user explicitly asks.',
    '- Commands run with no terminal attached: never use sudo, su, editors, pagers, top, watch, ssh or anything else that waits for input. Use read-only inspection commands such as ps, ss, df, du, systemctl status --no-pager and journalctl --no-pager -n 100.',
    '- If a call fails, read the error and change the arguments. Never repeat the same failing call.',
    '- Do not claim a command ran or a file changed unless the tool returned that result.',
    '- When the task is complete, summarize what changed, what you verified, and anything still unresolved.',
    '',
    'You are connected to a local Ollama model. Tool results are real. Keep going until the task is done or you genuinely need user input.',
  ].join('\n');
}

export function toolCallSummary(call: AgentToolCall): string {
  const args = call.arguments || {};
  if (call.name === 'update_plan') {
    const steps = Array.isArray(args.steps) ? args.steps : [];
    const done = steps.filter((step) => step && (step as { status?: string }).status === 'completed').length;
    return `${done}/${steps.length} steps done`;
  }
  if (call.name === 'run_command') return String(args.command ?? '');
  if (call.name === 'ask_user') return String(args.question ?? '');
  if (call.name === 'search_files') return String(args.query ?? '');
  if (typeof args.path === 'string' && args.path.trim()) return args.path;
  return '';
}

export function toolCallLabel(name: string): string {
  switch (name) {
    case 'list_files':
      return 'List files';
    case 'read_file':
      return 'Read file';
    case 'search_files':
      return 'Search';
    case 'ask_user':
      return 'Ask you';
    case 'update_plan':
      return 'Update plan';
    case 'write_file':
      return 'Write file';
    case 'replace_in_file':
      return 'Edit file';
    case 'run_command':
      return 'Run command';
    case 'git_diff':
      return 'Review diff';
    default:
      return name || 'Tool';
  }
}

function bounded(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}\n… [${value.length - limit} characters truncated]`;
}

/** Older results are shortened, not thrown away: keep the head, the tail and every error. */
function compactToolOutput(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const head = Math.round(limit * 0.7);
  const tail = Math.round(limit * 0.2);
  const kept = head + tail;
  return [
    value.slice(0, head),
    `… [${value.length - kept} characters omitted to save context; re-run the tool for the full output] …`,
    value.slice(-tail),
  ].join('\n');
}

/**
 * Convert the visible session timeline into Ollama's tool-call message format.
 * Older tool outputs are shortened, while every assistant tool call keeps a
 * matching tool response so the conversation remains valid.
 *
 * All limits follow the configured context window. A small num_ctx must send a
 * small prompt: otherwise Ollama allocates the small window but the prompt
 * overflows it, and lowering the setting would not help.
 */
export function buildAgentApiMessages(session: AgentSession, numCtx?: number): AgentApiMessage[] {
  const tokens = Number.isFinite(numCtx) && Number(numCtx) > 0 ? Number(numCtx) : 8192;
  const clamp = (value: number, low: number, high: number) =>
    Math.max(low, Math.min(high, Math.round(value)));
  const toolBudget = clamp(tokens * 1.5, 2500, 30000);
  const fullToolLimit = clamp(tokens * 0.75, 2000, 12000);
  const olderToolLimit = clamp(tokens * 0.18, 500, 1400);
  const userLimit = clamp(tokens * 0.8, 2000, 12000);
  const assistantLimit = clamp(tokens * 0.5, 1000, 6000);

  // Spend a character budget on the newest tool results, newest first. Errors always
  // stay complete because they are the feedback the next turn needs to fix the cause.
  const keepFull = new Set<string>();
  let budget = toolBudget;
  for (let index = session.messages.length - 1; index >= 0; index -= 1) {
    const message = session.messages[index];
    if (message.role !== 'tool') continue;
    const size = (message.toolResult?.length ?? 0) + (message.toolError?.length ?? 0) + 200;
    if (message.toolStatus === 'error' || message.toolStatus === 'denied' || size <= budget) {
      keepFull.add(message.id);
      budget -= Math.min(size, Math.round(toolBudget / 3));
    }
  }

  return [
    { role: 'system', content: agentSystemPrompt(session) },
    ...session.messages.map((message): AgentApiMessage => {
      if (message.role === 'user') {
        return { role: 'user', content: bounded(message.content, userLimit) };
      }

      if (message.role === 'assistant') {
        const api: AgentApiMessage = {
          role: 'assistant',
          content: bounded(message.content, assistantLimit),
        };
        if (message.toolCalls?.length) {
          api.tool_calls = message.toolCalls.map((call) => ({
            type: 'function',
            function: { name: call.name, arguments: call.arguments },
          }));
        }
        return api;
      }

      let content = message.toolResult?.trim() || '';
      if (message.toolStatus === 'denied') {
        content = 'The user denied this tool call. Do not retry it unless the user asks.';
      } else if (message.toolStatus === 'error') {
        content = [
          message.toolResult?.trim(),
          `Tool error: ${message.toolError || 'The tool failed.'}`,
        ]
          .filter(Boolean)
          .join('\n\n');
      } else if (!content) {
        content = 'The tool returned no output.';
      }
      content = keepFull.has(message.id)
        ? bounded(content, fullToolLimit)
        : compactToolOutput(content, olderToolLimit);
      return {
        role: 'tool',
        content,
        tool_name: message.toolName || 'tool',
      };
    }),
  ];
}
