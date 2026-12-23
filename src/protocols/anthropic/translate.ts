/**
 * Anthropic <-> OpenAI translation (epic AIPP-6, subtask 6.4; FR-ANTH, FR-TOOLS).
 *
 * The Messages surface accepts Anthropic requests and, when routed to an
 * OpenAI-style upstream, translates the request to Chat Completions and the
 * response back to an Anthropic message. Tools are mapped in both directions;
 * Anthropic thinking blocks and cache_control directives are dropped for OpenAI
 * upstreams (unsupported), which is recorded so the caller can surface it.
 *
 * Tool results (Task 97): a chat upstream requires every `tool` message
 * directly after the assistant message that made the calls, so the tool
 * messages of a user turn are emitted before its text. A `tool` message holds
 * text only, so images in a tool result move to the user message that
 * follows, and the move is declared. Tools that Anthropic defines or runs
 * itself (web search, bash, computer use) have no function schema and are
 * never sent to a chat upstream; the gateway keeps such requests off
 * translated routes.
 */

import type {
  ContentBlock,
  ParsedMessagesRequest,
} from './messages-request.js';
import { readMessages } from '../canonical/read-messages.js';
import { writeChat, type ChatWriteOptions } from '../canonical/write-chat.js';

export {
  ANTHROPIC_TOOLS_TRANSFORM,
  CHAT_MAX_STOP,
  TOOL_ERROR_PREFIX,
  TOOL_IMAGE_NOTE,
  TOOL_RESULT_IMAGES_TRANSFORM,
} from '../canonical/write-chat.js';

/** An OpenAI Chat Completions request body (subset produced by translation). */
export interface OpenAIChatBody {
  model: string;
  messages: OpenAIMessage[];
  max_tokens: number;
  stream: boolean;
  temperature?: number;
  top_p?: number;
  stop?: string[];
  tools?: OpenAITool[];
  tool_choice?: unknown;
  parallel_tool_calls?: boolean;
}

export interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | OpenAIContentPart[] | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

export interface OpenAIContentPart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: { url: string };
}

export interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface OpenAITool {
  type: 'function';
  function: { name: string; description?: string; parameters?: unknown };
}

/** Result of translating a request, with notes about dropped features. */
export interface TranslatedRequest {
  body: OpenAIChatBody;
  droppedThinking: boolean;
  droppedCacheControl: boolean;
  /** Types of the Anthropic-defined tools left out of `body.tools`. */
  droppedAnthropicTools: string[];
  /** Changes to declare in `x-aipp-transform`, beyond the protocol change. */
  transforms: string[];
}

/**
 * The `type` of each tool Anthropic defines itself: server tools it runs
 * (`web_search_20250305`, `code_execution_...`) and client tools whose schema
 * only it knows (`bash_20250124`, `computer_...`). A client's own tool has no
 * `type` or `custom`. None of these can be offered to another vendor's model
 * as a function, because there is no schema to send and nobody to run them.
 */
export function anthropicDefinedTools(tools: unknown): string[] {
  if (!Array.isArray(tools)) {
    return [];
  }
  return tools
    .filter(
      (t): t is Record<string, unknown> => t !== null && typeof t === 'object',
    )
    .filter((t) => typeof t.type === 'string' && t.type !== 'custom')
    .map((t) => t.type as string);
}

/**
 * Translate an Anthropic Messages request to an OpenAI Chat Completions
 * body: the Messages reader, then the chat writer (Task 110, D-024).
 * @param target What the endpoint takes for this model (Task 125).
 */
export function anthropicToOpenAIRequest(
  request: ParsedMessagesRequest,
  model: string,
  target: Pick<ChatWriteOptions, 'answerFormat' | 'documents'> = {},
): TranslatedRequest {
  const written = writeChat(readMessages(request), model, target);
  return {
    // A Messages request always names its cap, so `max_tokens` is set.
    body: written.body as OpenAIChatBody,
    droppedThinking: written.notes.droppedThinking,
    droppedCacheControl: written.notes.droppedCacheControl,
    droppedAnthropicTools: written.notes.droppedVendorTools,
    transforms: written.transforms,
  };
}

/** Map an OpenAI finish_reason to an Anthropic stop_reason. */
export function openAIFinishToAnthropicStop(
  finish: string | undefined,
): string {
  switch (finish) {
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'content_filter':
      // As the stream translator does. It was 'stop_sequence', which tells
      // the client one of its own stop strings ended the answer (Task 98).
      return 'refusal';
    case 'stop':
    default:
      return 'end_turn';
  }
}

/** An Anthropic message response (subset produced by translation). */
export interface AnthropicMessageResponse {
  id: string;
  type: 'message';
  role: 'assistant';
  model: string;
  content: ContentBlock[];
  stop_reason: string;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number;
  };
}

/**
 * Anthropic usage from a chat upstream's counts (Task 53).
 *
 * A chat `prompt_tokens` includes cached tokens; an Anthropic client reads
 * `input_tokens` without cache reads and adds `cache_read_input_tokens` on
 * top. Passing the prompt count through would make Claude Code count cached
 * tokens twice, and dropping the cached count would hide cache savings.
 *
 * @param promptTokens - The chat prompt count, cached tokens included.
 * @param completionTokens - The chat completion count.
 * @param cachedTokens - `prompt_tokens_details.cached_tokens`, if reported.
 * @returns The Anthropic usage object.
 */
export function anthropicUsageFromChat(
  promptTokens: number,
  completionTokens: number,
  cachedTokens: number | undefined,
): {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
} {
  if (cachedTokens === undefined) {
    return { input_tokens: promptTokens, output_tokens: completionTokens };
  }
  return {
    input_tokens: Math.max(0, promptTokens - cachedTokens),
    output_tokens: completionTokens,
    cache_read_input_tokens: cachedTokens,
  };
}

/** Translate an OpenAI Chat Completions response into an Anthropic message. */
export function openAIResponseToAnthropic(
  response: unknown,
  model: string,
): AnthropicMessageResponse {
  const r = (response ?? {}) as {
    id?: string;
    choices?: Array<{
      finish_reason?: string;
      message?: { content?: string | null; tool_calls?: OpenAIToolCall[] };
    }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number };
    };
  };
  const choice = r.choices?.[0];
  const message = choice?.message;
  const content: ContentBlock[] = [];

  if (typeof message?.content === 'string' && message.content.length > 0) {
    content.push({ type: 'text', text: message.content });
  }
  for (const call of message?.tool_calls ?? []) {
    let input: unknown = {};
    try {
      input = JSON.parse(call.function.arguments || '{}');
    } catch {
      input = {};
    }
    content.push({
      type: 'tool_use',
      id: call.id,
      name: call.function.name,
      input,
    });
  }

  return {
    id: r.id ?? '',
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: openAIFinishToAnthropicStop(choice?.finish_reason),
    usage: anthropicUsageFromChat(
      r.usage?.prompt_tokens ?? 0,
      r.usage?.completion_tokens ?? 0,
      r.usage?.prompt_tokens_details?.cached_tokens,
    ),
  };
}
