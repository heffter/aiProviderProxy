/**
 * Writer: a canonical request as an Anthropic Messages body (Task 110).
 *
 * The rules of the Messages API live here:
 *
 * - Instructions stand outside the conversation, so `system` turns are
 *   hoisted into the `system` field, in order.
 * - Turns alternate, so neighbouring turns of one role are written as one.
 *   That also puts the results of one round of tool calls, which Chat sends
 *   as one message each, in one user turn before its text.
 * - An empty text block and an empty turn are rejected, so neither is
 *   written.
 * - `max_tokens` is required; a default is sent, and declared, when the
 *   client named none.
 * - A tool choice without tools is rejected.
 *
 * - A JSON schema for the answer goes in `output_config.format`, in the
 *   form Anthropic takes (anthropic-schema.ts).
 *
 * Not written, and declared: a JSON answer without a schema, which the
 * Messages API has no setting for, the reasoning setting, and parts of
 * another vendor.
 */

import {
  partLabel,
  textOfParts,
  type CanonBinary,
  type CanonPart,
  type CanonRequest,
  type CanonTurn,
  type Written,
  isHttpsUrl,
  isInlinePdf,
} from './model.js';
import { anthropicSchema } from './anthropic-schema.js';

/** An Anthropic content block (only `type` is structurally required). */
export interface AnthropicBlockOut {
  type: string;
  [key: string]: unknown;
}

/** The Messages body this writer produces. */
export interface AnthropicBodyOut {
  model: string;
  max_tokens: number;
  messages: Array<{ role: 'user' | 'assistant'; content: AnthropicBlockOut[] }>;
  system?: string;
  stream: boolean;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  stop_sequences?: string[];
  tools?: Array<{ name: string; description?: string; input_schema?: unknown }>;
  tool_choice?: {
    type: string;
    name?: string;
    disable_parallel_tool_use?: boolean;
  };
  output_config?: { format: { type: 'json_schema'; schema: unknown } };
}

export interface AnthropicWriteOptions {
  /** The cap to send when the client names none. */
  defaultMaxTokens: number;
  /** The model answers to a JSON schema. False, the default, drops it. */
  structuredOutput?: boolean;
  /** The model reads documents. False, the default, drops them. */
  documents?: boolean;
}

/** The client's own name for its output cap, for the declared default. */
const MAX_TOKENS_LABEL = {
  anthropic_messages: 'max_tokens',
  openai_chat: 'max_tokens',
  openai_responses: 'max_output_tokens',
} as const;

function imageSource(source: CanonBinary): Record<string, unknown> {
  return source.kind === 'url'
    ? { type: 'url', url: source.url }
    : {
        type: 'base64',
        // Anthropic requires a media type; PNG is the guess the chat
        // direction makes too when the client named none.
        media_type: source.mediaType ?? 'image/png',
        data: source.data,
      };
}

/** A tool result's content: a string, or blocks when it holds an image. */
function resultContent(
  parts: readonly CanonPart[],
  dropped: Set<string>,
): string | AnthropicBlockOut[] {
  for (const part of parts) {
    if (part.type !== 'text' && part.type !== 'image') {
      dropped.add(partLabel(part));
    }
  }
  if (!parts.some((p) => p.type === 'image')) {
    return textOfParts(parts);
  }
  const blocks: AnthropicBlockOut[] = [];
  for (const part of parts) {
    if (part.type === 'text' && part.text.trim().length > 0) {
      blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image') {
      blocks.push({ type: 'image', source: imageSource(part.source) });
    }
  }
  return blocks;
}

/**
 * A tool call's id in the characters Anthropic takes (Task 144). Other
 * vendors' ids hold more (`functions.read:0`); a call and its result are
 * changed alike.
 */
const toolId = (id: string): string => id.replace(/[^a-zA-Z0-9_-]/g, '_');

/** The highest temperature Anthropic takes; OpenAI's scale ends at 2. */
const MAX_TEMPERATURE = 1;

/** The schema of a tool that names none: Anthropic requires one. */
const NO_PARAMETERS = { type: 'object', properties: {} };

function writeBlocks(
  turn: CanonTurn,
  dropped: Set<string>,
  documents: boolean,
): AnthropicBlockOut[] {
  const blocks: AnthropicBlockOut[] = [];
  for (const part of turn.parts) {
    switch (part.type) {
      case 'text': {
        const last = blocks[blocks.length - 1];
        if (turn.role === 'assistant' && last?.type === 'text') {
          // A model's text sent in pieces is one text.
          last.text = `${String(last.text)}${part.text}`;
        } else if (part.text.trim().length > 0) {
          // Anthropic refuses a block of nothing but white space (Task 144).
          blocks.push({ type: 'text', text: part.text });
        }
        break;
      }
      case 'image':
        blocks.push({ type: 'image', source: imageSource(part.source) });
        break;
      case 'tool_call':
        blocks.push({
          type: 'tool_use',
          id: toolId(part.id),
          name: part.name,
          input: part.input ?? {},
        });
        break;
      case 'tool_result':
        blocks.push({
          type: 'tool_result',
          tool_use_id: toolId(part.callId),
          content: resultContent(part.parts, dropped),
          ...(part.isError ? { is_error: true } : {}),
        });
        break;
      case 'thinking':
        // Another vendor's reasoning means nothing to this one and is left
        // out; the continuation guard declares that (Task 38).
        if (part.issuer === 'anthropic_messages') {
          blocks.push(part.raw as AnthropicBlockOut);
        }
        break;
      case 'document':
        if (
          documents &&
          (isInlinePdf(part.source) || isHttpsUrl(part.source))
        ) {
          blocks.push({ type: 'document', source: imageSource(part.source) });
        } else {
          dropped.add(part.name);
        }
        break;
      case 'other':
        dropped.add(part.name);
        break;
    }
  }
  return blocks;
}

/**
 * Write a canonical request as an Anthropic Messages body.
 * @param model The model id the upstream takes.
 */
export function writeAnthropic(
  request: CanonRequest,
  model: string,
  options: AnthropicWriteOptions,
): Written<AnthropicBodyOut> {
  const transforms: string[] = [];
  const dropped = new Set<string>();
  const system: string[] = request.system.map((part) => part.text);
  const messages: AnthropicBodyOut['messages'] = [];
  for (const turn of request.turns) {
    if (turn.role === 'system') {
      system.push(textOfParts(turn.parts));
      continue;
    }
    const content = writeBlocks(turn, dropped, options.documents === true);
    if (content.length === 0) {
      continue;
    }
    const last = messages[messages.length - 1];
    if (last && last.role === turn.role) {
      last.content.push(...content);
    } else {
      messages.push({ role: turn.role, content });
    }
  }
  if (request.maxOutputTokens === undefined) {
    transforms.push(`${MAX_TOKENS_LABEL[request.source]}(default)`);
  }
  const body: AnthropicBodyOut = {
    model,
    max_tokens: request.maxOutputTokens ?? options.defaultMaxTokens,
    messages,
    stream: request.stream,
  };
  if (system.length > 0) {
    body.system = system.join('\n');
  }
  if (request.temperature !== undefined) {
    body.temperature = Math.min(request.temperature, MAX_TEMPERATURE);
    if (body.temperature !== request.temperature) {
      transforms.push('temperature(clamped)');
    }
  }
  if (request.topP !== undefined) {
    body.top_p = request.topP;
  }
  if (request.topK !== undefined) {
    body.top_k = request.topK;
  }
  const tools: NonNullable<AnthropicBodyOut['tools']> = [];
  for (const tool of request.tools) {
    if (tool.kind === 'function') {
      tools.push({
        name: tool.name,
        ...(tool.description !== undefined
          ? { description: tool.description }
          : {}),
        input_schema: tool.schema ?? NO_PARAMETERS,
      });
    } else if (tool.vendor === 'anthropic_messages') {
      tools.push(tool.raw as (typeof tools)[number]);
    } else {
      dropped.add(tool.type);
    }
  }
  if (tools.length > 0) {
    body.tools = tools;
  }
  if (request.stop.length > 0) {
    body.stop_sequences = request.stop;
  }
  // A tool choice means nothing without tools, and Anthropic rejects it.
  if (tools.length > 0) {
    const choice = request.toolChoice;
    const toolChoice: AnthropicBodyOut['tool_choice'] | undefined =
      choice === undefined
        ? undefined
        : choice.mode === 'tool'
          ? { type: 'tool', name: choice.name }
          : // `none` is sent on, so the model cannot call a tool the client
            // forbade (Task 99).
            { type: choice.mode === 'required' ? 'any' : choice.mode };
    if (request.parallelToolCalls === false && toolChoice?.type !== 'none') {
      body.tool_choice = {
        ...(toolChoice ?? { type: 'auto' }),
        disable_parallel_tool_use: true,
      };
    } else if (toolChoice) {
      body.tool_choice = toolChoice;
    }
  }
  if (request.output) {
    // An answer the client began itself (a last assistant turn) cannot be
    // combined with a schema; the client's words win.
    const begun = messages[messages.length - 1]?.role === 'assistant';
    const written =
      options.structuredOutput && !begun
        ? anthropicSchema(request.output.schema)
        : undefined;
    if (written) {
      body.output_config = {
        format: { type: 'json_schema', schema: written.schema },
      };
    }
    if (!written || written.relaxed) {
      transforms.push(
        `${request.output.label}(${written ? 'relaxed' : 'dropped'})`,
      );
    }
  }
  for (const extra of request.extras) {
    transforms.push(`${extra.label}(dropped)`);
  }
  if (request.reasoning && request.source !== 'anthropic_messages') {
    transforms.push(`${request.reasoning.label}(dropped)`);
  }
  for (const name of [...dropped].sort()) {
    transforms.push(`${name}(dropped)`);
  }
  return { body, transforms };
}
