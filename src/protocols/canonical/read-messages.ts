/**
 * Reader: an Anthropic Messages request as a canonical request (Task 110).
 */

import type {
  ContentBlock,
  MessageInput,
  ParsedMessagesRequest,
} from '../anthropic/messages-request.js';
import type {
  CanonBinary,
  CanonExtra,
  CanonPart,
  CanonRequest,
  CanonTextPart,
  CanonTool,
  CanonToolChoice,
  CanonTurn,
} from './model.js';

/**
 * Messages controls with no canonical field yet, in the order they are
 * reported. `output_config` (structured output and effort; `output_format`
 * is its earlier name) is among them until Task 125 reads it into
 * `output`: which target can honour a schema is decided by the model
 * catalogue, not here.
 */
const EXTRA_CONTROLS = [
  'output_config',
  'output_format',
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
      if (source) {
        parts.push({ type: 'image', source });
      }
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
      return source ? { type: 'image', source, ...cache } : undefined;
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
    default:
      // A document, a search result, a server tool's record. Documents get
      // their own part type with Task 125.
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
  const extras: CanonExtra[] = EXTRA_CONTROLS.filter(set).map((label) => ({
    label,
    value: raw[label],
  }));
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
    stream: request.stream,
    extras,
  };
}
