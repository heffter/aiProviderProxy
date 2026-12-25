/**
 * Reader: an OpenAI Responses request as a canonical request (Task 110).
 *
 * Responses has no turns: its input is a flat list of items, one per
 * message, per tool call and per tool result. The reader groups them the
 * way the conversation ran: the tool calls of one model turn, sent as
 * consecutive `function_call` items, are one assistant turn (Task 97), and
 * the outputs that follow are one user turn.
 */

import type {
  ParsedResponsesRequest,
  ResponsesContentPart,
  ResponsesInputItem,
} from '../openai-responses/request.js';
import {
  binaryFromUrl,
  fileSource,
  type CanonOutput,
  type CanonExtra,
  type CanonPart,
  type CanonRequest,
  type CanonTool,
  type CanonToolChoice,
  type CanonTurn,
} from './model.js';
import { schemaFields } from './read-chat.js';

const TEXT_PARTS: ReadonlySet<string> = new Set([
  'input_text',
  'output_text',
  'text',
]);

function readContent(parts: ResponsesContentPart[]): CanonPart[] {
  const out: CanonPart[] = [];
  for (const part of parts) {
    if (TEXT_PARTS.has(part.type)) {
      if (typeof part.text === 'string') {
        out.push({ type: 'text', text: part.text });
      }
    } else if (part.type === 'input_image') {
      const url =
        typeof part.image_url === 'string'
          ? part.image_url
          : (part.image_url as { url?: string } | undefined)?.url;
      // Without a URL it is known by a file id only: declared as left out.
      out.push(
        url
          ? { type: 'image', source: binaryFromUrl(url) }
          : { type: 'other', name: 'input_image', raw: part },
      );
    } else if (part.type === 'input_file') {
      const file = part as {
        file_data?: unknown;
        file_url?: unknown;
        filename?: unknown;
      };
      // A file known only by its id has no source.
      const source = fileSource(file.file_data) ?? fileSource(file.file_url);
      out.push({
        type: 'document',
        name: 'input_file',
        ...(source ? { source } : {}),
        ...(typeof file.filename === 'string'
          ? { filename: file.filename }
          : {}),
        raw: part,
      });
    } else {
      // `refusal`, ...: no canonical type; kept under the client's name.
      out.push({ type: 'other', name: part.type, raw: part });
    }
  }
  return out;
}

function readToolChoice(choice: unknown): CanonToolChoice | undefined {
  if (choice === 'auto' || choice === 'none' || choice === 'required') {
    return { mode: choice };
  }
  if (choice !== null && typeof choice === 'object') {
    const c = choice as { type?: unknown; name?: unknown };
    if (c.type === 'function' && typeof c.name === 'string') {
      return { mode: 'tool', name: c.name };
    }
  }
  return undefined;
}

/** `text.format`: the fields of a schema stand beside its type. */
function readOutput(format: unknown): CanonOutput | undefined {
  if (format === null || typeof format !== 'object') {
    return undefined;
  }
  const f = format as Record<string, unknown>;
  if (f.type === 'text') {
    return undefined;
  }
  const kind =
    f.type === 'json_schema' || f.type === 'json_object' ? f.type : 'other';
  return {
    label: 'text.format',
    kind,
    ...(kind === 'json_schema' ? schemaFields(f) : {}),
    raw: format,
  };
}

/** Responses controls with no canonical field (Task 144). */
function readExtras(raw: Record<string, unknown>): CanonExtra[] {
  const verbosity = (raw.text as { verbosity?: unknown } | null | undefined)
    ?.verbosity;
  return [
    { label: 'text.verbosity', value: verbosity },
    {
      label: 'truncation',
      value: raw.truncation === 'disabled' ? undefined : raw.truncation,
    },
    { label: 'top_logprobs', value: raw.top_logprobs || undefined },
  ].filter((e) => e.value !== undefined && e.value !== null);
}

/** Read a parsed Responses request into the canonical model. */
export function readResponses(request: ParsedResponsesRequest): CanonRequest {
  const turns: CanonTurn[] = [];
  const last = (): CanonTurn | undefined => turns[turns.length - 1];
  /** The open turn of a role that items are added to, or a new one. */
  const open = (role: 'user' | 'assistant', grouped: boolean): CanonTurn => {
    const current = last();
    if (current && current.role === role && (grouped || current === fresh)) {
      return current;
    }
    const turn: CanonTurn = { role, parts: [] };
    turns.push(turn);
    return turn;
  };
  // A turn opened by a reasoning item, which a following message item of
  // the same role may still join.
  let fresh: CanonTurn | undefined;
  // The user turn that collects the outputs of one round of tool calls.
  let outputs: CanonTurn | undefined;

  for (const item of request.input as ResponsesInputItem[]) {
    if (item.type !== 'function_call_output') {
      outputs = undefined;
    }
    switch (item.type) {
      case 'message': {
        const role = item.role === 'developer' ? 'system' : item.role;
        // A message item is a turn of its own: it does not join the turn
        // before it, even of the same role.
        turns.push({ role, parts: readContent(item.content) });
        fresh = undefined;
        break;
      }
      case 'function_call': {
        const turn = open('assistant', true);
        let input: unknown = {};
        try {
          input = JSON.parse(item.arguments);
        } catch {
          input = {};
        }
        turn.parts.push({
          type: 'tool_call',
          id: item.call_id,
          name: item.name,
          input,
          argumentsText: item.arguments,
        });
        fresh = undefined;
        break;
      }
      case 'function_call_output': {
        if (!outputs) {
          outputs = { role: 'user', parts: [] };
          turns.push(outputs);
        }
        outputs.parts.push({
          type: 'tool_result',
          callId: item.call_id,
          parts: [
            { type: 'text', text: item.output },
            ...(item.images ?? []).map((url): CanonPart => ({
              type: 'image',
              source: binaryFromUrl(url),
            })),
          ],
        });
        fresh = undefined;
        break;
      }
      case 'reasoning': {
        // Reasoning belongs to the model turn around it and does not end a
        // run of tool calls.
        const turn = open('assistant', true);
        turn.parts.push({
          type: 'thinking',
          name: 'reasoning',
          issuer: 'openai_responses',
          raw: item.raw,
        });
        break;
      }
      case 'other': {
        const turn = last() ?? open('user', false);
        turn.parts.push({ type: 'other', name: item.itemType, raw: item.raw });
        break;
      }
    }
  }

  const tools: CanonTool[] = [
    ...request.functionTools.map((tool): CanonTool => ({
      kind: 'function',
      name: tool.name,
      ...(tool.description !== undefined
        ? { description: tool.description }
        : {}),
      ...(tool.parameters !== undefined ? { schema: tool.parameters } : {}),
      ...(tool.strict !== undefined ? { strict: tool.strict } : {}),
    })),
    ...request.hostedTools.map((tool): CanonTool => ({
      kind: 'vendor',
      vendor: 'openai_responses',
      type: tool.type,
      raw: tool.raw,
    })),
  ];
  const output = readOutput(
    (request.raw.text as { format?: unknown } | null | undefined)?.format,
  );
  const toolChoice = readToolChoice(request.toolChoice);
  return {
    source: 'openai_responses',
    system: request.instructions
      ? [{ type: 'text', text: request.instructions }]
      : [],
    turns,
    tools,
    ...(toolChoice ? { toolChoice } : {}),
    ...(request.parallelToolCalls !== undefined
      ? { parallelToolCalls: request.parallelToolCalls }
      : {}),
    ...(request.maxOutputTokens !== undefined
      ? { maxOutputTokens: request.maxOutputTokens }
      : {}),
    ...(request.temperature !== undefined
      ? { temperature: request.temperature }
      : {}),
    ...(request.topP !== undefined ? { topP: request.topP } : {}),
    stop: [],
    stopLabel: 'stop',
    ...(request.reasoningEffort !== undefined
      ? {
          reasoning: {
            label: 'reasoning.effort',
            effort: request.reasoningEffort,
            raw: request.raw.reasoning,
          },
        }
      : {}),
    stream: request.stream,
    ...(output ? { output } : {}),
    extras: readExtras(request.raw),
  };
}
