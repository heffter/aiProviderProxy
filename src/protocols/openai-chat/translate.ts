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

import type {
  CanonicalChatResult,
  CanonicalChatUsage,
  CanonicalToolCall,
} from './response.js';
import type { ChatMessage, ParsedChatRequest } from './request.js';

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

/**
 * Chat request fields with no Anthropic equivalent. Each is reported when the
 * client sent it; `null` and the listed neutral value count as not sent.
 */
const UNSUPPORTED_CONTROLS: ReadonlyArray<{
  field: string;
  neutral?: (value: unknown) => boolean;
}> = [
  {
    field: 'response_format',
    neutral: (v) => (v as { type?: unknown } | undefined)?.type === 'text',
  },
  { field: 'n', neutral: (v) => v === 1 },
  { field: 'seed' },
  { field: 'logprobs', neutral: (v) => v === false },
  { field: 'top_logprobs' },
  { field: 'logit_bias' },
  { field: 'frequency_penalty', neutral: (v) => v === 0 },
  { field: 'presence_penalty', neutral: (v) => v === 0 },
  { field: 'reasoning_effort' },
  { field: 'prediction' },
  { field: 'modalities' },
  { field: 'audio' },
];

/**
 * Every chat request control a translated route may have no place for, with
 * the value that asks for nothing (Task 101). The Gemini and Ollama
 * translators name the ones they map; the rest of what a request sets is
 * declared as dropped, so a new translator cannot lose a control silently.
 */
const CHAT_CONTROLS: typeof UNSUPPORTED_CONTROLS = [
  ...UNSUPPORTED_CONTROLS,
  { field: 'stop' },
  { field: 'tool_choice', neutral: (v) => v === 'auto' },
  { field: 'parallel_tool_calls', neutral: (v) => v === true },
];

/**
 * The `x-aipp-transform` entries for the controls `raw` sets that are not
 * in `mapped`.
 */
export function droppedChatControls(
  raw: Record<string, unknown>,
  mapped: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  for (const { field, neutral } of CHAT_CONTROLS) {
    const value = raw[field];
    if (
      !mapped.has(field) &&
      value !== undefined &&
      value !== null &&
      !neutral?.(value)
    ) {
      out.push(`${field}(dropped)`);
    }
  }
  return out;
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

function messageText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .filter(
        (p): p is { type?: string; text?: string } =>
          p !== null && typeof p === 'object',
      )
      .filter((p) => p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text as string)
      .join('');
  }
  return '';
}

const DATA_URL = /^data:([^;,]+);base64,(.*)$/s;

/**
 * A chat user message's content as Anthropic blocks (Task 99). Images are
 * kept: a data URL as a base64 source, any other URL as a URL source. Text
 * that is empty is left out, because Anthropic rejects an empty text block.
 * A part of another kind (audio, file) has no equivalent and is reported.
 */
function userBlocks(content: unknown, dropped: Set<string>): AnthropicBlock[] {
  if (!Array.isArray(content)) {
    const text = messageText(content);
    return text.length > 0 ? [{ type: 'text', text }] : [];
  }
  const blocks: AnthropicBlock[] = [];
  for (const raw of content as unknown[]) {
    if (raw === null || typeof raw !== 'object') {
      continue;
    }
    const part = raw as {
      type?: unknown;
      text?: unknown;
      image_url?: { url?: unknown } | string;
    };
    if (part.type === 'text') {
      if (typeof part.text === 'string' && part.text.length > 0) {
        blocks.push({ type: 'text', text: part.text });
      }
    } else if (part.type === 'image_url') {
      const url =
        typeof part.image_url === 'string'
          ? part.image_url
          : part.image_url?.url;
      if (typeof url !== 'string' || url.length === 0) {
        continue;
      }
      const data = DATA_URL.exec(url);
      blocks.push({
        type: 'image',
        source: data
          ? { type: 'base64', media_type: data[1], data: data[2] }
          : { type: 'url', url },
      });
    } else if (typeof part.type === 'string') {
      dropped.add(part.type);
    }
  }
  return blocks;
}

/** Translate one chat message into Anthropic content blocks (or a system note). */
function chatMessageToAnthropic(
  message: ChatMessage,
  dropped: Set<string>,
): { role: 'user' | 'assistant'; content: AnthropicBlock[] } | null {
  switch (message.role) {
    case 'user':
      return { role: 'user', content: userBlocks(message.content, dropped) };
    case 'assistant': {
      const blocks: AnthropicBlock[] = [];
      const text = messageText(message.content);
      if (text.length > 0) {
        blocks.push({ type: 'text', text });
      }
      for (const call of message.tool_calls ?? []) {
        const c = call as {
          id?: string;
          function?: { name?: string; arguments?: string };
        };
        let input: unknown = {};
        try {
          input = JSON.parse(c.function?.arguments ?? '{}');
        } catch {
          input = {};
        }
        blocks.push({
          type: 'tool_use',
          id: String(c.id ?? ''),
          name: String(c.function?.name ?? ''),
          input,
        });
      }
      return { role: 'assistant', content: blocks };
    }
    case 'tool':
      return {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: String(message.tool_call_id ?? ''),
            content: messageText(message.content),
          },
        ],
      };
    default:
      // system / developer are hoisted into the top-level `system` field.
      return null;
  }
}

/** Map a chat tool_choice to the Anthropic tool_choice shape. */
function toolChoiceToAnthropic(
  choice: unknown,
): { type: string; name?: string } | undefined {
  if (choice === 'auto') return { type: 'auto' };
  if (choice === 'required') return { type: 'any' };
  // Sent on, so the model cannot call a tool the client forbade (Task 99).
  if (choice === 'none') return { type: 'none' };
  if (choice !== null && typeof choice === 'object') {
    const c = choice as { type?: string; function?: { name?: string } };
    if (c.type === 'function' && c.function?.name) {
      return { type: 'tool', name: c.function.name };
    }
  }
  return undefined;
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
 * report what could not be carried over.
 */
export function translateChatRequest(
  request: ParsedChatRequest,
  model: string,
  options: ChatTranslateOptions = {},
): TranslatedChatRequest {
  const transforms: string[] = [];
  const droppedParts = new Set<string>();
  const systemParts: string[] = [];
  const messages: AnthropicMessagesBody['messages'] = [];
  for (const message of request.messages) {
    if (message.role === 'system' || message.role === 'developer') {
      systemParts.push(messageText(message.content));
      continue;
    }
    const translated = chatMessageToAnthropic(message, droppedParts);
    // A message that carried nothing Anthropic can take is left out: an
    // empty content list is rejected.
    if (!translated || translated.content.length === 0) {
      continue;
    }
    // One turn per role. Chat has one tool message per result; Anthropic
    // wants the results of one round in one user turn, before its text.
    const last = messages[messages.length - 1];
    if (last && last.role === translated.role) {
      last.content.push(...translated.content);
    } else {
      messages.push(translated);
    }
  }

  if (request.maxTokens === undefined) {
    transforms.push('max_tokens(default)');
  }
  const body: AnthropicMessagesBody = {
    model,
    max_tokens:
      request.maxTokens ?? options.defaultMaxTokens ?? DEFAULT_CHAT_MAX_TOKENS,
    messages,
    stream: request.stream,
  };
  if (systemParts.length > 0) {
    body.system = systemParts.join('\n');
  }
  if (request.temperature !== undefined) {
    body.temperature = request.temperature;
  }
  if (request.topP !== undefined) {
    body.top_p = request.topP;
  }
  if (Array.isArray(request.tools) && request.tools.length > 0) {
    body.tools = request.tools
      .filter(
        (t): t is Record<string, unknown> =>
          t !== null && typeof t === 'object',
      )
      .map((t) => {
        const fn = (t as { function?: Record<string, unknown> }).function ?? {};
        return {
          name: String(fn.name ?? ''),
          ...(typeof fn.description === 'string'
            ? { description: fn.description }
            : {}),
          input_schema: fn.parameters,
        };
      });
  }
  const raw = request.raw as Record<string, unknown>;
  const stops = (Array.isArray(raw.stop) ? raw.stop : [raw.stop]).filter(
    (s): s is string => typeof s === 'string' && s.length > 0,
  );
  if (stops.length > 0) {
    body.stop_sequences = stops;
  }
  // A tool choice means nothing without tools, and Anthropic rejects it.
  if (body.tools && body.tools.length > 0) {
    const toolChoice: AnthropicMessagesBody['tool_choice'] =
      toolChoiceToAnthropic(request.toolChoice);
    if (raw.parallel_tool_calls === false && toolChoice?.type !== 'none') {
      body.tool_choice = {
        ...(toolChoice ?? { type: 'auto' }),
        disable_parallel_tool_use: true,
      };
    } else if (toolChoice) {
      body.tool_choice = toolChoice;
    }
  }
  for (const { field, neutral } of UNSUPPORTED_CONTROLS) {
    const value = raw[field];
    if (value !== undefined && value !== null && !neutral?.(value)) {
      transforms.push(`${field}(dropped)`);
    }
  }
  for (const kind of [...droppedParts].sort()) {
    transforms.push(`${kind}(dropped)`);
  }
  return { body, transforms };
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
  const b = (body ?? {}) as {
    id?: string;
    content?: AnthropicBlock[];
    stop_reason?: string;
    usage?: unknown;
  };
  const content = b.content ?? [];
  let text = '';
  const toolCalls: CanonicalToolCall[] = [];
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      text += block.text;
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: String(block.id ?? ''),
        name: String(block.name ?? ''),
        arguments: JSON.stringify(block.input ?? {}),
      });
    }
  }

  const result: CanonicalChatResult = {
    id: b.id,
    model,
    finishReason: anthropicStopToChatFinish(b.stop_reason),
    text: text.length > 0 ? text : undefined,
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    usage: anthropicUsageToChat(b.usage),
  };
  return { result, diagnostics: collectThinkingDiagnostics(content) };
}
