/**
 * Anthropic <-> OpenAI translation (epic AIPP-6, subtask 6.4; FR-ANTH, FR-TOOLS).
 *
 * The Messages surface accepts Anthropic requests and, when routed to an
 * OpenAI-style upstream, translates the request to Chat Completions and the
 * response back to an Anthropic message. Tools are mapped in both directions;
 * Anthropic thinking blocks and cache_control directives are dropped for OpenAI
 * upstreams (unsupported), which is recorded so the caller can surface it.
 *
 * Tool results (Task 97): a chat upstream requires every `tool` message
 * directly after the assistant message that made the calls, so the tool
 * messages of a user turn are emitted before its text. A `tool` message holds
 * text only, so images in a tool result move to the user message that
 * follows, and the move is declared. Tools that Anthropic defines or runs
 * itself (web search, bash, computer use) have no function schema and are
 * never sent to a chat upstream; the gateway keeps such requests off
 * translated routes.
 */

import type {
  ContentBlock,
  MessageInput,
  ParsedMessagesRequest,
} from './messages-request.js';

/** An OpenAI Chat Completions request body (subset produced by translation). */
export interface OpenAIChatBody {
  model: string;
  messages: OpenAIMessage[];
  max_tokens: number;
  stream: boolean;
  temperature?: number;
  top_p?: number;
  stop?: string[];
  tools?: OpenAITool[];
  tool_choice?: unknown;
  parallel_tool_calls?: boolean;
}

/**
 * Messages request controls Chat Completions has no place for (Tasks 99 and
 * 101); a request that sets one has it declared as dropped. `output_config`
 * (structured output; `output_format` is its earlier name) is among them
 * because the OpenAI-compatible providers differ in which `response_format`
 * they accept, and the gateway has no capability record to choose by yet.
 */
const MESSAGES_ONLY_CONTROLS = [
  'top_k',
  'output_config',
  'output_format',
  'context_management',
  'mcp_servers',
  'container',
] as const;

/** The most stop strings a Chat Completions request may carry. */
export const CHAT_MAX_STOP = 4;

export interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | OpenAIContentPart[] | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

export interface OpenAIContentPart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: { url: string };
}

export interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface OpenAITool {
  type: 'function';
  function: { name: string; description?: string; parameters?: unknown };
}

/** Result of translating a request, with notes about dropped features. */
export interface TranslatedRequest {
  body: OpenAIChatBody;
  droppedThinking: boolean;
  droppedCacheControl: boolean;
  /** Types of the Anthropic-defined tools left out of `body.tools`. */
  droppedAnthropicTools: string[];
  /** Changes to declare in `x-aipp-transform`, beyond the protocol change. */
  transforms: string[];
}

/** Declared when a tool result's images were moved to the user message. */
export const TOOL_RESULT_IMAGES_TRANSFORM = 'tool_result_images(moved)';
/** Declared when Anthropic-defined tools were left out of the request. */
export const ANTHROPIC_TOOLS_TRANSFORM = 'anthropic_tools(dropped)';
/** Starts the text of a tool result the client marked `is_error`. */
export const TOOL_ERROR_PREFIX = '[tool error] ';
/** Stands in a tool message for images that moved to the user message. */
export const TOOL_IMAGE_NOTE = '[image attached in the following user message]';

interface TranslateNotes {
  droppedThinking: boolean;
  droppedCacheControl: boolean;
  movedToolResultImages: boolean;
  /** Types of content blocks chat cannot carry (document, search_result...). */
  droppedBlocks: Set<string>;
}

/**
 * The `type` of each tool Anthropic defines itself: server tools it runs
 * (`web_search_20250305`, `code_execution_...`) and client tools whose schema
 * only it knows (`bash_20250124`, `computer_...`). A client's own tool has no
 * `type` or `custom`. None of these can be offered to another vendor's model
 * as a function, because there is no schema to send and nobody to run them.
 */
export function anthropicDefinedTools(tools: unknown): string[] {
  if (!Array.isArray(tools)) {
    return [];
  }
  return tools
    .filter(
      (t): t is Record<string, unknown> => t !== null && typeof t === 'object',
    )
    .filter((t) => typeof t.type === 'string' && t.type !== 'custom')
    .map((t) => t.type as string);
}

/** An Anthropic image block as a chat image part, when it carries one. */
function imagePart(block: ContentBlock): OpenAIContentPart | undefined {
  const source = block.source as
    | { type?: string; data?: string; media_type?: string; url?: string }
    | undefined;
  if (source?.data) {
    return {
      type: 'image_url',
      image_url: {
        url: `data:${source.media_type ?? 'image/png'};base64,${source.data}`,
      },
    };
  }
  if (source?.type === 'url' && typeof source.url === 'string') {
    return { type: 'image_url', image_url: { url: source.url } };
  }
  return undefined;
}

/**
 * A tool result as chat can carry it: the text for the `tool` message and
 * the images, which a `tool` message cannot hold. Text blocks are joined; a
 * block of another kind is kept as JSON so nothing disappears silently.
 */
function toolResultContent(block: ContentBlock): {
  text: string;
  images: OpenAIContentPart[];
} {
  const images: OpenAIContentPart[] = [];
  const texts: string[] = [];
  const content = block.content;
  if (typeof content === 'string') {
    texts.push(content);
  } else if (Array.isArray(content)) {
    for (const part of content as unknown[]) {
      if (part === null || typeof part !== 'object') {
        continue;
      }
      const p = part as ContentBlock;
      if (p.type === 'text' && typeof p.text === 'string') {
        texts.push(p.text);
      } else if (p.type === 'image') {
        const image = imagePart(p);
        if (image) {
          images.push(image);
        }
      } else {
        texts.push(JSON.stringify(p));
      }
    }
  } else if (content !== undefined && content !== null) {
    texts.push(JSON.stringify(content));
  }
  if (images.length > 0) {
    texts.push(TOOL_IMAGE_NOTE);
  }
  const text = texts.join('\n');
  // Chat has no error flag on a tool message; the model must still be told.
  return {
    text:
      block.is_error === true ? `${TOOL_ERROR_PREFIX}${text}`.trimEnd() : text,
    images,
  };
}

function systemToText(system: unknown): string | undefined {
  if (typeof system === 'string') {
    return system;
  }
  if (Array.isArray(system)) {
    return system
      .filter((b): b is ContentBlock => b !== null && typeof b === 'object')
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('\n');
  }
  return undefined;
}

function hasCacheControl(blocks: ContentBlock[]): boolean {
  return blocks.some((b) => 'cache_control' in b);
}

function translateMessage(
  message: MessageInput,
  notes: TranslateNotes,
): OpenAIMessage[] {
  if (typeof message.content === 'string') {
    return [{ role: message.role, content: message.content }];
  }

  const blocks = message.content;
  if (hasCacheControl(blocks)) {
    notes.droppedCacheControl = true;
  }

  const parts: OpenAIContentPart[] = [];
  const toolCalls: OpenAIToolCall[] = [];
  const toolMessages: OpenAIMessage[] = [];
  // Images taken out of tool results; they lead the user message below.
  const toolImages: OpenAIContentPart[] = [];

  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string') {
          parts.push({ type: 'text', text: block.text });
        }
        break;
      case 'image': {
        const image = imagePart(block);
        if (image) {
          parts.push(image);
        }
        break;
      }
      case 'tool_use':
        toolCalls.push({
          id: String(block.id ?? ''),
          type: 'function',
          function: {
            name: String(block.name ?? ''),
            arguments: JSON.stringify(block.input ?? {}),
          },
        });
        break;
      case 'tool_result': {
        const result = toolResultContent(block);
        toolMessages.push({
          role: 'tool',
          tool_call_id: String(block.tool_use_id ?? ''),
          content: result.text,
        });
        toolImages.push(...result.images);
        break;
      }
      case 'thinking':
      case 'redacted_thinking':
        notes.droppedThinking = true;
        break;
      default:
        // No chat equivalent (a document, a search result, a server tool's
        // record): left out, and reported so it is not silent (Task 99).
        notes.droppedBlocks.add(block.type);
        break;
    }
  }

  if (toolImages.length > 0) {
    notes.movedToolResultImages = true;
    parts.unshift(...toolImages);
  }

  // Tool messages first: a chat upstream answers 400 when anything stands
  // between an assistant's tool_calls and their results, and Claude Code
  // sends reminder text in the same user turn as the results.
  const out: OpenAIMessage[] = [...toolMessages];
  if (parts.length > 0 || toolCalls.length > 0) {
    const msg: OpenAIMessage = { role: message.role };
    if (parts.length > 0) {
      msg.content =
        parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts;
    }
    if (toolCalls.length > 0) {
      msg.tool_calls = toolCalls;
    }
    out.push(msg);
  }
  return out;
}

function translateTools(
  tools: unknown[] | undefined,
): OpenAITool[] | undefined {
  if (!tools) {
    return undefined;
  }
  return tools
    .filter(
      (t): t is Record<string, unknown> => t !== null && typeof t === 'object',
    )
    .filter((t) => typeof t.type !== 'string' || t.type === 'custom')
    .map((t) => ({
      type: 'function' as const,
      function: {
        name: String(t.name ?? ''),
        description:
          typeof t.description === 'string' ? t.description : undefined,
        parameters: t.input_schema,
      },
    }));
}

function translateToolChoice(choice: unknown): unknown {
  if (!choice || typeof choice !== 'object') {
    return undefined;
  }
  const c = choice as { type?: string; name?: string };
  if (c.type === 'auto') {
    return 'auto';
  }
  if (c.type === 'any') {
    return 'required';
  }
  if (c.type === 'none') {
    return 'none';
  }
  if (c.type === 'tool' && c.name) {
    return { type: 'function', function: { name: c.name } };
  }
  return undefined;
}

/** Translate an Anthropic Messages request to an OpenAI Chat Completions body. */
export function anthropicToOpenAIRequest(
  request: ParsedMessagesRequest,
  model: string,
): TranslatedRequest {
  const notes: TranslateNotes = {
    droppedThinking: false,
    droppedCacheControl: false,
    movedToolResultImages: false,
    droppedBlocks: new Set<string>(),
  };
  const messages: OpenAIMessage[] = [];

  if (
    Array.isArray(request.system) &&
    request.system.some(
      (b) => b !== null && typeof b === 'object' && 'cache_control' in b,
    )
  ) {
    notes.droppedCacheControl = true;
  }

  const systemText = systemToText(request.system);
  if (systemText) {
    messages.push({ role: 'system', content: systemText });
  }
  for (const message of request.messages) {
    messages.push(...translateMessage(message, notes));
  }

  const raw = request.raw;
  const stops = (
    Array.isArray(raw.stop_sequences) ? (raw.stop_sequences as unknown[]) : []
  ).filter((s): s is string => typeof s === 'string' && s.length > 0);
  const noParallel =
    (raw.tool_choice as { disable_parallel_tool_use?: unknown } | undefined)
      ?.disable_parallel_tool_use === true;
  const droppedAnthropicTools = anthropicDefinedTools(request.tools);
  const tools = translateTools(request.tools);
  const body: OpenAIChatBody = {
    model,
    messages,
    max_tokens: request.max_tokens,
    stream: request.stream,
    ...(typeof raw.temperature === 'number'
      ? { temperature: raw.temperature }
      : {}),
    ...(typeof raw.top_p === 'number' ? { top_p: raw.top_p } : {}),
    ...(stops.length > 0 ? { stop: stops.slice(0, CHAT_MAX_STOP) } : {}),
    // An empty tools array is itself a 400 at some upstreams.
    ...(tools && tools.length > 0 ? { tools } : {}),
    // A choice without tools is a 400; it goes when every tool was dropped.
    ...(tools &&
    tools.length > 0 &&
    translateToolChoice(raw.tool_choice) !== undefined
      ? { tool_choice: translateToolChoice(raw.tool_choice) }
      : {}),
    ...(tools && tools.length > 0 && noParallel
      ? { parallel_tool_calls: false }
      : {}),
  };

  return {
    body,
    droppedThinking: notes.droppedThinking,
    droppedCacheControl: notes.droppedCacheControl,
    droppedAnthropicTools,
    transforms: [
      ...(notes.movedToolResultImages ? [TOOL_RESULT_IMAGES_TRANSFORM] : []),
      ...(droppedAnthropicTools.length > 0 ? [ANTHROPIC_TOOLS_TRANSFORM] : []),
      // Controls chat has no place for (Task 99).
      ...MESSAGES_ONLY_CONTROLS.filter(
        (field) => raw[field] !== undefined && raw[field] !== null,
      ).map((field) => `${field}(dropped)`),
      ...(stops.length > CHAT_MAX_STOP ? ['stop_sequences(truncated)'] : []),
      ...[...notes.droppedBlocks].sort().map((type) => `${type}(dropped)`),
    ],
  };
}

/** Map an OpenAI finish_reason to an Anthropic stop_reason. */
export function openAIFinishToAnthropicStop(
  finish: string | undefined,
): string {
  switch (finish) {
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'content_filter':
      // As the stream translator does. It was 'stop_sequence', which tells
      // the client one of its own stop strings ended the answer (Task 98).
      return 'refusal';
    case 'stop':
    default:
      return 'end_turn';
  }
}

/** An Anthropic message response (subset produced by translation). */
export interface AnthropicMessageResponse {
  id: string;
  type: 'message';
  role: 'assistant';
  model: string;
  content: ContentBlock[];
  stop_reason: string;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number;
  };
}

/**
 * Anthropic usage from a chat upstream's counts (Task 53).
 *
 * A chat `prompt_tokens` includes cached tokens; an Anthropic client reads
 * `input_tokens` without cache reads and adds `cache_read_input_tokens` on
 * top. Passing the prompt count through would make Claude Code count cached
 * tokens twice, and dropping the cached count would hide cache savings.
 *
 * @param promptTokens - The chat prompt count, cached tokens included.
 * @param completionTokens - The chat completion count.
 * @param cachedTokens - `prompt_tokens_details.cached_tokens`, if reported.
 * @returns The Anthropic usage object.
 */
export function anthropicUsageFromChat(
  promptTokens: number,
  completionTokens: number,
  cachedTokens: number | undefined,
): {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
} {
  if (cachedTokens === undefined) {
    return { input_tokens: promptTokens, output_tokens: completionTokens };
  }
  return {
    input_tokens: Math.max(0, promptTokens - cachedTokens),
    output_tokens: completionTokens,
    cache_read_input_tokens: cachedTokens,
  };
}

/** Translate an OpenAI Chat Completions response into an Anthropic message. */
export function openAIResponseToAnthropic(
  response: unknown,
  model: string,
): AnthropicMessageResponse {
  const r = (response ?? {}) as {
    id?: string;
    choices?: Array<{
      finish_reason?: string;
      message?: { content?: string | null; tool_calls?: OpenAIToolCall[] };
    }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number };
    };
  };
  const choice = r.choices?.[0];
  const message = choice?.message;
  const content: ContentBlock[] = [];

  if (typeof message?.content === 'string' && message.content.length > 0) {
    content.push({ type: 'text', text: message.content });
  }
  for (const call of message?.tool_calls ?? []) {
    let input: unknown = {};
    try {
      input = JSON.parse(call.function.arguments || '{}');
    } catch {
      input = {};
    }
    content.push({
      type: 'tool_use',
      id: call.id,
      name: call.function.name,
      input,
    });
  }

  return {
    id: r.id ?? '',
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: openAIFinishToAnthropicStop(choice?.finish_reason),
    usage: anthropicUsageFromChat(
      r.usage?.prompt_tokens ?? 0,
      r.usage?.completion_tokens ?? 0,
      r.usage?.prompt_tokens_details?.cached_tokens,
    ),
  };
}
