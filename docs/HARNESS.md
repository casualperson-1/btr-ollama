# The coding agent harness

What makes a coding agent finish a task, and what this app copies from the
agents that do it well. This file records the research and the changes it led
to, so the next change to `src/lib/agent.ts` and the loop in `src/App.tsx`
starts from evidence instead of taste.

## What the field agrees on

Every mature harness is a closed loop, not a prompt. The model asks for a
tool, the harness runs it, the real result goes back into the next request,
and this repeats until the work is checked. Everything else is support for
that loop.

| Mechanism | Who does it | Why it helps |
| --- | --- | --- |
| Small, distinct tool set: read, search, edit, shell, ask | Claude Code, Codex, opencode, Aider | One job per tool keeps the call format easy for small models to copy |
| Exact-string edit with a `write` fallback | opencode, Cline, Continue, Goose | Edits cost few tokens and are easy to review |
| Read before edit | Aider, Cline | Stops blind overwrites and gives the model the current text |
| Plan / task list as a tool | Claude Code (`TodoWrite`), opencode (`todowrite`) | Keeps a long task on track and makes progress visible |
| Context compaction that keeps decisions, errors and recent output | Claude Code, opencode (~15k recent tokens), Codex, Goose | Fits long tasks in a small window without losing the thread |
| Diagnostics or test output as feedback | Aider (lint), Roo (LSP), Codex (sandbox + checks) | The agent fixes what the tools report, not what it guesses |
| A stop gate that needs evidence | OpenHands goal loop, Goose Ralph loop | Blocks a hopeful "done" when nothing was verified |
| Approval plus sandbox | Claude Code, Codex, bwrap here | The harness, not the prompt, is the security boundary |

Sources: [How Claude Code works](https://code.claude.com/docs/en/how-claude-code-works),
[tools reference](https://code.claude.com/docs/en/tools-reference),
[context window](https://code.claude.com/docs/en/context-window),
[effective context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents),
[opencode compaction](https://opencode.ai/docs/compaction),
[opencode agents](https://docs.opencode.ai/docs/agents),
[Aider repo map](https://aider.chat/docs/repomap.html),
[Aider lint and test](https://aider.chat/docs/usage/lint-test.html),
[Cline checkpoints](https://docs.cline.bot/core-workflows/checkpoints),
[Codex turn loop](https://github.com/openai/codex/blob/main/codex-rs/core/src/session/turn.rs),
[OpenHands goal loop](https://docs.openhands.dev/sdk/guides/convo-goal),
[Goose architecture](https://goose-docs.ai/docs/goose-architecture).

## What fails in a small local harness

A local model on a small context window does not fail the way a frontier model
does. Its typical failures are:

1. It stops too early and says the task is done.
2. It edits a file it never read, so the edit does not match.
3. It forgets the plan after the context is trimmed.
4. It hides a failing command instead of reporting it.

The original loop here had all four risks: older tool results were replaced
with a one-line stub, there was no plan, and the loop treated an answer with
no tool calls as completion.

## Changes made

### 1. Shortened context instead of dropping it

`buildAgentApiMessages` now spends a character budget on the newest tool
results, newest first. The budget follows the configured `num_ctx` (about 1.5
characters per token, capped at 30k), and full results, user messages and
assistant answers are bounded the same way. A result outside the budget keeps
a share of its head and tail plus a note, so paths, line numbers and trailing
errors survive. Errors and denials always stay complete, because they are the
feedback the next turn must act on.

### 1a. The window comes from Settings

An agent turn sends exactly `settings.params.num_ctx`. There is no hidden
32k floor: heavy use on a small machine once raised the window without the
user's knowledge, and the kernel killed Ollama when the KV cache grew. The
clarifying-question turn uses the same value, and `num_predict` stays inside
the window so the prompt and the answer fit together.

Model listing is a read (`/api/tags`) and has no context field, as do
`/api/version`, `/api/show` and `/api/pull`. So a list refresh also reads
`/api/ps` and reloads a model that is loaded with a larger window at the
configured one, with `/api/generate` and an empty prompt. That reload is the
only preload path, it sends the Settings value, and it never raises a window.
A chat can still set its own `num_ctx` in the Inspector; that is a visible
per-chat control, not a hidden floor.

### 2. A plan tool

`update_plan` takes `steps: [{ step, status }]` and costs no approval, because
it changes no file. The list is saved on the session, drawn above the
conversation, and added to the system prompt of every later turn. This
copies `TodoWrite` in Claude Code and `todowrite` in opencode.

### 3. Read before edit

`replace_in_file` on a file the session never read returns an error that tells
the model to read it first. The edit does not reach disk and the user is not
asked to approve a call that cannot work.

### 4. Whitespace-tolerant edits

`replace_in_file` still tries the exact text first. If that fails, it retries
once with whitespace ignored on both sides, which covers the common case of
copied code with different indentation. If both fail, the error names the
first line it could not find so the model knows what to correct.

### 5. A stop gate

When the model answers with no tool calls after it changed files, and no
command ran after the last change, the harness adds one user message that
asks for a real test, type check or build and a clear statement if none can
run. The loop continues once. This is the cheapest form of the OpenHands
goal loop and stops the most common failure: an unverified "done".

## What is still open

- **Subagents.** Research and review in a separate context, with read-only
  tools. The renderer drives one loop today, so this needs a worker.
- **Repo map.** Aider ranks symbols to fit a large project in a small window.
  Worth adding when the project does not fit in `num_ctx`.
- **Parallel read tools.** Independent reads could run together. This is a
  speed gain, not a reliability gain, so it is not in yet.
- **Checkpoints cover file edits only.** The last 20 file changes per project are in memory and the header button puts one back. Command changes to the system are not undone.
- **Streaming.** `agentChat` is non-streaming, so a long turn shows no text
  until it ends.

## How to check a change

1. `npm run test:agent` must pass. It bundles the real `src/lib/agentRun.ts`
   and drives it with a scripted model and a fake bridge, then loads the real
   `electron/main.cjs` tool layer in Node and edits a temp folder. It covers
   one action per turn, grouped reads, the two-timeout stop, and undo after a
   create, an overwrite and a replace.
2. `npm run build` must pass, and `node --check electron/main.cjs` for
   main-process edits.
3. Run one real task with a tool model (`qwen2.5-coder`, `llama3.1`,
   `qwen3`) and read the tool cards: did it read before it edited, did it run
   a check, did the plan move?
