/**
 * Writer: a canonical request as a Chat Completions body (Task 110).
 *
 * The rules of a chat upstream live here:
 *
 * - Every `tool` message stands directly after the assistant message that
 *   made the calls. So the tool results of a user turn are written before
 *   that turn's own text, and nothing is written between the results of one
 *   round (Task 97).
 * - A `tool` message holds text only: see `flattenToolResults`, which is
 *   applied first (Tasks 97, 101).
 * - Tools a vendor defines itself have no schema to send and are left out,
 *   declared. A tool choice or a parallel-calls setting without tools is a
 *   400 at some upstreams, so both go when every tool went.
 * - At most {@link CHAT_MAX_STOP} stop strings.
 *
 * What is not written, and why. Thinking and cache hints: chat has no place
 * for them; the gateway's continuation guard decides whether such a request
 * may be translated at all and declares them, so here they are only
 * reported in `notes`. The reasoning setting: its form differs per chat
 * provider, so the caller adds it and declares it when it cannot.
 */

import {
  binaryToUrl,
  textOfParts,
  vendorToolTransforms,
  type CanonRequest,
  type CanonTurn,
  type Written,
  type CanonOutput,
  isInlinePdf,
} from './model.js';
import { flattenToolResults } from './normalize.js';

export { ANTHROPIC_TOOLS_TRANSFORM } from './model.js';
export {
  TOOL_ERROR_PREFIX,
  TOOL_IMAGE_NOTE,
  TOOL_RESULT_IMAGES_TRANSFORM,
} from './normalize.js';

/** The most stop strings a Chat Completions request may carry. */
export const CHAT_MAX_STOP = 4;
export interface ChatPart {
  type: 'text' | 'image_url' | 'file';
  text?: string;
  image_url?: { url: string };
  file?: { filename: string; file_data: string };
}

export interface ChatToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessageOut {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content?: string | ChatPart[] | null;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
}

export interface ChatToolOut {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: unknown;
    strict?: boolean;
  };
}

/** The Chat Completions body this writer produces. */
export interface ChatBodyOut {
  model: string;
  messages: ChatMessageOut[];
  max_tokens?: number;
  stream: boolean;
  temperature?: number;
  top_p?: number;
  stop?: string[];
  tools?: ChatToolOut[];
  tool_choice?: unknown;
  parallel_tool_calls?: boolean;
  response_format?: unknown;
}

/** What the writer left out that the gateway declares elsewhere. */
export interface ChatWriteNotes {
  droppedThinking: boolean;
  droppedCacheControl: boolean;
  /** Types of the vendor-defined tools left out. */
  droppedVendorTools: string[];
}

export interface ChatWriteOptions {
  /**
   * How an assistant message with tool calls and no text is written:
   * `content: null` (true) or no `content` key (false, the default). Both
   * are in use on the routes that existed before this writer, and which
   * form every chat-compatible provider accepts has not been measured, so
   * each route keeps the form it had.
   */
  nullContentWithCalls?: boolean;
  /**
   * The richest `response_format` the endpoint takes for this model (see
   * providers/chat-features.ts). Absent, any format is dropped and
   * declared.
   */
  answerFormat?: 'json_schema' | 'json_object';
  /** The endpoint takes inline PDFs as `file` parts. Default false. */
  documents?: boolean;
}

/** The name a schema is sent under when the client gave none. */
export const DEFAULT_SCHEMA_NAME = 'response';
/** The name a document is sent under when the client gave none. */
export const DEFAULT_DOCUMENT_NAME = 'document.pdf';

/** `response_format` for the client's output format, if the target has it. */
function writeOutput(
  output: CanonOutput | undefined,
  accepts: ChatWriteOptions['answerFormat'],
): unknown {
  if (accepts && output?.kind === 'json_object') {
    return { type: 'json_object' };
  }
  if (
    accepts !== 'json_schema' ||
    output?.kind !== 'json_schema' ||
    output.schema === undefined
  ) {
    return undefined;
  }
  const name = (output.name ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  return {
    type: 'json_schema',
    json_schema: {
      name: name === '' ? DEFAULT_SCHEMA_NAME : name,
      ...(output.description !== undefined
        ? { description: output.description }
        : {}),
      schema: output.schema,
      ...(output.strict !== undefined ? { strict: output.strict } : {}),
    },
  };
}

interface State {
  messages: ChatMessageOut[];
  notes: ChatWriteNotes;
  dropped: Set<string>;
  options: ChatWriteOptions;
}

function writeTurn(turn: CanonTurn, state: State): void {
  if (turn.bare) {
    const text = turn.parts[0]?.type === 'text' ? turn.parts[0].text : '';
    state.messages.push({ role: turn.role, content: text });
    return;
  }
  const parts: ChatPart[] = [];
  const calls: ChatToolCall[] = [];
  for (const part of turn.parts) {
    if (part.cache === true) {
      state.notes.droppedCacheControl = true;
    }
    switch (part.type) {
      case 'text':
        parts.push({ type: 'text', text: part.text });
        break;
      case 'image':
        parts.push({
          type: 'image_url',
          image_url: { url: binaryToUrl(part.source, 'image/png') },
        });
        break;
      case 'tool_call':
        calls.push({
          id: part.id,
          type: 'function',
          function: {
            name: part.name,
            arguments: part.argumentsText ?? JSON.stringify(part.input ?? {}),
          },
        });
        break;
      case 'tool_result':
        // Already text only, and first in the turn (flattenToolResults).
        state.messages.push({
          role: 'tool',
          tool_call_id: part.callId,
          content: textOfParts(part.parts, '\n'),
        });
        break;
      case 'thinking':
        state.notes.droppedThinking = true;
        break;
      case 'document':
        if (state.options.documents && isInlinePdf(part.source)) {
          parts.push({
            type: 'file',
            file: {
              filename: part.filename ?? DEFAULT_DOCUMENT_NAME,
              file_data: binaryToUrl(part.source, 'application/pdf'),
            },
          });
        } else {
          state.dropped.add(part.name);
        }
        break;
      case 'other':
        // No chat form: left out, and named so it is not silent (Task 99).
        state.dropped.add(part.name);
        break;
    }
  }
  if (parts.length === 0 && calls.length === 0) {
    return;
  }
  const message: ChatMessageOut = { role: turn.role };
  if (parts.length > 0) {
    message.content =
      parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts;
  } else if (state.options.nullContentWithCalls) {
    message.content = null;
  }
  if (calls.length > 0 && turn.role === 'assistant') {
    message.tool_calls = calls;
  }
  if (message.content !== undefined || message.tool_calls) {
    state.messages.push(message);
  }
}

function writeToolChoice(request: CanonRequest): unknown {
  const choice = request.toolChoice;
  if (!choice) {
    return undefined;
  }
  return choice.mode === 'tool'
    ? { type: 'function', function: { name: choice.name } }
    : choice.mode;
}

/**
 * Write a canonical request as a Chat Completions body.
 * @param model The model id the upstream takes.
 */
export function writeChat(
  request: CanonRequest,
  model: string,
  options: ChatWriteOptions = {},
): Written<ChatBodyOut> & { notes: ChatWriteNotes } {
  const flat = flattenToolResults(
    request,
    (part) => options.documents === true && isInlinePdf(part.source),
  );
  const format = writeOutput(request.output, options.answerFormat);
  const state: State = {
    messages: [],
    notes: {
      droppedThinking: false,
      droppedCacheControl: request.system.some((p) => p.cache === true),
      droppedVendorTools: [],
    },
    dropped: new Set<string>(),
    options,
  };
  if (request.system.length > 0) {
    const text = request.system.map((p) => p.text).join('\n');
    if (text.length > 0) {
      state.messages.push({ role: 'system', content: text });
    }
  }
  for (const turn of flat.request.turns) {
    writeTurn(turn, state);
  }

  const tools: ChatToolOut[] = [];
  for (const tool of request.tools) {
    if (tool.kind === 'vendor') {
      state.notes.droppedVendorTools.push(tool.type);
      continue;
    }
    tools.push({
      type: 'function',
      function: {
        name: tool.name,
        ...(tool.description !== undefined
          ? { description: tool.description }
          : {}),
        parameters: tool.schema,
        ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
      },
    });
  }
  const hasTools = tools.length > 0;
  const toolChoice = writeToolChoice(request);
  const body: ChatBodyOut = {
    model,
    messages: state.messages,
    ...(request.maxOutputTokens !== undefined
      ? { max_tokens: request.maxOutputTokens }
      : {}),
    stream: request.stream,
    ...(request.temperature !== undefined
      ? { temperature: request.temperature }
      : {}),
    ...(request.topP !== undefined ? { top_p: request.topP } : {}),
    ...(request.stop.length > 0
      ? { stop: request.stop.slice(0, CHAT_MAX_STOP) }
      : {}),
    // An empty tools array is itself a 400 at some upstreams.
    ...(hasTools ? { tools } : {}),
    ...(hasTools && toolChoice !== undefined
      ? { tool_choice: toolChoice }
      : {}),
    ...(hasTools && request.parallelToolCalls !== undefined
      ? { parallel_tool_calls: request.parallelToolCalls }
      : {}),
    ...(format !== undefined ? { response_format: format } : {}),
  };
  const transforms = [
    ...flat.moved,
    ...vendorToolTransforms(request.tools),
    ...(request.topK !== undefined ? ['top_k(dropped)'] : []),
    ...(request.output && format === undefined
      ? [`${request.output.label}(dropped)`]
      : []),
    ...request.extras.map((extra) => `${extra.label}(dropped)`),
    ...(request.stop.length > CHAT_MAX_STOP
      ? [`${request.stopLabel}(truncated)`]
      : []),
    ...[...state.dropped].sort().map((name) => `${name}(dropped)`),
  ];
  return { body, transforms, notes: state.notes };
}
