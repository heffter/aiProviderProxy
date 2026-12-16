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

/** A Gemini `generateContent` request body (subset produced by translation). */
export interface GeminiRequestBody {
  contents: GeminiContent[];
  systemInstruction?: { parts: Array<{ text: string }> };
  tools?: Array<{ functionDeclarations: GeminiFunctionDeclaration[] }>;
  generationConfig?: {
    maxOutputTokens?: number;
    temperature?: number;
    topP?: number;
  };
}

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

type GeminiPart =
  | { text: string }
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

/**
 * Translate an OpenAI chat body into a Gemini generateContent body. Every
 * functionCall carries a thought signature: the one `signatureOf` holds for
 * its tool call id, else UNSIGNED_CALL_SIGNATURE (Task 89).
 */
export function chatToGeminiRequest(
  body: unknown,
  signatureOf: SignatureLookup = () => undefined,
): GeminiRequestBody {
  const b = (body ?? {}) as {
    messages?: ChatMessageLike[];
    tools?: unknown[];
    max_tokens?: number;
    temperature?: number;
    top_p?: number;
  };
  const systemParts: string[] = [];
  const contents: GeminiContent[] = [];
  for (const message of b.messages ?? []) {
    if (message.role === 'system' || message.role === 'developer') {
      systemParts.push(textOf(message.content));
      continue;
    }
    if (message.role === 'tool') {
      contents.push({
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: String(message.name ?? message.tool_call_id ?? ''),
              response: { content: textOf(message.content) },
            },
          },
        ],
      });
      continue;
    }
    if (message.role === 'assistant') {
      const parts: GeminiPart[] = [];
      const text = textOf(message.content);
      if (text.length > 0) {
        parts.push({ text });
      }
      for (const call of message.tool_calls ?? []) {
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
    // user (and any other) -> user text.
    contents.push({ role: 'user', parts: [{ text: textOf(message.content) }] });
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
  if (Object.keys(generationConfig).length > 0) {
    request.generationConfig = generationConfig;
  }
  return request;
}

/** Map a Gemini finishReason to a chat finish_reason. */
export function geminiFinishToChat(reason: string | undefined): string {
  switch (reason) {
    case 'MAX_TOKENS':
      return 'length';
    case 'SAFETY':
    case 'RECITATION':
      return 'content_filter';
    default:
      return 'stop';
  }
}

/** Extract chat usage from Gemini usageMetadata. */
export function geminiUsage(metadata: unknown):
  | {
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      prompt_tokens_details?: { cached_tokens: number };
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
  };
  const prompt = m.promptTokenCount ?? 0;
  const completion = m.candidatesTokenCount ?? 0;
  const usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_tokens_details?: { cached_tokens: number };
  } = {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: m.totalTokenCount ?? prompt + completion,
  };
  if (m.cachedContentTokenCount !== undefined) {
    usage.prompt_tokens_details = { cached_tokens: m.cachedContentTokenCount };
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
        functionCall?: { name?: string; args?: unknown };
        thoughtSignature?: unknown;
      };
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
  const message: Record<string, unknown> = { role: 'assistant' };
  if (toolCalls.length > 0) {
    message.content = text.length > 0 ? text : null;
    message.tool_calls = toolCalls;
  } else {
    message.content = text;
  }
  const finishReason =
    toolCalls.length > 0
      ? 'tool_calls'
      : geminiFinishToChat(candidate?.finishReason);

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
