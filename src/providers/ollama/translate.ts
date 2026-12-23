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
import {
  PARALLEL_CALLS_TRANSFORM,
  REMOTE_IMAGE_TRANSFORM,
  textOfParts,
  vendorToolTransforms,
  type CanonPart,
  type CanonRequest,
} from '../../protocols/canonical/model.js';
import { flattenToolResults } from '../../protocols/canonical/normalize.js';
import { readChatBody } from '../../protocols/canonical/read-chat.js';
import {
  readChatFinish,
  readChatUsage,
} from '../../protocols/canonical/read-response.js';
import type { CanonResponse } from '../../protocols/canonical/response.js';
import { writeChatCompletion } from '../../protocols/canonical/write-response.js';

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

interface OllamaMessage {
  role: string;
  content: string;
  /** Base64 images of the message, without a data URL prefix. */
  images?: string[];
  tool_calls?: Array<{ function: { name: string; arguments: unknown } }>;
  tool_call_id?: string;
}

/** {@link translateChatToOllama} without the declared losses. */
export function chatToOllamaRequest(body: unknown): OllamaRequestBody {
  return translateChatToOllama(body).body;
}

/**
 * Translate an OpenAI chat body into an Ollama /api/chat body: the Chat
 * reader, then {@link writeOllama} (Task 110, D-024).
 */
export function translateChatToOllama(body: unknown): OllamaTranslation {
  const canon = readChatBody(body);
  return writeOllama(
    canon,
    String((body as { model?: unknown } | null)?.model ?? ''),
  );
}

/**
 * What a turn says in Ollama's form (Task 101): its text, its images as
 * base64 next to the text, and a note for what Ollama cannot be handed. It
 * does not fetch a web address, so a remote image stays in the text as its
 * URL. Any other part is named in `dropped`.
 */
function said(
  parts: readonly CanonPart[],
  dropped: Set<string>,
): { content: string; images: string[]; imageAsText: boolean } {
  const images: string[] = [];
  const notes: string[] = [];
  for (const part of parts) {
    if (part.type === 'image') {
      if (part.source.kind === 'base64') {
        images.push(part.source.data);
      } else {
        notes.push(`[image: ${part.source.url}]`);
      }
    } else if (part.type === 'document' || part.type === 'other') {
      // Reasoning of an earlier turn is left out as well; the continuation
      // guard declares that (Task 38).
      dropped.add(part.name);
    }
  }
  return {
    content: [textOfParts(parts), ...notes]
      .filter((s) => s.length > 0)
      .join('\n'),
    images,
    imageAsText: notes.length > 0,
  };
}

/**
 * Write a canonical request as an Ollama /api/chat body (Task 110).
 *
 * Ollama's chat API is close to OpenAI's: instructions are `system`
 * messages, a tool result is a `tool` message of text (see
 * `flattenToolResults`), tool-call arguments are an object, sampling
 * controls stand under `options`. What Ollama has no place for is returned
 * as transforms to declare (Task 101).
 * @param model The model id Ollama takes.
 */
export function writeOllama(
  source: CanonRequest,
  model: string,
): OllamaTranslation {
  const flat = flattenToolResults(source);
  const canon = flat.request;
  const dropped = new Set<string>();
  let remoteImage = false;
  const messages: OllamaMessage[] = [];
  if (canon.system.length > 0) {
    messages.push({
      role: 'system',
      content: canon.system.map((part) => part.text).join('\n'),
    });
  }
  for (const turn of canon.turns) {
    const own: CanonPart[] = [];
    for (const part of turn.parts) {
      if (part.type === 'tool_result') {
        messages.push({
          role: 'tool',
          content: textOfParts(part.parts, '\n'),
          tool_call_id: part.callId,
        });
      } else {
        own.push(part);
      }
    }
    if (own.length === 0 && !turn.bare) {
      continue;
    }
    const { content, images, imageAsText } = said(own, dropped);
    remoteImage ||= imageAsText;
    const message: OllamaMessage = { role: turn.role, content };
    if (images.length > 0) {
      message.images = images;
    }
    const calls = own.filter((p) => p.type === 'tool_call');
    if (calls.length > 0) {
      message.tool_calls = calls.map((call) => ({
        function: { name: call.name, arguments: call.input ?? {} },
      }));
    }
    messages.push(message);
  }
  const request: OllamaRequestBody = {
    model,
    messages,
    stream: canon.stream,
  };
  const options: NonNullable<OllamaRequestBody['options']> = {};
  if (canon.maxOutputTokens !== undefined) {
    options.num_predict = canon.maxOutputTokens;
  }
  if (canon.temperature !== undefined) options.temperature = canon.temperature;
  if (canon.topP !== undefined) options.top_p = canon.topP;
  if (canon.stop.length > 0) options.stop = canon.stop;
  if (Object.keys(options).length > 0) request.options = options;
  const tools = canon.tools.flatMap((tool) =>
    tool.kind === 'function'
      ? [
          {
            type: 'function',
            function: {
              name: tool.name,
              ...(tool.description !== undefined
                ? { description: tool.description }
                : {}),
              parameters: tool.schema,
            },
          },
        ]
      : [],
  );
  if (tools.length > 0) request.tools = tools;
  const output = canon.output;
  if (output?.kind === 'json_schema' && output.schema) {
    request.format = output.schema;
  } else if (output?.kind === 'json_object' || output?.kind === 'json_schema') {
    request.format = 'json';
  }
  const choice = canon.toolChoice;
  return {
    body: request,
    transforms: [
      ...flat.moved,
      ...(remoteImage ? [REMOTE_IMAGE_TRANSFORM] : []),
      ...vendorToolTransforms(canon.tools),
      ...(canon.topK !== undefined ? ['top_k(dropped)'] : []),
      ...(output?.kind === 'other' ? [`${output.label}(dropped)`] : []),
      ...canon.extras.map((extra) => `${extra.label}(dropped)`),
      ...(canon.reasoning ? [`${canon.reasoning.label}(dropped)`] : []),
      // Ollama lets the model decide; any other choice is not carried.
      ...(choice && choice.mode !== 'auto' ? ['tool_choice(dropped)'] : []),
      ...(canon.parallelToolCalls === false ? [PARALLEL_CALLS_TRANSFORM] : []),
      ...[...dropped].sort().map((kind) => `${kind}(dropped)`),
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

/** Read a complete Ollama answer into the canonical response (Task 131). */
export function readOllamaResponse(
  body: unknown,
  toolIdPrefix: string,
): CanonResponse {
  const b = (body ?? {}) as {
    message?: { content?: string; tool_calls?: unknown };
    done_reason?: string;
  };
  const content = b.message?.content ?? '';
  const calls = Array.isArray(b.message?.tool_calls)
    ? (b.message.tool_calls as Array<{
        function?: { name?: string; arguments?: unknown };
      }>)
    : [];
  const usage = readChatUsage(ollamaUsage(body));
  return {
    parts: [
      ...(content.length > 0 ? [{ type: 'text' as const, text: content }] : []),
      ...calls.map((call, i) => {
        const args = call.function?.arguments;
        return {
          type: 'tool_call' as const,
          id: `${toolIdPrefix}_${i}`,
          name: String(call.function?.name ?? ''),
          argumentsText:
            typeof args === 'string' ? args : JSON.stringify(args ?? {}),
        };
      }),
    ],
    stop:
      calls.length > 0
        ? 'tool_calls'
        : readChatFinish(ollamaFinishToChat(b.done_reason)),
    ...(usage ? { usage } : {}),
  };
}

/** Translate an Ollama /api/chat response into a chat.completion object. */
export function ollamaResponseToChat(
  body: unknown,
  model: string,
  id: string,
  created: number,
): Record<string, unknown> {
  return writeChatCompletion(readOllamaResponse(body, id), {
    id,
    created,
    model,
  });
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
