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

import {
  TOOL_IMAGE_NOTE,
  TOOL_RESULT_IMAGES_TRANSFORM,
} from '../anthropic/translate.js';
import type {
  ParsedResponsesRequest,
  ResponsesContentPart,
  ResponsesInputItem,
} from './request.js';
import type {
  CanonicalOutput,
  CanonicalResponseResult,
  CanonicalResponseUsage,
  ResponseStatus,
} from './response.js';
import {
  gateParallelToolCalls,
  responsesFunctionToolsToChat,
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
}

const CONTENT_TEXT_TYPES: ReadonlySet<string> = new Set([
  'input_text',
  'output_text',
  'text',
]);

/** Map Responses message content parts to a chat message content value. */
function contentPartsToChat(
  parts: ResponsesContentPart[],
): string | ChatContentPart[] {
  const chatParts: ChatContentPart[] = [];
  for (const part of parts) {
    if (CONTENT_TEXT_TYPES.has(part.type) && typeof part.text === 'string') {
      chatParts.push({ type: 'text', text: part.text });
    } else if (part.type === 'input_image') {
      const url =
        typeof part.image_url === 'string'
          ? part.image_url
          : ((part.image_url as { url?: string } | undefined)?.url ??
            undefined);
      if (url) {
        chatParts.push({ type: 'image_url', image_url: { url } });
      }
    }
  }
  // Collapse a single text part to a plain string (the common chat shape).
  if (chatParts.length === 1 && chatParts[0].type === 'text') {
    return chatParts[0].text ?? '';
  }
  return chatParts;
}

/** Map the Responses message role to the chat role (developer -> system). */
function chatRole(
  role: 'user' | 'assistant' | 'system' | 'developer',
): 'system' | 'user' | 'assistant' {
  return role === 'developer' ? 'system' : role;
}

/** Translate one Responses input item into zero or more chat messages. */
function inputItemToChat(item: ResponsesInputItem): OpenAIChatMessage[] {
  switch (item.type) {
    case 'message':
      return [
        {
          role: chatRole(item.role),
          content: contentPartsToChat(item.content),
        },
      ];
    case 'function_call':
      return [
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: item.call_id,
              type: 'function',
              function: { name: item.name, arguments: item.arguments },
            },
          ],
        },
      ];
    case 'function_call_output':
      return [
        {
          role: 'tool',
          tool_call_id: item.call_id,
          // A tool message holds text only; the images follow in a user
          // message (see responsesToChatBody).
          content:
            item.images && item.images.length > 0
              ? [item.output, TOOL_IMAGE_NOTE]
                  .filter((s) => s.length > 0)
                  .join('\n')
              : item.output,
        },
      ];
    case 'reasoning':
      // Prior-turn reasoning items are never replayed to a chat upstream.
      return [];
    case 'other':
      // No chat form. The gateway keeps a request with such an item off
      // translated routes (`translationBlockers`), so this is not reached
      // there.
      return [];
  }
}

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
 * `x-aipp-transform` (Task 99): a structured output format (`text.format`
 * other than plain text), which chat upstreams support unevenly, and content
 * parts with no chat form such as `input_file`.
 */
export function responsesToChatDrops(
  request: ParsedResponsesRequest,
): string[] {
  const drops: string[] = [];
  const format = (
    (request.raw.text as { format?: { type?: unknown } } | undefined) ?? {}
  ).format;
  if (format !== undefined && format !== null && format.type !== 'text') {
    drops.push('text.format(dropped)');
  }
  const parts = new Set<string>();
  for (const item of request.input) {
    if (item.type !== 'message') {
      continue;
    }
    for (const part of item.content) {
      if (!CONTENT_TEXT_TYPES.has(part.type) && part.type !== 'input_image') {
        parts.add(part.type);
      }
    }
  }
  if (
    request.input.some(
      (item) =>
        item.type === 'function_call_output' && (item.images?.length ?? 0) > 0,
    )
  ) {
    drops.push(TOOL_RESULT_IMAGES_TRANSFORM);
  }
  return [...drops, ...[...parts].sort().map((type) => `${type}(dropped)`)];
}

/** Translate a parsed Responses request to a Chat Completions body. */
export function responsesToChatBody(
  request: ParsedResponsesRequest,
  model: string,
  options: ResponsesTranslateOptions,
): ChatCompletionsBody {
  const messages: OpenAIChatMessage[] = [];
  if (request.instructions) {
    messages.push({ role: 'system', content: request.instructions });
  }
  // Images taken out of function call outputs (Task 101). A chat `tool`
  // message cannot hold them, and nothing may stand between the tool
  // messages of one round, so they wait until the round's outputs are over
  // and then lead the next user message, or form one of their own.
  let heldImages: ChatContentPart[] = [];
  const releaseImages = (into?: OpenAIChatMessage): void => {
    if (heldImages.length === 0) {
      return;
    }
    if (into) {
      const own: ChatContentPart[] =
        typeof into.content === 'string'
          ? [{ type: 'text', text: into.content }]
          : (into.content ?? []);
      into.content = [...heldImages, ...own];
    } else {
      messages.push({ role: 'user', content: heldImages });
    }
    heldImages = [];
  };
  for (const item of request.input) {
    if (item.type === 'function_call_output') {
      messages.push(...inputItemToChat(item));
      for (const url of item.images ?? []) {
        heldImages.push({ type: 'image_url', image_url: { url } });
      }
      continue;
    }
    if (item.type === 'reasoning' || item.type === 'other') {
      continue;
    }
    if (item.type === 'message' && item.role === 'user') {
      const [user] = inputItemToChat(item);
      releaseImages(user);
      messages.push(user);
      continue;
    }
    releaseImages();
    // Chat has one assistant message per turn, holding its text and every
    // tool call. Responses has one item per call, and Codex sends parallel
    // calls as consecutive items; a chat upstream answers 400 to
    // `assistant(call 1), assistant(call 2), tool, tool` (Task 97). Reasoning
    // items produce no message, so they do not break a run of calls.
    const last = messages[messages.length - 1];
    if (item.type === 'function_call' && last?.role === 'assistant') {
      (last.tool_calls ??= []).push({
        id: item.call_id,
        type: 'function',
        function: { name: item.name, arguments: item.arguments },
      });
      continue;
    }
    messages.push(...inputItemToChat(item));
  }
  releaseImages();

  const body: ChatCompletionsBody = {
    model,
    messages,
    stream: request.stream,
  };
  if (request.maxOutputTokens !== undefined) {
    body.max_tokens = request.maxOutputTokens;
  }
  if (request.temperature !== undefined) {
    body.temperature = request.temperature;
  }
  if (request.topP !== undefined) {
    body.top_p = request.topP;
  }
  if (request.functionTools.length > 0) {
    body.tools = responsesFunctionToolsToChat(request.functionTools);
  }
  const toolChoice = responsesToolChoiceToChat(request.toolChoice);
  if (toolChoice !== undefined) {
    body.tool_choice = toolChoice;
  }
  const parallel = gateParallelToolCalls(
    request.parallelToolCalls,
    options.toolsCapable,
  );
  if (parallel !== undefined) {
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
  const b = (body ?? {}) as {
    id?: string;
    choices?: Array<{
      finish_reason?: string;
      message?: { content?: string | null; tool_calls?: ChatToolCall[] };
    }>;
    usage?: unknown;
  };
  const choice = b.choices?.[0];
  const message = choice?.message;
  const outputs: CanonicalOutput[] = [];

  if (typeof message?.content === 'string' && message.content.length > 0) {
    outputs.push({ kind: 'message', text: message.content });
  }
  for (const call of message?.tool_calls ?? []) {
    outputs.push({
      kind: 'function_call',
      callId: call.id,
      name: call.function.name,
      arguments: call.function.arguments,
    });
  }

  const { status, incompleteReason } = finishReasonToStatus(
    choice?.finish_reason,
  );
  return {
    id: b.id,
    model,
    status,
    incompleteReason,
    outputs,
    usage: chatUsageToCanonical(b.usage),
  };
}
