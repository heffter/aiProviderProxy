/**
 * OpenAI Chat <-> Anthropic Messages translation (epic AIPP-8, subtask 8.2;
 * FR-CHAT-001..010, FR-TOOLS-001..004). Fixes two legacy data-loss defects:
 *
 *   1. Cache tokens. Anthropic `cache_read_input_tokens` and the
 *      `cache_creation_input_tokens` split flow into the reconstructed usage
 *      (and, via the adapter, into the canonical usage event). Legacy dropped
 *      them in `convertAnthropicResponse` (standalone-proxy.ts:2464-2468).
 *   2. Thinking. `thinking` / `redacted_thinking` blocks that the Chat protocol
 *      cannot represent produce namespaced diagnostics (counts only, never the
 *      reasoning text) instead of being silently discarded (legacy default case,
 *      standalone-proxy.ts:2484-2608). Reasoning text is never exported.
 *
 * This module owns the Chat-client-to-Anthropic-upstream mapping used when a
 * chat request is routed to an Anthropic model.
 */

import type { CanonicalChatResult, CanonicalChatUsage } from './response.js';
import type { ParsedChatRequest } from './request.js';
import { readChat } from '../canonical/read-chat.js';
import { readMessagesResponse } from '../canonical/read-response.js';
import { answerCalls, answerText } from '../canonical/response.js';
import { writeChatFinish } from '../canonical/write-response.js';
import { writeAnthropic } from '../canonical/write-anthropic.js';

/**
 * The output cap sent to Anthropic when a chat client names none (Anthropic
 * requires one). The gateway passes `protocols.chatDefaultMaxTokens`; this is
 * that setting's default, for callers without a config.
 */
export const DEFAULT_CHAT_MAX_TOKENS = 4096;

/** Options for {@link translateChatRequest}. */
export interface ChatTranslateOptions {
  /** The cap to send when the client names none. */
  defaultMaxTokens?: number;
  /** The model answers to a JSON schema (Task 125). Default false. */
  structuredOutput?: boolean;
  /** The model reads documents (Task 125). Default false. */
  documents?: boolean;
}

/** A translated chat request and what the translation changed. */
export interface TranslatedChatRequest {
  body: AnthropicMessagesBody;
  /**
   * Entries for `x-aipp-transform`: every request control Anthropic has no
   * equivalent for, as `<name>(dropped)`, and `max_tokens(default)` when the
   * client named no cap (Task 99). Nothing is dropped silently.
   */
  transforms: string[];
}

/** An Anthropic content block (only `type` is structurally required). */
interface AnthropicBlock {
  type: string;
  [key: string]: unknown;
}

/** An Anthropic Messages request body (subset produced by translation). */
export interface AnthropicMessagesBody {
  model: string;
  max_tokens: number;
  messages: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }>;
  system?: string;
  stream: boolean;
  temperature?: number;
  top_p?: number;
  stop_sequences?: string[];
  tools?: Array<{ name: string; description?: string; input_schema?: unknown }>;
  tool_choice?: {
    type: string;
    name?: string;
    disable_parallel_tool_use?: boolean;
  };
}

/** A namespaced diagnostic for content the Chat protocol cannot carry. */
export interface ChatTranslationDiagnostic {
  /** Stable namespace, e.g. `anthropic.thinking`. */
  namespace: string;
  /** What was affected, e.g. `thinking`, `redacted_thinking`. */
  kind: string;
  /** How many blocks/events of this kind were seen. */
  count: number;
}

/** The Anthropic body alone; see {@link translateChatRequest}. */
export function chatToAnthropicRequest(
  request: ParsedChatRequest,
  model: string,
  options: ChatTranslateOptions = {},
): AnthropicMessagesBody {
  return translateChatRequest(request, model, options).body;
}

/**
 * Translate a Chat Completions request into an Anthropic Messages body, and
 * report what could not be carried over: the Chat reader, then the
 * Anthropic writer (Task 110, D-024).
 */
export function translateChatRequest(
  request: ParsedChatRequest,
  model: string,
  options: ChatTranslateOptions = {},
): TranslatedChatRequest {
  return writeAnthropic(readChat(request), model, {
    ...options,
    defaultMaxTokens: options.defaultMaxTokens ?? DEFAULT_CHAT_MAX_TOKENS,
  });
}

/** Map an Anthropic stop_reason to a Chat finish_reason. */
export function anthropicStopToChatFinish(stop: string | undefined): string {
  switch (stop) {
    case 'max_tokens':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    case 'refusal':
      // The same on the streaming path, which shares this function, and the
      // mirror of content_filter -> refusal the other way (Task 99).
      return 'content_filter';
    case 'stop_sequence':
    case 'end_turn':
    default:
      return 'stop';
  }
}

/** Extract Anthropic usage into canonical chat usage, preserving cache tokens. */
export function anthropicUsageToChat(
  usage: unknown,
): CanonicalChatUsage | undefined {
  if (!usage || typeof usage !== 'object') {
    return undefined;
  }
  const u = usage as {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  return {
    // Anthropic's input_tokens leaves out cached input; chat's prompt_tokens
    // is the whole prompt, of which cached_tokens is a part (Task 99). A
    // client that divides cached by prompt got more than 100% before.
    promptTokens:
      (u.input_tokens ?? 0) +
      (u.cache_read_input_tokens ?? 0) +
      (u.cache_creation_input_tokens ?? 0),
    completionTokens: u.output_tokens ?? 0,
    // Fix (1): cache-read tokens are preserved rather than dropped.
    cachedTokens: u.cache_read_input_tokens,
  };
}

/** Collect namespaced diagnostics for thinking blocks the chat wire can't carry. */
export function collectThinkingDiagnostics(
  content: unknown,
): ChatTranslationDiagnostic[] {
  if (!Array.isArray(content)) {
    return [];
  }
  const counts = new Map<string, number>();
  for (const block of content) {
    const type = (block as { type?: unknown }).type;
    if (type === 'thinking' || type === 'redacted_thinking') {
      counts.set(type, (counts.get(type) ?? 0) + 1);
    }
  }
  return [...counts.entries()].map(([kind, count]) => ({
    namespace: 'anthropic.thinking',
    kind,
    count,
  }));
}

/** Result of reconstructing a chat completion from an Anthropic response. */
export interface AnthropicToChatResult {
  result: CanonicalChatResult;
  /** Namespaced diagnostics (e.g. dropped thinking blocks); never any text. */
  diagnostics: ChatTranslationDiagnostic[];
}

/**
 * Reconstruct a canonical chat result from an Anthropic Messages response. Text
 * and tool calls map to the assistant choice; thinking blocks are diagnosed, not
 * emitted; cache tokens are preserved in the usage.
 */
export function anthropicResponseToChat(
  body: unknown,
  model: string,
): AnthropicToChatResult {
  const canon = readMessagesResponse(body);
  const text = answerText(canon);
  const calls = answerCalls(canon);
  const usage = canon.usage;
  return {
    result: {
      id: canon.id,
      model,
      finishReason: writeChatFinish(canon.stop),
      text: text.length > 0 ? text : undefined,
      toolCalls:
        calls.length > 0
          ? calls.map(({ id, name, argumentsText }) => ({
              id,
              name,
              arguments: argumentsText,
            }))
          : undefined,
      usage: usage && {
        promptTokens: usage.inputTokens,
        completionTokens: usage.outputTokens,
        cachedTokens: usage.cachedInputTokens,
      },
    },
    diagnostics: collectThinkingDiagnostics(
      (body as { content?: unknown } | null | undefined)?.content,
    ),
  };
}
