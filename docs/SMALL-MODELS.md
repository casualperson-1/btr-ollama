# Small local models as Linux troubleshooters

What a 3-4B model can and cannot do on basic Linux troubleshooting, and what
this harness does about the gaps. Numbers below come from published benchmarks
and one small local test on this machine (`gemma3:4b`, `lfm3:1.7B`,
`qwen3-vl-4b-instruct`, Ollama 0.40.21, 2026-12-10).

## The evidence

| Test | What it measures | Small-model result |
| --- | --- | --- |
| InterCode-ALFA, 300 tasks (NDSS LASTx 2026) | Does one generated command reach the goal? | Qwen2.5 3B 60%, Llama 3.2 3B 56%, Gemma 3 4B 59%, Qwen3 4B 73% |
| NL2SH, execution-checked (NAACL 2025) | One command, strict check | Llama 3.2 3B 0.17, Qwen2.5-Coder 3B 0.26 (higher with parsing and in-context examples) |
| Terminal-Bench 2.0 (Endless Terminals, 2026) | Multi-step terminal work | Llama 3.2 3B 0.0%, Qwen2.5 7B 2.2% before task training |
| NetLLMeval (2026) | Network-admin questions with tools | LFM2.5 Thinking 1.2B wrong in 85.7% of runs, 0.5 tool calls per run |
| LFM3 report (Liquid, 2026) | Terminal-Bench 2.1 with opencode | LFM3-1.7B 12.92% |

Three conclusions:

1. **One step is plausible, many steps are not.** A 4B model can pick a
   sensible first command about half to three quarters of the time. It fails
   badly when the task needs evidence, a second step and a decision.
2. **The failure modes are known and countable** (Endless Terminals): 39% of
   failures were command loops, 26% hit the turn limit, the rest stopped with
   a wrong answer. NetLLMeval adds silence, thrashing and acting without
   looking.
3. **The harness carries a large share of the score.** SWE-agent got 18% vs
   11% on the same model with only a different interface. Constrained
   decoding took Qwen2.5-7B from 49.5% to 78.1% on one tool benchmark. Syntax
   help cannot supply missing understanding, but it removes a whole class of
   failure.

Sources:
[NDSS LASTx 2026](https://www.ndss-symposium.org/wp-content/uploads/lastx2026-49.pdf),
[NAACL 2025 NL2SH](https://aclanthology.org/2025.naacl-long.555.pdf),
[Endless Terminals](https://arxiv.org/html/2601.16443v3),
[NetLLMeval](https://arxiv.org/html/2606.26960),
[Liquid LFM3](https://www.liquid.ai/blog/lfm3),
[SWE-agent](https://arxiv.org/html/2405.15793),
[tool-schema adaptation](https://aclanthology.org/2026.acl-long.948.pdf),
[small-agent failure study](https://arxiv.org/html/2612.08648v1).

## Local check on this machine

`gemma3:4b` cannot do this at all: Ollama reports `completion` and `vision`,
no `tools`, and `/api/chat` with tools returns HTTP 400. A 4B chat model is
not a 4B agent model. `qwen3-vl-4b-instruct` does advertise `tools`.

Six first-turn runs with `qwen3-vl-4b-instruct`, temperature 0.1, 250 tokens:

| Task | Tool set | Result |
| --- | --- | --- |
| nginx will not start | 9 app tools | `sudo systemctl status nginx` |
| nginx will not start | `run_command` only | `sudo systemctl status nginx` |
| disk full under /var | 9 app tools | `df -h /var` |
| disk full under /var | `run_command` only | `du -sh /var/* 2>/dev/null` |
| port 8080 owner | 9 app tools | `lsof -i :8080` |
| port 8080 owner | `run_command` only | `lsof -i :8080` |

All six produced exactly one well-formed call. No broken JSON. Two quality
problems showed up instead: `sudo`, which cannot get a password here, and
`df -h /var`, which measures a filesystem, not folder usage. Two runs also
wrote a greeting before the call.

After the prompt and command-guard changes, the same three tasks with the app
prompt gave `list_files /srv/app`, `df -h /var`, `lsof -i :8080`. No `sudo`
run appeared.

What this says: **the model is good at picking a tool and weak at picking the
right command details.** That is exactly what a harness can fix.

## Changes made for weak models

| Change | Where | Why |
| --- | --- | --- |
| Tool-name aliases: `bash`, `shell`, `cat`, `ls`, `grep`, `edit`, `todo` and others map onto the real tools | `electron/main.cjs` | Removes a whole class of "Unknown tool" failures |
| Argument aliases: `cmd`, `file`, `old`/`new`, `todos`, `directory` map onto the real fields | `electron/main.cjs` | Small models rename fields even when the schema is fixed |
| Text-emitted calls are now aliased before the allow-list check | `electron/main.cjs` | The JSON-in-content fallback no longer drops a call because of the name |
| `sudo`, `su`, editors, pagers, `top`, `watch`, `ssh`, `tail -f` are rejected with the reason and a replacement | `electron/main.cjs` | These hang or fail with no terminal; the model gets a learning signal instead of a timeout |
| `--no-pager` added to `systemctl status` and `journalctl`; `-y` added to `apt`/`dnf` installs | `electron/main.cjs` | Stops pager and prompt blocks without asking the model to remember |
| Missing file returns the nearest real file names | `electron/main.cjs` | Turns a guessed path into a corrected one |
| Repeat guard: the same call with the same arguments after an error is not run again | `src/App.tsx` | Directly targets the 39% loop failure |
| One blank turn is retried with a short instruction | `src/App.tsx` | Turns the "silent" failure into another try |
| Only one state-changing action runs per turn; later calls are returned with a note | `src/App.tsx` | Keeps the loop to one action and one observation, as SWE-agent does |
| Two command timeouts in a row stop the run with a clear message | `src/App.tsx` | Stops the agent from waiting out its turn budget |
| Undo puts back the file content from before the last edit (last 20, in memory) | `electron/main.cjs` | A safe way out of a bad edit without a git reset |
| Prompt: act through a tool, no prose before the first call; no sudo or interactive programs; never repeat a failed call | `src/lib/agent.ts` | Short, concrete rules beat long general advice |

The earlier changes in [HARNESS.md](HARNESS.md) matter more for weak models
than for strong ones: the plan tool gives the task a spine, read-before-edit
stops broken patches, the whitespace fallback rescues copied code, and the
stop gate asks for proof instead of trusting a "done".

## Limits you cannot patch away

- **This agent is project-scoped.** It runs commands in a project folder and
  bubblewrap keeps the rest of the machine read-only. It can inspect a system
  fault and explain it, but it cannot repair a service or edit `/etc`. A real
  Linux-repair mode needs a writable root, root rights and a much stronger
  safety model than a per-command prompt.
- **No `tools` capability, no agent.** Check it first: `ollama show <model>`
  must list `tools`. `gemma3:4b`, `dolphin-phi` and many chat models do not.
- **Verify the result, not the answer.** A 4B model's summary can be wrong
  while the command output is right. Read the tool card.

Sources for the harness patterns:
[Cline GLM prompt reduction](https://cline.bot/blog/cline-our-commitment-to-open-source-zai-glm-4-6),
[Goose tool shim](https://goose-docs.ai/docs/guides/tool-shim),
[SWE-agent docs](https://swe-agent.com/latest/reference/agent),
[Plan-and-Solve](https://aclanthology.org/2023.acl-long.147.pdf),
[ReWOO](https://arxiv.org/html/2305.18323),
[Aider lint and test](https://aider.chat/docs/usage/lint-test.html).
