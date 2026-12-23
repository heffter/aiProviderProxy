/**
 * OpenAI Responses <-> Chat Completions translation and reasoning controls
 * (epic AIPP-7, subtask 7.5; FR-RESP-008/013/017, FR-TOOLS-002).
 *
 * When a Responses request is routed to a chat-protocol upstream (a provider
 * that does not natively speak the Responses protocol), the surface translates
 * the request to Chat Completions and reconstructs a canonical result from the
 * chat completion, capability-gated per the routed model:
 *
 *   - Input items become chat messages (messages, prior function calls, and
 *     function-call outputs); call ids are preserved verbatim (FR-TOOLS-002).
 *   - `reasoning.effort` maps to `reasoning_effort` for OpenAI-style chat
 *     upstreams, and additionally to the GLM `thinking` control for Z.ai, only
 *     when the routed model declares the reasoning capability. Reasoning text is
 *     never fabricated and never exported; only structured counters and any
 *     upstream-provided summary are surfaced.
 *   - Cached-input and reasoning token counters are extracted into the canonical
 *     usage (FR-RESP-008/013).
 */

import { readResponses } from '../canonical/read-responses.js';
import { readChatResponse } from '../canonical/read-response.js';
import { answerCalls, answerText } from '../canonical/response.js';
import { writeChatFinish } from '../canonical/write-response.js';
import { writeChat, type ChatWriteOptions } from '../canonical/write-chat.js';
import type { ParsedResponsesRequest } from './request.js';
import type {
  CanonicalResponseResult,
  CanonicalResponseUsage,
  ResponseStatus,
} from './response.js';
import {
  gateParallelToolCalls,
  responsesToolChoiceToChat,
  type ChatFunctionTool,
} from './tools.js';

/** A Chat Completions message (subset produced/consumed by translation). */
export interface OpenAIChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | ChatContentPart[] | null;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
}

export interface ChatContentPart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: { url: string };
}

export interface ChatToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** A Chat Completions request body (subset produced by translation). */
export interface ChatCompletionsBody {
  model: string;
  messages: OpenAIChatMessage[];
  stream: boolean;
  max_tokens?: number;
  temperature?: number;
  top_p?: number;
  tools?: ChatFunctionTool[];
  tool_choice?: unknown;
  parallel_tool_calls?: boolean;
  reasoning_effort?: string;
  thinking?: { type: string };
}

/** Options controlling capability-gated translation. */
export interface ResponsesTranslateOptions {
  /** Canonical provider id the request is routed to (e.g. `zai`, `deepseek`). */
  provider: string;
  /** Whether the routed model declares the reasoning capability. */
  reasoningCapable: boolean;
  /** Whether the routed model supports (parallel) tool calls. */
  toolsCapable: boolean;
  /** What the endpoint takes for this model (Task 125). */
  target?: ChatTarget;
}

/** The parts of a chat request only some endpoints take. */
export type ChatTarget = Pick<ChatWriteOptions, 'answerFormat' | 'documents'>;

/**
 * Map reasoning controls onto a chat request, capability-gated. Returns the
 * fields to merge: `reasoning_effort` for OpenAI-style chat upstreams, plus the
 * GLM `thinking` control when routed to Z.ai. Empty when the client asked for no
 * reasoning or the model is not reasoning-capable.
 */
export function mapReasoningControls(
  effort: string | undefined,
  options: { provider: string; reasoningCapable: boolean },
): { reasoning_effort?: string; thinking?: { type: string } } {
  if (effort === undefined || !options.reasoningCapable) {
    return {};
  }
  if (options.provider === 'zai') {
    return { reasoning_effort: effort, thinking: { type: 'enabled' } };
  }
  return { reasoning_effort: effort };
}

/**
 * What {@link responsesToChatBody} leaves out, as entries for
 * `x-aipp-transform` (Task 99): a structured output format or a document
 * the target does not take, content parts with no chat form, and images
 * moved out of a tool result.
 */
export function responsesToChatDrops(
  request: ParsedResponsesRequest,
  target: ChatTarget = {},
): string[] {
  return writeChat(readResponses(request), '', {
    ...RESPONSES_CHAT_OPTIONS,
    ...target,
  }).transforms;
}

/**
 * How the Responses route has always written a tool-call turn without
 * text, kept as it was (see the chat writer's options).
 */
const RESPONSES_CHAT_OPTIONS = { nullContentWithCalls: true } as const;

/**
 * Translate a parsed Responses request to a Chat Completions body: the
 * Responses reader, then the chat writer (Task 110, D-024), then the two
 * settings whose form depends on the routed model.
 */
export function responsesToChatBody(
  request: ParsedResponsesRequest,
  model: string,
  options: ResponsesTranslateOptions,
): ChatCompletionsBody {
  const canonical = readResponses(request);
  const body = writeChat(canonical, model, {
    ...RESPONSES_CHAT_OPTIONS,
    ...options.target,
  }).body as ChatCompletionsBody;
  // The Responses route states the client's tool choice and parallel-calls
  // setting whether or not it offered tools, as it did before.
  const toolChoice = responsesToolChoiceToChat(request.toolChoice);
  if (toolChoice !== undefined) {
    body.tool_choice = toolChoice;
  }
  const parallel = gateParallelToolCalls(
    request.parallelToolCalls,
    options.toolsCapable,
  );
  if (parallel === undefined) {
    delete body.parallel_tool_calls;
  } else {
    body.parallel_tool_calls = parallel;
  }
  const reasoning = mapReasoningControls(request.reasoningEffort, {
    provider: options.provider,
    reasoningCapable: options.reasoningCapable,
  });
  if (reasoning.reasoning_effort !== undefined) {
    body.reasoning_effort = reasoning.reasoning_effort;
  }
  if (reasoning.thinking !== undefined) {
    body.thinking = reasoning.thinking;
  }
  return body;
}

/** Map a Chat Completions finish_reason to a canonical Responses status. */
export function finishReasonToStatus(finish: string | undefined): {
  status: ResponseStatus;
  incompleteReason?: string;
} {
  switch (finish) {
    case 'length':
      return { status: 'incomplete', incompleteReason: 'max_output_tokens' };
    case 'content_filter':
      return { status: 'incomplete', incompleteReason: 'content_filter' };
    default:
      return { status: 'completed' };
  }
}

/** Extract canonical usage from a Chat Completions usage object. */
export function chatUsageToCanonical(
  usage: unknown,
): CanonicalResponseUsage | undefined {
  if (!usage || typeof usage !== 'object') {
    return undefined;
  }
  const u = usage as {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  };
  return {
    inputTokens: u.prompt_tokens ?? 0,
    outputTokens: u.completion_tokens ?? 0,
    cachedInputTokens: u.prompt_tokens_details?.cached_tokens,
    reasoningTokens: u.completion_tokens_details?.reasoning_tokens,
  };
}

/**
 * Reconstruct a canonical Responses result from a Chat Completions response
 * body. Text content becomes a message output; tool calls become function-call
 * outputs with their ids preserved. No reasoning text is surfaced.
 */
export function chatResponseToCanonical(
  body: unknown,
  model: string,
): CanonicalResponseResult {
  const canon = readChatResponse(body);
  const text = answerText(canon);
  const { status, incompleteReason } = finishReasonToStatus(
    writeChatFinish(canon.stop),
  );
  const usage = canon.usage;
  return {
    id: canon.id,
    model,
    status,
    incompleteReason,
    outputs: [
      ...(text.length > 0 ? [{ kind: 'message' as const, text }] : []),
      ...answerCalls(canon).map((call) => ({
        kind: 'function_call' as const,
        callId: call.id,
        name: call.name,
        arguments: call.argumentsText,
      })),
    ],
    usage: usage && {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedInputTokens: usage.cachedInputTokens,
      reasoningTokens: usage.reasoningTokens,
    },
  };
}
