/**
 * OpenAI Chat <-> Ollama /api/chat translation (epic AIPP-8, subtask 8.4;
 * FR-PA-OLL-001, FR-TOOLS-001..004). Ported from the legacy src/ollama.ts.
 *
 * Ollama's chat API is close to OpenAI's (messages carry a role and content),
 * so translation is light: sampling controls move under `options`, tool-call
 * arguments cross the object/string boundary (Ollama uses an object; Chat uses a
 * JSON string), and usage comes from `prompt_eval_count` / `eval_count`. The
 * NDJSON stream (one JSON object per line) is translated to
 * `chat.completion.chunk` records.
 */

import { randomUUID } from 'node:crypto';
import { droppedChatControls } from '../../protocols/openai-chat/translate.js';

/** An Ollama /api/chat request body (subset produced by translation). */
export interface OllamaRequestBody {
  model: string;
  messages: OllamaMessage[];
  stream: boolean;
  options?: {
    num_predict?: number;
    temperature?: number;
    top_p?: number;
    stop?: string[];
  };
  tools?: unknown[];
  /** `json`, or a JSON schema the answer must follow. */
  format?: unknown;
}

/** An Ollama request and what the translation could not carry (Task 101). */
export interface OllamaTranslation {
  body: OllamaRequestBody;
  /** `x-aipp-transform` entries, e.g. `tool_choice(dropped)`. */
  transforms: string[];
}

/** The chat controls this translator maps; the rest are declared dropped. */
const MAPPED_CONTROLS: ReadonlySet<string> = new Set([
  'response_format',
  'stop',
]);

const DATA_URL = /^data:[^;,]+;base64,(.*)$/s;

interface OllamaMessage {
  role: string;
  content: string;
  /** Base64 images of the message, without a data URL prefix. */
  images?: string[];
  tool_calls?: Array<{ function: { name: string; arguments: unknown } }>;
  tool_call_id?: string;
}

interface ChatMessageLike {
  role: string;
  content?: unknown;
  tool_calls?: Array<{
    id?: string;
    function?: { name?: string; arguments?: string };
  }>;
  tool_call_id?: string;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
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

/** {@link translateChatToOllama} without the declared losses. */
export function chatToOllamaRequest(body: unknown): OllamaRequestBody {
  return translateChatToOllama(body).body;
}

/**
 * The images of a chat message's content parts in Ollama's form, and the
 * text to add for what Ollama cannot be handed (Task 101). Ollama takes
 * images as base64 next to the text; before, they were left out without a
 * word. It does not fetch a web address, so a remote image stays in the text
 * as its URL. Any other part that is not text is named in `dropped`.
 */
function partsOf(
  content: unknown,
  dropped: Set<string>,
): { images: string[]; notes: string[] } {
  const images: string[] = [];
  const notes: string[] = [];
  for (const raw of Array.isArray(content) ? (content as unknown[]) : []) {
    if (raw === null || typeof raw !== 'object') {
      continue;
    }
    const p = raw as {
      type?: unknown;
      image_url?: { url?: unknown } | string;
    };
    if (p.type === 'text') {
      continue;
    }
    if (p.type !== 'image_url') {
      dropped.add(typeof p.type === 'string' ? p.type : 'content_part');
      continue;
    }
    const url =
      typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
    if (typeof url !== 'string') {
      continue;
    }
    const data = DATA_URL.exec(url);
    if (data) {
      images.push(data[1]);
    } else {
      notes.push(`[image: ${url}]`);
    }
  }
  return { images, notes };
}

/**
 * Translate an OpenAI chat body into an Ollama /api/chat body. What Ollama
 * has no place for is returned as transforms to declare (Task 101).
 */
export function translateChatToOllama(body: unknown): OllamaTranslation {
  const b = (body ?? {}) as {
    model?: string;
    messages?: ChatMessageLike[];
    tools?: unknown[];
    max_tokens?: number;
    temperature?: number;
    top_p?: number;
    stream?: boolean;
    stop?: unknown;
    response_format?: {
      type?: unknown;
      json_schema?: { schema?: unknown };
    } | null;
  };
  const droppedParts = new Set<string>();
  const messages: OllamaMessage[] = (b.messages ?? []).map((message) => {
    const { images, notes } = partsOf(message.content, droppedParts);
    const out: OllamaMessage = {
      role: message.role,
      content: [textOf(message.content), ...notes]
        .filter((s) => s.length > 0)
        .join('\n'),
    };
    if (images.length > 0) {
      out.images = images;
    }
    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      out.tool_calls = message.tool_calls.map((call) => {
        let args: unknown = {};
        try {
          args = JSON.parse(call.function?.arguments ?? '{}');
        } catch {
          args = {};
        }
        return {
          function: {
            name: String(call.function?.name ?? ''),
            arguments: args,
          },
        };
      });
    }
    if (typeof message.tool_call_id === 'string') {
      out.tool_call_id = message.tool_call_id;
    }
    return out;
  });

  const request: OllamaRequestBody = {
    model: String(b.model ?? ''),
    messages,
    stream: b.stream === true,
  };
  const options: NonNullable<OllamaRequestBody['options']> = {};
  if (typeof b.max_tokens === 'number') options.num_predict = b.max_tokens;
  if (typeof b.temperature === 'number') options.temperature = b.temperature;
  if (typeof b.top_p === 'number') options.top_p = b.top_p;
  const stops = (Array.isArray(b.stop) ? b.stop : [b.stop]).filter(
    (s): s is string => typeof s === 'string' && s.length > 0,
  );
  if (stops.length > 0) options.stop = stops;
  if (Object.keys(options).length > 0) request.options = options;
  if (Array.isArray(b.tools) && b.tools.length > 0) request.tools = b.tools;
  const format = b.response_format;
  if (format?.type === 'json_schema' && format.json_schema?.schema) {
    request.format = format.json_schema.schema;
  } else if (format?.type === 'json_object' || format?.type === 'json_schema') {
    request.format = 'json';
  }
  return {
    body: request,
    transforms: [
      ...droppedChatControls(b as Record<string, unknown>, MAPPED_CONTROLS),
      ...[...droppedParts].sort().map((kind) => `${kind}(dropped)`),
    ],
  };
}

/** Map an Ollama done_reason to a chat finish_reason. */
export function ollamaFinishToChat(reason: string | undefined): string {
  return reason === 'length' ? 'length' : 'stop';
}

/** Extract chat usage from Ollama eval counters. */
export function ollamaUsage(body: unknown):
  | {
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
    }
  | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const b = body as { prompt_eval_count?: number; eval_count?: number };
  if (b.prompt_eval_count === undefined && b.eval_count === undefined) {
    return undefined;
  }
  const prompt = b.prompt_eval_count ?? 0;
  const completion = b.eval_count ?? 0;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  };
}

/** Translate an Ollama message's tool_calls into chat tool_calls. */
function ollamaToolCalls(
  toolCalls: unknown,
  idPrefix: string,
): Array<Record<string, unknown>> {
  if (!Array.isArray(toolCalls)) return [];
  return toolCalls.map((call, i) => {
    const c = call as { function?: { name?: string; arguments?: unknown } };
    const args = c.function?.arguments;
    return {
      id: `${idPrefix}_${i}`,
      type: 'function',
      function: {
        name: String(c.function?.name ?? ''),
        arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
      },
    };
  });
}

/** Translate an Ollama /api/chat response into a chat.completion object. */
export function ollamaResponseToChat(
  body: unknown,
  model: string,
  id: string,
  created: number,
): Record<string, unknown> {
  const b = (body ?? {}) as {
    message?: { content?: string; tool_calls?: unknown };
    done_reason?: string;
  };
  const toolCalls = ollamaToolCalls(b.message?.tool_calls, id);
  const message: Record<string, unknown> = { role: 'assistant' };
  const content = b.message?.content ?? '';
  if (toolCalls.length > 0) {
    message.content = content.length > 0 ? content : null;
    message.tool_calls = toolCalls;
  } else {
    message.content = content;
  }
  const finishReason =
    toolCalls.length > 0 ? 'tool_calls' : ollamaFinishToChat(b.done_reason);

  const obj: Record<string, unknown> = {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
  };
  const usage = ollamaUsage(body);
  if (usage) obj.usage = usage;
  return obj;
}

/**
 * Translate one NDJSON Ollama stream line into a chat.completion.chunk data.
 *
 * Ollama sends each tool call whole, in one line; it becomes a complete chat
 * tool call under an id from `newCallId`, since Ollama gives none and two
 * calls in separate lines must not share one. The last line (`done`) carries
 * the token counts of the whole answer, which become the chunk's usage
 * (Task 98). Before, both were dropped: a streamed tool call never reached
 * the client, and a streamed answer was recorded with no tokens.
 */
export function ollamaChunkToChat(
  line: string,
  newCallId: () => string = () => `call_${randomUUID().replace(/-/g, '')}`,
): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const p = parsed as {
    message?: { content?: string; tool_calls?: unknown };
    done?: boolean;
    done_reason?: string;
  };
  const content = p.message?.content ?? '';
  const toolCalls = Array.isArray(p.message?.tool_calls)
    ? (p.message.tool_calls as unknown[]).map((call, index) => {
        const c = call as { function?: { name?: string; arguments?: unknown } };
        const args = c.function?.arguments;
        return {
          index,
          id: newCallId(),
          type: 'function',
          function: {
            name: String(c.function?.name ?? ''),
            arguments:
              typeof args === 'string' ? args : JSON.stringify(args ?? {}),
          },
        };
      })
    : [];
  const delta: Record<string, unknown> = {};
  if (content.length > 0) delta.content = content;
  if (toolCalls.length > 0) delta.tool_calls = toolCalls;
  const chunk: Record<string, unknown> = {
    object: 'chat.completion.chunk',
    choices: [
      {
        index: 0,
        delta,
        // A call in an earlier line with a plain stop here is still a tool
        // turn; the stream translators settle that from the calls they saw.
        finish_reason: p.done
          ? toolCalls.length > 0
            ? 'tool_calls'
            : ollamaFinishToChat(p.done_reason)
          : null,
      },
    ],
  };
  const usage = p.done ? ollamaUsage(parsed) : undefined;
  if (usage) chunk.usage = usage;
  return chunk;
}
