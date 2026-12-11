import type {
  AgentApprovalRequest,
  AgentChatResult,
  AgentMessage,
  AgentQuestionRequest,
  AgentSession,
  AgentToolCall,
  AgentToolResult,
  MessageStats,
  Params,
  Settings,
} from '../types';
import {
  AGENT_BRIEF_INSTRUCTION,
  AGENT_BRIEF_TOOLS,
  AGENT_EDIT_TOOLS,
  AGENT_NO_APPROVAL_TOOLS,
  AGENT_TOOLS,
  buildAgentApiMessages,
  formatPlanResult,
  hasReadFile,
  normalizeAgentPlan,
} from './agent';
import { uid } from './defaults';

export interface AgentRunBridge {
  agentChat: (payload: {
    requestId: string;
    baseUrl: string;
    model: string;
    messages: ReturnType<typeof buildAgentApiMessages>;
    tools: typeof AGENT_TOOLS;
    options: Params;
    keepAlive: string;
  }) => Promise<AgentChatResult>;
  runAgentTool: (payload: {
    projectPath: string;
    name: string;
    args: Record<string, unknown>;
  }) => Promise<AgentToolResult>;
}

export interface AgentRunUi {
  /** Add a message to the session. */
  appendMessage: (sessionId: string, message: AgentMessage) => void;
  /** Change one message in the session. */
  updateMessage: (sessionId: string, messageId: string, patch: Partial<AgentMessage>) => void;
  /** Replace the whole session object. */
  patchSession: (sessionId: string, updater: (session: AgentSession) => AgentSession) => void;
  /** The newest saved copy of the session, or undefined. */
  getSession: (sessionId: string) => AgentSession | undefined;
  /** True when shell commands may run without approval in this session. */
  autoAcceptCommands: (sessionId: string) => boolean;
  askApproval: (request: AgentApprovalRequest) => Promise<boolean>;
  askQuestion: (request: AgentQuestionRequest) => Promise<string | null>;
  toast: (message: string, tone?: 'info' | 'error' | 'success') => void;
  shouldStop: () => boolean;
  /** A model request is about to start. */
  onRequest: (requestId: string) => void;
}

export interface AgentRunOptions {
  session: AgentSession;
  userMessage: AgentMessage;
  settings: Settings;
  bridge: AgentRunBridge;
  ui: AgentRunUi;
}

export interface AgentRunResult {
  finished: boolean;
  stopped: boolean;
}

/**
 * One coding task: the clarifying question, then the model/tool loop.
 *
 * The loop is deliberately strict, because small local models are the target:
 * one state-changing action per turn, read-before-edit, a repeat guard, a
 * blank-turn retry, a verification nudge, and a stop after two timeouts.
 *
 * The loop has no turn limit: it runs until the model finishes the task, the
 * user stops it, or two commands time out in a row.
 */
export async function runAgentSession(options: AgentRunOptions): Promise<AgentRunResult> {
  const { session, userMessage, settings, bridge, ui } = options;
  // The user picks the context window in Settings. The agent uses that exact
  // value, so a smaller window really lowers memory use. It does not raise it
  // on its own: a hidden 32k floor would bring the out-of-memory kill back.
  const numCtx = Number.isFinite(settings.params.num_ctx) && settings.params.num_ctx > 0
    ? Math.round(settings.params.num_ctx)
    : 8192;
  let history = [...session.messages, userMessage];
  let finished = false;
  let stopped = false;
  let gateUsed = false;
  let editedSinceCheck = false;
  let emptyRetried = false;
  let lastFailedCall = '';
  let consecutiveTimeouts = 0;

  const stoppedByUser = () => ui.shouldStop();

  try {
    if (!session.briefed && session.messages.length === 0) {
      const briefRequestId = uid();
      ui.onRequest(briefRequestId);
      const briefSession: AgentSession = { ...session, messages: history };
      const briefMessages = buildAgentApiMessages(briefSession, numCtx);
      briefMessages.splice(1, 0, { role: 'system', content: AGENT_BRIEF_INSTRUCTION });
      const briefResult = await bridge.agentChat({
        requestId: briefRequestId,
        baseUrl: settings.baseUrl,
        model: session.model,
        messages: briefMessages,
        tools: AGENT_BRIEF_TOOLS,
        options: {
          ...settings.params,
          temperature: 0.2,
          num_ctx: numCtx,
          num_predict: Math.min(1024, Math.max(256, Math.floor(numCtx / 8))),
        },
        keepAlive: settings.keepAlive,
      });
      if (!briefResult.ok) {
        if (briefResult.aborted || stoppedByUser()) {
          return { finished: false, stopped: true };
        }
        const failure: AgentMessage = {
          id: uid(),
          role: 'assistant',
          content: '',
          createdAt: Date.now(),
          model: session.model,
          error: briefResult.error || 'The coding model could not prepare clarifying questions.',
        };
        ui.appendMessage(session.id, failure);
        ui.toast(failure.error || 'The coding model could not prepare clarifying questions.', 'error');
        return { finished: false, stopped: false };
      }

      const briefText = briefResult.message?.content?.trim() ?? '';
      const briefCall = (briefResult.message?.tool_calls ?? []).find((call) => call.name === 'ask_user');
      const askedQuestion = briefCall ? String(briefCall.arguments?.question ?? '').trim() : '';
      const textQuestion = !askedQuestion && briefText.includes('?') ? briefText.slice(0, 2000) : '';
      const question = askedQuestion
        || textQuestion
        || 'Before I start, what should the finished result look like, and are there any constraints, existing patterns, or approaches I should use or avoid?';
      const briefOptions = briefCall && Array.isArray(briefCall.arguments?.options)
        ? briefCall.arguments.options.map((option) => String(option).trim()).filter(Boolean).slice(0, 4)
        : [];
      const call: AgentToolCall = {
        name: 'ask_user',
        arguments: { question, ...(briefOptions.length ? { options: briefOptions } : {}) },
      };
      const assistant: AgentMessage = {
        id: uid(),
        role: 'assistant',
        content: briefCall ? briefText : '',
        createdAt: Date.now(),
        model: session.model,
        toolCalls: [call],
      };
      const toolMessage: AgentMessage = {
        id: uid(),
        role: 'tool',
        content: '',
        createdAt: Date.now(),
        toolName: 'ask_user',
        toolArguments: call.arguments,
        toolStatus: 'waiting',
      };
      ui.appendMessage(session.id, assistant);
      ui.appendMessage(session.id, toolMessage);

      const answer = await ui.askQuestion({
        sessionId: session.id,
        messageId: toolMessage.id,
        question,
        options: briefOptions,
      });
      if (stoppedByUser()) {
        ui.updateMessage(session.id, toolMessage.id, {
          toolStatus: 'denied',
          toolError: 'Stopped by user.',
        });
        return { finished: false, stopped: true };
      }
      const answerText = (answer ?? '').trim();
      const resultText = answerText
        ? `User answer:\n${answerText}`
        : 'The user skipped the question. Proceed with sensible defaults and state your assumptions clearly.';
      ui.updateMessage(session.id, toolMessage.id, {
        toolStatus: 'done',
        toolResult: resultText,
      });
      ui.patchSession(session.id, (item) => ({ ...item, briefed: true, updatedAt: Date.now() }));
      history = [...history, assistant, { ...toolMessage, toolStatus: 'done', toolResult: resultText }];
    }

    for (;;) {
      if (stoppedByUser()) {
        stopped = true;
        break;
      }
      const requestId = uid();
      ui.onRequest(requestId);
      const liveSession = ui.getSession(session.id) ?? session;
      const apiSession: AgentSession = { ...liveSession, messages: history };
      const result = await bridge.agentChat({
        requestId,
        baseUrl: settings.baseUrl,
        model: session.model,
        messages: buildAgentApiMessages(apiSession, numCtx),
        tools: AGENT_TOOLS,
        options: {
          ...settings.params,
          temperature: 0.15,
          num_ctx: numCtx,
          num_predict: Math.min(8192, Math.max(512, Math.floor(numCtx / 4))),
        },
        keepAlive: settings.keepAlive,
      });

      if (!result.ok) {
        if (result.aborted || stoppedByUser()) {
          stopped = true;
          break;
        }
        const failure: AgentMessage = {
          id: uid(),
          role: 'assistant',
          content: '',
          createdAt: Date.now(),
          model: session.model,
          error: result.error || 'The coding model request failed.',
        };
        ui.appendMessage(session.id, failure);
        ui.toast(failure.error || 'The coding model request failed.', 'error');
        break;
      }

      const responseContent = result.message?.content?.trim() ?? '';
      const toolCalls = result.message?.tool_calls ?? [];
      const assistant: AgentMessage = {
        id: uid(),
        role: 'assistant',
        content: responseContent,
        createdAt: Date.now(),
        model: session.model,
        toolCalls: toolCalls.length ? toolCalls : undefined,
      };
      ui.appendMessage(session.id, assistant);
      history = [...history, assistant];

      if (toolCalls.length === 0) {
        if (!responseContent && !emptyRetried && !stoppedByUser()) {
          emptyRetried = true;
          const retry: AgentMessage = {
            id: uid(),
            role: 'user',
            content:
              'Your last turn had no tool call and no answer. Call exactly one tool now with valid arguments. If the task is complete, write the summary instead of an empty message.',
            createdAt: Date.now(),
          };
          ui.appendMessage(session.id, retry);
          history = [...history, retry];
          continue;
        }
        if (!gateUsed && editedSinceCheck && !stoppedByUser()) {
          gateUsed = true;
          const nudge: AgentMessage = {
            id: uid(),
            role: 'user',
            content: [
              'HARNESS CHECK: you changed project files but did not run a command afterwards.',
              'Run the relevant test, type check or build now with run_command and report the real result.',
              'If no check exists or it cannot run here, say that clearly and why.',
              'Then finish with a summary that lists what changed and what you verified.',
            ].join('\n'),
            createdAt: Date.now(),
          };
          ui.appendMessage(session.id, nudge);
          history = [...history, nudge];
          continue;
        }
        finished = true;
        if (!responseContent) {
          const note: AgentMessage = {
            id: uid(),
            role: 'assistant',
            content: '',
            createdAt: Date.now(),
            model: session.model,
            error: 'The model returned no answer or tool calls. Try another tool-capable model.',
          };
          ui.appendMessage(session.id, note);
        }
        break;
      }

      let actedThisTurn = false;
      for (const call of toolCalls) {
        if (stoppedByUser()) {
          stopped = true;
          break;
        }
        const known = AGENT_TOOLS.some((tool) => tool.function.name === call.name);
        const mutating = !AGENT_NO_APPROVAL_TOOLS.has(call.name);
        const callKey = `${call.name}:${JSON.stringify(call.arguments ?? {})}`;

        if (actedThisTurn && mutating) {
          // One state-changing action per turn: the model must look at the
          // result of the first change before it makes the next one.
          const skipped: AgentMessage = {
            id: uid(),
            role: 'tool',
            content: '',
            createdAt: Date.now(),
            toolName: call.name,
            toolArguments: call.arguments,
            toolStatus: 'error',
            toolError:
              'Only one action that changes state runs per turn. This call did not run. Send it again in the next turn if it is still needed.',
          };
          ui.appendMessage(session.id, skipped);
          history = [...history, skipped];
          continue;
        }
        if (mutating) actedThisTurn = true;

        if (known && callKey === lastFailedCall && call.name !== 'ask_user' && call.name !== 'update_plan') {
          const loopMessage: AgentMessage = {
            id: uid(),
            role: 'tool',
            content: '',
            createdAt: Date.now(),
            toolName: call.name,
            toolArguments: call.arguments,
            toolStatus: 'error',
            toolError:
              'This is the same call that just failed with the same arguments. Do not repeat it. Change the command or the path, or try a different step.',
          };
          ui.appendMessage(session.id, loopMessage);
          history = [...history, loopMessage];
          continue;
        }

        const autoCommand = call.name === 'run_command' && ui.autoAcceptCommands(session.id);
        const toolMessage: AgentMessage = {
          id: uid(),
          role: 'tool',
          content: '',
          createdAt: Date.now(),
          toolName: call.name,
          toolArguments: call.arguments,
          toolStatus: !known
            ? 'error'
            : call.name === 'ask_user'
              ? 'waiting'
              : mutating && !autoCommand
                ? 'pending'
                : 'running',
          toolError: known ? undefined : `Unknown tool: ${call.name}`,
        };
        ui.appendMessage(session.id, toolMessage);
        history = [...history, toolMessage];

        if (!known) continue;

        if (call.name === 'ask_user') {
          const question = String(call.arguments?.question ?? '').trim();
          if (!question) {
            const failed: AgentMessage = {
              ...toolMessage,
              toolStatus: 'error',
              toolError: 'The model asked an empty question.',
            };
            ui.updateMessage(session.id, toolMessage.id, {
              toolStatus: 'error',
              toolError: failed.toolError,
            });
            history[history.length - 1] = failed;
            continue;
          }
          const rawOptions = Array.isArray(call.arguments?.options) ? call.arguments.options : [];
          const questionOptions = rawOptions
            .map((option) => String(option).trim())
            .filter(Boolean)
            .slice(0, 4);
          const answer = await ui.askQuestion({
            sessionId: session.id,
            messageId: toolMessage.id,
            question,
            options: questionOptions,
          });
          if (stoppedByUser()) {
            ui.updateMessage(session.id, toolMessage.id, {
              toolStatus: 'denied',
              toolError: 'Stopped by user.',
            });
            stopped = true;
            break;
          }
          const answerText = (answer ?? '').trim();
          const resultText = answerText
            ? `User answer:\n${answerText}`
            : 'The user skipped the question. Proceed with sensible defaults and state your assumptions clearly.';
          ui.updateMessage(session.id, toolMessage.id, {
            toolStatus: 'done',
            toolResult: resultText,
          });
          history[history.length - 1] = { ...toolMessage, toolStatus: 'done', toolResult: resultText };
          continue;
        }

        if (call.name === 'update_plan') {
          const steps = normalizeAgentPlan(call.arguments?.steps);
          if (!steps.length) {
            const failed: AgentMessage = {
              ...toolMessage,
              toolStatus: 'error',
              toolError: 'update_plan needs a non-empty steps array.',
            };
            ui.updateMessage(session.id, toolMessage.id, {
              toolStatus: 'error',
              toolError: failed.toolError,
            });
            history[history.length - 1] = failed;
            continue;
          }
          ui.patchSession(session.id, (item) => ({
            ...item,
            plan: steps,
            updatedAt: Date.now(),
          }));
          const planText = formatPlanResult(steps);
          ui.updateMessage(session.id, toolMessage.id, {
            toolStatus: 'done',
            toolResult: planText,
          });
          history[history.length - 1] = { ...toolMessage, toolStatus: 'done', toolResult: planText };
          continue;
        }

        if (call.name === 'replace_in_file' && !hasReadFile(history, call.arguments?.path)) {
          const target = String(call.arguments?.path ?? '').trim();
          const message = target
            ? `Read ${target} with read_file before changing it. The edit was not applied.`
            : 'An edit needs a file path. The edit was not applied.';
          const blocked: AgentMessage = {
            ...toolMessage,
            toolStatus: 'error',
            toolError: message,
          };
          ui.updateMessage(session.id, toolMessage.id, {
            toolStatus: 'error',
            toolError: message,
          });
          history[history.length - 1] = blocked;
          continue;
        }

        if (mutating && !autoCommand) {
          const approved = await ui.askApproval({
            sessionId: session.id,
            messageId: toolMessage.id,
            call,
          });
          if (!approved || stoppedByUser()) {
            ui.updateMessage(session.id, toolMessage.id, {
              toolStatus: 'denied',
              toolError: 'Denied by user.',
            });
            history[history.length - 1] = { ...toolMessage, toolStatus: 'denied', toolError: 'Denied by user.' };
            if (stoppedByUser()) {
              stopped = true;
              break;
            }
            continue;
          }
        }

        ui.updateMessage(session.id, toolMessage.id, { toolStatus: 'running' });
        let toolResult: AgentToolResult;
        try {
          toolResult = await bridge.runAgentTool({
            projectPath: session.projectPath,
            name: call.name,
            args: call.arguments,
          });
        } catch (error) {
          toolResult = {
            ok: false,
            error: error instanceof Error ? error.message : 'The tool failed.',
          };
        }
        const finalTool: AgentMessage = {
          ...toolMessage,
          toolStatus: toolResult.ok ? 'done' : 'error',
          toolResult: toolResult.output,
          toolError: toolResult.ok ? undefined : toolResult.error || 'The tool failed.',
        };
        lastFailedCall = finalTool.toolStatus === 'error' ? callKey : '';
        if (call.name === 'run_command') {
          const timedOut = /timed out/i.test(finalTool.toolError || '');
          consecutiveTimeouts = timedOut ? consecutiveTimeouts + 1 : 0;
        }
        ui.updateMessage(session.id, toolMessage.id, {
          toolStatus: finalTool.toolStatus,
          toolResult: finalTool.toolResult,
          toolError: finalTool.toolError,
        });
        history[history.length - 1] = finalTool;
        if (finalTool.toolStatus === 'done') {
          if (AGENT_EDIT_TOOLS.has(call.name)) editedSinceCheck = true;
          if (call.name === 'run_command') editedSinceCheck = false;
        }
        if (consecutiveTimeouts >= 2) {
          ui.appendMessage(session.id, {
            id: uid(),
            role: 'assistant',
            content: '',
            createdAt: Date.now(),
            model: session.model,
            error:
              'Two commands timed out in a row. The run stopped so it does not keep waiting. Check the command or the service, then continue.',
          });
          stopped = true;
          break;
        }
        if (stoppedByUser()) {
          stopped = true;
          break;
        }
      }

      if (stopped) break;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The coding agent stopped unexpectedly.';
    ui.appendMessage(session.id, {
      id: uid(),
      role: 'assistant',
      content: '',
      createdAt: Date.now(),
      model: session.model,
      error: message,
    });
    ui.toast(message, 'error');
  }

  return { finished, stopped };
}

export type { MessageStats };
