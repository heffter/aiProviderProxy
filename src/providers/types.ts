/**
 * Provider adapter contract (epic AIPP-4, subtask 4.1; FR-PROV-001..015).
 *
 * Every upstream provider is reached through a ProviderAdapter with a uniform
 * shape: identity, declared capabilities and auth modes, request serialization,
 * response/stream parsing, error classification, usage extraction, and health
 * check. The transport (a fetch-like function) is injectable so adapters are
 * testable without real network access (FR-PROV-007).
 */

import type { SubInferenceUsage } from '../lifecycle/usage-event.js';
import type { CanonRequest } from '../protocols/canonical/model.js';

/** Canonical error categories (PRD section 13); retry logic keys on these only. */
export const ERROR_CATEGORIES = [
  'client_validation_error',
  'client_auth_error',
  'policy_rejected',
  'capability_unsupported',
  'provider_auth_error',
  'provider_rate_limited',
  'provider_overloaded',
  'provider_validation_error',
  'provider_timeout',
  'provider_connection_error',
  'provider_stream_error',
  'client_cancelled',
  'budget_exceeded',
  'internal_error',
] as const;
export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];

/** Upstream wire protocols an adapter may speak. */
export type UpstreamProtocol =
  'anthropic' | 'openai_chat' | 'openai_responses' | 'gemini' | 'ollama';

/** How an adapter authenticates to its upstream. */
export type AuthMode =
  'env' | 'header_passthrough' | 'oauth' | 'token_pool' | 'none';

/** Declared provider capabilities. */
export interface ProviderCapabilities {
  streaming: boolean;
  tools: boolean;
  vision: boolean;
  promptCaching: boolean;
  reasoning: boolean;
}

/**
 * Upstream timeouts in ms (Task 104). An adapter declares its defaults;
 * `providers.<id>.timeouts` in the config overrides them per provider.
 */
export interface AdapterTimeouts {
  /** Opening the connection, TLS handshake included. */
  connectMs: number;
  /**
   * A streamed request: from the request being sent to the response
   * headers. The provider has accepted the request and starts answering.
   */
  firstByteMs: number;
  /**
   * A request that is not streamed: from the request being sent to the
   * complete answer, which the provider only sends once it is generated.
   */
  requestMs: number;
  /** A streamed answer: the longest silence between two chunks. */
  streamIdleMs: number;
}

/**
 * The timeouts of a provider that sends nothing while its model reasons.
 *
 * - `connectMs`: 10 s, undici's own default.
 * - `firstByteMs` and `streamIdleMs`: 5 minutes, what undici applied
 *   implicitly before these were read. Reasoning models on Chat Completions
 *   stream nothing until they have finished thinking, so anything shorter
 *   would cut off answers that are merely slow.
 * - `requestMs`: 10 minutes, the default request timeout of the Anthropic
 *   and OpenAI SDKs. Before, undici's 5 minutes cut a long non-streamed call
 *   short and the gateway retried it while the first call was still billed.
 */
export const DEFAULT_TIMEOUTS: Readonly<AdapterTimeouts> = Object.freeze({
  connectMs: 10_000,
  firstByteMs: 300_000,
  requestMs: 600_000,
  streamIdleMs: 300_000,
});

/** Whether an attempt is safe to retry before/after streaming has begun. */
export interface RetrySafety {
  preStream: boolean;
  postStream: boolean;
}

/** A transport request (fetch-like). */
export interface TransportRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

/** A transport response (fetch-like, body pre-read as text). */
export interface TransportResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  /**
   * The body delivered incrementally, present only when the caller passed
   * {@link TransportOptions.stream} and the upstream answered with a successful
   * event-stream response. When set, {@link body} is empty and the stream is the
   * only way to read the body; it may be consumed at most once. An error
   * response is never streamed, so error classification and pre-stream retry
   * keep working against a fully buffered {@link body}.
   */
  stream?: AsyncIterable<string>;
  /**
   * The body as raw bytes, present only when the caller named a
   * {@link TransportOptions.byteStreamType} and the upstream answered
   * successfully with that content type (Task 107). For providers whose
   * stream is not server-sent events; the adapter's
   * {@link ProviderAdapter.decodeByteStream} turns it into {@link stream}.
   */
  bytes?: AsyncIterable<Uint8Array>;
}

/** Per-call transport options. */
export interface TransportOptions {
  /** Aborts the in-flight request (e.g. on client disconnect). */
  signal?: AbortSignal;
  /** Connect, first-byte, request and stream-idle timeouts (Task 104). */
  timeouts?: AdapterTimeouts;
  /**
   * Request the response body incrementally rather than pre-read as text. The
   * transport honours it only for a successful event-stream response; anything
   * else (including every error status) is still buffered.
   */
  stream?: boolean;
  /**
   * With {@link stream}: a second content type to deliver incrementally,
   * as raw bytes in {@link TransportResponse.bytes} (Task 107). Bedrock
   * streams `application/vnd.amazon.eventstream`.
   */
  byteStreamType?: string;
}

/** Injectable transport used by adapters. */
export type Transport = (
  request: TransportRequest,
  options?: TransportOptions,
) => Promise<TransportResponse>;

/** Provider-neutral request the adapter serializes to its wire format. */
export interface CanonicalProviderRequest {
  /** Native (upstream) model id. */
  model: string;
  stream: boolean;
  /** Upstream-shaped body (already translated by the protocol layer). */
  body: Record<string, unknown>;
  /**
   * The client's request in the canonical model (Task 110), for an adapter
   * that writes its own protocol from it (Gemini, Ollama). When set, such an
   * adapter writes from this and does not read `body`.
   */
  canonical?: CanonRequest;
  /** Extra headers to merge (e.g. passthrough auth). */
  headers?: Record<string, string>;
  /** Which upstream protocol to target when an adapter speaks more than one. */
  upstreamProtocol?: UpstreamProtocol;
}

/** Token usage extracted from a provider response. */
export interface ProviderUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteShortTokens?: number;
  cacheWriteLongTokens?: number;
  reasoningTokens?: number;
  /** Advisor iterations, billed on their own model (Task 32.4). */
  subInferences?: SubInferenceUsage[];
  extra?: Record<string, number>;
}

/** A parsed non-streaming response. */
export interface ParsedResponse {
  status: number;
  providerRequestId?: string;
  providerResponseId?: string;
  usage?: ProviderUsage;
  stopReason?: string;
  body: unknown;
}

/** A single parsed stream event. */
export interface StreamEvent {
  event: string;
  data: unknown;
}

/** Input to {@link ProviderAdapter.classifyError}. */
export interface ErrorClassifierInput {
  status?: number;
  body?: unknown;
  /** A thrown transport error (connection reset, timeout, abort, ...). */
  cause?: unknown;
}

/** Config a provider adapter reads (subset of the provider config schema). */
export interface ProviderAdapterConfig {
  baseUrl?: string;
}

/** The uniform contract every provider adapter implements. */
export interface ProviderAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly upstreamProtocols: readonly UpstreamProtocol[];
  readonly authModes: readonly AuthMode[];
  readonly capabilities: ProviderCapabilities;
  readonly timeouts: AdapterTimeouts;
  readonly retrySafety: RetrySafety;
  /**
   * The Chat Completions field this provider takes as the output cap, for
   * bodies the gateway translates (Task 54.1). Defaults to `max_tokens`.
   * OpenAI's current models (GPT-5, o-series) reject `max_tokens` and require
   * `max_completion_tokens`; many OpenAI-compatible providers accept only
   * `max_tokens`. A client's own chat body is never rewritten.
   */
  readonly chatMaxTokensField?: 'max_tokens' | 'max_completion_tokens';

  /** Resolve the upstream base URL (config override or the adapter default). */
  resolveBaseUrl(config?: ProviderAdapterConfig): string;
  /** Build the concrete transport request for a canonical request. */
  serializeRequest(
    request: CanonicalProviderRequest,
    config?: ProviderAdapterConfig,
  ): TransportRequest;
  /** Parse a non-streaming transport response. */
  parseResponse(response: TransportResponse): ParsedResponse;
  /** Parse a raw SSE/stream chunk into zero or more events. */
  parseStreamEvent(raw: string): StreamEvent[];
  /** Map a provider status/body/cause to a canonical error category. */
  classifyError(input: ErrorClassifierInput): ErrorCategory;
  /** Extract usage from a parsed response body, if present. */
  extractUsage(body: unknown): ProviderUsage | undefined;
  /**
   * Add the credential to a request that is otherwise final (Task 107).
   * For providers whose credential cannot be a constant header written by
   * {@link serializeRequest}: a signature over the exact body bytes (AWS
   * SigV4), or a short-lived token that has to be fetched (Google OAuth).
   * Called once per upstream call, after the gateway has fixed the body.
   * Throws `CredentialUnavailableError` (errors.ts) when there is no usable
   * credential; nothing is sent then.
   */
  authorize?(
    request: TransportRequest,
    context: { transport: Transport; signal?: AbortSignal },
  ): Promise<TransportRequest>;
  /**
   * The content type of this provider's streamed answers when it is not
   * server-sent events, and the decoder that turns those bytes into the
   * event text the rest of the gateway reads (Task 107).
   */
  readonly byteStreamType?: string;
  decodeByteStream?(bytes: AsyncIterable<Uint8Array>): AsyncIterable<string>;
  /**
   * True when {@link healthCheck} looks only at credentials on this
   * machine and sends nothing. Such a check is meaningful without an API
   * key of the gateway's own.
   */
  readonly healthCheckIsLocal?: boolean;
  /** Lightweight health check using the injected transport. */
  healthCheck(
    transport: Transport,
    config?: ProviderAdapterConfig,
  ): Promise<boolean>;
}
