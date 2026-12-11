/**
 * Checks for the agent turn logic and the file-undo path.
 *
 * These run the real modules, not a copy:
 *  - src/lib/agentRun.ts is bundled with esbuild and executed with a scripted
 *    model and a fake bridge.
 *  - electron/main.cjs is loaded in Node with a stubbed `electron` module, and
 *    its real runAgentTool / undoAgentChange are called on a temp folder.
 *
 * Run: npm run test:agent
 */
import { build } from 'esbuild';
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';

const require = createRequire(import.meta.url);
const root = process.cwd();
const failures = [];

function check(name, condition, detail = '') {
  if (condition) {
    console.log(`  PASS  ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/* ------------------------------------------------------------------ */
/* fake model, bridge and UI                                           */
/* ------------------------------------------------------------------ */

function toolCalls(calls, content = '') {
  return { ok: true, message: { content, tool_calls: calls } };
}

function answer(content) {
  return { ok: true, message: { content, tool_calls: [] } };
}

function makeChat(script) {
  const state = { calls: 0 };
  return {
    state,
    async fn() {
      const response = script[state.calls];
      state.calls += 1;
      if (!response) throw new Error(`The test model has no answer for turn ${state.calls}.`);
      return response;
    },
  };
}

function makeTools(executed) {
  return async ({ name, args }) => {
    executed.push({ name, args });
    if (name === 'run_command') {
      const command = String(args.command ?? '');
      if (/sleep 99/.test(command)) {
        return { ok: false, output: '[timed out after 1s]', error: 'Command timed out after 1s.' };
      }
      return { ok: true, output: 'ok' };
    }
    if (name === 'write_file') return { ok: true, output: `Created ${args.path}` };
    if (name === 'read_file') return { ok: true, output: `File: ${args.path}` };
    if (name === 'list_files') return { ok: true, output: 'a.txt\nb.txt' };
    return { ok: true, output: 'ok' };
  };
}

const SETTINGS = {
  baseUrl: 'http://127.0.0.1:11434',
  theme: 'dark',
  introSeen: true,
  keepAlive: '10m',
  defaultModel: null,
  agentModel: null,
  agentAutoAcceptCommands: true,
  showThinking: true,
  autoScroll: true,
  enterToSend: true,
  params: {
    temperature: 0.8,
    top_p: 0.9,
    top_k: 40,
    repeat_penalty: 1.1,
    seed: null,
    num_ctx: 8192,
    num_predict: -1,
    stop: [],
  },
};

function makeSession() {
  const session = {
    id: 'session-1',
    title: 'test',
    projectPath: '/tmp/btr-test-project',
    model: 'fake-model',
    briefed: true,
    messages: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const stored = structuredClone(session);
  const ui = {
    appendMessage(_id, message) {
      stored.messages.push(message);
    },
    updateMessage(_id, messageId, patch) {
      const index = stored.messages.findIndex((message) => message.id === messageId);
      if (index >= 0) stored.messages[index] = { ...stored.messages[index], ...patch };
    },
    patchSession(_id, updater) {
      Object.assign(stored, updater(stored));
    },
    getSession() {
      return stored;
    },
    autoAcceptCommands() {
      return true;
    },
    askApproval: async () => true,
    askQuestion: async () => 'go ahead',
    toast() {},
    shouldStop: () => false,
    onRequest() {},
  };
  const userMessage = { id: 'user-1', role: 'user', content: 'do the task', createdAt: Date.now() };
  return { session, userMessage, ui, stored };
}

/* ------------------------------------------------------------------ */
/* 1-3: the turn logic, through the real runAgentSession               */
/* ------------------------------------------------------------------ */

const bundlePath = path.join(os.tmpdir(), `btr-agent-run-${process.pid}.cjs`);
await build({
  entryPoints: [path.join(root, 'src/lib/agentRun.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile: bundlePath,
  logLevel: 'silent',
});
const { runAgentSession } = require(bundlePath);

const agentLibPath = path.join(os.tmpdir(), `btr-agent-lib-${process.pid}.cjs`);
await build({
  entryPoints: [path.join(root, 'src/lib/agent.ts')],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile: agentLibPath,
  logLevel: 'silent',
});
const { buildAgentApiMessages } = require(agentLibPath);

console.log('\n[1] one state-changing action per turn');
{
  const executed = [];
  const chat = makeChat([
    toolCalls([
      { name: 'write_file', arguments: { path: 'a.txt', content: 'A' } },
      { name: 'write_file', arguments: { path: 'b.txt', content: 'B' } },
    ]),
    toolCalls([{ name: 'run_command', arguments: { command: 'npm test' } }]),
    answer('Done. I changed a.txt and ran the tests.'),
  ]);
  const { session, userMessage, ui, stored } = makeSession();
  const result = await runAgentSession({
    session,
    userMessage,
    settings: SETTINGS,
    bridge: { agentChat: chat.fn, runAgentTool: makeTools(executed) },
    ui,
  });

  const written = executed.filter((call) => call.name === 'write_file').map((call) => call.args.path);
  check('the first edit runs', written.includes('a.txt'), `ran: ${JSON.stringify(written)}`);
  check('the second edit in the same answer does not run', !written.includes('b.txt'), `ran: ${JSON.stringify(written)}`);
  const skipped = stored.messages.find(
    (message) => message.toolName === 'write_file'
      && message.toolStatus === 'error'
      && /Only one action that changes state runs per turn/.test(message.toolError || ''),
  );
  check('the skipped edit is marked in the transcript', Boolean(skipped));
  check('the run still finishes', result.finished === true && result.stopped === false);
  check('the tool loop stopped after the edits', chat.state.calls === 3, `model turns: ${chat.state.calls}`);
}

console.log('\n[2] grouped read calls still run together');
{
  const executed = [];
  const chat = makeChat([
    toolCalls([
      { name: 'read_file', arguments: { path: 'a.txt' } },
      { name: 'list_files', arguments: { path: '.' } },
    ]),
    answer('I read both.'),
  ]);
  const { session, userMessage, ui, stored } = makeSession();
  const result = await runAgentSession({
    session,
    userMessage,
    settings: SETTINGS,
    bridge: { agentChat: chat.fn, runAgentTool: makeTools(executed) },
    ui,
  });

  check('both reads run', executed.length === 2 && executed[0].name === 'read_file' && executed[1].name === 'list_files', JSON.stringify(executed.map((call) => call.name)));
  check('no read is marked as skipped', !stored.messages.some((message) => /Only one action/.test(message.toolError || '')));
  check('reads leave the run finished', result.finished === true);
}

console.log('\n[3] two command timeouts stop the run');
{
  const executed = [];
  const chat = makeChat([
    toolCalls([{ name: 'run_command', arguments: { command: 'sleep 999' } }]),
    toolCalls([{ name: 'run_command', arguments: { command: 'sleep 998' } }]),
    answer('this turn must not be requested'),
  ]);
  const { session, userMessage, ui, stored } = makeSession();
  const result = await runAgentSession({
    session,
    userMessage,
    settings: SETTINGS,
    bridge: { agentChat: chat.fn, runAgentTool: makeTools(executed) },
    ui,
  });

  const stopMessage = stored.messages.find((message) => /Two commands timed out in a row/.test(message.error || ''));
  check('the run reports stopped', result.stopped === true, `stopped=${result.stopped}`);
  check('the stop message is added', Boolean(stopMessage));
  check('both commands ran', executed.filter((call) => call.name === 'run_command').length === 2);
  check('no further model turn is requested', chat.state.calls === 2, `model turns: ${chat.state.calls}`);
}

console.log('\n[5] the loop has no turn limit');
{
  const executed = [];
  const turns = 24;
  const script = [];
  for (let index = 0; index < turns; index += 1) {
    script.push(toolCalls([{ name: 'read_file', arguments: { path: `file-${index}.txt` } }]));
  }
  script.push(answer('Finished after many turns.'));
  const chat = makeChat(script);
  const { session, userMessage, ui, stored } = makeSession();
  const result = await runAgentSession({
    session,
    userMessage,
    settings: SETTINGS,
    bridge: { agentChat: chat.fn, runAgentTool: makeTools(executed) },
    ui,
  });
  check(`more than 16 turns run (${turns} turns)`, chat.state.calls === turns + 1, `model turns: ${chat.state.calls}`);
  check('the long run finishes on its own', result.finished === true && result.stopped === false);
  check('every read ran', executed.length === turns, `tools run: ${executed.length}`);
  check('no step-limit message is added', !stored.messages.some((message) => /step limit|Stopped after \d+ model turns/i.test(message.error || '')));
}

console.log('\n[6] one timeout alone does not stop the run');
{
  const executed = [];
  const chat = makeChat([
    toolCalls([{ name: 'run_command', arguments: { command: 'sleep 997' } }]),
    toolCalls([{ name: 'run_command', arguments: { command: 'echo ok' } }]),
    answer('Recovered.'),
  ]);
  const { session, userMessage, ui, stored } = makeSession();
  const result = await runAgentSession({
    session,
    userMessage,
    settings: SETTINGS,
    bridge: { agentChat: chat.fn, runAgentTool: makeTools(executed) },
    ui,
  });
  check('the run does not stop after one timeout', result.stopped === false);
  check('no timeout stop message', !stored.messages.some((message) => /Two commands timed out/.test(message.error || '')));
}

/* ------------------------------------------------------------------ */
/* 6: undo, through the real electron tool layer                       */
/* ------------------------------------------------------------------ */

console.log('\n[7] undo restores and deletes through the real tool layer');
let mainModule = null;
{
  const electronStub = {
    app: {
      setName() {},
      requestSingleInstanceLock: () => false,
      quit() {},
      on() {},
      whenReady: () => ({ then: () => Promise.resolve() }),
      getPath: () => os.tmpdir(),
    },
    BrowserWindow: class { static getAllWindows() { return []; } },
    ipcMain: { handle() {} },
    dialog: {},
    shell: {},
    Menu: { setApplicationMenu() {} },
  };
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') return electronStub;
    return originalLoad.call(this, request, parent, isMain);
  };
  process.env.BTR_EXPORT_TOOLS = '1';
  const mainPath = path.join(root, 'electron/main.cjs');
  delete require.cache[mainPath];
  let tools;
  try {
    tools = require(mainPath);
  } catch (error) {
    failures.push('load electron/main.cjs');
    console.log(`  FAIL  load electron/main.cjs — ${error.message}`);
  } finally {
    Module._load = originalLoad;
    delete process.env.BTR_EXPORT_TOOLS;
  }

  mainModule = tools || null;
  if (tools && typeof tools.runAgentTool === 'function') {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'btr-undo-check-'));

    // a. a created file is deleted again
    let result = await tools.runAgentTool({
      projectPath: dir,
      name: 'write_file',
      args: { path: 'created.txt', content: 'new file\n' },
    });
    check('write_file creates the file', result.ok && fsSync.existsSync(path.join(dir, 'created.txt')));
    result = await tools.undoAgentChange(dir);
    check('undo reports the delete', result.ok === true, result.error);
    check('undo deletes a created file', !fsSync.existsSync(path.join(dir, 'created.txt')));

    // b. an overwritten file is restored
    await fs.writeFile(path.join(dir, 'app.txt'), 'old content\n');
    result = await tools.runAgentTool({
      projectPath: dir,
      name: 'write_file',
      args: { path: 'app.txt', content: 'new content\n' },
    });
    check('write_file overwrites the file', result.ok === true);
    result = await tools.undoAgentChange(dir);
    const restored = await fs.readFile(path.join(dir, 'app.txt'), 'utf8');
    check('undo restores the previous content', result.ok === true && restored === 'old content\n', JSON.stringify(restored));

    // c. an edit made with replace_in_file is restored
    await fs.writeFile(path.join(dir, 'code.txt'), 'one\ntwo\n');
    result = await tools.runAgentTool({
      projectPath: dir,
      name: 'replace_in_file',
      args: { path: 'code.txt', old_text: 'two', new_text: 'three' },
    });
    const edited = await fs.readFile(path.join(dir, 'code.txt'), 'utf8');
    check('replace_in_file edits the file', result.ok === true && edited === 'one\nthree\n', JSON.stringify(edited));
    result = await tools.undoAgentChange(dir);
    const afterUndo = await fs.readFile(path.join(dir, 'code.txt'), 'utf8');
    check('undo restores a replaced block', result.ok === true && afterUndo === 'one\ntwo\n', JSON.stringify(afterUndo));

    // d. an empty stack gives a clear error
    result = await tools.undoAgentChange(dir);
    check('undo with no history reports an error', result.ok === false && /no saved change/i.test(result.error || ''));

    await fs.rm(dir, { recursive: true, force: true });
  }
}

console.log('\n[8] every agent turn uses the context window from Settings');
{
  for (const numCtx of [2048, 4096, 8192, 32768]) {
    const payloads = [];
    const chat = {
      state: { calls: 0 },
      async fn(payload) {
        payloads.push(payload);
        this.state.calls += 1;
        return answer('done');
      },
    };
    const { session, userMessage, ui } = makeSession();
    await runAgentSession({
      session,
      userMessage,
      settings: { ...SETTINGS, params: { ...SETTINGS.params, num_ctx: numCtx } },
      bridge: { agentChat: chat.fn, runAgentTool: makeTools([]) },
      ui,
    });
    const sent = payloads[0]?.options;
    check(`an agent turn at ${numCtx} sends num_ctx ${numCtx}`, sent?.num_ctx === numCtx, `sent ${sent?.num_ctx}`);
    check(`an agent turn at ${numCtx} keeps the answer inside the window`, sent?.num_predict > 0 && sent.num_predict < numCtx, `num_predict ${sent?.num_predict}`);
  }

  const briefPayloads = [];
  let turns = 0;
  const briefChat = {
    state: { calls: 0 },
    async fn(payload) {
      briefPayloads.push(payload);
      turns += 1;
      return turns === 1
        ? toolCalls([{ name: 'ask_user', arguments: { question: 'What should it look like?' } }])
        : answer('done');
    },
  };
  const made = makeSession();
  made.session.briefed = false;
  await runAgentSession({
    session: made.session,
    userMessage: made.userMessage,
    settings: { ...SETTINGS, params: { ...SETTINGS.params, num_ctx: 4096 } },
    bridge: { agentChat: briefChat.fn, runAgentTool: makeTools([]) },
    ui: made.ui,
  });
  check('the clarifying-question turn also uses the setting', briefPayloads[0]?.options.num_ctx === 4096, `sent ${briefPayloads[0]?.options.num_ctx}`);

  const history = [
    { id: 'task', role: 'user', content: 'do it', createdAt: 1 },
    ...Array.from({ length: 12 }, (_value, index) => ({
      id: `tool-${index}`,
      role: 'tool',
      content: '',
      toolName: 'read_file',
      toolStatus: 'done',
      toolResult: 'x'.repeat(5000),
      createdAt: 2 + index,
    })),
  ];
  const baseSession = { ...makeSession().session, briefed: true, messages: history };
  const sizeAt = (numCtx) => buildAgentApiMessages(baseSession, numCtx).reduce((sum, m) => sum + m.content.length, 0);
  const small = sizeAt(4096);
  const large = sizeAt(32768);
  check('a small context sends a smaller prompt', small < large * 0.5, `4096: ${small} chars, 32768: ${large} chars`);
  check('a small context still keeps every message pair', buildAgentApiMessages(baseSession, 4096).length === history.length + 1);
}

console.log('\n[9] a restarted Ollama is retried instead of reported as stopped');
{
  const http = require('node:http');
  const freePort = async () => {
    const probe = http.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address();
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  const answerJson = JSON.stringify({ message: { content: 'hello after restart', tool_calls: [] } });
  const requestPayload = (port, id) => ({
    requestId: id,
    baseUrl: `http://127.0.0.1:${port}`,
    model: 'fake-model',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
  });

  if (mainModule && typeof mainModule.requestAgentChat === 'function') {
    // a. the daemon is down for a moment, then answers
    const port = await freePort();
    let hits = 0;
    const listener = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        hits += 1;
        res.setHeader('Content-Type', 'application/json');
        res.end(answerJson);
      });
    });
    const up = new Promise((resolve) => setTimeout(() => listener.listen(port, '127.0.0.1', resolve), 600));
    const result = await mainModule.requestAgentChat(requestPayload(port, 'retry-down'));
    await up;
    await new Promise((resolve) => listener.close(resolve));
    check('the turn retries while Ollama restarts', result.ok === true, result.error);
    check('the retried turn returns the answer', result.message?.content === 'hello after restart', JSON.stringify(result.message));
    check('only the live attempt reached the server', hits === 1, `hits: ${hits}`);

    // b. a crashed runner answers 500, then the restarted daemon works
    const port2 = await freePort();
    let attempt = 0;
    const flaky = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        attempt += 1;
        res.setHeader('Content-Type', 'application/json');
        if (attempt === 1) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: 'llama runner process has terminated: signal: killed' }));
        } else {
          res.end(answerJson);
        }
      });
    });
    await new Promise((resolve) => flaky.listen(port2, '127.0.0.1', resolve));
    const second = await mainModule.requestAgentChat(requestPayload(port2, 'retry-500'));
    await new Promise((resolve) => flaky.close(resolve));
    check('a killed runner is retried once', second.ok === true && attempt === 2, `${second.error || ''} attempts=${attempt}`);

    // c. messages describe a restart honestly
    const refused = Object.assign(new Error('fetch failed'), {
      cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), { code: 'ECONNREFUSED' }),
    });
    const refusedText = mainModule.describeNetworkError(refused, 'http://127.0.0.1:11434');
    check('a refused connection says Ollama may be starting again', /starting again/.test(refusedText), refusedText);
    const closed = Object.assign(new Error('fetch failed'), {
      cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
    });
    const closedText = mainModule.describeNetworkError(closed, 'http://127.0.0.1:11434');
    check('a closed socket does not claim Ollama is stopped', /closed the connection/.test(closedText) && !/ollama serve/.test(closedText), closedText);
    check('a dropped keep-alive socket counts as transient', mainModule.isTransientNetworkError(closed) === true);
    check('a wrong host name is not retried', mainModule.isTransientNetworkError(
      Object.assign(new Error('fetch failed'), {
        cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }),
      }),
    ) === false);
  }
}

console.log('\n[10] model listing reloads a larger loaded window at the Settings value');
{
  if (mainModule && typeof mainModule.listModelsWithContext === 'function') {
    const http = require('node:http');
    let loadedCtx = 32768;
    const generateBodies = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/api/tags') {
          res.end(JSON.stringify({ models: [{ name: 'm:latest', model: 'm:latest' }] }));
          return;
        }
        if (req.url === '/api/ps') {
          res.end(JSON.stringify({ models: [{ name: 'm:latest', model: 'm:latest', context_length: loadedCtx }] }));
          return;
        }
        if (req.url === '/api/generate') {
          const parsed = JSON.parse(body || '{}');
          generateBodies.push(parsed);
          loadedCtx = Number(parsed.options?.num_ctx) || loadedCtx;
          res.end(JSON.stringify({ done: true }));
          return;
        }
        res.statusCode = 404;
        res.end('{}');
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    const first = await mainModule.listModelsWithContext(base, 4096, '10m');
    check('listing returns the installed models', first.models?.length === 1);
    check('listing reports the Settings window', first.contextWindow === 4096, String(first.contextWindow));
    check('listing reloads a larger loaded window', first.reloaded?.length === 1, JSON.stringify(first.reloaded));
    check('the preload sends the Settings num_ctx', generateBodies[0]?.options?.num_ctx === 4096, JSON.stringify(generateBodies[0]?.options));
    check('the preload keeps the keep-alive setting', generateBodies[0]?.keep_alive === '10m', String(generateBodies[0]?.keep_alive));
    check('the preload does not ask for a long answer', generateBodies[0]?.options?.num_predict === 1);

    const second = await mainModule.listModelsWithContext(base, 4096, '10m');
    check('a model already at the Settings window is not reloaded', generateBodies.length === 1 && (second.reloaded ?? []).length === 0, `reloads: ${generateBodies.length}`);

    const small = await mainModule.listModelsWithContext(base, 2048, '10m');
    check('a smaller setting reloads again, and still never raises the window', generateBodies.length === 2 && generateBodies[1]?.options?.num_ctx === 2048, JSON.stringify(generateBodies.map((b) => b.options?.num_ctx)));
    await new Promise((resolve) => server.close(resolve));
  }
}

console.log('\n[11] no source file can force a large context');
{
  const scanFiles = [
    'src/lib/agentRun.ts',
    'src/lib/agent.ts',
    'src/App.tsx',
    'src/components/SettingsModal.tsx',
    'src/components/Inspector.tsx',
    'src/components/CodeWorkspace.tsx',
    'electron/main.cjs',
    'electron/preload.cjs',
  ];
  const floors = [];
  for (const file of scanFiles) {
    const text = await fs.readFile(path.join(root, file), 'utf8');
    text.split('\n').forEach((line, index) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      if (/num_ctx\s*[:=]\s*Math\.(?:max|min)\(/.test(line)) floors.push(`${file}:${index + 1} ${line.trim()}`);
      else if (/num_ctx\s*[:=]\s*(?:16384|32768)\b/.test(line)) floors.push(`${file}:${index + 1} ${line.trim()}`);
      else if (/Math\.max\(\s*(?:16384|32768)\s*,/.test(line)) floors.push(`${file}:${index + 1} ${line.trim()}`);
    });
  }
  check('no num_ctx floor or hard-coded large window is left in the source', floors.length === 0, floors.join(' | '));

  const runSource = await fs.readFile(path.join(root, 'src/lib/agentRun.ts'), 'utf8');
  const assignments = runSource.match(/num_ctx:[^,\n]+/g) ?? [];
  check('every agent request sends the numCtx variable', assignments.length === 2 && assignments.every((line) => /num_ctx:\s*numCtx\b/.test(line)), assignments.join(' | '));
}

await fs.rm(bundlePath, { force: true });
await fs.rm(agentLibPath, { force: true });

console.log(`\n${failures.length === 0 ? 'ALL CHECKS PASSED' : `${failures.length} CHECK(S) FAILED`}`);
process.exitCode = failures.length === 0 ? 0 : 1;
