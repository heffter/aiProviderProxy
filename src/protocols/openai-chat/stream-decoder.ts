/**
 * OpenAI Chat Completions upstream SSE decoder (Task 17, subtask 17.4).
 *
 * The inverse of {@link ChatChunkEncoder}: it reads the `chat.completion.chunk`
 * records an OpenAI-style *upstream* emits and normalizes them into a typed
 * vocabulary the client-surface translators consume. Written once here so that
 * every surface translating a chat upstream -- Responses (17.4) and Anthropic
 * Messages (17.5) -- shares one reading of the wire format.
 *
 * A single chunk can imply several events: the opening chunk may carry a role
 * and content together, and a tool-call chunk carries the call's identity and
 * its first argument fragment at once. Decoding therefore returns a list.
 *
 * Decoding is total: an unrecognized or malformed chunk yields no events rather
 * than aborting a stream that is otherwise fine.
 */

/** A tool call open at one index of a stream. */
interface OpenToolCall {
  /** The provider's id; undefined while it has sent none. */
  id: string | undefined;
  name: string | undefined;
  end: JsonEnd;
  /** Arguments that came before the name; undefined once the call is out. */
  early: string[] | undefined;
}

/**
 * The tool call open at each index of one stream. Providers repeat a call's id
 * and name on its later chunks, or send them empty; only a new id opens another
 * call (Task 141). Some send no ids at all: there another name opens another
 * call, and so does the same name once the arguments before are complete
 * (Task 145).
 */
export type OpenToolCalls = Map<number, OpenToolCall>;

import { randomUUID } from 'node:crypto';
import type { StreamEvent } from '../../providers/types.js';
import { JsonEnd } from './json-end.js';
import type { CanonicalChatUsage } from './response.js';

/** A decoded chat upstream stream event. */
export type ChatUpstreamEvent =
  /** The stream opened; carries the upstream's ids when it supplied them. */
  | { type: 'start'; id?: string; model?: string }
  | { type: 'text_delta'; text: string }
  /** The model declines, in words of its own field (Task 144). */
  | { type: 'refusal_delta'; text: string }
  /** Reasoning text, which some OpenAI-compatible upstreams stream separately. */
  | { type: 'reasoning_delta'; text: string }
  | { type: 'tool_call_start'; index: number; id: string; name: string }
  | { type: 'tool_args_delta'; index: number; delta: string }
  | { type: 'finish'; reason?: string }
  | { type: 'usage'; usage: CanonicalChatUsage }
  /** The provider reported a failure inside the stream (Task 141). */
  | { type: 'error'; message: string }
  /** The terminal `data: [DONE]` record. */
  | { type: 'done' };

/** Read a property off an unknown value without throwing. */
function prop(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/** Read a string property, or undefined when absent or of the wrong type. */
function str(value: unknown, key: string): string | undefined {
  const found = prop(value, key);
  return typeof found === 'string' ? found : undefined;
}

/** Read a numeric property, or undefined when absent or of the wrong type. */
function num(value: unknown, key: string): number | undefined {
  const found = prop(value, key);
  return typeof found === 'number' ? found : undefined;
}

/** Decode a chat `usage` object; undefined when it carries no token counts. */
function decodeUsage(usage: unknown): CanonicalChatUsage | undefined {
  const promptTokens = num(usage, 'prompt_tokens');
  const completionTokens = num(usage, 'completion_tokens');
  if (promptTokens === undefined && completionTokens === undefined) {
    return undefined;
  }
  const cached = num(prop(usage, 'prompt_tokens_details'), 'cached_tokens');
  const reasoning = num(
    prop(usage, 'completion_tokens_details'),
    'reasoning_tokens',
  );
  return {
    promptTokens: promptTokens ?? 0,
    completionTokens: completionTokens ?? 0,
    ...(cached !== undefined ? { cachedTokens: cached } : {}),
    ...(reasoning !== undefined ? { reasoningTokens: reasoning } : {}),
  };
}

/** Whether a fragment belongs to another call than the one open there. */
function isOtherCall(
  current: OpenToolCall,
  id: string | undefined,
  name: string | undefined,
  hasArguments: boolean,
): boolean {
  if (id !== undefined && current.id !== undefined) {
    return id !== current.id;
  }
  if (name === undefined || current.name === undefined) {
    // An id or a name that comes late completes the call.
    return id !== undefined && current.end.reached;
  }
  return (
    name !== current.name ||
    // The name repeated beside nothing is the call before, ending.
    (current.end.reached && hasArguments)
  );
}

/** Announce a call, with what came before its name was known. */
function announce(index: number, call: OpenToolCall): ChatUpstreamEvent[] {
  const early = call.early ?? [];
  call.early = undefined;
  return [
    {
      type: 'tool_call_start',
      index,
      // The client answers by id, so a call without one gets one. It comes
      // back in the next request, on the call and on its result alike.
      id: call.id ?? `call_${randomUUID().replace(/-/g, '')}`,
      name: call.name ?? '',
    },
    ...early.map((delta): ChatUpstreamEvent => ({
      type: 'tool_args_delta',
      index,
      delta,
    })),
  ];
}

/**
 * Decode the `delta.tool_calls` array of one chunk.
 *
 * A fragment that names the call opens it; a fragment carrying only arguments,
 * or the id of the call already open at that index, extends that call.
 * `index` is the upstream's own tool-call index and is passed through
 * unchanged. Gemini and Ollama send every call at index 0, each with its id.
 */
function decodeToolCalls(
  toolCalls: unknown,
  open: OpenToolCalls,
): ChatUpstreamEvent[] {
  if (!Array.isArray(toolCalls)) {
    return [];
  }
  const events: ChatUpstreamEvent[] = [];
  for (const entry of toolCalls) {
    const index = num(entry, 'index') ?? 0;
    const fn = prop(entry, 'function');
    const name = str(fn, 'name') || undefined;
    const id = str(entry, 'id') || undefined;
    const args = str(fn, 'arguments') ?? '';
    let call = open.get(index);
    if (!call || isOtherCall(call, id, name, args.length > 0)) {
      if (call?.early) {
        events.push(...announce(index, call));
      }
      call = undefined;
      if (id === undefined && name === undefined) {
        continue;
      }
      call = { id, name, end: new JsonEnd(), early: [] };
      open.set(index, call);
    }
    call.id ??= id;
    call.name ??= name;
    if (call.early && call.name !== undefined) {
      events.push(...announce(index, call));
    }
    if (args.length > 0) {
      call.end.push(args);
      if (call.early) {
        call.early.push(args);
      } else {
        events.push({ type: 'tool_args_delta', index, delta: args });
      }
    }
  }
  return events;
}

/** Announce the calls whose name never came, before the stream ends. */
function announceNameless(open: OpenToolCalls): ChatUpstreamEvent[] {
  return [...open].flatMap(([index, call]) =>
    call.early ? announce(index, call) : [],
  );
}

/**
 * Decode one parsed upstream SSE event into normalized chat events.
 *
 * @param event An event produced by `ProviderAdapter.parseStreamEvent`.
 * @param open The stream's open tool calls; pass the same map for every event
 *   of one stream.
 * @returns The normalized events it implies, in order; empty when the record
 *   carries nothing the client surfaces need.
 */
export function decodeChatStreamEvent(
  event: StreamEvent,
  open: OpenToolCalls = new Map(),
): ChatUpstreamEvent[] {
  if (event.event === 'done' || event.data === '[DONE]') {
    return [...announceNameless(open), { type: 'done' }];
  }
  const data = event.data;
  if (typeof data !== 'object' || data === null) {
    return [];
  }
  const events: ChatUpstreamEvent[] = [];
  const choices = prop(data, 'choices');
  const choice = Array.isArray(choices) ? choices[0] : undefined;
  const delta = prop(choice, 'delta');
  // Some providers send the field empty beside every answer (Task 145).
  const error = prop(data, 'error') || prop(choice, 'error');
  if (!!error || str(choice, 'finish_reason') === 'error') {
    return [
      {
        type: 'error',
        message:
          str(error, 'message') ??
          (typeof error === 'string' ? error : 'unknown error'),
      },
    ];
  }

  // The role marks the opening chunk; ids come from the same record.
  if (str(delta, 'role') !== undefined) {
    events.push({
      type: 'start',
      id: str(data, 'id'),
      model: str(data, 'model'),
    });
  }
  const reasoning =
    str(delta, 'reasoning_content') ?? str(delta, 'reasoning') ?? undefined;
  if (reasoning !== undefined && reasoning.length > 0) {
    events.push({ type: 'reasoning_delta', text: reasoning });
  }
  const content = str(delta, 'content');
  if (content !== undefined && content.length > 0) {
    events.push({ type: 'text_delta', text: content });
  }
  const refusal = str(delta, 'refusal');
  if (refusal !== undefined && refusal.length > 0) {
    events.push({ type: 'refusal_delta', text: refusal });
  }
  events.push(...decodeToolCalls(prop(delta, 'tool_calls'), open));

  const finish = str(choice, 'finish_reason');
  if (finish !== undefined) {
    events.push(...announceNameless(open), { type: 'finish', reason: finish });
  }
  // A usage-bearing trailer chunk carries no choices at all.
  const usage = decodeUsage(prop(data, 'usage'));
  if (usage) {
    events.push({ type: 'usage', usage });
  }
  return events;
}
