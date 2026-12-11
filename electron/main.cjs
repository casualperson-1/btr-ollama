'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');

const isMac = process.platform === 'darwin';

const DEFAULT_PARAMS = {
  temperature: 0.8,
  top_p: 0.9,
  top_k: 40,
  repeat_penalty: 1.1,
  seed: null,
  num_ctx: 8192,
  num_predict: -1,
  stop: [],
};

const DEFAULT_SETTINGS = {
  baseUrl: 'http://127.0.0.1:11434',
  theme: 'dark',
  introSeen: false,
  keepAlive: '10m',
  defaultModel: null,
  agentModel: null,
  agentAutoAcceptCommands: false,
  showThinking: true,
  autoScroll: true,
  enterToSend: true,
  params: DEFAULT_PARAMS,
};

const defaultStore = () => ({ version: 1, settings: DEFAULT_SETTINGS, conversations: [], agentSessions: [] });

let store = defaultStore();
let storeFile = '';
let mainWindow = null;
const inflight = new Map();
const agentInflight = new Map();
const pullInflight = new Map();
let idleTimer = null;

/* ------------------------------------------------------------------ */
/* store                                                              */
/* ------------------------------------------------------------------ */

function mergeStore(raw) {
  const base = defaultStore();
  if (!raw || typeof raw !== 'object') return base;
  const settings = raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
  return {
    version: 1,
    settings: {
      ...base.settings,
      ...settings,
      params: { ...base.settings.params, ...(settings.params || {}) },
    },
    conversations: Array.isArray(raw.conversations) ? raw.conversations : [],
    agentSessions: Array.isArray(raw.agentSessions) ? raw.agentSessions : [],
  };
}

async function loadStore() {
  storeFile = path.join(app.getPath('userData'), 'btr-ollama-store.json');
  try {
    const raw = await fs.readFile(storeFile, 'utf8');
    store = mergeStore(JSON.parse(raw));
  } catch {
    store = defaultStore();
  }
}

async function persistStore() {
  if (!storeFile) return;
  const payload = JSON.stringify(store);
  const tmp = `${storeFile}.tmp`;
  try {
    await fs.writeFile(tmp, payload, 'utf8');
    await fs.rename(tmp, storeFile);
  } catch (err) {
    console.error('[BTR] failed to save store:', err);
  }
}

/* ------------------------------------------------------------------ */
/* ollama helpers                                                     */
/* ------------------------------------------------------------------ */

const normalizeBase = (value) =>
  String(value || 'http://127.0.0.1:11434').trim().replace(/\/+$/, '');

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function networkCause(err) {
  if (!err) return '';
  const cause = err.cause;
  if (cause && typeof cause === 'object') return String(cause.code || cause.message || '');
  if (typeof cause === 'string') return cause;
  return String(err.code || '');
}

/**
 * Heavy use can run this machine out of memory. The kernel then kills Ollama
 * and systemd starts it again a few seconds later. A request made in that gap
 * fails the same way a stopped daemon does, so the app waits and asks again.
 */
function isTransientNetworkError(err) {
  if (!err) return false;
  const cause = networkCause(err).toUpperCase();
  if (cause) return TRANSIENT_NETWORK_CODES.has(cause);
  return /fetch failed|other side closed|socket hang up/i.test(err.message || '');
}

/** Wait, but wake up at once when the user stops the run. */
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal && signal.reason instanceof Error ? signal.reason : new Error('Stopped.'));
    };
    if (signal && signal.aborted) {
      abort();
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', abort, { once: true });
  });
}

function describeNetworkError(err, baseUrl) {
  if (!err) return 'Unknown error';
  if (err.name === 'TimeoutError' || err.name === 'AbortError') {
    return `Ollama did not respond at ${baseUrl}. Is the daemon running?`;
  }
  if (networkCause(err).toUpperCase() === 'ECONNREFUSED') {
    return `Could not reach Ollama at ${baseUrl}. It may be stopped or starting again. Start it with "ollama serve" if it stays down.`;
  }
  if (isTransientNetworkError(err)) {
    return `Ollama closed the connection at ${baseUrl}. It may have restarted. Send the message again.`;
  }
  return err.message || String(err);
}

async function ollamaJson(baseUrl, route, init, attempts = 3) {
  const base = normalizeBase(baseUrl);
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const res = await fetch(`${base}${route}`, {
        ...init,
        headers: { 'Content-Type': 'application/json', ...(init && init.headers) },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) {
        let detail = '';
        try {
          detail = (await res.text()).slice(0, 300);
        } catch {
          /* ignore */
        }
        throw new Error(`Ollama ${route} returned ${res.status}${detail ? ` — ${detail}` : ''}`);
      }
      return await res.json();
    } catch (err) {
      lastError = err;
      if (!isTransientNetworkError(err) || attempt === attempts - 1) throw err;
      await pause(attempt === 0 ? 700 : 1800);
    }
  }
  throw lastError || new Error(`Ollama ${route} did not answer.`);
}

/* ------------------------------------------------------------------ */
/* online model search                                                */
/* ------------------------------------------------------------------ */

const HUB_TIMEOUT_MS = 12000;

function decodeEntities(value) {
  return String(value || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_match, code) => String.fromCharCode(parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_match, code) => String.fromCharCode(Number(code)));
}

function stripHtml(value) {
  return decodeEntities(String(value || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

async function fetchHubText(url, accept) {
  const res = await fetch(url, {
    headers: {
      'user-agent': 'Mozilla/5.0 (compatible; BTR-Ollama/1.0)',
      accept,
    },
    signal: AbortSignal.timeout(HUB_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${new URL(url).host} returned ${res.status}`);
  return res.text();
}

function parseOllamaSearch(html) {
  const results = [];
  const seen = new Set();
  for (const block of String(html).split(/<li[\s>]/i).slice(1)) {
    const link = block.match(/href="\/library\/([^"\/?#]+)/i);
    if (!link) continue;
    const name = decodeEntities(link[1]).trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const tags = [...block.matchAll(/class="[^"]*bg-(?:indigo|cyan)-50[^"]*"[^>]*>([^<]+)</gi)]
      .map((match) => stripHtml(match[1]))
      .filter(Boolean)
      .slice(0, 4);
    const description = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    results.push({
      id: name,
      provider: 'ollama',
      name,
      description: description ? stripHtml(description[1]).slice(0, 180) : '',
      tags,
      downloads: null,
      likes: null,
      url: `https://ollama.com/library/${encodeURIComponent(name)}`,
    });
    if (results.length >= 24) break;
  }
  return results;
}

function parseHuggingFaceModels(models) {
  return (Array.isArray(models) ? models : [])
    .map((model) => {
      const id = String(model.id || model.modelId || '').trim();
      if (!id) return null;
      const tags = Array.isArray(model.tags)
        ? model.tags
            .map((tag) => String(tag))
            .filter((tag) => tag && !/^(license|region|base_model|dataset|language):/i.test(tag))
            .slice(0, 4)
        : [];
      return {
        id,
        provider: 'huggingface',
        name: id,
        description: model.pipeline_tag ? String(model.pipeline_tag).replace(/-/g, ' ') : '',
        tags,
        downloads: typeof model.downloads === 'number' ? model.downloads : null,
        likes: typeof model.likes === 'number' ? model.likes : null,
        url: `https://huggingface.co/${id}`,
      };
    })
    .filter(Boolean);
}

/**
 * Load a model at the configured window. An empty prompt with a small
 * num_predict is Ollama's own way to load a model without a real answer.
 */
async function preloadModelContext(baseUrl, model, numCtx, keepAlive) {
  const tokens = Math.round(Number(numCtx));
  const body = { model, prompt: '', stream: false, options: { num_ctx: tokens, num_predict: 1 } };
  if (keepAlive) body.keep_alive = keepAlive;
  const res = await fetch(`${normalizeBase(baseUrl)}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10 * 60 * 1000),
  });
  const raw = await res.text().catch(() => '');
  if (!res.ok) {
    let detail = '';
    try {
      const parsed = JSON.parse(raw);
      detail = parsed && parsed.error ? String(parsed.error) : raw.slice(0, 300);
    } catch {
      detail = raw.slice(0, 300);
    }
    throw new Error(`Ollama returned ${res.status}${detail ? ` — ${detail}` : ''}`);
  }
  return { model, numCtx: tokens };
}

/**
 * `/api/tags` is a read and takes no context setting, but Ollama keeps whatever
 * window a model was loaded with. This asks any loaded model that uses a
 * larger window to load again at the configured one. It never raises a window,
 * so a listing refresh cannot bring back the old 32k memory peak.
 */
async function alignLoadedWindows(baseUrl, numCtx, keepAlive) {
  const tokens = Math.round(Number(numCtx));
  if (!Number.isFinite(tokens) || tokens <= 0) return [];
  let ps;
  try {
    ps = await ollamaJson(baseUrl, '/api/ps', undefined, 2);
  } catch {
    return [];
  }
  const changed = [];
  for (const item of Array.isArray(ps.models) ? ps.models : []) {
    const name = typeof item.model === 'string' && item.model
      ? item.model
      : typeof item.name === 'string' ? item.name : '';
    const loaded = Number(item.context_length);
    if (!name || !Number.isFinite(loaded) || loaded <= tokens) continue;
    try {
      await preloadModelContext(baseUrl, name, tokens, keepAlive);
      changed.push(`${name} (${loaded} → ${tokens})`);
    } catch {
      /* a failed reload must not break the model list */
    }
  }
  return changed;
}

async function listModelsWithContext(baseUrl, numCtx, keepAlive) {
  const data = await ollamaJson(baseUrl, '/api/tags');
  const models = Array.isArray(data.models) ? data.models : [];
  const tokens = Number.isFinite(Number(numCtx)) && Number(numCtx) > 0 ? Math.round(Number(numCtx)) : null;
  const reloaded = tokens ? await alignLoadedWindows(baseUrl, tokens, keepAlive) : [];
  return { models, contextWindow: tokens, reloaded };
}

async function searchHubModels(provider, query) {
  const term = String(query || '').trim().slice(0, 120);
  if (provider === 'huggingface') {
    const params = new URLSearchParams({
      search: term,
      limit: '20',
      sort: 'downloads',
      direction: '-1',
      filter: 'gguf',
    });
    const text = await fetchHubText(`https://huggingface.co/api/models?${params.toString()}`, 'application/json');
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error('Hugging Face returned an unexpected response.');
    }
    return parseHuggingFaceModels(payload);
  }
  if (provider === 'ollama') {
    const html = await fetchHubText(
      `https://ollama.com/search?q=${encodeURIComponent(term)}`,
      'text/html,application/xhtml+xml',
    );
    return parseOllamaSearch(html);
  }
  throw new Error(`Unknown model source: ${provider}`);
}

/* ------------------------------------------------------------------ */
/* model installs                                                     */
/* ------------------------------------------------------------------ */

async function pullModel(win, payload) {
  const { pullId, baseUrl, model } = payload;
  const send = (data) => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('model:pull', { pullId, model, ...data });
    }
  };

  const controller = new AbortController();
  pullInflight.set(pullId, controller);
  let terminal = false;

  const handleChunk = (chunk) => {
    if (!chunk || typeof chunk !== 'object') return;
    if (chunk.error) {
      terminal = true;
      send({ status: '', done: true, error: String(chunk.error) });
      return;
    }
    const status = typeof chunk.status === 'string' ? chunk.status : '';
    const completed = typeof chunk.completed === 'number' ? chunk.completed : undefined;
    const total = typeof chunk.total === 'number' ? chunk.total : undefined;
    if (chunk.status === 'success' || chunk.done) {
      terminal = true;
      send({ status: status || 'success', completed, total, done: true });
      return;
    }
    send({ status, completed, total });
  };

  try {
    const res = await fetch(`${normalizeBase(baseUrl)}/api/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, stream: true }),
      signal: controller.signal,
    });

    if (!res.ok || !res.body) {
      let detail = '';
      try {
        detail = (await res.text()).slice(0, 600);
      } catch {
        /* ignore */
      }
      let parsed = null;
      try {
        parsed = JSON.parse(detail);
      } catch {
        /* not json */
      }
      terminal = true;
      send({
        status: '',
        done: true,
        error: parsed && parsed.error
          ? String(parsed.error)
          : `Ollama returned ${res.status}${detail ? ` — ${detail}` : ''}`,
      });
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          try {
            handleChunk(JSON.parse(line));
          } catch {
            /* skip a malformed progress line */
          }
        }
        if (terminal) break;
        newline = buffer.indexOf('\n');
      }
      if (terminal) break;
    }

    if (!terminal) {
      const rest = buffer.trim();
      if (rest) {
        try {
          handleChunk(JSON.parse(rest));
        } catch {
          /* ignore a trailing fragment */
        }
      }
    }
    if (!terminal) {
      terminal = true;
      send({ status: '', done: true, error: 'The download stream closed before the install finished.' });
    }
  } catch (err) {
    if (terminal) return;
    terminal = true;
    send({
      status: '',
      done: true,
      error: controller.signal.aborted
        ? 'Install cancelled.'
        : describeNetworkError(err, normalizeBase(baseUrl)),
    });
  } finally {
    pullInflight.delete(pullId);
  }
}

/* ------------------------------------------------------------------ */
/* chat streaming                                                     */
/* ------------------------------------------------------------------ */

function cleanOptions(options) {
  const source = options && typeof options === 'object' ? options : {};
  const out = {};
  for (const key of ['temperature', 'top_p', 'top_k', 'repeat_penalty', 'seed', 'num_ctx', 'num_predict']) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
  }
  if (Array.isArray(source.stop)) {
    const stop = source.stop.map((s) => String(s)).filter(Boolean).slice(0, 8);
    if (stop.length) out.stop = stop;
  }
  return out;
}

async function streamChat(win, payload) {
  const {
    requestId,
    baseUrl,
    model,
    messages,
    options,
    keepAlive,
    think,
  } = payload;

  const send = (data) => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('chat:event', { requestId, ...data });
    }
  };

  const controller = new AbortController();
  inflight.set(requestId, controller);

  const body = {
    model,
    messages: Array.isArray(messages) ? messages : [],
    stream: true,
    options: cleanOptions(options),
  };
  if (keepAlive) body.keep_alive = keepAlive;
  if (typeof think === 'boolean') body.think = think;

  let terminal = false;
  try {
    let res = null;
    for (let attempt = 0; ; attempt += 1) {
      try {
        res = await fetch(`${normalizeBase(baseUrl)}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        break;
      } catch (err) {
        // Nothing was shown yet, so a daemon that is starting again can be retried.
        if (controller.signal.aborted || !isTransientNetworkError(err) || attempt >= 2) throw err;
        await pause(attempt === 0 ? 1000 : 2500, controller.signal);
      }
    }

    if (!res.ok || !res.body) {
      let detail = '';
      try {
        detail = (await res.text()).slice(0, 600);
      } catch {
        /* ignore */
      }
      let parsed = null;
      try {
        parsed = JSON.parse(detail);
      } catch {
        /* not json */
      }
      const message = parsed && parsed.error ? parsed.error : `Ollama returned ${res.status}${detail ? ` — ${detail}` : ''}`;
      terminal = true;
      send({ type: 'error', error: message });
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) {
          let chunk;
          try {
            chunk = JSON.parse(line);
          } catch {
            chunk = null;
          }
          if (chunk) {
            if (chunk.error) {
              terminal = true;
              send({ type: 'error', error: String(chunk.error) });
              return;
            }
            if (chunk.done) {
              terminal = true;
              send({ type: 'done', data: chunk });
            } else {
              send({ type: 'chunk', data: chunk });
            }
          }
        }
        newline = buffer.indexOf('\n');
      }
    }

    const rest = buffer.trim();
    if (rest) {
      try {
        const chunk = JSON.parse(rest);
        if (chunk.error) {
          terminal = true;
          send({ type: 'error', error: String(chunk.error) });
        } else if (chunk.done) {
          terminal = true;
          send({ type: 'done', data: chunk });
        }
      } catch {
        /* ignore trailing fragment */
      }
    }

    if (!terminal) send({ type: 'aborted', error: 'The stream closed before the response finished.' });
  } catch (err) {
    if (controller.signal.aborted) {
      if (!terminal) send({ type: 'aborted' });
    } else if (!terminal) {
      send({ type: 'error', error: describeNetworkError(err, normalizeBase(baseUrl)) });
    }
  } finally {
    inflight.delete(requestId);
  }
}

/* ------------------------------------------------------------------ */
/* coding agent                                                      */
/* ------------------------------------------------------------------ */

const AGENT_TOOL_NAMES = new Set([
  'ask_user',
  'update_plan',
  'list_files',
  'read_file',
  'search_files',
  'write_file',
  'replace_in_file',
  'run_command',
  'git_diff',
]);

const AGENT_IGNORED_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'bower_components',
  'vendor',
  'dist',
  'build',
  'out',
  'release',
  'target',
  'coverage',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.venv',
  'venv',
  '__pycache__',
  '.idea',
  '.vscode',
]);

const AGENT_MAX_FILE_BYTES = 1024 * 1024;
const AGENT_MAX_TOOL_OUTPUT = 20000;

/**
 * Checkpoints: the last file changes per project, newest last. They live in
 * memory only, so they are a safety net for this session, not a history log.
 */
const agentSnapshots = new Map();
const AGENT_SNAPSHOT_LIMIT = 20;

async function snapshotAgentFile(root, file) {
  let previous = null;
  try {
    const stat = await fs.stat(file);
    if (stat.isFile() && stat.size <= AGENT_MAX_FILE_BYTES) previous = await fs.readFile(file, 'utf8');
  } catch {
    previous = null;
  }
  const stack = agentSnapshots.get(root) || [];
  stack.push({ path: file, previous, at: Date.now() });
  while (stack.length > AGENT_SNAPSHOT_LIMIT) stack.shift();
  agentSnapshots.set(root, stack);
}

async function undoAgentChange(projectPath) {
  const root = await resolveAgentRoot(projectPath);
  const stack = agentSnapshots.get(root) || [];
  const entry = stack.pop();
  if (!entry) return { ok: false, error: 'There is no saved change to undo in this project.' };
  const rel = path.relative(root, entry.path).split(path.sep).join('/');
  try {
    if (entry.previous === null) await fs.rm(entry.path, { force: true });
    else await fs.writeFile(entry.path, entry.previous, 'utf8');
  } catch (err) {
    stack.push(entry);
    return { ok: false, error: `Could not undo ${rel}: ${err.message}` };
  }
  return {
    ok: true,
    output: `${entry.previous === null ? 'Deleted' : 'Restored'} ${rel}.`,
    meta: { path: rel, remaining: stack.length },
  };
}

/** Small models often invent a tool name. Map the common ones onto our tools. */
const AGENT_TOOL_ALIASES = {
  read: 'read_file',
  cat: 'read_file',
  view: 'read_file',
  readfile: 'read_file',
  open_file: 'read_file',
  ls: 'list_files',
  list: 'list_files',
  list_dir: 'list_files',
  list_directory: 'list_files',
  tree: 'list_files',
  grep: 'search_files',
  rg: 'search_files',
  search: 'search_files',
  find_text: 'search_files',
  write: 'write_file',
  create_file: 'write_file',
  save_file: 'write_file',
  edit: 'replace_in_file',
  patch: 'replace_in_file',
  str_replace: 'replace_in_file',
  edit_file: 'replace_in_file',
  bash: 'run_command',
  shell: 'run_command',
  exec: 'run_command',
  execute: 'run_command',
  terminal: 'run_command',
  cmd: 'run_command',
  diff: 'git_diff',
  git_status: 'git_diff',
  ask: 'ask_user',
  todo: 'update_plan',
  plan: 'update_plan',
  update_todos: 'update_plan',
  write_todos: 'update_plan',
};

function canonicalAgentToolName(name) {
  if (typeof name !== 'string') return '';
  const key = name.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (AGENT_TOOL_NAMES.has(key)) return key;
  return AGENT_TOOL_ALIASES[key] || key;
}

/** Accept the argument names small models tend to use for the same thing. */
function normalizeAgentArgs(name, args) {
  const source = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {};
  const pick = (...keys) => {
    for (const key of keys) {
      if (source[key] !== undefined && source[key] !== null) return source[key];
    }
    return undefined;
  };
  const out = { ...source };

  if (name === 'run_command') {
    const command = pick('command', 'cmd', 'shell', 'script', 'commands', 'command_line', 'input');
    if (Array.isArray(command)) out.command = command.map(String).join(' && ');
    else if (typeof command === 'string') out.command = command;
    else if (typeof command === 'number') out.command = String(command);
    if (out.cwd === undefined) {
      const cwd = pick('dir', 'directory', 'working_directory', 'workdir');
      if (typeof cwd === 'string') out.cwd = cwd;
    }
  } else if (name === 'read_file' || name === 'list_files' || name === 'write_file' || name === 'replace_in_file') {
    const target = pick('path', 'file', 'filepath', 'file_path', 'filename', 'target', 'name', 'directory', 'dir', 'folder');
    if (typeof target === 'string') out.path = target;
    if (name === 'write_file' && typeof out.content !== 'string') {
      const content = pick('text', 'body', 'code', 'new_content');
      if (typeof content === 'string') out.content = content;
    }
    if (name === 'replace_in_file') {
      const oldText = pick('old_text', 'old', 'find', 'search', 'old_string');
      const newText = pick('new_text', 'new', 'replace', 'replacement', 'new_string');
      if (typeof oldText === 'string') out.old_text = oldText;
      if (typeof newText === 'string') out.new_text = newText;
    }
  } else if (name === 'search_files') {
    const query = pick('query', 'pattern', 'text', 'q', 'search');
    if (typeof query === 'string') out.query = query;
  } else if (name === 'update_plan') {
    const steps = pick('steps', 'todos', 'plan', 'items', 'tasks');
    if (Array.isArray(steps)) {
      out.steps = steps.map((item) =>
        typeof item === 'string' ? { step: item, status: 'pending' } : item,
      );
    }
  } else if (name === 'ask_user') {
    const question = pick('question', 'message', 'prompt', 'text');
    if (typeof question === 'string') out.question = question;
  }
  return out;
}

function agentInside(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

async function resolveAgentRoot(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Choose a project folder first.');
  if (!path.isAbsolute(value)) throw new Error('The project folder must be an absolute path.');
  let root;
  try {
    root = await fs.realpath(value);
  } catch {
    throw new Error('That project folder no longer exists.');
  }
  const stat = await fs.stat(root);
  if (!stat.isDirectory()) throw new Error('The selected project path is not a folder.');
  return root;
}

async function resolveAgentPath(root, value, options = {}) {
  const raw = typeof value === 'string' && value.trim() ? value.trim() : '.';
  if (raw.includes('\0')) throw new Error('Invalid path.');
  const target = path.resolve(root, raw);
  if (!agentInside(root, target)) throw new Error('That path is outside the project folder.');
  if (!options.allowRoot && target === root) throw new Error('Expected a file path, not the project root.');

  let existing = target;
  for (;;) {
    if (fsSync.existsSync(existing)) break;
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  const real = await fs.realpath(existing);
  if (!agentInside(root, real)) throw new Error('That path resolves outside the project folder.');
  return target;
}

function agentSensitiveName(name) {
  if (name === '.env') return true;
  if (name.startsWith('.env.')) return !/^\.env\.(example|sample|template)$/i.test(name);
  return /^(id_rsa|id_ed25519|credentials|secrets)\./i.test(name);
}

async function walkAgentFiles(root, start, maxDepth = 12, maxFiles = 4000) {
  const files = [];
  const stack = [{ dir: start, depth: 0 }];
  while (stack.length && files.length < maxFiles) {
    const current = stack.pop();
    let entries;
    try {
      entries = await fs.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (current.depth >= maxDepth) continue;
        if (AGENT_IGNORED_DIRS.has(entry.name) || agentSensitiveName(entry.name)) continue;
        stack.push({ dir: full, depth: current.depth + 1 });
      } else if (entry.isFile()) {
        if (agentSensitiveName(entry.name) || entry.name === '.DS_Store') continue;
        files.push(full);
      }
    }
  }
  return files;
}

async function readAgentText(file) {
  const stat = await fs.stat(file).catch(() => null);
  if (!stat || !stat.isFile()) throw new Error('File not found.');
  if (stat.size > AGENT_MAX_FILE_BYTES) throw new Error('File is too large to read (limit 1 MB).');
  const text = await fs.readFile(file, 'utf8');
  if (text.includes('\0')) throw new Error('File appears to be binary.');
  return text;
}

function formatAgentBytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function capAgentOutput(value) {
  const text = String(value ?? '');
  if (text.length <= AGENT_MAX_TOOL_OUTPUT) return text;
  return `${text.slice(0, AGENT_MAX_TOOL_OUTPUT)}\n… [output truncated]`;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findExecutable(name) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      if (fsSync.statSync(candidate).isFile()) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

/**
 * On Linux, bubblewrap gives shell commands a read-only view of the machine
 * and makes only the selected project writable. Probe it once so a host with
 * user namespaces disabled falls back cleanly instead of failing every command.
 */
function findCommandSandbox() {
  if (process.platform !== 'linux') return null;
  const candidate = findExecutable('bwrap');
  if (!candidate) return null;
  try {
    const probe = spawnSync(candidate, ['--ro-bind', '/', '/', '--', '/bin/true'], {
      timeout: 2500,
      stdio: 'ignore',
    });
    return probe.status === 0 ? candidate : null;
  } catch {
    return null;
  }
}

const commandSandboxPath = findCommandSandbox();

function agentCommandEnv() {
  return {
    ...process.env,
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_EDITOR: 'true',
    GIT_SEQUENCE_EDITOR: 'true',
    GIT_TERMINAL_PROMPT: '0',
    CI: process.env.CI || '1',
    PIP_DISABLE_PIP_VERSION_CHECK: '1',
    PIP_NO_INPUT: '1',
    PIP_NO_CACHE_DIR: '1',
    PYTHONUNBUFFERED: '1',
    DEBIAN_FRONTEND: 'noninteractive',
    npm_config_yes: 'true',
    npm_config_cache: '/tmp/btr-npm-cache',
    XDG_CACHE_HOME: '/tmp/btr-cache',
  };
}

function commandInvocation(root, cwd, command) {
  if (process.platform === 'win32') {
    return {
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', command],
      sandboxed: false,
    };
  }

  const shell = fsSync.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
  const shellArgs = ['-lc', command];
  if (!commandSandboxPath) {
    return { command: shell, args: shellArgs, sandboxed: false };
  }

  const sandboxArgs = ['--ro-bind', '/', '/'];
  if (root !== '/tmp' && !root.startsWith(`${path.sep}tmp${path.sep}`)) {
    sandboxArgs.push('--tmpfs', '/tmp');
  }
  sandboxArgs.push(
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--bind',
    root,
    root,
    '--chdir',
    cwd,
    '--die-with-parent',
    '--new-session',
    '--',
    shell,
    ...shellArgs,
  );
  return { command: commandSandboxPath, args: sandboxArgs, sandboxed: true };
}

function runProcess(command, args, options = {}) {
  return new Promise((resolve) => {
    const timeoutMs = options.timeoutMs ?? 60000;
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env || process.env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      resolve({ stdout: '', stderr: '', code: null, signal: null, timedOut: false, error: err.message });
      return;
    }

    const limit = 50000;
    let stdout = '';
    let stderr = '';
    let total = 0;
    let timedOut = false;
    let settled = false;

    const append = (target, chunk) => {
      const value = chunk.toString();
      total += value.length;
      if (total <= limit) return target + value;
      const room = Math.max(0, limit - (total - value.length));
      return target + value.slice(0, room);
    };

    child.stdout?.on('data', (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = append(stderr, chunk);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
      }
    }, timeoutMs);

    const finish = (code, signal, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, code, signal, timedOut, error });
    };

    child.on('error', (err) => finish(null, null, err.message));
    child.on('close', (code, signal) => finish(code, signal));
  });
}

async function listAgentFiles(root, args) {
  const start = await resolveAgentPath(root, args.path, { allowRoot: true });
  const stat = await fs.stat(start).catch(() => null);
  if (!stat || !stat.isDirectory()) throw new Error('Folder not found.');
  const depth = Math.min(4, Math.max(1, Number(args.depth) || 3));
  const files = await walkAgentFiles(root, start, depth, 260);
  const lines = [];
  for (const file of files) {
    const fileStat = await fs.stat(file).catch(() => null);
    if (!fileStat) continue;
    const rel = path.relative(root, file).split(path.sep).join('/');
    lines.push(`${rel} (${formatAgentBytes(fileStat.size)})`);
  }
  return {
    ok: true,
    output: capAgentOutput(
      [`Project: ${root}`, `Showing ${lines.length} file${lines.length === 1 ? '' : 's'}:`, '', ...lines].join('\n'),
    ),
    meta: { path: root, lines: lines.length },
  };
}

/** When a path is wrong, name what is actually there so the model can correct it. */
async function nearestAgentFiles(file) {
  const dir = path.dirname(file);
  const wanted = path.basename(file).toLowerCase();
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const names = entries
    .filter((entry) => !entry.isSymbolicLink() && !agentSensitiveName(entry.name))
    .map((entry) => entry.name);
  const stem = wanted.split('.')[0].slice(0, 4);
  const close = names.filter((name) => {
    const lower = name.toLowerCase();
    return stem && (lower.includes(stem) || stem.includes(lower.split('.')[0].slice(0, 4)));
  });
  const list = (close.length ? close : names).slice(0, 6);
  return list.map((name) => path.join(dir, name));
}

async function readAgentFile(root, args) {
  const file = await resolveAgentPath(root, args.path);
  let text;
  try {
    text = await readAgentText(file);
  } catch (err) {
    if (!/File not found|not a file/i.test(err.message)) throw err;
    const near = await nearestAgentFiles(file);
    const shown = near.map((item) => path.relative(root, item).split(path.sep).join('/'));
    throw new Error(
      `File not found: ${String(args.path ?? '')}.${
        shown.length ? ` Files that exist near it: ${shown.join(', ')}.` : ' That folder has no files.'
      }`,
    );
  }
  const lines = text.split(/\r?\n/);
  const start = Math.max(1, Math.floor(Number(args.start_line) || 1));
  const requestedEnd = Math.floor(Number(args.end_line) || start + 399);
  const end = Math.min(lines.length, Math.max(start, requestedEnd), start + 399);
  const selected = lines.slice(start - 1, end);
  const rel = path.relative(root, file).split(path.sep).join('/');
  return {
    ok: true,
    output: capAgentOutput(
      `File: ${rel} (${lines.length} lines)\nShowing lines ${start}-${end}\n\n${selected.join('\n')}`,
    ),
    meta: { path: rel, lines: lines.length },
  };
}

async function searchAgentFiles(root, args) {
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!query) throw new Error('A search query is required.');
  if (query.length > 300) throw new Error('Search query is too long.');
  let matcher;
  try {
    matcher = new RegExp(args.regex ? query : escapeRegExp(query), 'i');
  } catch {
    throw new Error('That regular expression is not valid.');
  }
  const start = await resolveAgentPath(root, args.path, { allowRoot: true });
  const files = await walkAgentFiles(root, start, 16, 4000);
  const matches = [];
  for (const file of files) {
    if (matches.length >= 80) break;
    const stat = await fs.stat(file).catch(() => null);
    if (!stat || stat.size > 512 * 1024) continue;
    let text;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }
    if (text.includes('\0')) continue;
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      if (!matcher.test(lines[index])) continue;
      const rel = path.relative(root, file).split(path.sep).join('/');
      matches.push(`${rel}:${index + 1}: ${lines[index].trim().slice(0, 280)}`);
      if (matches.length >= 80) break;
    }
  }
  return {
    ok: true,
    output: capAgentOutput(
      matches.length
        ? `Found ${matches.length}${matches.length >= 80 ? '+' : ''} match${matches.length === 1 ? '' : 'es'}:\n\n${matches.join('\n')}`
        : 'No matches found.',
    ),
    meta: { lines: matches.length },
  };
}

async function writeAgentFile(root, args) {
  const content = typeof args.content === 'string' ? args.content : '';
  if (content.length > 250000) throw new Error('File content is too large (limit 250 KB).');
  const file = await resolveAgentPath(root, args.path);
  const existed = await fs.stat(file).catch(() => null);
  if (existed && !existed.isFile()) throw new Error('That path is not a file.');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await snapshotAgentFile(root, file);
  await fs.writeFile(file, content, 'utf8');
  const rel = path.relative(root, file).split(path.sep).join('/');
  const lines = content ? content.split(/\r?\n/).length : 0;
  return {
    ok: true,
    output: `${existed ? 'Updated' : 'Created'} ${rel} (${lines} line${lines === 1 ? '' : 's'}, ${formatAgentBytes(Buffer.byteLength(content))}).`,
    meta: { path: rel, bytes: Buffer.byteLength(content), lines },
  };
}

/** Replace a block even when indentation or trailing spaces differ from the file. */
function flexibleReplace(text, oldText, newText, replaceAll) {
  const pattern = oldText
    .split(/\r?\n/)
    .map((line) => escapeRegExp(line.trim()).replace(/ /g, '\\s+'))
    .join('\\s*\\r?\\n\\s*');
  if (!pattern) return null;
  let globalMatcher;
  try {
    globalMatcher = new RegExp(pattern, 'g');
  } catch {
    return null;
  }
  const matches = text.match(globalMatcher) || [];
  if (!matches.length) return null;
  const matcher = replaceAll ? globalMatcher : new RegExp(pattern);
  return { text: text.replace(matcher, () => newText), count: replaceAll ? matches.length : 1 };
}

async function replaceAgentFile(root, args) {
  const oldText = typeof args.old_text === 'string' ? args.old_text : '';
  const newText = typeof args.new_text === 'string' ? args.new_text : '';
  if (!oldText) throw new Error('old_text is required.');
  if (oldText === newText) throw new Error('old_text and new_text are identical.');
  const file = await resolveAgentPath(root, args.path);
  const text = await readAgentText(file);
  const replaceAll = Boolean(args.replace_all);
  let occurrences = text.split(oldText).length - 1;
  let next = replaceAll ? text.split(oldText).join(newText) : text.replace(oldText, newText);
  if (!occurrences) {
    // Models often copy code with different indentation. Retry once with whitespace
    // normalised on both sides before failing, and tell the model what went wrong.
    const flexible = flexibleReplace(text, oldText, newText, replaceAll);
    if (!flexible) {
      const firstLine = oldText.split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
      const hint = firstLine
        ? ` No line in the file contains "${firstLine.slice(0, 120)}". Read the file again and copy the current text exactly.`
        : '';
      throw new Error(`That exact text was not found in the file.${hint}`);
    }
    occurrences = flexible.count;
    next = flexible.text;
  }
  await snapshotAgentFile(root, file);
  await fs.writeFile(file, next, 'utf8');
  const rel = path.relative(root, file).split(path.sep).join('/');
  return {
    ok: true,
    output: `Replaced ${replaceAll ? occurrences : 1} of ${occurrences} occurrence${occurrences === 1 ? '' : 's'} in ${rel}.`,
    meta: { path: rel, lines: occurrences },
  };
}

/** Commands that cannot work in a shell with no terminal attached. */
const AGENT_BLOCKED_COMMANDS = [
  {
    test: /(^|[;&|]\s*)(sudo|doas|su)\b/,
    reason:
      'No password prompt can be answered here. Run the same command without sudo. If it needs root, say so in your answer instead.',
  },
  {
    test: /^\s*(vim|vi|nvim|nano|emacs|less|more|man|top|htop|watch|ncdu|tmux|screen|fzf)\b/,
    reason:
      'That program needs a terminal and will hang. Use a non-interactive command instead, for example ps, ss, systemctl status --no-pager, head or tail.',
  },
  {
    test: /\b(tail|journalctl)\b[^\n]*\s-f\b/,
    reason: 'A follow (-f) command never ends. Read the last lines with tail -n 100 instead.',
  },
  {
    test: /^\s*(ssh|telnet|ftp|sftp|passwd|mysql|psql|redis-cli|sqlite3)\b/,
    reason: 'That command opens an interactive session. Use a single non-interactive command, or report what you need.',
  },
];

/** Safe flags that stop a pager or a prompt from blocking the run. */
function nonInteractiveCommand(command) {
  let next = command;
  if (/\bsystemctl\s+(status|list-units|list-timers|list-sockets)\b/.test(next) && !/--no-pager/.test(next)) {
    next = next.replace(/\bsystemctl\s+(status|list-units|list-timers|list-sockets)\b/, (match) => `${match} --no-pager`);
  }
  if (/\bjournalctl\b/.test(next) && !/--no-pager/.test(next)) next = next.replace(/\bjournalctl\b/, 'journalctl --no-pager');
  if (/\b(apt-get|apt)\s+install\b/.test(next) && !/\s-y(\s|$)/.test(next)) {
    next = next.replace(/\b(apt-get|apt)\s+install\b/, (match) => `${match} -y`);
  }
  if (/\b(dnf|yum)\s+install\b/.test(next) && !/\s-y(\s|$)/.test(next)) {
    next = next.replace(/\b(dnf|yum)\s+install\b/, (match) => `${match} -y`);
  }
  return next;
}

async function commandAgentProject(root, args) {
  let command = typeof args.command === 'string' ? args.command.trim() : '';
  if (!command) throw new Error('A command is required. Send one shell command in the command field.');
  if (command.length > 4000) throw new Error('Command is too long.');
  for (const rule of AGENT_BLOCKED_COMMANDS) {
    if (rule.test.test(command)) throw new Error(`The harness did not run this command. ${rule.reason}`);
  }
  command = nonInteractiveCommand(command);
  const cwd = await resolveAgentPath(root, args.cwd || '.', { allowRoot: true });
  const cwdStat = await fs.stat(cwd).catch(() => null);
  if (!cwdStat || !cwdStat.isDirectory()) throw new Error('Command working directory not found.');
  const timeoutSeconds = Math.min(600, Math.max(1, Number(args.timeout_seconds) || 180));
  const invocation = commandInvocation(root, cwd, command);
  const result = await runProcess(invocation.command, invocation.args, {
    cwd,
    timeoutMs: timeoutSeconds * 1000,
    env: agentCommandEnv(),
  });

  const parts = [];
  if (result.stdout.trim()) parts.push(result.stdout.trimEnd());
  if (result.stderr.trim()) parts.push(`[stderr]\n${result.stderr.trimEnd()}`);
  if (result.timedOut) parts.push(`[timed out after ${timeoutSeconds}s]`);
  if (result.error) parts.push(`[error] ${result.error}`);
  if (result.code !== null && result.code !== 0) parts.push(`[exit code ${result.code}]`);
  const output = parts.join('\n\n') || '(no output)';
  const failed = Boolean(result.error) || result.timedOut || result.code !== 0;
  return {
    ok: !failed,
    output: capAgentOutput(output),
    error: result.error
      || (result.timedOut
        ? `Command timed out after ${timeoutSeconds}s.`
        : result.code !== null && result.code !== 0
          ? `Command exited with code ${result.code}.`
          : undefined),
    meta: { exitCode: result.code, timedOut: result.timedOut, sandboxed: invocation.sandboxed },
  };
}

async function gitAgentDiff(root, args) {
  const rel = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : null;
  if (rel) await resolveAgentPath(root, rel, { allowRoot: true });
  const statusArgs = ['status', '--short'];
  const diffArgs = ['diff', '--no-color'];
  if (rel) {
    statusArgs.push('--', rel);
    diffArgs.push('--', rel);
  }
  const [status, diff] = await Promise.all([
    runProcess('git', statusArgs, { cwd: root, timeoutMs: 15000 }),
    runProcess('git', diffArgs, { cwd: root, timeoutMs: 15000 }),
  ]);
  if (status.code !== 0 && diff.code !== 0) {
    return { ok: false, error: 'This folder is not a git repository, or git is unavailable.' };
  }
  const output = [
    status.stdout.trim() ? `Status:\n${status.stdout.trim()}` : 'Status: clean',
    diff.stdout.trim() ? `Diff:\n${diff.stdout.trim()}` : 'Diff: no uncommitted changes',
  ].join('\n\n');
  return { ok: true, output: capAgentOutput(output), meta: {} };
}

async function runAgentTool(payload) {
  const root = await resolveAgentRoot(payload?.projectPath);
  const name = typeof payload?.name === 'string' ? payload.name : '';
  if (!AGENT_TOOL_NAMES.has(name)) throw new Error(`Unknown tool: ${name || '(missing)'}`);
  const rawArgs = payload?.args && typeof payload.args === 'object' && !Array.isArray(payload.args) ? payload.args : {};
  const args = normalizeAgentArgs(name, rawArgs);
  switch (name) {
    case 'ask_user':
      throw new Error('Questions are handled by the coding workspace.');
    case 'update_plan':
      return { ok: true, output: 'Plan saved by the coding workspace.', meta: {} };
    case 'list_files':
      return listAgentFiles(root, args);
    case 'read_file':
      return readAgentFile(root, args);
    case 'search_files':
      return searchAgentFiles(root, args);
    case 'write_file':
      return writeAgentFile(root, args);
    case 'replace_in_file':
      return replaceAgentFile(root, args);
    case 'run_command':
      return commandAgentProject(root, args);
    case 'git_diff':
      return gitAgentDiff(root, args);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function normalizeAgentToolCalls(value) {
  if (!Array.isArray(value)) return [];
  const calls = [];
  for (const item of value.slice(0, 8)) {
    const fn = item && typeof item === 'object' ? item.function || item : null;
    if (!fn || typeof fn.name !== 'string') continue;
    let args = fn.arguments;
    if (args === undefined && fn.parameters !== undefined) args = fn.parameters;
    if (args === undefined && fn.args !== undefined) args = fn.args;
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args);
      } catch {
        args = {};
      }
    }
    const name = canonicalAgentToolName(fn.name);
    calls.push({
      name,
      arguments: normalizeAgentArgs(
        name,
        args && typeof args === 'object' && !Array.isArray(args) ? args : {},
      ),
    });
  }
  return calls;
}

function collectAgentTextCall(value, output) {
  if (Array.isArray(value)) {
    for (const item of value) collectAgentTextCall(item, output);
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value.tool_calls)) {
    for (const item of value.tool_calls) collectAgentTextCall(item, output);
  }
  const fn = value.function && typeof value.function === 'object' ? value.function : null;
  const name = fn && typeof fn.name === 'string' ? fn.name : typeof value.name === 'string' ? value.name : null;
  const toolName = canonicalAgentToolName(!name && typeof value.tool === 'string' ? value.tool : name);
  if (toolName && AGENT_TOOL_NAMES.has(toolName)) {
    output.push({
      function: {
        name: toolName,
        arguments: (fn && (fn.arguments ?? fn.parameters ?? fn.args)) ?? value.arguments ?? value.parameters ?? value.args ?? {},
      },
    });
  }
  if (Array.isArray(value.content)) {
    for (const item of value.content) collectAgentTextCall(item, output);
  }
}

function jsonSpans(text) {
  const spans = [];
  for (let start = 0; start < text.length; start += 1) {
    const opening = text[start];
    if (opening !== '{' && opening !== '[') continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') {
        inString = true;
      } else if (char === '{' || char === '[') {
        depth += 1;
      } else if (char === '}' || char === ']') {
        depth -= 1;
        if (depth === 0) {
          spans.push({ start, end: index + 1, raw: text.slice(start, index + 1) });
          start = index;
          break;
        }
      }
    }
  }
  return spans;
}

/**
 * Some tool-capable coding models emit calls as JSON text rather than filling
 * Ollama's `tool_calls` field. Recover those calls without mistaking unrelated
 * JSON in a final answer for a tool request.
 */
function parseAgentTextToolCalls(content) {
  const text = String(content ?? '');
  if (!text.includes('{') && !text.includes('[')) return { calls: [], content: text };
  const recognized = [];
  const rawCalls = [];
  for (const span of jsonSpans(text)) {
    let value;
    try {
      value = JSON.parse(span.raw);
    } catch {
      continue;
    }
    const before = rawCalls.length;
    collectAgentTextCall(value, rawCalls);
    if (rawCalls.length > before) recognized.push(span);
  }
  const calls = normalizeAgentToolCalls(rawCalls).filter((call) => AGENT_TOOL_NAMES.has(call.name)).slice(0, 8);
  if (calls.length === 0) return { calls: [], content: text };

  let cleaned = text;
  for (const span of recognized.slice().sort((a, b) => b.start - a.start)) {
    cleaned = `${cleaned.slice(0, span.start)}${cleaned.slice(span.end)}`;
  }
  cleaned = cleaned
    .replace(/```(?:json)?/gi, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { calls, content: cleaned };
}

/** Delays between turns when Ollama drops the connection, e.g. after an OOM restart. */
const AGENT_RETRY_DELAYS = [1000, 2000, 4000, 8000, 8000];

/** A 500 from a crashed runner looks different from a bad prompt or template. */
function looksLikeRunnerCrash(text) {
  return /runner|terminated|killed|out of memory|signal|unexpected EOF|loading model/i.test(String(text || ''));
}

async function postAgentChat(url, body, controller) {
  for (let attempt = 0; ; attempt += 1) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) throw err;
      if (!isTransientNetworkError(err) || attempt >= AGENT_RETRY_DELAYS.length) throw err;
      await pause(AGENT_RETRY_DELAYS[attempt], controller.signal);
      continue;
    }
    const raw = await res.text().catch(() => '');
    const retryStatus = [500, 502, 503, 504].includes(res.status)
      && looksLikeRunnerCrash(raw)
      && attempt < AGENT_RETRY_DELAYS.length;
    if (!retryStatus || controller.signal.aborted) {
      return { ok: res.ok, status: res.status, raw };
    }
    await pause(AGENT_RETRY_DELAYS[attempt], controller.signal);
  }
}

async function requestAgentChat(payload) {
  if (!payload || typeof payload !== 'object') return { ok: false, error: 'Invalid agent request.' };
  const requestId = typeof payload.requestId === 'string' ? payload.requestId : '';
  if (!requestId) return { ok: false, error: 'Missing request id.' };
  if (typeof payload.model !== 'string' || !payload.model.trim()) {
    return { ok: false, error: 'Link a tool-capable model before running the agent.' };
  }
  if (!Array.isArray(payload.messages) || payload.messages.length === 0) {
    return { ok: false, error: 'The agent has no messages to send.' };
  }
  if (agentInflight.has(requestId)) return { ok: false, error: 'That agent request is already running.' };

  const controller = new AbortController();
  agentInflight.set(requestId, controller);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 10 * 60 * 1000);

  const body = {
    model: payload.model,
    messages: payload.messages.slice(-100),
    stream: false,
    tools: Array.isArray(payload.tools) ? payload.tools.slice(0, 24) : undefined,
    options: cleanOptions(payload.options),
    think: false,
  };
  if (payload.keepAlive) body.keep_alive = payload.keepAlive;

  try {
    const response = await postAgentChat(
      `${normalizeBase(payload.baseUrl)}/api/chat`,
      JSON.stringify(body),
      controller,
    );
    const raw = response.raw;
    let data = null;
    try {
      data = JSON.parse(raw);
    } catch {
      data = null;
    }
    if (!response.ok) {
      const detail = data && data.error ? String(data.error) : raw.slice(0, 600);
      return { ok: false, error: `Ollama returned ${response.status}${detail ? ` — ${detail}` : ''}` };
    }
    if (!data || data.error) {
      return { ok: false, error: data && data.error ? String(data.error) : 'Ollama returned an empty response.' };
    }
    const message = data.message && typeof data.message === 'object' ? data.message : {};
    let content = typeof message.content === 'string' ? message.content : '';
    let toolCalls = normalizeAgentToolCalls(message.tool_calls);
    if (toolCalls.length === 0) {
      const fallback = parseAgentTextToolCalls(content);
      if (fallback.calls.length) {
        content = fallback.content;
        toolCalls = fallback.calls;
      }
    }
    return {
      ok: true,
      message: {
        content,
        tool_calls: toolCalls,
      },
    };
  } catch (err) {
    if (controller.signal.aborted) {
      return {
        ok: false,
        aborted: !timedOut,
        error: timedOut ? 'The model did not respond within 10 minutes.' : 'Stopped.',
      };
    }
    return { ok: false, error: describeNetworkError(err, normalizeBase(payload.baseUrl)) };
  } finally {
    clearTimeout(timer);
    agentInflight.delete(requestId);
  }
}

/* ------------------------------------------------------------------ */
/* window                                                             */
/* ------------------------------------------------------------------ */

function createWindow() {
  const iconPath = path.join(__dirname, '..', 'build', 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1060,
    minHeight: 680,
    show: false,
    backgroundColor: '#0b0810',
    title: 'BTR Ollama',
    autoHideMenuBar: true,
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    const devUrl = process.env.BTR_DEV_URL;
    if (devUrl && url.startsWith(devUrl)) return;
    if (url.startsWith('file://')) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  });

  const devUrl = process.env.BTR_DEV_URL;
  if (devUrl) {
    mainWindow.loadURL(devUrl);
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
    for (const controller of inflight.values()) controller.abort();
    inflight.clear();
    for (const controller of agentInflight.values()) controller.abort();
    agentInflight.clear();
  });
}

/* ------------------------------------------------------------------ */
/* ipc                                                               */
/* ------------------------------------------------------------------ */

ipcMain.handle('store:load', async () => {
  if (!store) store = defaultStore();
  return store;
});

ipcMain.handle('store:save', async (_event, payload) => {
  if (!payload || typeof payload !== 'object') return { ok: false };
  if (payload.settings) {
    store.settings = {
      ...DEFAULT_SETTINGS,
      ...payload.settings,
      params: { ...DEFAULT_PARAMS, ...(payload.settings.params || {}) },
    };
  }
  if (Array.isArray(payload.conversations)) store.conversations = payload.conversations;
  if (Array.isArray(payload.agentSessions)) store.agentSessions = payload.agentSessions;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    persistStore().catch((err) => console.error('[BTR] save failed', err));
  }, 250);
  return { ok: true };
});

ipcMain.handle('ollama:models', async (_event, payload) => {
  const baseUrl = typeof payload === 'string' ? payload : payload && payload.baseUrl;
  const numCtx = payload && typeof payload === 'object' ? payload.numCtx : undefined;
  const keepAlive = payload && typeof payload === 'object' ? payload.keepAlive : undefined;
  try {
    return { ok: true, ...(await listModelsWithContext(baseUrl, numCtx, keepAlive)) };
  } catch (err) {
    return { ok: false, error: describeNetworkError(err, normalizeBase(baseUrl)) };
  }
});

ipcMain.handle('ollama:version', async (_event, baseUrl) => {
  try {
    const data = await ollamaJson(baseUrl, '/api/version');
    return { ok: true, version: data.version || '' };
  } catch (err) {
    return { ok: false, error: describeNetworkError(err, normalizeBase(baseUrl)) };
  }
});

ipcMain.handle('ollama:show', async (_event, { baseUrl, model }) => {
  try {
    const data = await ollamaJson(baseUrl, '/api/show', {
      method: 'POST',
      body: JSON.stringify({ model }),
    });
    return { ok: true, info: data };
  } catch (err) {
    return { ok: false, error: describeNetworkError(err, normalizeBase(baseUrl)) };
  }
});

ipcMain.handle('hub:search', async (_event, { provider, query }) => {
  try {
    return { ok: true, results: await searchHubModels(provider, query) };
  } catch (err) {
    const host = provider === 'huggingface' ? 'huggingface.co' : 'ollama.com';
    const message = err && (err.name === 'TimeoutError' || err.name === 'AbortError')
      ? `${host} did not respond in time. Check your internet connection and try again.`
      : /fetch failed|ENOTFOUND|EAI_AGAIN|ECONN|network/i.test(String(err && err.message))
        ? `Could not reach ${host}. Check your internet connection and try again.`
        : err && err.message
          ? err.message
          : `Could not search ${host}.`;
    return { ok: false, error: message };
  }
});

ipcMain.handle('models:pull', async (event, payload) => {
  if (!payload || !payload.pullId || !payload.model) {
    return { ok: false, error: 'A model name is required.' };
  }
  if (pullInflight.has(payload.pullId)) {
    return { ok: false, error: 'That install is already running.' };
  }
  const win = BrowserWindow.fromWebContents(event.sender);
  pullModel(win, payload).catch((err) => console.error('[BTR] pull error', err));
  return { ok: true };
});

ipcMain.handle('models:pull-abort', async (_event, pullId) => {
  const controller = pullInflight.get(pullId);
  if (controller) controller.abort();
  return { ok: true };
});

ipcMain.handle('chat:start', async (event, payload) => {
  if (!payload || !payload.requestId || !payload.model) {
    return { ok: false, error: 'A model must be selected before sending.' };
  }
  if (inflight.has(payload.requestId)) {
    return { ok: false, error: 'That request is already running.' };
  }
  const win = BrowserWindow.fromWebContents(event.sender);
  streamChat(win, payload).catch((err) => console.error('[BTR] stream error', err));
  return { ok: true };
});

ipcMain.handle('chat:abort', async (_event, requestId) => {
  const controller = inflight.get(requestId);
  if (controller) controller.abort();
  return { ok: true };
});

ipcMain.handle('agent:pick-project', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win, {
    title: 'Choose a project folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true };
  try {
    const root = await resolveAgentRoot(result.filePaths[0]);
    return { ok: true, path: root, name: path.basename(root) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('agent:chat', async (_event, payload) => requestAgentChat(payload));

ipcMain.handle('agent:abort', async (_event, requestId) => {
  const controller = agentInflight.get(requestId);
  if (controller) controller.abort();
  return { ok: true };
});

ipcMain.handle('agent:undo', async (_event, projectPath) => undoAgentChange(projectPath));

ipcMain.handle('agent:tool', async (_event, payload) => {
  try {
    return await runAgentTool(payload);
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
});

ipcMain.handle('dialog:export', async (event, { name, content }) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showSaveDialog(win, {
    title: 'Export conversation',
    defaultPath: name || 'btr-ollama-chat.md',
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  });
  if (result.canceled || !result.filePath) return { ok: false, canceled: true };
  try {
    await fs.writeFile(result.filePath, content, 'utf8');
    return { ok: true, path: result.filePath };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('shell:open', async (_event, url) => {
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) await shell.openExternal(url);
  return { ok: true };
});

ipcMain.handle('window:zoom', async (event, direction) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return { ok: false, level: 0, percent: 100 };
  const contents = win.webContents;
  const current = contents.getZoomLevel();
  const delta = direction === 'out' ? -0.5 : direction === 'in' ? 0.5 : -current;
  const level = Math.min(4, Math.max(-3, Math.round((current + delta) * 2) / 2));
  contents.setZoomLevel(level);
  return { ok: true, level, percent: Math.round(Math.pow(1.2, level) * 100) };
});

/* ------------------------------------------------------------------ */
/* lifecycle                                                          */
/* ------------------------------------------------------------------ */

app.setName('BTR-Ollama');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    await loadStore();
    if (!isMac) Menu.setApplicationMenu(null);
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (!isMac) app.quit();
  });

  app.on('before-quit', () => {
    clearTimeout(idleTimer);
    // Flush synchronously so the newest edits survive an immediate quit.
    try {
      if (storeFile) fsSync.writeFileSync(storeFile, JSON.stringify(store), 'utf8');
    } catch (err) {
      console.error('[BTR] final save failed', err);
    }
  });
}

/* Test hook: lets scripts/agent-checks.mjs load the real tool layer in Node. */
if (process.env.BTR_EXPORT_TOOLS) {
  module.exports = {
    runAgentTool,
    undoAgentChange,
    canonicalAgentToolName,
    normalizeAgentArgs,
    requestAgentChat,
    describeNetworkError,
    isTransientNetworkError,
    listModelsWithContext,
    alignLoadedWindows,
  };
}
