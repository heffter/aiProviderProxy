/**
 * Reader: an OpenAI Chat Completions request as a canonical request
 * (Task 110).
 *
 * Every chat message is a turn of its own, in the client's order: a `tool`
 * message is a user turn that holds one tool result, and a `system` or
 * `developer` message is a `system` turn where it stood. Merging turns and
 * hoisting instructions are rules of a target, so the writers do them.
 */

import type { ChatMessage, ParsedChatRequest } from '../openai-chat/request.js';
import {
  binaryFromUrl,
  fileSource,
  type CanonExtra,
  type CanonOutput,
  type CanonPart,
  type CanonRequest,
  type CanonTool,
  type CanonToolChoice,
  type CanonTurn,
} from './model.js';

/**
 * Chat controls with no canonical field, in the order they are reported,
 * with the value that asks for nothing. `null` counts as not sent.
 */
const EXTRA_CONTROLS: ReadonlyArray<{
  field: string;
  neutral?: (value: unknown) => boolean;
}> = [
  { field: 'n', neutral: (v) => v === 1 },
  { field: 'seed' },
  { field: 'logprobs', neutral: (v) => v === false },
  { field: 'top_logprobs' },
  { field: 'logit_bias' },
  { field: 'frequency_penalty', neutral: (v) => v === 0 },
  { field: 'presence_penalty', neutral: (v) => v === 0 },
  { field: 'prediction' },
  { field: 'modalities' },
  { field: 'audio' },
  // Task 144: these were left out without a word.
  { field: 'web_search_options' },
  { field: 'verbosity', neutral: (v) => v === 'medium' },
  {
    field: 'functions',
    neutral: (v) => Array.isArray(v) && v.length === 0,
  },
  {
    field: 'tool_choice',
    neutral: (v) => readToolChoice(v) !== undefined,
  },
];

/** The parts of a message's content; a bare string is one text part. */
function readContent(content: unknown): CanonPart[] {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }];
  }
  if (!Array.isArray(content)) {
    return [];
  }
  const parts: CanonPart[] = [];
  for (const raw of content as unknown[]) {
    if (raw === null || typeof raw !== 'object') {
      continue;
    }
    const part = raw as {
      type?: unknown;
      text?: unknown;
      image_url?: { url?: unknown } | string;
      file?: { file_data?: unknown; filename?: unknown };
    };
    if (part.type === 'text') {
      if (typeof part.text === 'string') {
        parts.push({ type: 'text', text: part.text });
      }
    } else if (part.type === 'image_url') {
      const url =
        typeof part.image_url === 'string'
          ? part.image_url
          : part.image_url?.url;
      if (typeof url === 'string' && url.length > 0) {
        parts.push({ type: 'image', source: binaryFromUrl(url) });
      }
    } else if (part.type === 'file') {
      // Inline bytes come as a data URL; a file known by id has none.
      const source = fileSource(part.file?.file_data);
      const filename = part.file?.filename;
      parts.push({
        type: 'document',
        name: 'file',
        ...(source ? { source } : {}),
        ...(typeof filename === 'string' ? { filename } : {}),
        raw,
      });
    } else {
      // `input_audio`, `refusal`, ...: kept under the client's name.
      parts.push({
        type: 'other',
        name: typeof part.type === 'string' ? part.type : 'content_part',
        raw,
      });
    }
  }
  return parts;
}

function readTurn(message: ChatMessage): CanonTurn {
  const bare = typeof message.content === 'string' ? { bare: true } : {};
  switch (message.role) {
    case 'system':
    case 'developer':
      return { role: 'system', parts: readContent(message.content), ...bare };
    case 'tool':
      return {
        role: 'user',
        parts: [
          {
            type: 'tool_result',
            callId: String(message.tool_call_id ?? ''),
            ...(typeof (message as { name?: unknown }).name === 'string'
              ? { name: (message as { name: string }).name }
              : {}),
            parts: readContent(message.content),
          },
        ],
      };
    case 'assistant': {
      const parts = readContent(message.content);
      const calls = message.tool_calls ?? [];
      for (const call of calls) {
        const c = call as {
          id?: string;
          function?: { name?: string; arguments?: string };
        };
        const text = c.function?.arguments;
        let input: unknown = {};
        try {
          input = JSON.parse(text ?? '{}');
        } catch {
          input = {};
        }
        parts.push({
          type: 'tool_call',
          id: String(c.id ?? ''),
          name: String(c.function?.name ?? ''),
          input,
          ...(typeof text === 'string' ? { argumentsText: text } : {}),
        });
      }
      // With tool calls the turn is no longer one bare string.
      return {
        role: 'assistant',
        parts,
        ...(calls.length === 0 ? bare : {}),
      };
    }
    default:
      return { role: 'user', parts: readContent(message.content), ...bare };
  }
}

function readTools(tools: unknown[] | undefined): CanonTool[] {
  const out: CanonTool[] = [];
  for (const tool of tools ?? []) {
    if (tool === null || typeof tool !== 'object') {
      continue;
    }
    const { type, function: declared } = tool as {
      type?: unknown;
      function?: Record<string, unknown>;
    };
    if (
      declared === undefined &&
      typeof type === 'string' &&
      type !== 'function'
    ) {
      // A custom tool takes free text; it has no schema to send on.
      out.push({ kind: 'vendor', vendor: 'openai_chat', type, raw: tool });
      continue;
    }
    const fn = declared ?? {};
    out.push({
      kind: 'function',
      name: String(fn.name ?? ''),
      ...(typeof fn.description === 'string'
        ? { description: fn.description }
        : {}),
      schema: fn.parameters,
      ...(typeof fn.strict === 'boolean' ? { strict: fn.strict } : {}),
    });
  }
  return out;
}

function readToolChoice(choice: unknown): CanonToolChoice | undefined {
  if (choice === 'auto' || choice === 'required' || choice === 'none') {
    return { mode: choice };
  }
  if (choice !== null && typeof choice === 'object') {
    const c = choice as { type?: string; function?: { name?: string } };
    if (c.type === 'function' && c.function?.name) {
      return { mode: 'tool', name: c.function.name };
    }
  }
  return undefined;
}

/** The schema and what the client says about it, by OpenAI's field names. */
export function schemaFields(
  from: Record<string, unknown> | undefined,
): Pick<CanonOutput, 'schema' | 'name' | 'description' | 'strict'> {
  return {
    ...(from?.schema !== undefined ? { schema: from.schema } : {}),
    ...(typeof from?.name === 'string' ? { name: from.name } : {}),
    ...(typeof from?.description === 'string'
      ? { description: from.description }
      : {}),
    ...(typeof from?.strict === 'boolean' ? { strict: from.strict } : {}),
  };
}

function readOutput(format: unknown): CanonOutput | undefined {
  if (format === undefined || format === null) {
    return undefined;
  }
  const f = format as {
    type?: unknown;
    json_schema?: Record<string, unknown>;
  };
  if (f.type === 'text') {
    // Plain text is what every target gives anyway.
    return undefined;
  }
  const kind =
    f.type === 'json_schema' || f.type === 'json_object' ? f.type : 'other';
  return {
    label: 'response_format',
    kind,
    ...(kind === 'json_schema' ? schemaFields(f.json_schema) : {}),
    raw: format,
  };
}

/**
 * Read a Chat Completions body that was not parsed by the gateway's chat
 * surface (a body handed to a provider adapter) into the canonical model.
 */
export function readChatBody(body: unknown): CanonRequest {
  const raw = (body ?? {}) as Record<string, unknown>;
  const number = (value: unknown): number | undefined =>
    typeof value === 'number' ? value : undefined;
  return readChat({
    model: typeof raw.model === 'string' ? raw.model : '',
    messages: Array.isArray(raw.messages)
      ? (raw.messages as ChatMessage[])
      : [],
    stream: raw.stream === true,
    ...(Array.isArray(raw.tools) ? { tools: raw.tools as unknown[] } : {}),
    toolChoice: raw.tool_choice,
    maxTokens: number(raw.max_tokens),
    temperature: number(raw.temperature),
    topP: number(raw.top_p),
    raw,
  });
}

/** Read a parsed Chat Completions request into the canonical model. */
export function readChat(request: ParsedChatRequest): CanonRequest {
  const raw = request.raw;
  const extras: CanonExtra[] = [];
  for (const { field, neutral } of EXTRA_CONTROLS) {
    const value = raw[field];
    if (value !== undefined && value !== null && !neutral?.(value)) {
      extras.push({ label: field, value });
    }
  }
  const toolChoice = readToolChoice(request.toolChoice);
  const output = readOutput(raw.response_format);
  const effort = raw.reasoning_effort;
  return {
    source: 'openai_chat',
    system: [],
    turns: request.messages.map(readTurn),
    tools: readTools(request.tools),
    ...(toolChoice ? { toolChoice } : {}),
    ...(typeof raw.parallel_tool_calls === 'boolean'
      ? { parallelToolCalls: raw.parallel_tool_calls }
      : {}),
    ...(request.maxTokens !== undefined
      ? { maxOutputTokens: request.maxTokens }
      : {}),
    ...(request.temperature !== undefined
      ? { temperature: request.temperature }
      : {}),
    ...(request.topP !== undefined ? { topP: request.topP } : {}),
    stop: (Array.isArray(raw.stop)
      ? (raw.stop as unknown[])
      : [raw.stop]
    ).filter((s): s is string => typeof s === 'string' && s.length > 0),
    stopLabel: 'stop',
    ...(effort !== undefined && effort !== null
      ? {
          reasoning: {
            label: 'reasoning_effort',
            ...(typeof effort === 'string' ? { effort } : {}),
            raw: effort,
          },
        }
      : {}),
    ...(output ? { output } : {}),
    stream: request.stream,
    extras,
  };
}
