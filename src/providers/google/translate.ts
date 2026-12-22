/**
 * OpenAI Chat <-> Google Gemini translation (epic AIPP-8, subtask 8.3;
 * FR-PA-GOO-001, FR-TOOLS-001..004).
 *
 * The Google adapter presents a Chat Completions interface to the gateway: it
 * accepts an OpenAI chat body, translates it to the Gemini `generateContent`
 * shape (contents, systemInstruction, tools as functionDeclarations,
 * generationConfig), and translates the Gemini response and stream chunks back
 * into `chat.completion` / `chat.completion.chunk` objects. Tool-call ids are
 * synthesized deterministically since Gemini does not carry them.
 */

import { droppedChatControls } from '../../protocols/openai-chat/translate.js';

/** A Gemini `generateContent` request body (subset produced by translation). */
export interface GeminiRequestBody {
  contents: GeminiContent[];
  systemInstruction?: { parts: Array<{ text: string }> };
  tools?: Array<{ functionDeclarations: GeminiFunctionDeclaration[] }>;
  toolConfig?: {
    functionCallingConfig: {
      mode: 'AUTO' | 'ANY' | 'NONE';
      allowedFunctionNames?: string[];
    };
  };
  generationConfig?: {
    maxOutputTokens?: number;
    temperature?: number;
    topP?: number;
    stopSequences?: string[];
    responseMimeType?: string;
    responseJsonSchema?: unknown;
  };
}

/** A Gemini request and what the translation could not carry (Task 101). */
export interface GeminiTranslation {
  body: GeminiRequestBody;
  /** `x-aipp-transform` entries, e.g. `reasoning_effort(dropped)`. */
  transforms: string[];
}

/** Gemini accepts at most this many stop sequences. */
const GEMINI_MAX_STOP = 5;

/** The chat controls this translator maps; the rest are declared dropped. */
const MAPPED_CONTROLS: ReadonlySet<string> = new Set([
  'response_format',
  'stop',
  'tool_choice',
]);

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

type GeminiPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | {
      functionCall: { name: string; args: unknown };
      thoughtSignature?: string;
    }
  | { functionResponse: { name: string; response: unknown } };

/**
 * The value Gemini accepts as the thought signature of a function call it
 * did not sign (Task 89). Gemini 3 answers 400 ("Function call is missing a
 * thought_signature") when a call in the current turn's history has no
 * signature, which happens whenever the call came from another model (a
 * Claude Code session overflowing mid tool loop) or its real signature is no
 * longer known. A made-up value is rejected as "Corrupted thought signature";
 * this one is accepted. Measured on gemini-3.8-flash, 3.5-flash,
 * 3-flash-preview and 3.1-pro-preview on 2026-12-16; also used by other
 * Gemini clients for the same case.
 */
export const UNSIGNED_CALL_SIGNATURE = 'skip_thought_signature_validator';

/** Looks up the thought signature Gemini gave a tool call, by tool call id. */
export type SignatureLookup = (toolCallId: string) => string | undefined;

/** Records the thought signature Gemini gave a tool call. */
export type SignatureSink = (toolCallId: string, signature: string) => void;

/**
 * A bounded map from tool call id to Gemini thought signature (Task 89).
 * Clients echo tool call ids, never signatures, so the adapter keeps the
 * signature between Gemini's answer and the next request. The least recently
 * used entry goes first past `capacity`; a forgotten signature (eviction or a
 * gateway restart) falls back to UNSIGNED_CALL_SIGNATURE, which Gemini
 * accepts.
 */
export class SignatureStore {
  private readonly entries = new Map<string, string>();

  constructor(private readonly capacity: number) {}

  /** Store a signature, evicting the least recently used past capacity. */
  set(toolCallId: string, signature: string): void {
    this.entries.delete(toolCallId);
    this.entries.set(toolCallId, signature);
    while (this.entries.size > this.capacity) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /** The stored signature, refreshed as most recently used. */
  get(toolCallId: string): string | undefined {
    const signature = this.entries.get(toolCallId);
    if (signature !== undefined) {
      this.entries.delete(toolCallId);
      this.entries.set(toolCallId, signature);
    }
    return signature;
  }

  /** How many signatures are held. */
  get size(): number {
    return this.entries.size;
  }
}

interface GeminiFunctionDeclaration {
  name: string;
  description?: string;
  parametersJsonSchema?: unknown;
}

/**
 * A tool's JSON Schema for Gemini (Task 75.3). It goes in
 * `parametersJsonSchema`, which takes JSON Schema; `parameters` takes only an
 * OpenAPI subset and rejects keywords clients send, such as
 * `additionalProperties`. The top-level `$schema` is metadata with no effect
 * on validation and is dropped, since the field's accepted keywords are not
 * documented.
 */
function geminiParameters(schema: unknown): unknown {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    return schema;
  }
  const { $schema: _dialect, ...rest } = schema as Record<string, unknown>;
  return rest;
}

interface ChatMessageLike {
  role: string;
  content?: unknown;
  name?: string;
  tool_calls?: Array<{
    id?: string;
    function?: { name?: string; arguments?: string };
  }>;
  tool_call_id?: string;
}

const DATA_URL = /^data:([^;,]+);base64,(.*)$/s;

/**
 * A chat user message's content as Gemini parts (Task 98). An image sent as
 * a data URL becomes `inlineData`. Gemini cannot be handed an arbitrary web
 * address as an image, so a remote one stays in the text as its URL instead
 * of vanishing. A file sent inline (a PDF as a data URL) becomes
 * `inlineData` as well; a part with no Gemini form is named in `dropped`
 * (Task 101).
 */
function userParts(content: unknown, dropped: Set<string>): GeminiPart[] {
  if (!Array.isArray(content)) {
    return [{ text: textOf(content) }];
  }
  const parts: GeminiPart[] = [];
  for (const raw of content as unknown[]) {
    if (raw === null || typeof raw !== 'object') {
      continue;
    }
    const p = raw as {
      type?: string;
      text?: unknown;
      image_url?: { url?: unknown } | string;
      file?: { file_data?: unknown };
    };
    if (p.type === 'text' && typeof p.text === 'string') {
      parts.push({ text: p.text });
    } else if (p.type === 'file') {
      const data =
        typeof p.file?.file_data === 'string'
          ? DATA_URL.exec(p.file.file_data)
          : null;
      if (data) {
        parts.push({ inlineData: { mimeType: data[1], data: data[2] } });
      } else {
        // A file id belongs to another provider's file store.
        dropped.add('file');
      }
    } else if (p.type !== 'image_url') {
      dropped.add(typeof p.type === 'string' ? p.type : 'content_part');
    } else {
      const url =
        typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
      if (typeof url !== 'string') {
        continue;
      }
      const data = DATA_URL.exec(url);
      parts.push(
        data
          ? { inlineData: { mimeType: data[1], data: data[2] } }
          : { text: `[image: ${url}]` },
      );
    }
  }
  return parts.length > 0 ? parts : [{ text: '' }];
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

/** Map a chat `tools` array to Gemini functionDeclarations. */
function toolsToGemini(
  tools: unknown[] | undefined,
): Array<{ functionDeclarations: GeminiFunctionDeclaration[] }> | undefined {
  if (!Array.isArray(tools) || tools.length === 0) {
    return undefined;
  }
  const decls = tools
    .filter(
      (t): t is { function?: Record<string, unknown> } =>
        t !== null && typeof t === 'object',
    )
    .map((t) => {
      const fn = t.function ?? {};
      return {
        name: String(fn.name ?? ''),
        ...(typeof fn.description === 'string'
          ? { description: fn.description }
          : {}),
        ...(fn.parameters !== undefined
          ? { parametersJsonSchema: geminiParameters(fn.parameters) }
          : {}),
      };
    });
  return [{ functionDeclarations: decls }];
}

/** {@link translateChatToGemini} without the declared losses. */
export function chatToGeminiRequest(
  body: unknown,
  signatureOf: SignatureLookup = () => undefined,
): GeminiRequestBody {
  return translateChatToGemini(body, signatureOf).body;
}

/** A chat `tool_choice` as Gemini's function calling mode. */
function toolConfigOf(
  choice: unknown,
): GeminiRequestBody['toolConfig'] | undefined {
  if (choice === 'none') {
    return { functionCallingConfig: { mode: 'NONE' } };
  }
  if (choice === 'required') {
    return { functionCallingConfig: { mode: 'ANY' } };
  }
  const name = (choice as { function?: { name?: unknown } } | null)?.function
    ?.name;
  return typeof name === 'string' && name.length > 0
    ? { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [name] } }
    : undefined;
}

/**
 * Translate an OpenAI chat body into a Gemini generateContent body. Every
 * functionCall carries a thought signature: the one `signatureOf` holds for
 * its tool call id, else UNSIGNED_CALL_SIGNATURE (Task 89). What Gemini has
 * no place for is returned as transforms to declare (Task 101).
 */
export function translateChatToGemini(
  body: unknown,
  signatureOf: SignatureLookup = () => undefined,
): GeminiTranslation {
  const b = (body ?? {}) as {
    messages?: ChatMessageLike[];
    tools?: unknown[];
    max_tokens?: number;
    temperature?: number;
    top_p?: number;
    stop?: unknown;
    response_format?: {
      type?: unknown;
      json_schema?: { schema?: unknown };
    } | null;
    tool_choice?: unknown;
  };
  const droppedParts = new Set<string>();
  const systemParts: string[] = [];
  const contents: GeminiContent[] = [];
  // Task 98. Gemini pairs a functionResponse with its functionCall by
  // function name and position, not by an id, and wants the responses to the
  // calls of one model turn together in one user turn, in the order of the
  // calls. Chat carries one tool message per result, keyed by tool call id.
  const callNames = new Map<string, string>();
  let callOrder: string[] = [];
  let toolTurn: { content: GeminiContent; ids: string[] } | undefined;
  for (const message of b.messages ?? []) {
    if (message.role !== 'tool') {
      toolTurn = undefined;
    }
    if (message.role === 'system' || message.role === 'developer') {
      systemParts.push(textOf(message.content));
      continue;
    }
    if (message.role === 'tool') {
      const id = String(message.tool_call_id ?? '');
      const part: GeminiPart = {
        functionResponse: {
          name: callNames.get(id) ?? String(message.name ?? id),
          response: { content: textOf(message.content) },
        },
      };
      if (!toolTurn) {
        toolTurn = { content: { role: 'user', parts: [] }, ids: [] };
        contents.push(toolTurn.content);
      }
      // Insert in call order; a result for an unknown call goes last.
      const rank = (x: string): number => {
        const i = callOrder.indexOf(x);
        return i === -1 ? Number.MAX_SAFE_INTEGER : i;
      };
      let at = toolTurn.ids.length;
      while (at > 0 && rank(toolTurn.ids[at - 1]) > rank(id)) {
        at -= 1;
      }
      toolTurn.ids.splice(at, 0, id);
      toolTurn.content.parts.splice(at, 0, part);
      continue;
    }
    if (message.role === 'assistant') {
      const parts: GeminiPart[] = [];
      const text = textOf(message.content);
      if (text.length > 0) {
        parts.push({ text });
      }
      callOrder = [];
      for (const call of message.tool_calls ?? []) {
        if (typeof call.id === 'string') {
          callNames.set(call.id, String(call.function?.name ?? ''));
          callOrder.push(call.id);
        }
        let args: unknown = {};
        try {
          args = JSON.parse(call.function?.arguments ?? '{}');
        } catch {
          args = {};
        }
        const signature =
          typeof call.id === 'string' ? signatureOf(call.id) : undefined;
        parts.push({
          functionCall: { name: String(call.function?.name ?? ''), args },
          thoughtSignature: signature ?? UNSIGNED_CALL_SIGNATURE,
        });
      }
      contents.push({ role: 'model', parts });
      continue;
    }
    // user (and any other) -> user text and images.
    contents.push({
      role: 'user',
      parts: userParts(message.content, droppedParts),
    });
  }

  const request: GeminiRequestBody = { contents };
  if (systemParts.length > 0) {
    request.systemInstruction = { parts: [{ text: systemParts.join('\n') }] };
  }
  const tools = toolsToGemini(b.tools);
  if (tools) {
    request.tools = tools;
  }
  const generationConfig: GeminiRequestBody['generationConfig'] = {};
  if (typeof b.max_tokens === 'number') {
    generationConfig.maxOutputTokens = b.max_tokens;
  }
  if (typeof b.temperature === 'number') {
    generationConfig.temperature = b.temperature;
  }
  if (typeof b.top_p === 'number') {
    generationConfig.topP = b.top_p;
  }
  const transforms: string[] = [];
  const stops = (Array.isArray(b.stop) ? b.stop : [b.stop]).filter(
    (s): s is string => typeof s === 'string' && s.length > 0,
  );
  if (stops.length > 0) {
    generationConfig.stopSequences = stops.slice(0, GEMINI_MAX_STOP);
    if (stops.length > GEMINI_MAX_STOP) {
      transforms.push('stop(truncated)');
    }
  }
  const format = b.response_format;
  if (format?.type === 'json_object' || format?.type === 'json_schema') {
    generationConfig.responseMimeType = 'application/json';
    if (format.type === 'json_schema' && format.json_schema?.schema) {
      generationConfig.responseJsonSchema = format.json_schema.schema;
    }
  }
  if (Object.keys(generationConfig).length > 0) {
    request.generationConfig = generationConfig;
  }
  // A choice among no tools means nothing to Gemini and is refused.
  const toolConfig = tools ? toolConfigOf(b.tool_choice) : undefined;
  if (toolConfig) {
    request.toolConfig = toolConfig;
  }
  transforms.push(
    ...droppedChatControls(b as Record<string, unknown>, MAPPED_CONTROLS),
    ...[...droppedParts].sort().map((kind) => `${kind}(dropped)`),
  );
  return { body: request, transforms };
}

/** Gemini finish and block reasons that mean the content was refused. */
const FILTERED_REASONS: ReadonlySet<string> = new Set([
  'SAFETY',
  'RECITATION',
  'LANGUAGE',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
]);

/** Finish reasons that mean the model's tool call could not be used. */
const BROKEN_CALL_REASONS: ReadonlySet<string> = new Set([
  'MALFORMED_FUNCTION_CALL',
  'UNEXPECTED_TOOL_CALL',
]);

/** Map a Gemini finishReason to a chat finish_reason. */
export function geminiFinishToChat(reason: string | undefined): string {
  if (reason === 'MAX_TOKENS') {
    return 'length';
  }
  return reason !== undefined && FILTERED_REASONS.has(reason)
    ? 'content_filter'
    : 'stop';
}

/**
 * What to tell the client when Gemini answered with nothing usable
 * (Task 98): the prompt was blocked (no candidate at all, only
 * `promptFeedback.blockReason`), or the model produced a tool call it could
 * not format. Without it the client receives an empty answer that ended
 * normally and cannot tell that anything went wrong. Undefined for an
 * ordinary answer.
 */
export function geminiFailureNote(body: unknown): string | undefined {
  const b = (body ?? {}) as {
    candidates?: Array<{ finishReason?: string }>;
    promptFeedback?: { blockReason?: unknown };
  };
  const reason = b.candidates?.[0]?.finishReason;
  if (reason !== undefined && BROKEN_CALL_REASONS.has(reason)) {
    return `[aipp: Gemini returned no usable answer (finishReason ${reason}). Ask again.]`;
  }
  const block = b.promptFeedback?.blockReason;
  if ((b.candidates?.length ?? 0) === 0 && typeof block === 'string') {
    return `[aipp: Gemini blocked this prompt (blockReason ${block}).]`;
  }
  return undefined;
}

/** The chat finish_reason for a response with no candidate, or undefined. */
export function geminiBlockedFinish(body: unknown): string | undefined {
  const b = (body ?? {}) as {
    candidates?: unknown[];
    promptFeedback?: { blockReason?: unknown };
  };
  return (b.candidates?.length ?? 0) === 0 &&
    typeof b.promptFeedback?.blockReason === 'string'
    ? 'content_filter'
    : undefined;
}

/**
 * Extract chat usage from Gemini usageMetadata. Thinking tokens
 * (`thoughtsTokenCount`) are billed as output but reported apart from
 * `candidatesTokenCount`, so they are added to the completion tokens and
 * also reported as reasoning tokens (Task 98). Should a response ever count
 * them inside the candidates already (the total then equals prompt plus
 * candidates), they are not added twice.
 */
export function geminiUsage(metadata: unknown):
  | {
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      prompt_tokens_details?: { cached_tokens: number };
      completion_tokens_details?: { reasoning_tokens: number };
    }
  | undefined {
  if (!metadata || typeof metadata !== 'object') {
    return undefined;
  }
  const m = metadata as {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
    cachedContentTokenCount?: number;
    thoughtsTokenCount?: number;
  };
  const prompt = m.promptTokenCount ?? 0;
  const candidates = m.candidatesTokenCount ?? 0;
  const thoughts = m.thoughtsTokenCount ?? 0;
  const alreadyCounted =
    thoughts > 0 &&
    m.totalTokenCount !== undefined &&
    prompt + candidates === m.totalTokenCount;
  const completion = alreadyCounted ? candidates : candidates + thoughts;
  const usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_tokens_details?: { cached_tokens: number };
    completion_tokens_details?: { reasoning_tokens: number };
  } = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: m.totalTokenCount ?? prompt + completion,
  };
  if (m.cachedContentTokenCount !== undefined) {
    usage.prompt_tokens_details = { cached_tokens: m.cachedContentTokenCount };
  }
  if (m.thoughtsTokenCount !== undefined) {
    usage.completion_tokens_details = { reasoning_tokens: thoughts };
  }
  return usage;
}

/** Extract text and tool calls from a Gemini candidate's parts. */
function partsToChat(
  parts: unknown,
  toolIdPrefix: string,
  onSignature?: SignatureSink,
): { text: string; toolCalls: Array<Record<string, unknown>> } {
  let text = '';
  const toolCalls: Array<Record<string, unknown>> = [];
  if (Array.isArray(parts)) {
    parts.forEach((part, i) => {
      const p = part as {
        text?: string;
        thought?: unknown;
        functionCall?: { name?: string; args?: unknown };
        thoughtSignature?: unknown;
      };
      if (p.thought === true) {
        // A thought summary is not part of the answer.
        return;
      }
      if (typeof p.text === 'string') {
        text += p.text;
      } else if (p.functionCall) {
        const id = `${toolIdPrefix}_${i}`;
        if (typeof p.thoughtSignature === 'string') {
          onSignature?.(id, p.thoughtSignature);
        }
        toolCalls.push({
          id,
          type: 'function',
          function: {
            name: String(p.functionCall.name ?? ''),
            arguments: JSON.stringify(p.functionCall.args ?? {}),
          },
        });
      }
    });
  }
  return { text, toolCalls };
}

/**
 * Translate a Gemini generateContent response into a chat.completion object.
 * `onSignature` receives each tool call's thought signature under the tool
 * call id the client will echo back (Task 89).
 */
export function geminiResponseToChat(
  body: unknown,
  model: string,
  id: string,
  created: number,
  onSignature?: SignatureSink,
): Record<string, unknown> {
  const b = (body ?? {}) as {
    candidates?: Array<{
      content?: { parts?: unknown };
      finishReason?: string;
    }>;
    usageMetadata?: unknown;
  };
  const candidate = b.candidates?.[0];
  const { text, toolCalls } = partsToChat(
    candidate?.content?.parts,
    id,
    onSignature,
  );
  const note = geminiFailureNote(body);
  const content = note ? (text.length > 0 ? `${text}\n${note}` : note) : text;
  const message: Record<string, unknown> = { role: 'assistant' };
  if (toolCalls.length > 0) {
    message.content = content.length > 0 ? content : null;
    message.tool_calls = toolCalls;
  } else {
    message.content = content;
  }
  const finishReason =
    toolCalls.length > 0
      ? 'tool_calls'
      : (geminiBlockedFinish(body) ??
        geminiFinishToChat(candidate?.finishReason));

  const obj: Record<string, unknown> = {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
  };
  const usage = geminiUsage(b.usageMetadata);
  if (usage) {
    obj.usage = usage;
  }
  return obj;
}
