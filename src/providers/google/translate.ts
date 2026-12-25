/**
 * OpenAI Chat <-> Google Gemini translation (epic AIPP-8, subtask 8.3;
 * FR-PA-GOO-001, FR-TOOLS-001..004).
 *
 * The Google adapter takes a request in the canonical model (or an OpenAI
 * chat body, which is read into it), writes it in the Gemini
 * `generateContent` shape (contents, systemInstruction, tools as
 * functionDeclarations, generationConfig), and translates the Gemini
 * response and stream chunks back
 * into `chat.completion` / `chat.completion.chunk` objects. Tool-call ids are
 * synthesized deterministically since Gemini does not carry them.
 */

import {
  PARALLEL_CALLS_TRANSFORM,
  REMOTE_IMAGE_TRANSFORM,
  isHttpsUrl,
  partLabel,
  textOfParts,
  vendorToolTransforms,
  type CanonPart,
  type CanonRequest,
  type CanonTool,
  type CanonToolChoice,
} from '../../protocols/canonical/model.js';
import { flattenToolResults } from '../../protocols/canonical/normalize.js';
import { readChatBody } from '../../protocols/canonical/read-chat.js';
import {
  readChatFinish,
  readChatUsage,
} from '../../protocols/canonical/read-response.js';
import type {
  CanonAnswerPart,
  CanonResponse,
} from '../../protocols/canonical/response.js';
import { writeChatCompletion } from '../../protocols/canonical/write-response.js';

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

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

type GeminiPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | { fileData: { fileUri: string; mimeType?: string } }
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

/** Function tools as Gemini functionDeclarations. */
function toolsToGemini(
  tools: readonly CanonTool[],
): Array<{ functionDeclarations: GeminiFunctionDeclaration[] }> | undefined {
  const decls: GeminiFunctionDeclaration[] = [];
  for (const tool of tools) {
    if (tool.kind !== 'function') {
      continue;
    }
    decls.push({
      name: tool.name,
      ...(tool.description !== undefined
        ? { description: tool.description }
        : {}),
      ...(tool.schema !== undefined
        ? { parametersJsonSchema: geminiParameters(tool.schema) }
        : {}),
    });
  }
  return decls.length > 0 ? [{ functionDeclarations: decls }] : undefined;
}

/** A tool choice as Gemini's function calling mode. */
function toolConfigOf(
  choice: CanonToolChoice | undefined,
): GeminiRequestBody['toolConfig'] | undefined {
  if (choice?.mode === 'none') {
    return { functionCallingConfig: { mode: 'NONE' } };
  }
  if (choice?.mode === 'required') {
    return { functionCallingConfig: { mode: 'ANY' } };
  }
  return choice?.mode === 'tool'
    ? {
        functionCallingConfig: {
          mode: 'ANY',
          allowedFunctionNames: [choice.name],
        },
      }
    : undefined;
}

/**
 * Translate an OpenAI chat body into a Gemini generateContent body: the
 * Chat reader, then {@link writeGemini} (Task 110, D-024).
 */
export function translateChatToGemini(
  body: unknown,
  signatureOf: SignatureLookup = () => undefined,
): GeminiTranslation {
  const model = (body as { model?: unknown } | null)?.model;
  return writeGemini(
    readChatBody(body),
    signatureOf,
    typeof model === 'string' ? model : '',
  );
}

/**
 * Whether a model fetches a public HTTPS address given as `fileData`: all
 * but the Gemini 2.0 family (aistudio.google.com, "File input methods",
 * read 2026-12-23).
 */
const fetchesUrls = (model: string): boolean => !/^gemini-2\.0\b/.test(model);

/**
 * Whether a model takes a JSON answer format together with tools. Google
 * documents the combination from Gemini 3 on.
 */
const jsonWithTools = (model: string): boolean => !/^gemini-[12]\b/.test(model);

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
};

/** A file at an address. The type is optional; it is stated when known. */
function fileDataPart(url: string): GeminiPart {
  const path = url.split(/[?#]/)[0];
  const extension = /\.([a-z]+)$/i.exec(path)?.[1].toLowerCase();
  const mimeType = extension ? MIME_BY_EXTENSION[extension] : undefined;
  return { fileData: { fileUri: url, ...(mimeType ? { mimeType } : {}) } };
}

/**
 * The parts a user says in Gemini's form (Task 98). An image sent inline
 * becomes `inlineData`; one at a public HTTPS address becomes `fileData`,
 * which Gemini fetches (Task 125). Where it does not, the address stays in
 * the text instead of vanishing, and that is declared. A file sent inline (a PDF) becomes `inlineData` as well; a
 * part with no Gemini form is named in `dropped` (Task 101).
 */
function userParts(
  parts: readonly CanonPart[],
  lost: { dropped: Set<string>; imageAsText: boolean },
  model: string,
): GeminiPart[] {
  const { dropped } = lost;
  const out: GeminiPart[] = [];
  for (const part of parts) {
    switch (part.type) {
      case 'text':
        out.push({ text: part.text });
        break;
      case 'image':
        if (part.source.kind === 'base64') {
          out.push({
            inlineData: {
              mimeType: part.source.mediaType ?? 'image/png',
              data: part.source.data,
            },
          });
        } else if (fetchesUrls(model) && isHttpsUrl(part.source)) {
          out.push(fileDataPart(part.source.url));
        } else {
          lost.imageAsText = true;
          out.push({ text: `[image: ${part.source.url}]` });
        }
        break;
      case 'document':
        if (part.source?.kind === 'base64' && part.source.mediaType) {
          out.push({
            inlineData: {
              mimeType: part.source.mediaType,
              data: part.source.data,
            },
          });
        } else if (fetchesUrls(model) && isHttpsUrl(part.source)) {
          out.push(fileDataPart(part.source.url));
        } else {
          // A file id belongs to another provider's file store.
          dropped.add(part.name);
        }
        break;
      case 'other':
        dropped.add(part.name);
        break;
      default:
        // Tool calls and results are written by the caller. Reasoning of
        // an earlier turn is left out; the continuation guard declares it.
        break;
    }
  }
  return out;
}

/**
 * Write a canonical request as a Gemini generateContent body (Task 110).
 *
 * The rules of Gemini live here. Every functionCall carries a thought
 * signature: the one `signatureOf` holds for its tool call id, else
 * UNSIGNED_CALL_SIGNATURE (Task 89). Gemini pairs a functionResponse with
 * its functionCall by function name and position, not by an id, and wants
 * the responses to the calls of one model turn together in one user turn,
 * in the order of the calls (Task 98). Tool results are text only (see
 * `flattenToolResults`). What Gemini has no place for is returned as
 * transforms to declare (Task 101).
 */
export function writeGemini(
  source: CanonRequest,
  signatureOf: SignatureLookup = () => undefined,
  model = '',
): GeminiTranslation {
  const flat = flattenToolResults(
    source,
    ({ source: file }) =>
      (file?.kind === 'base64' && file.mediaType !== undefined) ||
      (fetchesUrls(model) && isHttpsUrl(file)),
  );
  const canon = flat.request;
  const lost = { dropped: new Set<string>(), imageAsText: false };
  const { dropped } = lost;
  const systemParts: string[] = canon.system.map((part) => part.text);
  const contents: GeminiContent[] = [];
  const callNames = new Map<string, string>();
  let callOrder: string[] = [];
  let toolTurn: { content: GeminiContent; ids: string[] } | undefined;
  const rank = (id: string): number => {
    const i = callOrder.indexOf(id);
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  for (const turn of canon.turns) {
    if (turn.role === 'system') {
      toolTurn = undefined;
      systemParts.push(textOfParts(turn.parts));
      continue;
    }
    if (turn.role === 'assistant') {
      toolTurn = undefined;
      const parts: GeminiPart[] = [];
      const text = textOfParts(turn.parts);
      if (text.length > 0) {
        parts.push({ text });
      }
      callOrder = [];
      for (const part of turn.parts) {
        if (part.type === 'tool_call') {
          callNames.set(part.id, part.name);
          callOrder.push(part.id);
          parts.push({
            functionCall: { name: part.name, args: part.input ?? {} },
            thoughtSignature: signatureOf(part.id) ?? UNSIGNED_CALL_SIGNATURE,
          });
        } else if (part.type !== 'text' && part.type !== 'thinking') {
          // A part with no Gemini form. Reasoning of an earlier turn is
          // left out too; the continuation guard declares that (Task 38).
          dropped.add(partLabel(part));
        }
      }
      // A turn with nothing in it is refused by Gemini.
      if (parts.length > 0) {
        contents.push({ role: 'model', parts });
      }
      continue;
    }
    // A user turn: its tool results first (flattenToolResults put them
    // there), then what the user says.
    const own: CanonPart[] = [];
    for (const part of turn.parts) {
      if (part.type !== 'tool_result') {
        own.push(part);
        continue;
      }
      if (!toolTurn) {
        toolTurn = { content: { role: 'user', parts: [] }, ids: [] };
        contents.push(toolTurn.content);
      }
      // Insert in call order; a result for an unknown call goes last.
      let at = toolTurn.ids.length;
      while (at > 0 && rank(toolTurn.ids[at - 1]) > rank(part.callId)) {
        at -= 1;
      }
      toolTurn.ids.splice(at, 0, part.callId);
      toolTurn.content.parts.splice(at, 0, {
        functionResponse: {
          name: callNames.get(part.callId) ?? part.name ?? part.callId,
          response: { content: textOfParts(part.parts, '\n') },
        },
      });
    }
    if (own.length > 0 || turn.bare) {
      toolTurn = undefined;
      const parts = userParts(own, lost, model);
      contents.push({
        role: 'user',
        parts: parts.length > 0 ? parts : [{ text: '' }],
      });
    }
  }

  const request: GeminiRequestBody = { contents };
  if (systemParts.length > 0) {
    request.systemInstruction = { parts: [{ text: systemParts.join('\n') }] };
  }
  const tools = toolsToGemini(canon.tools);
  if (tools) {
    request.tools = tools;
  }
  const generationConfig: GeminiRequestBody['generationConfig'] = {};
  if (canon.maxOutputTokens !== undefined) {
    generationConfig.maxOutputTokens = canon.maxOutputTokens;
  }
  if (canon.temperature !== undefined) {
    generationConfig.temperature = canon.temperature;
  }
  if (canon.topP !== undefined) {
    generationConfig.topP = canon.topP;
  }
  const transforms: string[] = [];
  if (canon.stop.length > 0) {
    generationConfig.stopSequences = canon.stop.slice(0, GEMINI_MAX_STOP);
    if (canon.stop.length > GEMINI_MAX_STOP) {
      transforms.push(`${canon.stopLabel}(truncated)`);
    }
  }
  const output = canon.output;
  const jsonOutput =
    (output?.kind === 'json_object' || output?.kind === 'json_schema') &&
    (!tools || jsonWithTools(model));
  if (jsonOutput) {
    generationConfig.responseMimeType = 'application/json';
    if (output.schema) {
      generationConfig.responseJsonSchema = output.schema;
    }
  }
  if (Object.keys(generationConfig).length > 0) {
    request.generationConfig = generationConfig;
  }
  // A choice among no tools means nothing to Gemini and is refused.
  const toolConfig = tools ? toolConfigOf(canon.toolChoice) : undefined;
  if (toolConfig) {
    request.toolConfig = toolConfig;
  }
  transforms.push(
    ...flat.moved,
    ...(lost.imageAsText ? [REMOTE_IMAGE_TRANSFORM] : []),
    ...vendorToolTransforms(canon.tools),
    ...(canon.topK !== undefined ? ['top_k(dropped)'] : []),
    ...(output && !jsonOutput ? [`${output.label}(dropped)`] : []),
    ...canon.extras.map((extra) => `${extra.label}(dropped)`),
    ...(canon.reasoning ? [`${canon.reasoning.label}(dropped)`] : []),
    ...(canon.parallelToolCalls === false ? [PARALLEL_CALLS_TRANSFORM] : []),
    ...[...dropped].sort().map((kind) => `${kind}(dropped)`),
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

/** Finish reasons that say only that Gemini stopped early (Task 144). */
const CUT_SHORT_REASONS: ReadonlySet<string> = new Set([
  'OTHER',
  'NO_IMAGE',
  'IMAGE_OTHER',
  'TOO_MANY_TOOL_CALLS',
  'MISSING_THOUGHT_SIGNATURE',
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
  if (reason !== undefined && CUT_SHORT_REASONS.has(reason)) {
    return `[aipp: Gemini stopped before the answer was done (finishReason ${reason}).]`;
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

/**
 * Read a complete Gemini answer into the canonical response (Task 131).
 * Gemini gives a tool call no id, so each gets one from `toolIdPrefix` and
 * its place; `onSignature` receives its thought signature under that id.
 */
export function readGeminiResponse(
  body: unknown,
  toolIdPrefix: string,
  onSignature?: SignatureSink,
): CanonResponse {
  const b = (body ?? {}) as {
    candidates?: Array<{
      content?: { parts?: unknown };
      finishReason?: string;
    }>;
    usageMetadata?: unknown;
  };
  const candidate = b.candidates?.[0];
  const raw = candidate?.content?.parts;
  const parts: CanonAnswerPart[] = [];
  (Array.isArray(raw) ? (raw as unknown[]) : []).forEach((part, i) => {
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
      parts.push({ type: 'text', text: p.text });
    } else if (p.functionCall) {
      const id = `${toolIdPrefix}_${i}`;
      if (typeof p.thoughtSignature === 'string') {
        onSignature?.(id, p.thoughtSignature);
      }
      parts.push({
        type: 'tool_call',
        id,
        name: String(p.functionCall.name ?? ''),
        argumentsText: JSON.stringify(p.functionCall.args ?? {}),
      });
    }
  });
  const note = geminiFailureNote(body);
  if (note) {
    const said = parts.some((p) => p.type === 'text' && p.text.length > 0);
    parts.push({ type: 'text', text: said ? `\n${note}` : note });
  }
  const usage = readChatUsage(geminiUsage(b.usageMetadata));
  return {
    parts,
    stop: parts.some((p) => p.type === 'tool_call')
      ? 'tool_calls'
      : readChatFinish(
          geminiBlockedFinish(body) ??
            geminiFinishToChat(candidate?.finishReason),
        ),
    ...(usage ? { usage } : {}),
  };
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
  return writeChatCompletion(readGeminiResponse(body, id, onSignature), {
    id,
    created,
    model,
  });
}
