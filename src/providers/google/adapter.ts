/**
 * Google Gemini provider adapter (epic AIPP-8, subtask 8.3; FR-PA-GOO-001).
 *
 * Speaks the Gemini `generateContent` upstream protocol while presenting a Chat
 * Completions interface to the gateway: `serializeRequest` translates the chat
 * body to the Gemini shape and targets `:generateContent` (or
 * `:streamGenerateContent`), and `parseResponse` / `parseStreamEvent` translate
 * the Gemini response and SSE chunks back into `chat.completion` /
 * `chat.completion.chunk` objects. Usage comes from `usageMetadata`; auth uses
 * `GOOGLE_API_KEY` via the `x-goog-api-key` header.
 */

import { uuidGen, type IdGen } from '../../lifecycle/index.js';
import type {
  CanonicalProviderRequest,
  ErrorCategory,
  ErrorClassifierInput,
  ProviderAdapter,
  ProviderAdapterConfig,
  ProviderUsage,
  StreamEvent,
  Transport,
  TransportRequest,
  TransportResponse,
} from '../types.js';
import { DEFAULT_TIMEOUTS } from '../types.js';
import { classifyGenericError } from '../errors.js';
import { readChatBody } from '../../protocols/canonical/read-chat.js';
import {
  writeGemini,
  geminiBlockedFinish,
  geminiFailureNote,
  geminiFinishToChat,
  geminiResponseToChat,
  geminiUsage,
  SignatureStore,
} from './translate.js';

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

/**
 * Default number of Gemini thought signatures kept (Task 89). A signature is
 * needed only until the client sends the tool result back, normally seconds
 * later; 4096 covers many concurrent tool loops at a few MB at most. A
 * forgotten one falls back to the accepted unsigned-call value.
 */
export const DEFAULT_SIGNATURE_CAPACITY = 4096;

function headerValue(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

/** Classify a Gemini error status/cause into a canonical category. */
export function classifyGeminiError(
  input: ErrorClassifierInput,
): ErrorCategory {
  // The shared classifier (Task 98): 502, 504 and 408 are retried, fall back
  // and count toward cooldown like every other provider's, and a timed-out
  // request is a timeout. The gateway itself tells a client hang-up apart.
  return classifyGenericError(input);
}

/** Extract usage (ProviderUsage) from a Gemini response body. */
export function extractGeminiUsage(body: unknown): ProviderUsage | undefined {
  const usage = geminiUsage(
    (body as { usageMetadata?: unknown })?.usageMetadata,
  );
  if (!usage) return undefined;
  return {
    inputTokens: usage.prompt_tokens,
    outputTokens: usage.completion_tokens,
    cacheReadTokens: usage.prompt_tokens_details?.cached_tokens,
    ...(usage.completion_tokens_details
      ? { reasoningTokens: usage.completion_tokens_details.reasoning_tokens }
      : {}),
  };
}

/** Dependencies for the Google adapter. */
export interface GoogleAdapterDeps {
  env?: NodeJS.ProcessEnv;
  /** Chat-completion id generator; defaults to a UUID-backed generator. */
  genId?: IdGen;
  /** Epoch-millis clock; defaults to Date.now. */
  now?: () => number;
  /**
   * How many tool call thought signatures to keep between Gemini's answer and
   * the client's next request; defaults to DEFAULT_SIGNATURE_CAPACITY.
   */
  signatureCapacity?: number;
}

/** Build the Google Gemini adapter. */
export function createGoogleAdapter(
  deps: GoogleAdapterDeps = {},
): ProviderAdapter {
  const env = deps.env ?? process.env;
  const genId = deps.genId ?? uuidGen;
  const now = deps.now ?? Date.now;
  const signatures = new SignatureStore(
    deps.signatureCapacity ?? DEFAULT_SIGNATURE_CAPACITY,
  );
  const keepSignature = (id: string, signature: string): void =>
    signatures.set(id, signature);

  function chatId(): string {
    return `chatcmpl-${genId().replace(/-/g, '')}`;
  }

  return {
    id: 'google',
    displayName: 'Google Gemini',
    upstreamProtocols: ['gemini'],
    authModes: ['env'],
    capabilities: {
      streaming: true,
      tools: true,
      vision: true,
      promptCaching: false,
      reasoning: false,
    },
    timeouts: { ...DEFAULT_TIMEOUTS },
    retrySafety: { preStream: true, postStream: false },

    resolveBaseUrl: (config?: ProviderAdapterConfig) =>
      config?.baseUrl ?? DEFAULT_BASE_URL,

    serializeRequest: (
      request: CanonicalProviderRequest,
      config?: ProviderAdapterConfig,
    ): TransportRequest => {
      const baseUrl = config?.baseUrl ?? DEFAULT_BASE_URL;
      // alt=sse makes Gemini stream SSE frames; without it the stream is one
      // JSON array, which parseStreamEvent cannot read (Task 75.6).
      const method = request.stream
        ? 'streamGenerateContent?alt=sse'
        : 'generateContent';
      const headers: Record<string, string> = {
        'content-type': 'application/json',
      };
      const key =
        headerValue(request.headers, 'x-goog-api-key') ?? env.GOOGLE_API_KEY;
      if (key) {
        headers['x-goog-api-key'] = key;
      }
      return {
        url: `${baseUrl}/models/${request.model}:${method}`,
        method: 'POST',
        headers,
        body: JSON.stringify(
          writeGemini(request.canonical ?? readChatBody(request.body), (id) =>
            signatures.get(id),
          ).body,
        ),
      };
    },

    parseResponse: (response: TransportResponse) => {
      let body: unknown = response.body;
      if (response.body.length > 0) {
        try {
          body = JSON.parse(response.body);
        } catch {
          body = response.body;
        }
      }
      const id = headerValue(response.headers, 'x-request-id') ?? chatId();
      const created = Math.floor(now() / 1000);
      const model = String(
        (body as { modelVersion?: unknown })?.modelVersion ?? '',
      );
      const chat = geminiResponseToChat(
        body,
        model,
        id,
        created,
        keepSignature,
      );
      const finishReason = (
        chat.choices as Array<{ finish_reason?: string }>
      )[0]?.finish_reason;
      return {
        status: response.status,
        providerRequestId: headerValue(response.headers, 'x-request-id'),
        providerResponseId: id,
        usage: extractGeminiUsage(body),
        stopReason: finishReason,
        body: chat,
      };
    },

    parseStreamEvent: (raw: string): StreamEvent[] => {
      const events: StreamEvent[] = [];
      for (const block of raw.split(/\r?\n\r?\n/)) {
        const dataLines = block
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice('data:'.length).trim());
        const dataStr = dataLines.join('\n');
        if (dataStr.length === 0) continue;
        if (dataStr === '[DONE]') {
          events.push({ event: 'done', data: '[DONE]' });
          continue;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(dataStr);
        } catch {
          continue;
        }
        const candidate = (
          parsed as {
            candidates?: Array<{
              content?: { parts?: unknown };
              finishReason?: string;
            }>;
          }
        ).candidates?.[0];
        const parts = candidate?.content?.parts;
        let text = '';
        // Task 75.5: Gemini sends each function call whole, in one part. Each
        // becomes a complete chat tool call (name and arguments at once). The
        // index counts calls within this chunk only: every consumer of these
        // events opens a new block per call start and appends arguments to the
        // open one, so the unique id, not the index, keeps calls in separate
        // chunks apart.
        const toolCalls: Array<Record<string, unknown>> = [];
        if (Array.isArray(parts)) {
          for (const part of parts) {
            const p = part as {
              text?: unknown;
              thought?: unknown;
              functionCall?: { name?: unknown; args?: unknown };
              thoughtSignature?: unknown;
            };
            if (p.thought === true) {
              continue;
            }
            if (typeof p.text === 'string') {
              text += p.text;
            } else if (p.functionCall) {
              const id = `call_${genId().replace(/-/g, '')}`;
              if (typeof p.thoughtSignature === 'string') {
                keepSignature(id, p.thoughtSignature);
              }
              toolCalls.push({
                index: toolCalls.length,
                id,
                type: 'function',
                function: {
                  name: String(p.functionCall.name ?? ''),
                  arguments: JSON.stringify(p.functionCall.args ?? {}),
                },
              });
            }
          }
        }
        // Task 98: a blocked prompt or an unusable tool call would otherwise
        // end the stream as an empty answer that finished normally.
        const note = geminiFailureNote(parsed);
        if (note) {
          text = text.length > 0 ? `${text}\n${note}` : note;
        }
        const blocked = geminiBlockedFinish(parsed);
        const delta: Record<string, unknown> = {};
        if (text.length > 0) delta.content = text;
        if (toolCalls.length > 0) delta.tool_calls = toolCalls;
        // A call in an earlier chunk with STOP in this one is still a tool
        // turn; the Messages translator settles that from the blocks it saw.
        const finishReason = candidate?.finishReason
          ? toolCalls.length > 0
            ? 'tool_calls'
            : geminiFinishToChat(candidate.finishReason)
          : (blocked ?? null);
        const data: Record<string, unknown> = {
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        };
        // Usage rides on the final chunk, as in OpenAI's streams; Gemini's
        // usageMetadata there covers the whole response.
        const usage = finishReason
          ? geminiUsage((parsed as { usageMetadata?: unknown }).usageMetadata)
          : undefined;
        if (usage) data.usage = usage;
        events.push({ event: 'chat.completion.chunk', data });
      }
      return events;
    },

    classifyError: (input: ErrorClassifierInput) => classifyGeminiError(input),

    extractUsage: (body: unknown) => extractGeminiUsage(body),

    healthCheck: async (
      transport: Transport,
      config?: ProviderAdapterConfig,
    ) => {
      const baseUrl = config?.baseUrl ?? DEFAULT_BASE_URL;
      try {
        const res = await transport({
          url: `${baseUrl}/models`,
          method: 'GET',
          headers: env.GOOGLE_API_KEY
            ? { 'x-goog-api-key': env.GOOGLE_API_KEY }
            : {},
        });
        return res.status < 500;
      } catch {
        return false;
      }
    },
  };
}
