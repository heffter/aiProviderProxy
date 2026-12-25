/**
 * Readers: a complete answer of one upstream protocol as a canonical
 * response (Task 131). Gemini's and Ollama's stand with their adapters.
 *
 * A reader takes any body: a field that is missing or of the wrong type is
 * read as absent, so a provider's odd answer becomes a short one instead of
 * an error in the gateway.
 */

import { newCallId } from '../openai-chat/call-id.js';
import type {
  CanonAnswerPart,
  CanonResponse,
  CanonStop,
  CanonUsage,
} from './response.js';

type Json = Record<string, unknown>;

const object = (value: unknown): Json =>
  value !== null && typeof value === 'object' ? (value as Json) : {};
const list = (value: unknown): Json[] =>
  Array.isArray(value) ? value.map(object) : [];
const count = (value: unknown): number | undefined =>
  typeof value === 'number' ? value : undefined;
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;
const idOf = (body: Json): { id?: string } =>
  typeof body.id === 'string' ? { id: body.id } : {};

/** Only the fields that have a value. */
function usageOf(usage: CanonUsage): CanonUsage {
  return Object.fromEntries(
    Object.entries(usage).filter(([, value]) => value !== undefined),
  ) as unknown as CanonUsage;
}

/** Usage in the Chat Completions form. */
export function readChatUsage(usage: unknown): CanonUsage | undefined {
  if (usage === null || typeof usage !== 'object') {
    return undefined;
  }
  const u = usage as Json;
  return usageOf({
    inputTokens: count(u.prompt_tokens) ?? 0,
    outputTokens: count(u.completion_tokens) ?? 0,
    totalTokens: count(u.total_tokens),
    cachedInputTokens: count(object(u.prompt_tokens_details).cached_tokens),
    reasoningTokens: count(
      object(u.completion_tokens_details).reasoning_tokens,
    ),
  });
}

/** A chat `finish_reason`. */
export function readChatFinish(reason: unknown): CanonStop {
  switch (reason) {
    case 'length':
      return 'length';
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    case 'content_filter':
      return 'filtered';
    default:
      return 'end';
  }
}

/** Read a `chat.completion`: its first choice. */
export function readChatResponse(body: unknown): CanonResponse {
  const b = object(body);
  const choice = list(b.choices)[0] ?? {};
  const message = object(choice.message);
  const parts: CanonAnswerPart[] = [];
  // Providers that report reasoning text use one of these two names; the
  // stream decoder reads the same two in the same order.
  const reasoning = text(message.reasoning_content) ?? text(message.reasoning);
  if (reasoning !== undefined) {
    parts.push({ type: 'thinking', issuer: 'openai_chat', text: reasoning });
  }
  const content = text(message.content);
  if (content !== undefined) {
    parts.push({ type: 'text', text: content });
  }
  // Task 141: a refusal is the model's answer, in a field of its own.
  const refusal = text(message.refusal) || undefined;
  if (refusal !== undefined) {
    parts.push({ type: 'text', text: refusal });
  }
  for (const call of list(message.tool_calls)) {
    const fn = object(call.function);
    parts.push({
      type: 'tool_call',
      // The client answers a call by its id, so it needs one.
      id: text(call.id) || newCallId(),
      name: String(fn.name ?? ''),
      argumentsText: typeof fn.arguments === 'string' ? fn.arguments : '',
    });
  }
  const usage = readChatUsage(b.usage);
  const finish = readChatFinish(choice.finish_reason);
  return {
    ...idOf(b),
    parts,
    // Some providers finish a tool turn with `stop`; an agent would then not
    // run the tool. The stream translators settle it the same way.
    stop:
      finish !== 'end'
        ? finish
        : parts.some((part) => part.type === 'tool_call')
          ? 'tool_calls'
          : refusal !== undefined
            ? 'filtered'
            : 'end',
    ...(usage ? { usage } : {}),
  };
}

/** Read an Anthropic message. */
export function readMessagesResponse(body: unknown): CanonResponse {
  const b = object(body);
  const parts: CanonAnswerPart[] = [];
  for (const block of list(b.content)) {
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push({ type: 'text', text: block.text });
    } else if (block.type === 'tool_use') {
      parts.push({
        type: 'tool_call',
        id: String(block.id ?? ''),
        name: String(block.name ?? ''),
        argumentsText: JSON.stringify(block.input ?? {}),
      });
    } else if (
      block.type === 'thinking' ||
      block.type === 'redacted_thinking'
    ) {
      const thought = text(block.thinking);
      parts.push({
        type: 'thinking',
        issuer: 'anthropic_messages',
        ...(thought !== undefined ? { text: thought } : {}),
      });
    }
  }
  const STOPS: Record<string, CanonStop> = {
    max_tokens: 'length',
    model_context_window_exceeded: 'length',
    tool_use: 'tool_calls',
    refusal: 'filtered',
  };
  const u = b.usage === null ? undefined : (b.usage as Json | undefined);
  // Anthropic's input_tokens leaves out cached input.
  const cached = count(u?.cache_read_input_tokens);
  return {
    ...idOf(b),
    parts,
    stop: STOPS[String(b.stop_reason)] ?? 'end',
    ...(typeof u === 'object'
      ? {
          usage: usageOf({
            inputTokens:
              (count(u.input_tokens) ?? 0) +
              (cached ?? 0) +
              (count(u.cache_creation_input_tokens) ?? 0),
            outputTokens: count(u.output_tokens) ?? 0,
            cachedInputTokens: cached,
          }),
        }
      : {}),
  };
}

/** Read an OpenAI Responses object. */
export function readResponsesResponse(body: unknown): CanonResponse {
  const b = object(body);
  const parts: CanonAnswerPart[] = [];
  let refused = false;
  for (const item of list(b.output)) {
    if (item.type === 'message') {
      for (const part of list(item.content)) {
        if (part.type === 'output_text' && typeof part.text === 'string') {
          parts.push({ type: 'text', text: part.text });
        } else if (
          part.type === 'refusal' &&
          typeof part.refusal === 'string'
        ) {
          parts.push({ type: 'text', text: part.refusal });
          refused = true;
        }
      }
    } else if (item.type === 'function_call') {
      parts.push({
        type: 'tool_call',
        id: String(item.call_id ?? ''),
        name: String(item.name ?? ''),
        argumentsText: typeof item.arguments === 'string' ? item.arguments : '',
      });
    }
  }
  // Cut off first (Task 141): the last call of an answer that hit the token
  // limit is half a call, and a client told `tool_calls` would run it.
  const stop: CanonStop =
    b.status === 'incomplete'
      ? object(b.incomplete_details).reason === 'content_filter'
        ? 'filtered'
        : 'length'
      : parts.some((part) => part.type === 'tool_call')
        ? 'tool_calls'
        : refused
          ? 'filtered'
          : 'end';
  const u = b.usage === null ? undefined : (b.usage as Json | undefined);
  return {
    ...idOf(b),
    parts,
    stop,
    ...(typeof u === 'object'
      ? {
          usage: usageOf({
            inputTokens: count(u.input_tokens) ?? 0,
            outputTokens: count(u.output_tokens) ?? 0,
            totalTokens: count(u.total_tokens),
            cachedInputTokens: count(
              object(u.input_tokens_details).cached_tokens,
            ),
            reasoningTokens: count(
              object(u.output_tokens_details).reasoning_tokens,
            ),
          }),
        }
      : {}),
  };
}
