/**
 * Reader: an Anthropic Messages request as a canonical request (Task 110).
 */

import type {
  ContentBlock,
  MessageInput,
  ParsedMessagesRequest,
} from '../anthropic/messages-request.js';
import {
  fileSource,
  type CanonBinary,
  type CanonDocumentPart,
  type CanonExtra,
  type CanonOutput,
  type CanonPart,
  type CanonRequest,
  type CanonTextPart,
  type CanonTool,
  type CanonToolChoice,
  type CanonTurn,
} from './model.js';

/**
 * Messages controls with no canonical field, in the order they are
 * reported after what is left of `output_config`.
 */
const EXTRA_CONTROLS = [
  'context_management',
  'mcp_servers',
  'container',
] as const;

const isBlock = (value: unknown): value is ContentBlock =>
  value !== null && typeof value === 'object';

const cacheOf = (block: ContentBlock): { cache?: true } =>
  'cache_control' in block ? { cache: true } : {};

/** The bytes of an image block, when it carries any. */
function imageSource(block: ContentBlock): CanonBinary | undefined {
  const source = block.source as
    | { type?: string; data?: string; media_type?: string; url?: string }
    | undefined;
  if (source?.data) {
    return {
      kind: 'base64',
      data: source.data,
      ...(source.media_type ? { mediaType: source.media_type } : {}),
    };
  }
  if (source?.type === 'url' && typeof source.url === 'string') {
    return { kind: 'url', url: source.url };
  }
  return undefined;
}

/** A document block, such as a PDF. */
function readDocument(block: ContentBlock): CanonDocumentPart {
  const source = block.source as
    | { type?: unknown; data?: unknown; media_type?: unknown; url?: unknown }
    | null
    | undefined;
  // Plain text, nested content and a file id have no bytes to pass on.
  const binary: CanonBinary | undefined =
    source?.type === 'base64' &&
    typeof source.data === 'string' &&
    typeof source.media_type === 'string'
      ? { kind: 'base64', data: source.data, mediaType: source.media_type }
      : source?.type === 'url'
        ? fileSource(source.url)
        : undefined;
  return {
    type: 'document',
    name: 'document',
    ...(binary ? { source: binary } : {}),
    ...(typeof block.title === 'string' ? { filename: block.title } : {}),
    raw: block,
  };
}

/**
 * The output format: `output_config.format`, or `output_format`, its
 * earlier name. The rest of `output_config` (the effort) is an extra,
 * named so that it is told apart from a format that was carried.
 */
function readOutput(raw: Record<string, unknown>): {
  output?: CanonOutput;
  extras: CanonExtra[];
} {
  const config = raw.output_config as
    Record<string, unknown> | null | undefined;
  const nested = config?.format ?? undefined;
  const format = nested ?? raw.output_format ?? undefined;
  const extras: CanonExtra[] = [];
  if (config && nested === undefined) {
    extras.push({ label: 'output_config', value: config });
  } else if (config) {
    for (const [key, value] of Object.entries(config)) {
      if (key !== 'format' && value !== undefined && value !== null) {
        extras.push({ label: `output_config.${key}`, value });
      }
    }
  }
  if (format === undefined) {
    return { extras };
  }
  const f = format as { type?: unknown; schema?: unknown };
  const schema = f.type === 'json_schema' && f.schema !== undefined;
  return {
    output: {
      label: nested === undefined ? 'output_format' : 'output_config',
      kind: schema ? 'json_schema' : 'other',
      ...(schema ? { schema: f.schema } : {}),
      raw: format,
    },
    extras,
  };
}

/** The content of a tool result as parts. */
function resultParts(content: unknown): CanonPart[] {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }];
  }
  if (!Array.isArray(content)) {
    return content === undefined || content === null
      ? []
      : [{ type: 'other', name: 'content', raw: content }];
  }
  const parts: CanonPart[] = [];
  for (const item of content as unknown[]) {
    if (!isBlock(item)) {
      continue;
    }
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push({ type: 'text', text: item.text });
    } else if (item.type === 'image') {
      const source = imageSource(item);
      parts.push(
        source
          ? { type: 'image', source }
          : { type: 'other', name: 'image', raw: item },
      );
    } else if (item.type === 'document') {
      parts.push(readDocument(item));
    } else {
      parts.push({ type: 'other', name: String(item.type), raw: item });
    }
  }
  return parts;
}

function readBlock(block: ContentBlock): CanonPart | undefined {
  const cache = cacheOf(block);
  switch (block.type) {
    case 'text':
      return typeof block.text === 'string'
        ? { type: 'text', text: block.text, ...cache }
        : undefined;
    case 'image': {
      const source = imageSource(block);
      // An image known by a file id is declared as left out (Task 144): the
      // model would answer as if there had been none.
      return source
        ? { type: 'image', source, ...cache }
        : { type: 'other', name: 'image', raw: block, ...cache };
    }
    case 'tool_use':
      return {
        type: 'tool_call',
        id: String(block.id ?? ''),
        name: String(block.name ?? ''),
        input: block.input ?? {},
        ...cache,
      };
    case 'tool_result':
      return {
        type: 'tool_result',
        callId: String(block.tool_use_id ?? ''),
        parts: resultParts(block.content),
        ...(block.is_error === true ? { isError: true } : {}),
        ...cache,
      };
    case 'thinking':
    case 'redacted_thinking':
      return {
        type: 'thinking',
        name: block.type,
        issuer: 'anthropic_messages',
        raw: block,
        ...cache,
      };
    case 'document':
      return { ...readDocument(block), ...cache };
    default:
      // A search result, a server tool's record.
      return { type: 'other', name: block.type, raw: block, ...cache };
  }
}

function readTurn(message: MessageInput): CanonTurn {
  if (typeof message.content === 'string') {
    return {
      role: message.role,
      parts: [{ type: 'text', text: message.content }],
      bare: true,
    };
  }
  const parts: CanonPart[] = [];
  for (const block of message.content) {
    const part = readBlock(block);
    if (part) {
      parts.push(part);
    }
  }
  return { role: message.role, parts };
}

function readSystem(system: unknown): CanonTextPart[] {
  if (typeof system === 'string') {
    return [{ type: 'text', text: system }];
  }
  if (!Array.isArray(system)) {
    return [];
  }
  const parts: CanonTextPart[] = [];
  let cached = false;
  for (const block of system as unknown[]) {
    if (!isBlock(block)) {
      continue;
    }
    cached ||= 'cache_control' in block;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push({ type: 'text', text: block.text, ...cacheOf(block) });
    }
  }
  // A cache hint on a block that is not text still counts as asked for.
  if (cached && parts.length > 0 && !parts.some((p) => p.cache)) {
    parts[parts.length - 1] = { ...parts[parts.length - 1], cache: true };
  }
  return parts;
}

function readTools(tools: unknown[] | undefined): CanonTool[] {
  const out: CanonTool[] = [];
  for (const tool of tools ?? []) {
    if (tool === null || typeof tool !== 'object') {
      continue;
    }
    const t = tool as Record<string, unknown>;
    // A client's own tool has no `type`, or `custom`. Any other type is a
    // tool Anthropic defines or runs itself.
    if (typeof t.type === 'string' && t.type !== 'custom') {
      out.push({
        kind: 'vendor',
        vendor: 'anthropic_messages',
        type: t.type,
        raw: t,
      });
      continue;
    }
    out.push({
      kind: 'function',
      name: String(t.name ?? ''),
      ...(typeof t.description === 'string'
        ? { description: t.description }
        : {}),
      schema: t.input_schema,
      ...('cache_control' in t ? { cache: true } : {}),
    });
  }
  return out;
}

function readToolChoice(choice: unknown): CanonToolChoice | undefined {
  if (!choice || typeof choice !== 'object') {
    return undefined;
  }
  const c = choice as { type?: string; name?: string };
  if (c.type === 'auto') return { mode: 'auto' };
  if (c.type === 'any') return { mode: 'required' };
  if (c.type === 'none') return { mode: 'none' };
  if (c.type === 'tool' && c.name) return { mode: 'tool', name: c.name };
  return undefined;
}

/** Read a parsed Messages request into the canonical model. */
export function readMessages(request: ParsedMessagesRequest): CanonRequest {
  const raw = request.raw;
  const set = (field: string): boolean =>
    raw[field] !== undefined && raw[field] !== null;
  const { output, extras } = readOutput(raw);
  extras.push(
    ...EXTRA_CONTROLS.filter(set).map((label) => ({
      label,
      value: raw[label],
    })),
  );
  const toolChoice = readToolChoice(raw.tool_choice);
  const thinkingType = (raw.thinking as { type?: unknown } | null | undefined)
    ?.type;
  const noParallel =
    (raw.tool_choice as { disable_parallel_tool_use?: unknown } | undefined)
      ?.disable_parallel_tool_use === true;
  return {
    source: 'anthropic_messages',
    system: readSystem(request.system),
    turns: request.messages.map(readTurn),
    tools: readTools(request.tools),
    ...(toolChoice ? { toolChoice } : {}),
    ...(noParallel ? { parallelToolCalls: false } : {}),
    maxOutputTokens: request.max_tokens,
    ...(typeof raw.temperature === 'number'
      ? { temperature: raw.temperature }
      : {}),
    ...(typeof raw.top_p === 'number' ? { topP: raw.top_p } : {}),
    ...(set('top_k') ? { topK: raw.top_k as number } : {}),
    stop: (Array.isArray(raw.stop_sequences)
      ? (raw.stop_sequences as unknown[])
      : []
    ).filter((s): s is string => typeof s === 'string' && s.length > 0),
    stopLabel: 'stop_sequences',
    // `thinking: { type: 'disabled' }` asks for nothing. The label is not
    // the field's name, because `thinking(dropped)` already says that
    // thinking blocks of an earlier turn were left out (Task 38).
    ...(thinkingType === 'enabled' || thinkingType === 'adaptive'
      ? { reasoning: { label: 'thinking_control', raw: raw.thinking } }
      : {}),
    ...(output ? { output } : {}),
    stream: request.stream,
    extras,
  };
}
