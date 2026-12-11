import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentApprovalRequest,
  AgentMessage,
  AgentQuestionRequest,
  AgentSession,
  ChatEvent,
  ConnectionState,
  Conversation,
  ImageAttachment,
  Message,
  MessageStats,
  OllamaModel,
  OllamaShowInfo,
  Params,
  Settings,
} from './types';
import { bridge } from './lib/bridge';
import {
  DEFAULT_PARAMS,
  DEFAULT_SETTINGS,
  createConversation,
  conversationTotals,
  normalizeStore,
  titleFromText,
  uid,
} from './lib/defaults';
import { clamp, cn, estimatePromptTokens, estimateTokens } from './lib/format';
import { conversationToMarkdown, slugify } from './lib/export';
import { readImageAttachments } from './lib/attachments';
import { runAgentSession } from './lib/agentRun';
import { applySkillPrompt, findSkill, type Skill } from './lib/skills';
import { commandItem, findCommand, parseSlash, type SlashItem } from './lib/slash';
import { Sidebar } from './components/Sidebar';
import { ChatHeader } from './components/ChatHeader';
import { MessageList } from './components/MessageList';
import { Composer } from './components/Composer';
import { Inspector } from './components/Inspector';
import { SettingsModal } from './components/SettingsModal';
import { ConfirmDialog } from './components/ConfirmDialog';
import { Toasts, type ToastItem, type ToastTone } from './components/Toasts';
import { Intro } from './components/Intro';
import { CodeWorkspace } from './components/CodeWorkspace';
import { CommandsDialog } from './components/CommandsDialog';
import { Logo } from './components/icons';
import { applyTheme, resolveTheme } from './lib/theme';

interface ActiveStream {
  requestId: string;
  conversationId: string;
  messageId: string;
  startedAt: number;
  firstTokenAt: number | null;
  content: string;
  thinking: string;
  frame: number | null;
}

interface ConfirmRequest {
  title: string;
  body?: string;
  confirmLabel: string;
  danger?: boolean;
  action: () => void;
}

export default function App() {
  const [hydrated, setHydrated] = useState(false);
  const [introOpen, setIntroOpen] = useState(false);
  const [resolvedTheme, setResolvedTheme] = useState<'light' | 'dark'>(() =>
    resolveTheme(DEFAULT_SETTINGS.theme),
  );
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [models, setModels] = useState<OllamaModel[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [connection, setConnection] = useState<ConnectionState>({ state: 'connecting' });
  const [modelInfo, setModelInfo] = useState<OllamaShowInfo | null>(null);
  const [modelInfoLoading, setModelInfoLoading] = useState(false);
  const [modelInfoNonce, setModelInfoNonce] = useState(0);
  const [streamMeta, setStreamMeta] = useState<{ conversationId: string; messageId: string } | null>(null);
  const [draft, setDraft] = useState('');
  const [draftImages, setDraftImages] = useState<ImageAttachment[]>([]);
  const [showInspector, setShowInspector] = useState(true);
  const [showSettings, setShowSettings] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [confirmRequest, setConfirmRequest] = useState<ConfirmRequest | null>(null);
  const [mode, setMode] = useState<'chat' | 'code'>('chat');
  const [agentSessions, setAgentSessions] = useState<AgentSession[]>([]);
  const [activeAgentId, setActiveAgentId] = useState<string | null>(null);
  const [agentDraft, setAgentDraft] = useState('');
  const [agentRun, setAgentRun] = useState<{ sessionId: string; requestId: string } | null>(null);
  const [approval, setApproval] = useState<AgentApprovalRequest | null>(null);
  const [agentQuestion, setAgentQuestion] = useState<AgentQuestionRequest | null>(null);
  const [showCommands, setShowCommands] = useState(false);

  const activeConversation = conversations.find((conversation) => conversation.id === activeId) ?? conversations[0] ?? null;
  const activeRef = useRef<Conversation | null>(null);
  activeRef.current = activeConversation;
  const activeAgent = agentSessions.find((session) => session.id === activeAgentId) ?? agentSessions[0] ?? null;
  const activeAgentRef = useRef<AgentSession | null>(null);
  activeAgentRef.current = activeAgent;
  const agentSessionsRef = useRef<AgentSession[]>([]);
  agentSessionsRef.current = agentSessions;
  const streamRef = useRef<ActiveStream | null>(null);
  const creatingChat = useRef(false);
  const agentBusyRef = useRef(false);
  const agentRequestRef = useRef<string | null>(null);
  const agentStopRef = useRef(false);
  const slashHandlerRef = useRef<(text: string) => boolean>(() => false);
  const approvalResolver = useRef<((approved: boolean) => void) | null>(null);
  const questionResolver = useRef<((answer: string | null) => void) | null>(null);
  const autoAcceptSessionsRef = useRef<Record<string, boolean>>({});
  const agentModels = useMemo(
    () => models.filter((model) => model.capabilities?.includes('tools')),
    [models],
  );
  const selectedModel = useMemo(
    () => models.find((model) => model.name === activeConversation?.model),
    [models, activeConversation?.model],
  );
  const modelCapabilities = selectedModel?.capabilities ?? modelInfo?.capabilities ?? [];
  const visionSupported = modelCapabilities.includes('vision');

  useEffect(() => {
    setDraftImages([]);
  }, [activeConversation?.id]);

  const toast = useCallback((message: string, tone: ToastTone = 'info') => {
    const id = uid();
    setToasts((prev) => [...prev.slice(-2), { id, message, tone }]);
    window.setTimeout(() => setToasts((prev) => prev.filter((item) => item.id !== id)), 3600);
  }, []);

  /* ---------------------------------------------------------------- */
  /* connection                                                        */
  /* ---------------------------------------------------------------- */

  const connect = useCallback(async (baseUrl: string, numCtx?: number, keepAlive?: string) => {
    setConnection((prev) => ({ ...prev, state: 'connecting', error: undefined }));
    setModelsLoading(true);
    const [list, version] = await Promise.all([
      bridge.listModels(baseUrl, numCtx, keepAlive),
      bridge.getVersion(baseUrl),
    ]);
    setModelsLoading(false);
    if (list.ok) {
      setModels(list.models ?? []);
      setConnection({ state: 'online', version: version.ok ? version.version : undefined });
      if (list.reloaded && list.reloaded.length > 0) {
        toast(
          `Reloaded the loaded model at ${list.contextWindow?.toLocaleString() ?? numCtx} tokens from Settings.`,
          'info',
        );
      }
    } else {
      setModels([]);
      setConnection({ state: 'offline', error: list.error });
    }
  }, [toast]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const stored = await bridge.loadStore().catch(() => null);
      if (cancelled) return;

      const data = normalizeStore(stored);

      setSettings(data.settings);
      setConversations(data.conversations);
      setAgentSessions(data.agentSessions);
      const mostRecent = [...data.conversations].sort((a, b) => b.updatedAt - a.updatedAt)[0];
      setActiveId(mostRecent?.id ?? null);
      const mostRecentAgent = [...data.agentSessions].sort((a, b) => b.updatedAt - a.updatedAt)[0];
      setActiveAgentId(mostRecentAgent?.id ?? null);
      setHydrated(true);
      setIntroOpen(!data.settings.introSeen);
      await connect(data.settings.baseUrl, data.settings.params.num_ctx, data.settings.keepAlive);
    })();
    return () => {
      cancelled = true;
    };
  }, [connect]);

  useEffect(() => {
    if (!hydrated) return;
    if (conversations.length > 0) {
      creatingChat.current = false;
      return;
    }
    if (creatingChat.current) return;
    creatingChat.current = true;
    const model = settings.defaultModel ?? models[0]?.name ?? '';
    const conversation = createConversation(model, settings);
    setConversations([conversation]);
    setActiveId(conversation.id);
  }, [hydrated, conversations.length, models, settings]);

  useEffect(() => {
    if (!hydrated || !activeId) return;
    if (!conversations.some((conversation) => conversation.id === activeId)) {
      setActiveId(conversations[0]?.id ?? null);
    }
  }, [hydrated, activeId, conversations]);

  useEffect(() => {
    if (!models.length) return;
    setConversations((prev) => {
      let changed = false;
      const next = prev.map((conversation) => {
        if (conversation.model && models.some((model) => model.name === conversation.model)) return conversation;
        if (conversation.messages.length > 0) return conversation;
        const preferred =
          settings.defaultModel && models.some((model) => model.name === settings.defaultModel)
            ? settings.defaultModel
            : models[0].name;
        if (conversation.model === preferred) return conversation;
        changed = true;
        return { ...conversation, model: preferred };
      });
      return changed ? next : prev;
    });
  }, [models, settings.defaultModel]);

  useEffect(() => {
    if (!hydrated || agentModels.length === 0) return;
    setAgentSessions((prev) => {
      let changed = false;
      const next = prev.map((session) => {
        if (session.model && agentModels.some((model) => model.name === session.model)) return session;
        if (session.messages.length > 0) return session;
        const preferred =
          settings.agentModel && agentModels.some((model) => model.name === settings.agentModel)
            ? settings.agentModel
            : agentModels[0].name;
        if (session.model === preferred) return session;
        changed = true;
        return { ...session, model: preferred };
      });
      return changed ? next : prev;
    });
  }, [hydrated, agentModels, settings.agentModel]);

  useEffect(() => {
    const model = activeConversation?.model;
    if (!model) {
      setModelInfo(null);
      return;
    }
    let cancelled = false;
    setModelInfoLoading(true);
    bridge
      .showModel(settings.baseUrl, model)
      .then((result) => {
        if (cancelled) return;
        setModelInfo(result.ok ? result.info ?? null : null);
        setModelInfoLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setModelInfo(null);
        setModelInfoLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeConversation?.model, settings.baseUrl, modelInfoNonce]);

  /* ---------------------------------------------------------------- */
  /* persistence                                                       */
  /* ---------------------------------------------------------------- */

  const saveTimer = useRef<number | null>(null);
  useEffect(() => {
    if (!hydrated) return;
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      bridge.saveStore({ settings, conversations, agentSessions }).catch(() => {});
    }, 320);
    return () => {
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
    };
  }, [hydrated, settings, conversations, agentSessions]);

  /* ---------------------------------------------------------------- */
  /* appearance                                                        */
  /* ---------------------------------------------------------------- */

  useEffect(() => {
    setResolvedTheme(applyTheme(settings.theme));
    if (settings.theme !== 'system') return;
    const media = window.matchMedia('(prefers-color-scheme: light)');
    const onChange = () => setResolvedTheme(applyTheme('system'));
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, [settings.theme]);

  /* ---------------------------------------------------------------- */
  /* streaming                                                         */
  /* ---------------------------------------------------------------- */

  const flushStream = useCallback(() => {
    const active = streamRef.current;
    if (!active) return;
    active.frame = null;
    const { content, thinking, conversationId, messageId } = active;
    setConversations((prev) =>
      prev.map((conversation) =>
        conversation.id === conversationId
          ? {
              ...conversation,
              messages: conversation.messages.map((message) =>
                message.id === messageId ? { ...message, content, thinking: thinking || undefined } : message,
              ),
            }
          : conversation,
      ),
    );
  }, []);

  const scheduleFlush = useCallback(() => {
    const active = streamRef.current;
    if (!active || active.frame !== null) return;
    active.frame = requestAnimationFrame(flushStream);
  }, [flushStream]);

  const finishStream = useCallback(
    (event: ChatEvent) => {
      const active = streamRef.current;
      if (!active) return;
      if (active.frame !== null) cancelAnimationFrame(active.frame);

      const done = event.type === 'done' ? event.data : null;
      let stats: MessageStats | undefined;
      if (done) {
        const promptTokens = done.prompt_eval_count ?? 0;
        const completionTokens = done.eval_count ?? 0;
        const evalMs = (done.eval_duration ?? 0) / 1e6;
        const totalMs = (done.total_duration ?? 0) / 1e6 || performance.now() - active.startedAt;
        const decodeWindow = active.firstTokenAt ? performance.now() - active.firstTokenAt : totalMs;
        stats = {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
          tokensPerSecond:
            evalMs > 0
              ? completionTokens / (evalMs / 1000)
              : decodeWindow > 0
                ? completionTokens / (decodeWindow / 1000)
                : 0,
          ttftMs: active.firstTokenAt ? Math.round(active.firstTokenAt - active.startedAt) : null,
          totalDurationMs: totalMs,
          loadDurationMs: (done.load_duration ?? 0) / 1e6,
          promptDurationMs: (done.prompt_eval_duration ?? 0) / 1e6,
          evalDurationMs: evalMs,
        };
      }

      const error = event.type === 'error' ? event.error : undefined;
      const stopped = event.type === 'aborted';
      const empty = !active.content.trim() && !active.thinking.trim();
      const emptyError =
        event.type === 'done' && empty
          ? 'The model returned an empty response. Try a different model or raise num_predict.'
          : undefined;

      const patch = {
        content: active.content,
        thinking: active.thinking || undefined,
        stats,
        error: error ?? emptyError,
        stopped,
      };

      setConversations((prev) =>
        prev.map((conversation) => {
          if (conversation.id !== active.conversationId) return conversation;
          const exists = conversation.messages.some((message) => message.id === active.messageId);
          return {
            ...conversation,
            updatedAt: Date.now(),
            messages: exists
              ? conversation.messages.map((message) =>
                  message.id === active.messageId ? { ...message, ...patch } : message,
                )
              : [
                  ...conversation.messages,
                  {
                    id: active.messageId,
                    role: 'assistant' as const,
                    model: conversation.model,
                    createdAt: Date.now(),
                    ...patch,
                  },
                ],
          };
        }),
      );

      streamRef.current = null;
      setStreamMeta(null);

      if (error) toast(error, 'error');
      else if (done?.done_reason === 'length') toast('Output stopped at the num_predict limit.', 'info');
      else if (stopped) toast('Generation stopped.', 'info');
    },
    [toast],
  );

  const handlerRef = useRef<(event: ChatEvent) => void>(() => {});
  handlerRef.current = (event: ChatEvent) => {
    const active = streamRef.current;
    if (!active || event.requestId !== active.requestId) return;
    if (event.type === 'chunk') {
      const message = event.data.message;
      if (message?.content) {
        if (active.firstTokenAt === null) active.firstTokenAt = performance.now();
        active.content += message.content;
      }
      if (message?.thinking) {
        if (active.firstTokenAt === null) active.firstTokenAt = performance.now();
        active.thinking += message.thinking;
      }
      scheduleFlush();
      return;
    }
    finishStream(event);
  };

  useEffect(() => bridge.onChatEvent((event) => handlerRef.current(event)), []);

  const startCompletion = useCallback(
    async (conversation: Conversation, history: Message[]) => {
      const requestId = uid();
      const messageId = uid();
      const placeholder: Message = {
        id: messageId,
        role: 'assistant',
        content: '',
        model: conversation.model,
        createdAt: Date.now(),
      };

      streamRef.current = {
        requestId,
        conversationId: conversation.id,
        messageId,
        startedAt: performance.now(),
        firstTokenAt: null,
        content: '',
        thinking: '',
        frame: null,
      };
      setStreamMeta({ conversationId: conversation.id, messageId });
      setConversations((prev) =>
        prev.map((item) =>
          item.id === conversation.id ? { ...item, messages: [...item.messages, placeholder] } : item,
        ),
      );

      const apiMessages = [
        ...(conversation.systemPrompt.trim()
          ? [{ role: 'system', content: conversation.systemPrompt.trim() }]
          : []),
        ...history
          .filter((message) => message.content.trim() || message.images?.length)
          .map((message) => ({
            role: message.role,
            content: message.content,
            ...(message.images?.length ? { images: message.images.map((image) => image.data) } : {}),
          })),
      ];

      try {
        const result = await bridge.startChat({
          requestId,
          baseUrl: settings.baseUrl,
          model: conversation.model,
          messages: apiMessages,
          options: conversation.params,
          keepAlive: settings.keepAlive,
          think: conversation.think ?? null,
        });
        if (!result.ok) {
          const active = streamRef.current;
          if (active && active.requestId === requestId) {
            finishStream({ requestId, type: 'error', error: result.error || 'Could not start the request.' });
          }
        }
      } catch (error) {
        const active = streamRef.current;
        if (active && active.requestId === requestId) {
          finishStream({
            requestId,
            type: 'error',
            error: error instanceof Error ? error.message : 'Could not reach Ollama.',
          });
        }
      }
    },
    [settings.baseUrl, settings.keepAlive, finishStream],
  );

  const send = useCallback(
    (text?: string) => {
      const content = (text ?? draft).trim();
      const images = draftImages;
      const conversation = activeRef.current;
      if ((!content && images.length === 0) || !conversation) return;
      if (slashHandlerRef.current(content)) return;
      if (streamRef.current) {
        toast('A response is already generating.', 'info');
        return;
      }
      if (!conversation.model) {
        toast('Select a model first.', 'error');
        return;
      }
      if (connection.state === 'offline') {
        toast('Ollama is offline — retry the connection first.', 'error');
        return;
      }
      if (images.length > 0 && !visionSupported) {
        toast('This model does not support image input.', 'error');
        return;
      }
      const userMessage: Message = {
        id: uid(),
        role: 'user',
        content,
        ...(images.length > 0 ? { images } : {}),
        createdAt: Date.now(),
      };
      const history = [...conversation.messages, userMessage];
      const nextConversation: Conversation = {
        ...conversation,
        title:
          conversation.messages.length === 0
            ? titleFromText(content || images[0]?.name || 'Image')
            : conversation.title,
        messages: history,
        updatedAt: Date.now(),
      };
      setConversations((prev) => prev.map((item) => (item.id === nextConversation.id ? nextConversation : item)));
      setDraft('');
      setDraftImages([]);
      void startCompletion(nextConversation, history);
    },
    [draft, draftImages, visionSupported, connection.state, startCompletion, toast],
  );

  const regenerate = useCallback(() => {
    const conversation = activeRef.current;
    if (!conversation || streamRef.current) return;
    const messages = [...conversation.messages];
    while (messages.length > 0 && messages[messages.length - 1].role === 'assistant') messages.pop();
    if (messages.length === 0) return;
    const next = { ...conversation, messages, updatedAt: Date.now() };
    setConversations((prev) => prev.map((item) => (item.id === next.id ? next : item)));
    void startCompletion(next, messages);
  }, [startCompletion]);

  const stop = useCallback(() => {
    const active = streamRef.current;
    if (active) void bridge.abortChat(active.requestId);
  }, []);

  const newChat = useCallback(() => {
    if (streamRef.current) {
      toast('Stop the current response first.', 'info');
      return;
    }
    setMode('chat');
    const model =
      settings.defaultModel && models.some((item) => item.name === settings.defaultModel)
        ? settings.defaultModel
        : activeRef.current?.model || models[0]?.name || '';
    const conversation = createConversation(model, settings);
    setConversations((prev) => [conversation, ...prev]);
    setActiveId(conversation.id);
    setDraft('');
    setDraftImages([]);
  }, [models, settings, toast]);

  const selectConversation = useCallback((id: string) => {
    setMode('chat');
    setActiveId(id);
    setDraft('');
    setDraftImages([]);
  }, []);

  const renameConversation = useCallback((id: string, title: string) => {
    setConversations((prev) => prev.map((item) => (item.id === id ? { ...item, title } : item)));
  }, []);

  const stopIfStreaming = useCallback(
    (conversationId: string) => {
      const active = streamRef.current;
      if (active && active.conversationId === conversationId) {
        void bridge.abortChat(active.requestId);
      }
    },
    [],
  );

  const requestDeleteConversation = useCallback(
    (conversation: Conversation) => {
      setConfirmRequest({
        title: `Delete "${conversation.title}"?`,
        body: 'This removes the conversation from this machine. It cannot be undone.',
        confirmLabel: 'Delete chat',
        danger: true,
        action: () => {
          stopIfStreaming(conversation.id);
          setConversations((prev) => prev.filter((item) => item.id !== conversation.id));
          setConfirmRequest(null);
          toast('Conversation deleted.', 'info');
        },
      });
    },
    [stopIfStreaming, toast],
  );

  const truncateFrom = useCallback(
    (messageId: string) => {
      const conversation = activeRef.current;
      if (!conversation) return;
      if (streamRef.current) {
        toast('Stop generation before editing the transcript.', 'info');
        return;
      }
      setConversations((prev) =>
        prev.map((item) => {
          if (item.id !== conversation.id) return item;
          const index = item.messages.findIndex((message) => message.id === messageId);
          if (index < 0) return item;
          return { ...item, messages: item.messages.slice(0, index), updatedAt: Date.now() };
        }),
      );
    },
    [toast],
  );

  const patchActive = useCallback((updater: (conversation: Conversation) => Conversation) => {
    const id = activeRef.current?.id;
    if (!id) return;
    setConversations((prev) => prev.map((item) => (item.id === id ? updater(item) : item)));
  }, []);

  const updateParams = useCallback(
    (patch: Partial<Params>) => {
      patchActive((conversation) => ({
        ...conversation,
        params: { ...conversation.params, ...patch },
        updatedAt: Date.now(),
      }));
    },
    [patchActive],
  );

  const setSystemPrompt = useCallback(
    (value: string) => {
      patchActive((conversation) => ({ ...conversation, systemPrompt: value, updatedAt: Date.now() }));
    },
    [patchActive],
  );

  const applySkill = useCallback(
    (skill: Skill) => {
      const conversation = activeRef.current;
      if (!conversation) return;
      const nextPrompt = applySkillPrompt(conversation.systemPrompt, skill);
      if (nextPrompt === conversation.systemPrompt) {
        toast(`"${skill.name}" is already in the system prompt.`, 'info');
        return;
      }
      setSystemPrompt(nextPrompt);
      toast(`Skill "${skill.name}" added to the system prompt.`, 'success');
    },
    [setSystemPrompt, toast],
  );

  const setThink = useCallback(
    (value: boolean | null) => {
      patchActive((conversation) => ({ ...conversation, think: value, updatedAt: Date.now() }));
    },
    [patchActive],
  );

  const attachImages = useCallback(
    async (files: FileList) => {
      if (!visionSupported) {
        toast('This model does not support image input.', 'error');
        return;
      }
      const { images, errors } = await readImageAttachments(files, draftImages.length);
      if (images.length > 0) setDraftImages((prev) => [...prev, ...images]);
      errors.forEach((error) => toast(error, 'error'));
    },
    [draftImages.length, visionSupported, toast],
  );

  const removeDraftImage = useCallback((id: string) => {
    setDraftImages((prev) => prev.filter((image) => image.id !== id));
  }, []);

  const changeModel = useCallback(
    (name: string) => {
      const conversation = activeRef.current;
      if (!conversation) return;
      if (draftImages.length > 0) {
        setDraftImages([]);
        toast('Draft images cleared for the new model.', 'info');
      }
      setConversations((prev) =>
        prev.map((item) =>
          item.id === conversation.id ? { ...item, model: name, think: null, updatedAt: Date.now() } : item,
        ),
      );
      setSettings((prev) => ({ ...prev, defaultModel: name }));
    },
    [draftImages.length, toast],
  );

  const requestClearContext = useCallback(() => {
    const conversation = activeRef.current;
    if (!conversation) return;
    setConfirmRequest({
      title: 'Clear this conversation?',
      body: 'Messages are removed. The system prompt and sampling settings are kept.',
      confirmLabel: 'Clear context',
      danger: true,
      action: () => {
        setConversations((prev) =>
          prev.map((item) => (item.id === conversation.id ? { ...item, messages: [], updatedAt: Date.now() } : item)),
        );
        setConfirmRequest(null);
        toast('Context cleared.', 'success');
      },
    });
  }, [toast]);

  const copy = useCallback(
    async (text: string, message = 'Copied to clipboard.') => {
      try {
        await navigator.clipboard.writeText(text);
        toast(message, 'success');
      } catch {
        toast('Clipboard is unavailable.', 'error');
      }
    },
    [toast],
  );

  const exportConversation = useCallback(async () => {
    const conversation = activeRef.current;
    if (!conversation) return;
    const result = await bridge.exportChat(slugify(conversation.title), conversationToMarkdown(conversation));
    if (result.ok) toast('Conversation exported.', 'success');
    else if (result.error) toast(result.error, 'error');
  }, [toast]);

  const saveSettings = useCallback(
    (next: Settings) => {
      setSettings(next);
      setShowSettings(false);
      void connect(next.baseUrl, next.params.num_ctx, next.keepAlive);
      toast('Settings saved.', 'success');
    },
    [connect, toast],
  );

  const retryConnection = useCallback(() => {
    void connect(settings.baseUrl, settings.params.num_ctx, settings.keepAlive);
  }, [connect, settings.baseUrl, settings.params.num_ctx, settings.keepAlive]);

  const toggleTheme = useCallback(() => {
    setSettings((prev) => ({ ...prev, theme: resolvedTheme === 'dark' ? 'light' : 'dark' }));
  }, [resolvedTheme]);

  const runChatSlash = useCallback(
    (item: SlashItem) => {
      setDraft('');
      if (item.kind === 'skill') {
        const skill = findSkill(item.id);
        if (skill) applySkill(skill);
        return;
      }
      switch (item.id) {
        case 'help':
        case 'skills':
          setShowCommands(true);
          return;
        case 'new':
          newChat();
          return;
        case 'clear':
          requestClearContext();
          return;
        case 'system':
          setDraft('/system ');
          return;
        case 'export':
          void exportConversation();
          return;
        case 'agent':
          setMode('code');
          return;
        case 'settings':
          setShowSettings(true);
          return;
        case 'theme':
          toggleTheme();
          return;
        default:
          return;
      }
    },
    [applySkill, exportConversation, newChat, requestClearContext, toggleTheme],
  );

  slashHandlerRef.current = (text: string) => {
    const parsed = parseSlash(text);
    if (!parsed) return false;
    const command = findCommand(parsed.name, 'chat');
    if (!command) return false;
    if (streamRef.current && !['help', 'skills', 'settings', 'theme'].includes(command.id)) {
      toast('Stop the current response first.', 'info');
      return true;
    }
    if (command.id === 'system') {
      if (!parsed.arg) {
        setDraft('/system ');
        toast('Write the system prompt after /system.', 'info');
        return true;
      }
      setSystemPrompt(parsed.arg);
      setDraft('');
      toast('System prompt replaced.', 'success');
      return true;
    }
    if (command.id === 'skill') {
      const skill = findSkill(parsed.arg);
      if (!skill) {
        toast(
          parsed.arg
            ? `Unknown skill "${parsed.arg}". Type /skills to see the list.`
            : 'Write a skill name after /skill.',
          'error',
        );
        return true;
      }
      applySkill(skill);
      setDraft('');
      return true;
    }
    setDraft('');
    runChatSlash(commandItem(command));
    return true;
  };

  const enterWorkspace = useCallback(() => {
    setIntroOpen(false);
    setSettings((prev) => (prev.introSeen ? prev : { ...prev, introSeen: true }));
  }, []);

  /* ---------------------------------------------------------------- */
  /* coding agent                                                      */
  /* ---------------------------------------------------------------- */

  const patchAgentSession = useCallback(
    (sessionId: string, updater: (session: AgentSession) => AgentSession) => {
      setAgentSessions((prev) =>
        prev.map((session) => (session.id === sessionId ? updater(session) : session)),
      );
    },
    [],
  );

  const appendAgentMessage = useCallback(
    (sessionId: string, message: AgentMessage) => {
      patchAgentSession(sessionId, (session) => ({
        ...session,
        messages: [...session.messages, message],
        updatedAt: Date.now(),
      }));
    },
    [patchAgentSession],
  );

  const updateAgentMessage = useCallback(
    (sessionId: string, messageId: string, patch: Partial<AgentMessage>) => {
      patchAgentSession(sessionId, (session) => ({
        ...session,
        messages: session.messages.map((message) =>
          message.id === messageId ? { ...message, ...patch } : message,
        ),
        updatedAt: Date.now(),
      }));
    },
    [patchAgentSession],
  );

  const settleApproval = useCallback((approved: boolean) => {
    const resolve = approvalResolver.current;
    approvalResolver.current = null;
    setApproval(null);
    resolve?.(approved);
  }, []);

  const askApproval = useCallback(
    (request: AgentApprovalRequest) =>
      new Promise<boolean>((resolve) => {
        approvalResolver.current = resolve;
        setMode('code');
        setActiveAgentId(request.sessionId);
        setApproval(request);
      }),
    [],
  );

  const settleQuestion = useCallback((answer: string | null) => {
    const resolve = questionResolver.current;
    questionResolver.current = null;
    setAgentQuestion(null);
    resolve?.(answer);
  }, []);

  const askQuestion = useCallback(
    (request: AgentQuestionRequest) =>
      new Promise<string | null>((resolve) => {
        questionResolver.current = resolve;
        setMode('code');
        setActiveAgentId(request.sessionId);
        setAgentQuestion(request);
      }),
    [],
  );

  const stopAgent = useCallback(() => {
    agentStopRef.current = true;
    if (agentRequestRef.current) void bridge.abortAgent(agentRequestRef.current);
    const resolveApproval = approvalResolver.current;
    approvalResolver.current = null;
    setApproval(null);
    resolveApproval?.(false);
    const resolveQuestion = questionResolver.current;
    questionResolver.current = null;
    setAgentQuestion(null);
    resolveQuestion?.(null);
  }, []);

  const undoAgentChange = useCallback(async () => {
    const session = activeAgent;
    if (!session) return;
    if (agentBusyRef.current) {
      toast('Stop the current coding task first.', 'info');
      return;
    }
    const result = await bridge.undoAgentChange(session.projectPath);
    if (!result.ok) {
      toast(result.error || 'Could not undo the last change.', 'error');
      return;
    }
    appendAgentMessage(session.id, {
      id: uid(),
      role: 'assistant',
      content: `Undid the last file change. ${result.output || ''}`.trim(),
      createdAt: Date.now(),
      model: session.model,
    });
    toast(result.output || 'Last change undone.', 'success');
  }, [activeAgent, appendAgentMessage, toast]);

  const newAgentProject = useCallback(async () => {
    if (agentBusyRef.current) {
      toast('Stop the current coding task first.', 'info');
      return;
    }
    setMode('code');
    try {
      const picked = await bridge.pickProject();
      if (!picked.ok || !picked.path) {
        if (picked.error) toast(picked.error, 'error');
        return;
      }
      const model =
        settings.agentModel && agentModels.some((item) => item.name === settings.agentModel)
          ? settings.agentModel
          : agentModels[0]?.name || '';
      const now = Date.now();
      const session: AgentSession = {
        id: uid(),
        title: 'New coding task',
        projectPath: picked.path,
        model,
        autoAcceptCommands: Boolean(settings.agentAutoAcceptCommands),
        briefed: false,
        messages: [],
        createdAt: now,
        updatedAt: now,
      };
      setAgentSessions((prev) => [session, ...prev]);
      setActiveAgentId(session.id);
      setAgentDraft('');
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not open that project folder.', 'error');
    }
  }, [agentModels, settings.agentModel, toast]);

  const selectAgentSession = useCallback((id: string) => {
    setMode('code');
    setActiveAgentId(id);
    setAgentDraft('');
  }, []);

  const runCodeSlash = useCallback(
    (item: SlashItem) => {
      if (item.kind !== 'command') return;
      setAgentDraft('');
      switch (item.id) {
        case 'help':
          setShowCommands(true);
          return;
        case 'chat':
          setMode('chat');
          return;
        case 'settings':
          setShowSettings(true);
          return;
        case 'theme':
          toggleTheme();
          return;
        default:
          return;
      }
    },
    [toggleTheme],
  );

  const linkAgentModel = useCallback(
    (name: string) => {
      setSettings((prev) => ({ ...prev, agentModel: name }));
      const session = activeAgentRef.current;
      if (session) {
        patchAgentSession(session.id, (item) => ({ ...item, model: name, updatedAt: Date.now() }));
      }
    },
    [patchAgentSession],
  );

  const setAgentAutoAcceptCommands = useCallback(
    (enabled: boolean) => {
      const session = activeAgentRef.current;
      if (!session) {
        setSettings((prev) => ({ ...prev, agentAutoAcceptCommands: enabled }));
        return;
      }
      autoAcceptSessionsRef.current[session.id] = enabled;
      patchAgentSession(session.id, (item) => ({
        ...item,
        autoAcceptCommands: enabled,
        updatedAt: Date.now(),
      }));
      if (enabled && approval?.sessionId === session.id && approval.call.name === 'run_command') {
        settleApproval(true);
      }
    },
    [approval, patchAgentSession, settleApproval],
  );

  const requestDeleteAgentSession = useCallback(
    (session: AgentSession) => {
      setConfirmRequest({
        title: `Delete "${session.title}"?`,
        body: `This removes the coding session from this machine. Files in ${session.projectPath} are not deleted.`,
        confirmLabel: 'Delete session',
        danger: true,
        action: () => {
          if (agentRun?.sessionId === session.id) stopAgent();
          const remaining = agentSessionsRef.current.filter((item) => item.id !== session.id);
          setAgentSessions(remaining);
          setActiveAgentId((current) => (current === session.id ? remaining[0]?.id ?? null : current));
          setConfirmRequest(null);
          toast('Coding session deleted.', 'info');
        },
      });
    },
    [agentRun?.sessionId, stopAgent, toast],
  );

  const sendAgentTask = useCallback(
    async (text?: string) => {
      const content = (text ?? agentDraft).trim();
      const command = parseSlash(content);
      const slashCommand = command ? findCommand(command.name, 'code') : undefined;
      if (slashCommand) {
        if (agentBusyRef.current && !['help', 'settings', 'theme'].includes(slashCommand.id)) {
          toast('Stop the current coding task first.', 'info');
          return;
        }
        runCodeSlash(commandItem(slashCommand));
        return;
      }
      if (!content || !activeAgent || agentBusyRef.current) return;
      const session = activeAgent;
      if (!session.model || !agentModels.some((item) => item.name === session.model)) {
        toast('Link a tool-capable coding model first.', 'error');
        return;
      }
      if (connection.state === 'offline') {
        toast('Ollama is offline \u2014 retry the connection first.', 'error');
        return;
      }

      const userMessage: AgentMessage = {
        id: uid(),
        role: 'user',
        content,
        createdAt: Date.now(),
      };
      const nextSession: AgentSession = {
        ...session,
        title: session.messages.length === 0 ? titleFromText(content) : session.title,
        messages: [...session.messages, userMessage],
        updatedAt: Date.now(),
      };
      setAgentSessions((prev) => prev.map((item) => (item.id === session.id ? nextSession : item)));
      setAgentDraft('');
      setMode('code');
      agentBusyRef.current = true;
      agentStopRef.current = false;
      setAgentRun({ sessionId: session.id, requestId: '' });

      const run = await runAgentSession({
        session,
        userMessage,
        settings,
        bridge,
        ui: {
          appendMessage: appendAgentMessage,
          updateMessage: updateAgentMessage,
          patchSession: patchAgentSession,
          getSession: (id) => agentSessionsRef.current.find((item) => item.id === id),
          autoAcceptCommands: (id) => {
            const current = agentSessionsRef.current.find((item) => item.id === id);
            return Boolean(
              autoAcceptSessionsRef.current[id]
                ?? current?.autoAcceptCommands
                ?? settings.agentAutoAcceptCommands,
            );
          },
          askApproval,
          askQuestion,
          toast,
          shouldStop: () => agentStopRef.current,
          onRequest: (requestId) => setAgentRun({ sessionId: session.id, requestId }),
        },
      });

      agentBusyRef.current = false;
      agentRequestRef.current = null;
      setAgentRun(null);
      if (run.stopped) toast('Agent stopped.', 'info');
    },
    [
      activeAgent,
      agentDraft,
      agentModels,
      appendAgentMessage,
      askApproval,
      askQuestion,
      connection.state,
      patchAgentSession,
      runCodeSlash,
      settings,
      toast,
      updateAgentMessage,
    ],
  );

  const zoomApp = useCallback(
    async (direction: 'in' | 'out' | 'reset') => {
      try {
        const result = await bridge.zoom(direction);
        if (result.ok) toast(`Zoom ${result.percent}%`, 'info');
      } catch {
        /* Zoom is only available in the desktop shell. */
      }
    },
    [toast],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) return;
      if (event.shiftKey && (event.code === 'Equal' || event.code === 'NumpadAdd')) {
        event.preventDefault();
        void zoomApp('in');
        return;
      }
      if (event.shiftKey && (event.code === 'Minus' || event.code === 'NumpadSubtract')) {
        event.preventDefault();
        void zoomApp('out');
        return;
      }
      if (event.shiftKey && (event.code === 'Digit0' || event.code === 'Numpad0')) {
        event.preventDefault();
        void zoomApp('reset');
        return;
      }
      if (event.key.toLowerCase() === 'n') {
        event.preventDefault();
        newChat();
      } else if (event.key === ',') {
        event.preventDefault();
        setShowSettings(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [newChat, zoomApp]);

  /* ---------------------------------------------------------------- */
  /* derived telemetry                                                 */
  /* ---------------------------------------------------------------- */

  const contextMetrics = useMemo(() => {
    const conversation = activeConversation;
    const messages = conversation?.messages ?? [];
    const windowSize = conversation?.params.num_ctx || settings.params.num_ctx || 8192;
    const systemPrompt = conversation?.systemPrompt ?? '';

    let lastMeasuredIndex = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index].stats) {
        lastMeasuredIndex = index;
        break;
      }
    }

    let used = 0;
    let measured = false;
    let start = messages.length;
    if (lastMeasuredIndex >= 0) {
      const stats = messages[lastMeasuredIndex].stats as MessageStats;
      used = stats.promptTokens + stats.completionTokens;
      measured = true;
      start = lastMeasuredIndex + 1;
    } else {
      used = estimatePromptTokens(
        messages.map((message) => ({ role: message.role, content: message.content })),
        systemPrompt,
      );
    }

    let trailing = false;
    for (let index = start; index < messages.length; index += 1) {
      used += estimateTokens(messages[index].content) + 4;
      trailing = true;
    }

    used = Math.max(0, Math.round(used));
    const percent = windowSize > 0 ? clamp((used / windowSize) * 100, 0, 100) : 0;
    return {
      used,
      measured: measured && !trailing,
      systemTokens: estimateTokens(systemPrompt),
      windowSize,
      percent,
      remaining: Math.max(0, windowSize - used),
      streaming: Boolean(streamMeta && conversation && streamMeta.conversationId === conversation.id),
    };
  }, [activeConversation, settings.params.num_ctx, streamMeta]);

  const usage = useMemo(
    () => conversationTotals(activeConversation?.messages ?? []),
    [activeConversation?.messages],
  );

  const streamingMessageId =
    streamMeta && activeConversation && streamMeta.conversationId === activeConversation.id
      ? streamMeta.messageId
      : null;
  const streaming = Boolean(streamingMessageId);

  if (!hydrated || !activeConversation) {
    return (
      <div className="boot">
        <Logo size={48} />
        <div className="boot-text">BTR-Ollama</div>
        <div className="boot-sub">Loading your local workspace…</div>
      </div>
    );
  }

  return (
    <div className={cn('app', mode === 'chat' && showInspector && 'inspector-open')}>
      <Sidebar
        mode={mode}
        conversations={conversations}
        activeId={activeConversation.id}
        streamingId={streamMeta?.conversationId ?? null}
        agentSessions={agentSessions}
        activeAgentId={activeAgent?.id ?? null}
        agentBusyId={agentRun?.sessionId ?? null}
        connection={connection}
        platform={bridge.platform}
        theme={resolvedTheme}
        onToggleTheme={toggleTheme}
        onModeChange={setMode}
        onSelect={selectConversation}
        onNew={newChat}
        onRename={renameConversation}
        onDelete={requestDeleteConversation}
        onNewAgent={newAgentProject}
        onSelectAgent={selectAgentSession}
        onDeleteAgent={requestDeleteAgentSession}
        onOpenSettings={() => setShowSettings(true)}
      />

      {mode === 'code' ? (
        <CodeWorkspace
          session={activeAgent}
          linkedModel={activeAgent?.model || settings.agentModel || ''}
          models={agentModels}
          baseUrl={settings.baseUrl}
          modelsLoading={modelsLoading}
          connection={connection}
          draft={agentDraft}
          busy={Boolean(agentRun && activeAgent && agentRun.sessionId === activeAgent.id)}
          approval={approval}
          question={agentQuestion}
          autoAcceptCommands={
            activeAgent
              ? (activeAgent.autoAcceptCommands ?? settings.agentAutoAcceptCommands)
              : settings.agentAutoAcceptCommands
          }
          onChangeDraft={setAgentDraft}
          onSend={sendAgentTask}
          onStop={stopAgent}
          onCommand={runCodeSlash}
          onUsePrompt={setAgentDraft}
          onModelChange={linkAgentModel}
          onNewProject={newAgentProject}
          onRefreshModels={retryConnection}
          onOpenSettings={() => setShowSettings(true)}
          onResolveApproval={settleApproval}
          onResolveQuestion={settleQuestion}
          onSetAutoAcceptCommands={setAgentAutoAcceptCommands}
          undoAvailable={Boolean(
            activeAgent?.messages.some(
              (message) =>
                message.toolStatus === 'done'
                && (message.toolName === 'write_file' || message.toolName === 'replace_in_file'),
            ),
          )}
          onUndoLastChange={undoAgentChange}
        />
      ) : (
        <>
          <main className="main">
            <ChatHeader
              conversation={activeConversation}
              models={models}
              baseUrl={settings.baseUrl}
              modelsLoading={modelsLoading}
              connection={connection}
              context={contextMetrics}
              inspectorOpen={showInspector}
              onModelChange={changeModel}
              onRefreshModels={retryConnection}
              onToggleInspector={() => setShowInspector((prev) => !prev)}
              onExport={exportConversation}
            />

            <MessageList
              conversation={activeConversation}
              connection={connection}
              streamingMessageId={streamingMessageId}
              showThinking={settings.showThinking}
              autoScroll={settings.autoScroll}
              onCopy={copy}
              onRegenerate={regenerate}
              onTruncate={truncateFrom}
              onUsePrompt={setDraft}
              onOpenSettings={() => setShowSettings(true)}
              onRetry={retryConnection}
            />

            <Composer
              value={draft}
              estimate={draft.trim() ? estimateTokens(draft) : 0}
              modelName={activeConversation.model}
              streaming={streaming}
              busy={Boolean(streamMeta)}
              enterToSend={settings.enterToSend}
              images={draftImages}
              visionSupported={visionSupported}
              onChange={setDraft}
              onAttach={attachImages}
              onRemoveImage={removeDraftImage}
              onCommand={runChatSlash}
              onSend={() => send()}
              onStop={stop}
            />
          </main>

          <div className={cn('inspector-shell', !showInspector && 'is-hidden')}>
            <Inspector
              conversation={activeConversation}
              model={selectedModel}
              modelInfo={modelInfo}
              modelInfoLoading={modelInfoLoading}
              context={contextMetrics}
              usage={usage}
              onParams={updateParams}
              onResetParams={() => updateParams({ ...DEFAULT_PARAMS })}
              onSystemPrompt={setSystemPrompt}
              onThink={setThink}
              onClearContext={requestClearContext}
              onRefreshInfo={() => {
                setModelInfoNonce((value) => value + 1);
                retryConnection();
              }}
              onClose={() => setShowInspector(false)}
            />
          </div>
        </>
      )}

      <SettingsModal
        open={showSettings}
        settings={settings}
        models={models}
        connection={connection}
        onClose={() => setShowSettings(false)}
        onSave={saveSettings}
      />

      <ConfirmDialog
        open={Boolean(confirmRequest)}
        title={confirmRequest?.title ?? ''}
        body={confirmRequest?.body}
        confirmLabel={confirmRequest?.confirmLabel ?? 'Confirm'}
        danger={confirmRequest?.danger}
        onConfirm={() => confirmRequest?.action()}
        onCancel={() => setConfirmRequest(null)}
      />

      <CommandsDialog
        open={showCommands}
        scope={mode === 'code' ? 'code' : 'chat'}
        onClose={() => setShowCommands(false)}
        onPick={(item) => {
          setShowCommands(false);
          if (mode === 'code') runCodeSlash(item);
          else runChatSlash(item);
        }}
      />

      <Toasts toasts={toasts} />

      {introOpen && <Intro onEnter={enterWorkspace} version={connection.version} />}
    </div>
  );
}
