/**
 * Chat Completions to OpenAI Responses bridge for translated hops (Task 75.4).
 *
 * Some OpenAI models accept function tools only through the Responses API:
 * in Chat Completions, gpt-6.x refuses tools with any reasoning effort and
 * refuses `reasoning_effort: "none"` (verified 2026-12-13 against
 * gpt-6.2-sol, gpt-6.2-astra and gpt-6.1-sol). A Messages request routed to
 * such a model is translated to a chat body as usual; this module turns that
 * body into a Responses request, and the Responses reply (JSON or SSE) back
 * into the chat shape, so the existing chat-to-Anthropic path is unchanged.
 *
 * The bridge never asks OpenAI to keep the conversation (`store: false`):
 * every request carries its full history, as the chat path does.
 */

import { sseFrames } from './sse.js';

type Json = Record<string, unknown>;

/**
 * Whether a model goes through the Responses API: it matches one of the
 * patterns, where a trailing `*` matches any rest of the name.
 */
export function usesResponsesApi(
  model: string,
  patterns: readonly string[],
): boolean {
  const m = model.toLowerCase();
  return patterns.some((p) => {
    const q = p.toLowerCase();
    return q.endsWith('*') ? m.startsWith(q.slice(0, -1)) : m === q;
  });
}

function textOf(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return (content as Json[])
      .filter((p) => p?.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text as string)
      .join('');
  }
  return '';
}

/** A chat user message's content as Responses input content. */
function userContent(content: unknown): unknown {
  if (!Array.isArray(content)) {
    return typeof content === 'string' ? content : '';
  }
  const parts = (content as Json[]).flatMap((p): Json[] => {
    if (p?.type === 'text' && typeof p.text === 'string') {
      return [{ type: 'input_text', text: p.text }];
    }
    const url = (p?.image_url as { url?: unknown } | undefined)?.url;
    if (p?.type === 'image_url' && typeof url === 'string') {
      return [{ type: 'input_image', image_url: url }];
    }
    if (p?.type === 'file' && p.file && typeof p.file === 'object') {
      return [{ type: 'input_file', ...(p.file as Json) }];
    }
    return [];
  });
  return parts;
}

/** Map a translated chat body to a Responses request body. */
export function chatToResponsesRequest(chat: Json): Json {
  const input: Json[] = [];
  for (const m of (Array.isArray(chat.messages)
    ? chat.messages
    : []) as Json[]) {
    switch (m.role) {
      case 'system':
      case 'developer':
        input.push({ role: m.role, content: textOf(m.content) });
        break;
      case 'user':
        input.push({ role: 'user', content: userContent(m.content) });
        break;
      case 'assistant': {
        const text = textOf(m.content);
        if (text) {
          input.push({ role: 'assistant', content: text });
        }
        for (const call of (Array.isArray(m.tool_calls)
          ? m.tool_calls
          : []) as Json[]) {
          const fn = (call.function ?? {}) as Json;
          input.push({
            type: 'function_call',
            call_id: String(call.id ?? ''),
            name: String(fn.name ?? ''),
            arguments: typeof fn.arguments === 'string' ? fn.arguments : '{}',
          });
        }
        break;
      }
      case 'tool':
        input.push({
          type: 'function_call_output',
          call_id: String(m.tool_call_id ?? ''),
          output: textOf(m.content),
        });
        break;
    }
  }
  const tools = (Array.isArray(chat.tools) ? chat.tools : []) as Json[];
  const maxTokens = chat.max_completion_tokens ?? chat.max_tokens;
  return {
    model: chat.model,
    input,
    store: false,
    ...(tools.length > 0
      ? {
          tools: tools.map((t) => {
            const fn = (t.function ?? {}) as Json;
            return {
              type: 'function',
              name: fn.name,
              ...(fn.description !== undefined
                ? { description: fn.description }
                : {}),
              parameters: fn.parameters ?? { type: 'object', properties: {} },
              strict: false,
            };
          }),
        }
      : {}),
    ...(chat.tool_choice !== undefined
      ? { tool_choice: responsesToolChoice(chat.tool_choice) }
      : {}),
    ...(typeof maxTokens === 'number' ? { max_output_tokens: maxTokens } : {}),
    ...(typeof chat.temperature === 'number'
      ? { temperature: chat.temperature }
      : {}),
    ...(typeof chat.reasoning_effort === 'string'
      ? { reasoning: { effort: chat.reasoning_effort } }
      : {}),
    ...(chat.parallel_tool_calls !== undefined
      ? { parallel_tool_calls: chat.parallel_tool_calls }
      : {}),
    ...(chat.response_format !== undefined
      ? { text: { format: responsesFormat(chat.response_format) } }
      : {}),
    ...(chat.stream === true ? { stream: true } : {}),
  };
}

/** `response_format` as `text.format`: the schema's fields move up a level. */
function responsesFormat(format: unknown): unknown {
  const f = format as { type?: unknown; json_schema?: Json };
  return f.type === 'json_schema'
    ? { type: 'json_schema', ...f.json_schema }
    : format;
}

function responsesToolChoice(choice: unknown): unknown {
  if (choice && typeof choice === 'object') {
    const name = ((choice as Json).function as Json | undefined)?.name;
    if (typeof name === 'string') {
      return { type: 'function', name };
    }
  }
  return choice;
}

/** Responses usage as chat usage. */
function chatUsage(usage: unknown): Json | undefined {
  if (!usage || typeof usage !== 'object') {
    return undefined;
  }
  const u = usage as {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    input_tokens_details?: { cached_tokens?: number };
    output_tokens_details?: { reasoning_tokens?: number };
  };
  const prompt = u.input_tokens ?? 0;
  const completion = u.output_tokens ?? 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: u.total_tokens ?? prompt + completion,
    ...(u.input_tokens_details?.cached_tokens !== undefined
      ? {
          prompt_tokens_details: {
            cached_tokens: u.input_tokens_details.cached_tokens,
          },
        }
      : {}),
    ...(u.output_tokens_details?.reasoning_tokens !== undefined
      ? {
          completion_tokens_details: {
            reasoning_tokens: u.output_tokens_details.reasoning_tokens,
          },
        }
      : {}),
  };
}

/** The chat finish reason of a finished Responses object. */
function finishReason(response: Json): string {
  const output = (
    Array.isArray(response.output) ? response.output : []
  ) as Json[];
  if (output.some((o) => o.type === 'function_call')) {
    return 'tool_calls';
  }
  if (response.status === 'incomplete') {
    const reason = (response.incomplete_details as Json | undefined)?.reason;
    return reason === 'content_filter' ? 'content_filter' : 'length';
  }
  return 'stop';
}

/** Whether a parsed body is a Responses object. */
export function isResponsesObject(body: unknown): body is Json {
  return (
    !!body && typeof body === 'object' && (body as Json).object === 'response'
  );
}

/** Map a Responses object to a chat completion. */
export function responsesToChatCompletion(response: Json): Json {
  const output = (
    Array.isArray(response.output) ? response.output : []
  ) as Json[];
  let text = '';
  const toolCalls: Json[] = [];
  for (const item of output) {
    if (item.type === 'message') {
      for (const part of (Array.isArray(item.content)
        ? item.content
        : []) as Json[]) {
        if (part.type === 'output_text' && typeof part.text === 'string') {
          text += part.text;
        }
      }
    } else if (item.type === 'function_call') {
      toolCalls.push({
        id: item.call_id,
        type: 'function',
        function: { name: item.name, arguments: item.arguments ?? '' },
      });
    }
  }
  const usage = chatUsage(response.usage);
  return {
    id: response.id,
    object: 'chat.completion',
    created: response.created_at,
    model: response.model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: text.length > 0 ? text : null,
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finishReason(response),
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

function chunk(meta: Json, choice: Json | undefined, usage?: Json): string {
  const data = {
    id: meta.id,
    object: 'chat.completion.chunk',
    created: meta.created,
    model: meta.model,
    choices: choice ? [{ index: 0, finish_reason: null, ...choice }] : [],
    ...(usage ? { usage } : {}),
  };
  return `data: ${JSON.stringify(data)}\n\n`;
}

/** An upstream Responses stream that ended in failure. */
export class ResponsesStreamError extends Error {}

/**
 * Re-encode a Responses SSE stream as a Chat Completions SSE stream: text
 * deltas, function calls (indexed by output position) and their argument
 * deltas, then the finish reason, the usage and `[DONE]`.
 *
 * @throws ResponsesStreamError when the upstream reports a failure.
 */
export async function* responsesSseToChatSse(
  chunks: AsyncIterable<string>,
): AsyncIterable<string> {
  const meta: Json = {};
  for await (const frame of sseFrames(chunks)) {
    const dataStr = frame
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice('data:'.length).trim())
      .join('\n');
    if (dataStr.length === 0 || dataStr === '[DONE]') {
      continue;
    }
    let event: Json;
    try {
      event = JSON.parse(dataStr) as Json;
    } catch {
      continue;
    }
    switch (event.type) {
      case 'response.created': {
        const r = (event.response ?? {}) as Json;
        meta.id = r.id;
        meta.created = r.created_at;
        meta.model = r.model;
        yield chunk(meta, { delta: { role: 'assistant', content: '' } });
        break;
      }
      case 'response.output_text.delta':
        if (typeof event.delta === 'string' && event.delta.length > 0) {
          yield chunk(meta, { delta: { content: event.delta } });
        }
        break;
      case 'response.output_item.added': {
        const item = (event.item ?? {}) as Json;
        if (item.type === 'function_call') {
          yield chunk(meta, {
            delta: {
              tool_calls: [
                {
                  index: event.output_index,
                  id: item.call_id,
                  type: 'function',
                  function: {
                    name: item.name,
                    arguments:
                      typeof item.arguments === 'string' ? item.arguments : '',
                  },
                },
              ],
            },
          });
        }
        break;
      }
      case 'response.function_call_arguments.delta':
        if (typeof event.delta === 'string' && event.delta.length > 0) {
          yield chunk(meta, {
            delta: {
              tool_calls: [
                {
                  index: event.output_index,
                  function: { arguments: event.delta },
                },
              ],
            },
          });
        }
        break;
      case 'response.completed':
      case 'response.incomplete': {
        const r = (event.response ?? {}) as Json;
        yield chunk(meta, { delta: {}, finish_reason: finishReason(r) });
        const usage = chatUsage(r.usage);
        if (usage) {
          yield chunk(meta, undefined, usage);
        }
        yield 'data: [DONE]\n\n';
        return;
      }
      case 'response.failed':
      case 'error': {
        const err =
          (event.type === 'error'
            ? event
            : ((event.response as Json | undefined)?.error as
                Json | undefined)) ?? {};
        throw new ResponsesStreamError(
          `upstream Responses stream failed: ${String(err.message ?? err.code ?? 'unknown error')}`,
        );
      }
    }
  }
}
