/**
 * Gateway HTTP server (epic AIPP-6, subtask 6.2).
 *
 * The provider-neutral core wired end to end: it parses an Anthropic Messages
 * request (AIPP-6), builds a RequestContext/Attempt (AIPP-3), resolves the model
 * (AIPP-4), dispatches through a provider adapter (AIPP-4) -- verbatim for the
 * Anthropic fast path, translated for OpenAI-style upstreams (AIPP-6) -- then
 * emits a content-free canonical usage event to the sink registry (AIPP-3) and
 * the Tokemetry outbox (AIPP-5). Non-streaming path; SSE lands with 6.3.
 *
 * `handle()` is a pure request handler (testable against a mock transport);
 * `listen()` wraps it in a node:http server.
 */

import { redactString } from '../config/redact.js';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Config } from '../config/index.js';
import { DEFAULT_RESPONSES_MODELS } from '../config/schema.js';
import {
  chatToResponsesRequest,
  isResponsesObject,
  responsesSseToChatSse,
  responsesToChatCompletion,
  usesResponsesApi,
} from './responses-bridge.js';
import {
  RequestContext,
  buildUsageEvent,
  type Clock,
  type EventSinkRegistry,
  type IdGen,
  type TerminalState,
} from '../lifecycle/index.js';
import { requestNeverSent, timedOutAfterSend } from '../providers/errors.js';
import { relayWithFailure, UpstreamStreamError } from './stream-failure.js';
import {
  retryAfterHeader,
  retryAfterMs,
} from '../routing/rate-limit-headers.js';
import { ProviderRegistryError } from '../providers/registry.js';
import type {
  AdapterTimeouts,
  CanonicalProviderRequest,
  ErrorCategory,
  ProviderAdapter,
  ProviderUsage,
  Transport,
  TransportOptions,
  TransportRequest,
  TransportResponse,
  UpstreamProtocol,
} from '../providers/types.js';
import {
  CLAUDE_PLATFORMS,
  platformModelId,
  resolveModel,
  speaksAnthropicMessages,
} from '../models/index.js';
import { buildModelRegistry } from '../models/builtin.js';
import type { ModelRegistry } from '../models/registry.js';
import {
  planRoute,
  requestMessages,
  requiredCapabilitiesFor,
  checkDowngrade,
  applyDowngradeHeaders,
  applyOverflowHeaders,
  isReliabilityStatus,
  isReliabilityCategory,
  DEFAULT_DOWNGRADE_MAPPING,
  backoffDelayMs,
  shouldPreStreamRetry,
  CooldownManager,
  type CooldownBlock,
  type CooldownTarget,
  classifyComplexity,
  resolvePolicy,
  loadPolicyFile,
  type RoutingDecision,
  type FallbackTrigger,
  type RetryPolicy,
  type RoutingPolicy,
  type DowngradeResult,
} from '../routing/index.js';
import {
  checkContinuation,
  continuationMessage,
  detectBoundState,
  stripBoundState,
  type BoundStateKind,
  type ContinuationDecision,
  type ContinuationOrigin,
  type ContinuationPolicy,
  type ContinuationSurface,
} from '../routing/continuation.js';
import {
  PINNING_MODES,
  SessionBindingStore,
  originKey,
  policyVersion,
  sessionKey,
  type SessionBinding,
} from '../routing/session.js';
import {
  anthropicError,
  anthropicDefinedTools,
  anthropicToOpenAIRequest,
  encodeAnthropicStream,
  openAIResponseToAnthropic,
  parseMessagesRequest,
  statusForAnthropicError,
  streamEventsForAnthropicMessage,
  type AnthropicErrorEnvelope,
  type AnthropicErrorType,
  type ParsedMessagesRequest,
  type TranslatedRequest,
} from '../protocols/anthropic/index.js';
import type { TokemetryOutbox } from '../integrations/tokemetry/index.js';
import {
  buildResponsesObject,
  chatResponseToCanonical,
  decideHostedTools,
  responsesToChatDrops,
  encodeResponsesStream,
  parseResponsesRequest,
  responsesError,
  responsesToChatBody,
  responsesRequestedToolNames,
  streamEventsForResult,
  stripDeniedFunctionTools,
  type ResponsesEcho,
  type ResponsesErrorEnvelope,
  type ResponsesErrorType,
} from '../protocols/openai-responses/index.js';
import {
  anthropicResponseToChat,
  buildChatCompletion,
  chatCompletionToCanonical,
  chatError,
  translateChatRequest,
  encodeChatStream,
  parseChatRequest,
  streamEventsForChatResult,
  type ChatErrorEnvelope,
  type ChatErrorType,
  type ParsedChatRequest,
} from '../protocols/openai-chat/index.js';
import {
  anthropicThinkingToGlm,
  extractGlmReasoningContent,
  glmReasoningToAnthropicBlock,
} from '../providers/zai/index.js';
import { anthropicThinkingToErgo } from '../providers/bedrock/index.js';
import { translateChatToGemini } from '../providers/google/translate.js';
import { translateChatToOllama } from '../providers/ollama/translate.js';
import { ToolAuthorizer, decideToolEnforcement } from '../tools/index.js';
import type { BudgetManager } from '../ops/budget/index.js';
import { LedgerBusyError } from '../ops/budget/ledger.js';
import {
  computeCacheKey,
  credentialFingerprint,
  type CacheScope,
  type ResponseCache,
} from '../ops/cache/index.js';
import type { MeshStore } from '../ops/mesh/index.js';
import {
  dashboardHtml,
  listRuns,
  getRun,
  HistorySummarizer,
} from '../ops/dashboard/index.js';
import { dataFile, DATA_FILES } from '../ops/trackers/paths.js';
import { tapExchange } from '../fixtures/gateway-tap.js';
import {
  DEFAULT_LIABILITY_SETTINGS,
  estimateInputTokens,
} from '../ops/budget/liability.js';
import { exporterHealth } from '../integrations/tokemetry/index.js';
import { isLoopbackHost } from '../config/loader.js';
import { resolveSecret } from '../config/credentials.js';
import { timingSafeEqualStr } from '../config/security.js';
import {
  checkRequestLimits,
  MAX_REQUEST_BYTES,
  type LimitPolicy,
} from './limits.js';
import { readRequestBody } from './intake.js';
import { CouncilError, runCouncil } from '../council/core.js';
import {
  councilHost,
  councilRequestSchema,
  councilSettings,
  type CouncilRequest,
} from '../council/host.js';
import {
  handleCodexPassthrough,
  isCodexPath,
  type CodexPassthroughDeps,
} from './codex-passthrough.js';
import type { ContentBuffer } from './content-buffer.js';
import {
  EstimateRateLimiter,
  estimateChat,
  listModels,
} from './openai-endpoints.js';
import { httpTransport } from './transport.js';
import {
  anthropicToChatStream,
  chatToAnthropicStream,
  chatToResponsesStream,
  observeVerbatimStream,
  withoutChatUsageFrames,
  type StreamCompletion,
  type StreamEnd,
} from './stream-pipeline.js';
import type { UsageProvenance } from '../lifecycle/usage-event.js';
import type { PriceSource } from '../ops/pricing/store.js';
import {
  checkEligibility,
  isDispatchable,
  type CredentialClass,
  type EligibilityDecision,
} from '../routing/eligibility.js';
import { checkContentUse } from '../routing/content-use.js';
import {
  checkDataRegion,
  PROJECT_HEADER,
  projectFromHeader,
} from '../routing/data-region.js';
import { ratesFor } from '../ops/pricing/snapshot.js';
import type { SubscriptionWindowTracker } from '../ops/subscription/windows.js';
import {
  chooseDynamic,
  downshiftOf,
  qualityTable,
  windowPressure,
  type Candidate,
  type QualityEntry,
  type DynamicDecision,
} from '../routing/dynamic.js';
import {
  finiteOrNull,
  type ShadowRecorder,
} from '../routing/dynamic-shadow.js';
import {
  inCanary,
  PROBE_MAX_TOKENS,
  type OverflowDecision,
  type OverflowDecisionStore,
  type OverflowSpend,
} from '../routing/overflow.js';
import type { Complexity } from '../routing/complexity.js';
import type { ProviderLimitTracker } from '../ops/limits/provider-limits.js';
import { guardRequest } from './request-guard.js';
import {
  applyTransformHeader,
  nativeBody,
  protocolTransform,
  relayUpstreamError,
  translatedUpstreamErrorMessage,
  relayedHeaders,
  type NativeBody,
} from './native-fidelity.js';
import {
  DEFAULT_CREDENTIAL_MODE,
  classifyClientCredential,
  headersForHop,
  type ClientCredentialKind,
  type CredentialMode,
  type HopRoute,
} from './credential-policy.js';

/**
 * A stream that did not complete: the client abandoned it (Task 32.3) or the
 * upstream failed mid-way (Task 32.6), and how its usage is labelled.
 */
interface StreamFailure {
  outcome: Extract<ErrorCategory, 'client_cancelled' | 'provider_stream_error'>;
  provenance: Extract<UsageProvenance, 'abort-estimated' | 'uncertain'>;
}

/** A gateway request (transport-agnostic). */
export interface GatewayRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
  /** Aborted when the client disconnects; cancels the upstream request. */
  signal?: AbortSignal;
}

/** A gateway response. */
/**
 * Usage of an upstream error that arrived complete (status and body).
 *
 * Nothing was generated, so it is a known zero, recorded as `estimated`
 * because it is inferred rather than reported. Holding it as unknown would
 * keep its budget reservation until a manual release, letting a burst of
 * rate limits fill the hourly window with spend that never happened (owner
 * decision Q12). A transport failure or a stream cut off mid-generation is
 * different and stays `uncertain`. Usage the provider did report wins.
 *
 * @param reported - The usage parsed from the error response, if any.
 * @returns Event fields for the usage and its provenance.
 */
function errorUsage(reported: ProviderUsage | undefined): {
  usage: ProviderUsage;
  provenance?: UsageProvenance;
} {
  return reported
    ? { usage: reported }
    : { usage: { inputTokens: 0, outputTokens: 0 }, provenance: 'estimated' };
}

export interface GatewayResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  /**
   * A streamed body, written to the client incrementally as it is produced
   * (Task 17). When set, {@link body} is empty and this is the response payload;
   * the transport layer flushes the headers first so the client measures a real
   * time-to-first-token. Consumed at most once.
   */
  stream?: AsyncIterable<string>;
}

export interface GatewayDeps {
  config: Config;
  registry: {
    get(id: string): ProviderAdapter;
    has(id: string): boolean;
    /** Providers disabled in config, kept out of fallbacks (Task 24). */
    disabledIds?(): ReadonlySet<string>;
    /** Every registered provider id. */
    ids?(): string[];
    /** Whether a provider has a configured API key (Task 61.1). */
    hasKey?(id: string): boolean;
  };
  transport?: Transport;
  /** Local Tokemetry price snapshot (Task 25); used by /v1/estimate. */
  pricing?: PriceSource;
  sinks?: EventSinkRegistry;
  outbox?: TokemetryOutbox;
  /** Tool authorization; defaults to one built from `config.tools`. */
  toolAuthorizer?: ToolAuthorizer;
  /** Model registry for capability-aware routing; defaults to the built-ins. */
  modelRegistry?: ModelRegistry;
  /**
   * Current budget utilisation percent (0-100+), consulted for budget
   * downgrade. Defaults to the injected {@link budget} ledger's daily percent,
   * else 0 (never downgrades).
   */
  budgetPercent?: () => number;
  /**
   * The unified budget ledger. When present and enabled, a breaching pre-request
   * check with a `block` action rejects the request with a budget_exceeded
   * outcome; its daily percent also feeds the downgrade seam by default.
   */
  budget?: BudgetManager;
  /**
   * Subscription-window tracker (Task 67). Fed the unified rate-limit headers
   * of every Messages response sent on a subscription credential.
   */
  subscriptionWindows?: SubscriptionWindowTracker;
  /** Dynamic-routing shadow log (Task 68.2); present in shadow and live mode. */
  dynamicShadow?: ShadowRecorder;
  /** Live overflow decisions per session (Task 73); present in live mode. */
  overflowDecisions?: OverflowDecisionStore;
  /** Overflow spend this month, for the overflow cap (Task 73). */
  overflowSpend?: OverflowSpend;
  /**
   * Per-provider limits (Task 77): a hop to a provider over its budget,
   * rate or model list is skipped like any other ineligible hop.
   */
  providerLimits?: ProviderLimitTracker;
  /** Test seam for the Codex pass-through's upstream (Task 47). */
  codexRequest?: CodexPassthroughDeps['requestImpl'];
  /**
   * Response cache. On a hit the cached body is returned and a local-only event
   * is emitted (excluded from Tokemetry export, since no provider tokens were
   * consumed). Enablement and deterministic gating come from the cache.
   */
  cache?: ResponseCache;
  /**
   * Local mesh/osmosis store. When present and `mesh.enabled`, exposes the
   * read-only memory endpoints behind the management-auth rule. No network I/O.
   */
  mesh?: MeshStore;
  /** Data directory for the dashboard's history reads; defaults to the config home. */
  dataDir?: string;
  /** Request size / JSON-depth limits (NFR-SEC-008); defaults applied when omitted. */
  limits?: LimitPolicy;
  /**
   * Local-only content buffer. When present and `contentLog.enabled`, the
   * winning attempt's request/response bodies are recorded here for the
   * HistorySink to drain; content never enters the canonical usage event or
   * the Tokemetry export (Task 16).
   */
  contentBuffer?: ContentBuffer;
  /**
   * Ordered account labels available for a provider, used for token-pool
   * account rotation on an auth failure. Defaults to none (no rotation). The
   * real token-pool source is wired in a later subtask.
   */
  accountsFor?: (provider: string) => string[];
  /** Backoff sleep (injected for deterministic retry tests). */
  sleep?: (ms: number) => Promise<void>;
  /** RNG for retry jitter (injected for deterministic retry tests). */
  random?: () => number;
  /** Provider cooldown breaker; defaults to one built from `config.routing.cooldown`. */
  cooldown?: CooldownManager;
  /**
   * Agent-routing policy for live enforcement. When omitted and
   * `routing.policy.enforce` is set, it is loaded from `<home>/policy.yaml`.
   * Pass `null` to disable enforcement even when the flag is on.
   */
  routingPolicy?: RoutingPolicy | null;
  clock?: Clock;
  genId?: IdGen;
  now?: () => number;
}

function header(
  headers: Record<string, string>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  return undefined;
}

/**
 * Ask an OpenAI-style upstream to report usage on a streamed response.
 *
 * Chat Completions emits its trailing, choice-less usage chunk only when the
 * request opts in; without this a streamed response carries no token counts at
 * all, so the usage event, budget enforcement and the Tokemetry export all see
 * zero spend. Applied only where the gateway builds the upstream body itself
 * (the translated paths). The verbatim chat path forwards the client's own
 * body, and injecting this there would add a usage chunk the client never
 * asked for -- that stream is the client's to shape.
 *
 * @param body The upstream chat body the gateway constructed.
 * @param streaming Whether this dispatch is streaming.
 * @returns The body, with the usage opt-in added when streaming.
 */
function withStreamUsage(
  body: Record<string, unknown>,
  streaming: boolean,
): Record<string, unknown> {
  if (!streaming) {
    return body;
  }
  return { ...body, stream_options: { include_usage: true } };
}

/**
 * Put a translated chat body's output cap in the field the provider takes
 * (Task 54.1): OpenAI's current models reject `max_tokens` and require
 * `max_completion_tokens`. Applied only where the gateway builds the upstream
 * body itself, like {@link withStreamUsage}.
 *
 * @param body The upstream chat body the gateway constructed.
 * @param adapter The hop's provider adapter.
 * @returns The body, with the cap renamed when the provider requires it.
 */
function withChatMaxTokensField(
  body: Record<string, unknown>,
  adapter: ProviderAdapter,
): Record<string, unknown> {
  if (
    adapter.chatMaxTokensField !== 'max_completion_tokens' ||
    body.max_tokens === undefined
  ) {
    return body;
  }
  const { max_tokens: cap, ...rest } = body;
  return { ...rest, max_completion_tokens: cap };
}

/**
 * Mark a response as an SSE stream (Task 17).
 *
 * Beyond the content type, the cache and buffering hints matter for real
 * time-to-first-token: an intermediary that buffers or caches an event stream
 * defeats incremental delivery no matter how promptly the gateway writes.
 */
function applySseHeaders(headers: Record<string, string>): void {
  headers['content-type'] = 'text/event-stream';
  headers['cache-control'] = 'no-cache';
  headers['connection'] = 'keep-alive';
  // Tells nginx-style proxies not to buffer the response.
  headers['x-accel-buffering'] = 'no';
}

function json(status: number, body: unknown): GatewayResponse {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

/** The bearer value of an `Authorization: Bearer <v>` header, if any. */
function bearerValue(headers: Record<string, string>): string | undefined {
  const auth = header(headers, 'authorization');
  return auth && /^Bearer\s+/i.test(auth)
    ? auth.replace(/^Bearer\s+/i, '')
    : undefined;
}

/**
 * True when the request presents the gateway access token, in `x-aipp-token`,
 * as an `Authorization: Bearer` value, or as `x-api-key` (clients that can only
 * be configured with an API key, such as Claude Code's ANTHROPIC_API_KEY).
 * Constant-time comparison so a token guess cannot be refined by timing.
 */
function presentsGatewayToken(
  headers: Record<string, string>,
  token: string | undefined,
): boolean {
  if (!token) {
    return false;
  }
  const candidates = [
    header(headers, 'x-aipp-token'),
    bearerValue(headers),
    header(headers, 'x-api-key'),
  ];
  return candidates.some(
    (presented) =>
      presented !== undefined && timingSafeEqualStr(presented, token),
  );
}

/**
 * The gateway authorization rule (FR-AUTH-012, amended by Task 26 / OD-1):
 * allowed when the gateway is bound to loopback (all callers are local), or
 * when a non-loopback deployment presents the configured access token. Applies
 * to inference endpoints as well as dashboard, control and memory endpoints.
 */
function gatewayAuthorized(
  headers: Record<string, string>,
  config: Config,
  token: string | undefined,
): boolean {
  if (isLoopbackHost(config.server.host)) {
    return true;
  }
  return presentsGatewayToken(headers, token);
}

/**
 * Remove the gateway access token from client headers before anything can be
 * forwarded upstream (Task 26). `x-aipp-token` is always dropped; an
 * `Authorization: Bearer` or `x-api-key` value is dropped only when it equals
 * the gateway token, so a client's own provider credential (for example a
 * Claude subscription token, OD-2) still passes through.
 */
function stripGatewayToken(
  headers: Record<string, string>,
  token: string | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    if (key === 'x-aipp-token') {
      continue;
    }
    if (token && key === 'authorization') {
      const value = /^Bearer\s+/i.test(v) ? v.replace(/^Bearer\s+/i, '') : v;
      if (timingSafeEqualStr(value, token)) {
        continue;
      }
    }
    if (token && key === 'x-api-key' && timingSafeEqualStr(v, token)) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

/**
 * The response-cache scope of a request (Task 29): a fingerprint of the
 * credential that will be used upstream (the client's own credential when it
 * sent one, otherwise the configured provider/account), plus the Anthropic beta
 * and version headers. Runs after gateway-token stripping, so the gateway token
 * never contributes.
 */
function cacheScopeFor(
  headers: Record<string, string>,
  hop: { provider: string; accountLabel?: string },
): CacheScope {
  const clientCredential =
    header(headers, 'authorization') ?? header(headers, 'x-api-key');
  return {
    credential: credentialFingerprint(
      clientCredential !== undefined
        ? `client:${clientCredential}`
        : `configured:${hop.provider}:${hop.accountLabel ?? 'default'}`,
    ),
    anthropicBeta: header(headers, 'anthropic-beta'),
    anthropicVersion: header(headers, 'anthropic-version'),
  };
}

/**
 * The account a subscription response belongs to (Task 67): a one-way
 * fingerprint of the client's credential, so readings from two accounts are
 * kept apart without the credential ever being stored.
 */
function subscriptionAccount(headers: Record<string, string>): string {
  const credential =
    header(headers, 'authorization') ?? header(headers, 'x-api-key') ?? '';
  return credentialFingerprint(`subscription:${credential}`).slice(0, 16);
}

/** A surface-shaped 401 for an inference request missing the gateway token. */
function inferenceUnauthorized(path: string): GatewayResponse {
  const message =
    'this gateway requires its access token: send it in the x-aipp-token ' +
    'header, or configure it as the client API key';
  if (path === '/v1/responses') {
    return responsesErrorResponse(
      401,
      responsesError('authentication_error', message),
    );
  }
  if (path === '/v1/chat/completions') {
    return chatErrorResponse(401, chatError('authentication_error', message));
  }
  return errorResponse(anthropicError('authentication_error', message));
}

/**
 * Content-Security-Policy for the dashboard page (Task 93). The page carries
 * its script and style inline and talks only to this gateway.
 */
const DASHBOARD_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
  "connect-src 'self'; base-uri 'none'; form-action 'none'; " +
  "frame-ancestors 'none'";

/** Query-string value from a URL, or undefined. */
function queryParam(url: string, name: string): string | undefined {
  const q = url.split('?')[1];
  if (!q) {
    return undefined;
  }
  for (const pair of q.split('&')) {
    const [k, v] = pair.split('=');
    if (k === name) {
      try {
        return v ? decodeURIComponent(v) : '';
      } catch {
        // Malformed percent-encoding: treat as absent, never a 500.
        return undefined;
      }
    }
  }
  return undefined;
}

/** A copy of a response with one more header. */
function withHeader(
  response: GatewayResponse,
  name: string,
  value: string,
): GatewayResponse {
  return { ...response, headers: { ...response.headers, [name]: value } };
}

/** A copy of a header map with lower-case names. */
function lowerCaseKeys(
  headers: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
}

function errorResponse(envelope: AnthropicErrorEnvelope): GatewayResponse {
  return json(statusForAnthropicError(envelope.error.type), envelope);
}

/** Paths whose clients expect OpenAI's error envelope. */
const OPENAI_STYLE_PATHS: readonly string[] = [
  '/v1/chat/',
  '/v1/responses',
  '/v1/completions',
  '/v1/embeddings',
];

/**
 * The error body for a failure that happens before a surface handler runs
 * (no such route, body too large), in the envelope of the surface the path
 * belongs to (Task 99). An OpenAI SDK reads `error.message` and `error.type`
 * at the top of `error`; given Anthropic's envelope it reports only "400
 * status code (no body)". Paths of neither family get Anthropic's envelope,
 * as before.
 */
export function surfaceErrorBody(
  path: string,
  type: 'invalid_request_error' | 'not_found_error',
  message: string,
): string {
  const openaiStyle =
    isCodexPath(path) || OPENAI_STYLE_PATHS.some((p) => path.startsWith(p));
  return JSON.stringify(
    openaiStyle ? chatError(type, message) : anthropicError(type, message),
  );
}

/** Extract the tool names from an Anthropic `tools` array (skip malformed). */
function requestedToolNames(tools: unknown[] | undefined): string[] {
  if (!Array.isArray(tools)) {
    return [];
  }
  const names: string[] = [];
  for (const tool of tools) {
    const name = (tool as { name?: unknown }).name;
    if (typeof name === 'string' && name.length > 0) {
      names.push(name);
    }
  }
  return names;
}

/**
 * Drop denied tools from a request (both the typed `tools` and the raw body)
 * so the model cannot call them even when only a partial set was denied.
 */
function stripDeniedTools(
  request: ParsedMessagesRequest,
  allowed: Set<string>,
): void {
  const keep = (tool: unknown): boolean => {
    const name = (tool as { name?: unknown }).name;
    return typeof name === 'string' && allowed.has(name);
  };
  if (Array.isArray(request.tools)) {
    request.tools = request.tools.filter(keep);
  }
  const rawTools = (request.raw as { tools?: unknown }).tools;
  if (Array.isArray(rawTools)) {
    (request.raw as { tools: unknown[] }).tools = rawTools.filter(keep);
  }
}

/** Map a canonical error category to an Anthropic client error type. */
export function categoryToAnthropicError(
  category: ErrorCategory,
): AnthropicErrorType {
  switch (category) {
    case 'provider_auth_error':
    case 'client_auth_error':
      return 'authentication_error';
    case 'policy_rejected':
      return 'permission_error';
    case 'provider_rate_limited':
      return 'rate_limit_error';
    case 'provider_overloaded':
      return 'overloaded_error';
    case 'provider_validation_error':
    case 'client_validation_error':
      return 'invalid_request_error';
    default:
      return 'api_error';
  }
}

/** Map a canonical error category to an OpenAI Responses client error. */
export function categoryToResponsesError(category: ErrorCategory): {
  type: ResponsesErrorType;
  status: number;
} {
  switch (category) {
    case 'provider_auth_error':
    case 'client_auth_error':
      return { type: 'authentication_error', status: 401 };
    case 'policy_rejected':
      return { type: 'permission_error', status: 403 };
    case 'provider_rate_limited':
    case 'provider_overloaded':
      return { type: 'rate_limit_error', status: 429 };
    case 'provider_validation_error':
    case 'client_validation_error':
    case 'capability_unsupported':
      return { type: 'invalid_request_error', status: 400 };
    default:
      return { type: 'server_error', status: 500 };
  }
}

/** An OpenAI-shaped error response for the Responses surface. */
function responsesErrorResponse(
  status: number,
  envelope: ResponsesErrorEnvelope,
): GatewayResponse {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(envelope),
  };
}

/** Map a canonical error category to an OpenAI Chat client error. */
export function categoryToChatError(category: ErrorCategory): {
  type: ChatErrorType;
  status: number;
} {
  switch (category) {
    case 'provider_auth_error':
    case 'client_auth_error':
      return { type: 'authentication_error', status: 401 };
    case 'policy_rejected':
      return { type: 'permission_error', status: 403 };
    case 'provider_rate_limited':
    case 'provider_overloaded':
      return { type: 'rate_limit_error', status: 429 };
    case 'provider_validation_error':
    case 'client_validation_error':
    case 'capability_unsupported':
      return { type: 'invalid_request_error', status: 400 };
    default:
      return { type: 'server_error', status: 500 };
  }
}

/** An OpenAI-shaped error response for the Chat surface. */
function chatErrorResponse(
  status: number,
  envelope: ChatErrorEnvelope,
): GatewayResponse {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(envelope),
  };
}

/** The function-tool names in a chat `tools` array (skip malformed). */
function requestedChatToolNames(tools: unknown[] | undefined): string[] {
  if (!Array.isArray(tools)) {
    return [];
  }
  const names: string[] = [];
  for (const tool of tools) {
    const name = (tool as { function?: { name?: unknown } }).function?.name;
    if (typeof name === 'string' && name.length > 0) {
      names.push(name);
    }
  }
  return names;
}

/** Drop denied function tools from a chat request (typed + raw). */
function stripDeniedChatTools(
  request: ParsedChatRequest,
  allowed: Set<string>,
): void {
  const keep = (tool: unknown): boolean => {
    const name = (tool as { function?: { name?: unknown } }).function?.name;
    return typeof name === 'string' && allowed.has(name);
  };
  if (Array.isArray(request.tools)) {
    request.tools = request.tools.filter(keep);
  }
  const rawTools = (request.raw as { tools?: unknown }).tools;
  if (Array.isArray(rawTools)) {
    (request.raw as { tools: unknown[] }).tools = rawTools.filter(keep);
  }
}

/** Request-derived fields echoed back onto a reconstructed Responses object. */
function buildResponsesEcho(request: {
  instructions?: string;
  maxOutputTokens?: number;
  metadata?: Record<string, unknown>;
  parallelToolCalls?: boolean;
  temperature?: number;
  topP?: number;
  toolChoice?: unknown;
  reasoningEffort?: string;
  reasoningSummary?: unknown;
  raw: Record<string, unknown>;
}): ResponsesEcho {
  const rawTools = (request.raw as { tools?: unknown }).tools;
  return {
    instructions: request.instructions ?? null,
    maxOutputTokens: request.maxOutputTokens ?? null,
    metadata: request.metadata,
    parallelToolCalls: request.parallelToolCalls,
    temperature: request.temperature ?? null,
    topP: request.topP ?? null,
    toolChoice: request.toolChoice,
    tools: Array.isArray(rawTools) ? rawTools : undefined,
    reasoning:
      request.reasoningEffort !== undefined
        ? {
            effort: request.reasoningEffort,
            summary: request.reasoningSummary ?? null,
          }
        : undefined,
  };
}

/** Why a hop was not admitted (Task 36). */
interface HopRefusal {
  kind: 'blocked' | 'busy' | 'cancelled';
  outcome: 'budget_exceeded' | 'internal_error' | 'client_cancelled';
  message: string;
}

/** One planned upstream attempt: a resolved provider/model plus its linkage. */
interface RoutingHop {
  provider: string;
  model: string;
  accountLabel?: string;
  /** Model this hop falls back FROM (set for non-primary hops). */
  fallbackFrom?: string;
  /** Why this hop exists (downgrade/reliability/rotation); unset for the primary. */
  fallbackTrigger?: FallbackTrigger;
  /** Same-model pre-stream retries already spent on this candidate. */
  retryCount?: number;
}

/** One request's session context (Task 38). */
interface RequestSession {
  /** The binding key; absent when the client sent no session id. */
  key?: string;
  /** The model-independent origin record's key (Task 55). */
  originKey?: string;
  binding?: SessionBinding;
  /** Where the session's last turn was served: the bound state's origin. */
  origin?: ContinuationOrigin;
  surface: ContinuationSurface;
  messageCount: number;
  /** Whether this request may take or follow a pin. */
  canPin: boolean;
  /** Whether a pin routed this request. */
  pinned: boolean;
  /** The model routing chose, which a first turn pins. */
  planned: { provider: string; model: string };
  routeReason: string;
}

/** One candidate hop as `aipp policy explain` reports it (Task 41). */
export interface ExplainedHop {
  role: 'primary' | 'fallback';
  provider: string;
  model: string;
  account?: string;
  /** Whether the client's body is forwarded without protocol translation. */
  native: boolean;
  credentialClass: CredentialClass;
  eligibility: { status: string; reason: string };
  continuation: { action: 'allow' } | { action: 'reject'; reason: string };
  /** What the hop would change, as `x-aipp-transform` would declare it. */
  transforms: string[];
  coolingDown: boolean;
}

/** How a request would be routed (Task 41). */
export interface RouteExplanation {
  requestedModel: string;
  policy: string;
  reason: string;
  complexity?: string;
  /** A subscription token pinned the route (Task 33, Task 58). */
  pinned: boolean;
  /** The budget downgrade applied to the primary (Task 58). */
  downgrade?: { from: string; to: string; reason: string };
  boundState: BoundStateKind[];
  continuationPolicy: ContinuationPolicy;
  hops: ExplainedHop[];
}

/** The budget state a Messages downgrade is decided on (Task 58). */
export interface BudgetDowngradeState {
  /** Daily spend plus open liability as a percent of the ceiling. */
  percent: number;
  /** A reached ceiling under onBreach 'downgrade' (Task 60.2). */
  breach?: { model: string; breachType: 'daily' | 'hourly' | 'monthly' };
}

/** One request's provider-bound state (Task 38). */
interface ContinuationGuard {
  surface: ContinuationSurface;
  kinds: BoundStateKind[];
  origin?: ContinuationOrigin;
  policy: ContinuationPolicy;
  /** Presumed issuers when the origin is unknown. */
  issuers: Partial<Record<BoundStateKind, string>>;
}

function categoryToTerminalState(category: ErrorCategory): TerminalState {
  switch (category) {
    case 'provider_timeout':
      return 'timeout';
    case 'client_cancelled':
      return 'client_cancelled';
    case 'client_validation_error':
    case 'provider_validation_error':
      return 'validation_error';
    case 'policy_rejected':
      return 'policy_rejected';
    default:
      return 'upstream_error';
  }
}

/** Declares a Messages `thinking` request the routed provider has no control for. */
const THINKING_CONTROL_TRANSFORM = 'thinking_control(dropped)';

/** Whether a Messages `thinking` field asks the model to reason. */
function thinkingRequested(thinking: unknown): boolean {
  const type = (thinking as { type?: unknown } | null | undefined)?.type;
  return type === 'enabled' || type === 'adaptive';
}

/**
 * What the adapter of a provider that is handed a Chat Completions body and
 * translates it itself (Gemini, Ollama) leaves out of `chatBody`, as
 * `x-aipp-transform` entries (Task 101). The gateway asks the adapter's own
 * translator, so the declaration cannot drift from the translation. Empty
 * for every other adapter.
 */
function adapterDropsOf(
  adapter: { upstreamProtocols: readonly string[] },
  chatBody: unknown,
): string[] {
  if (adapter.upstreamProtocols.includes('gemini')) {
    return translateChatToGemini(chatBody).transforms;
  }
  if (adapter.upstreamProtocols.includes('ollama')) {
    return translateChatToOllama(chatBody).transforms;
  }
  return [];
}

export class Gateway {
  private readonly deps: GatewayDeps;
  private readonly transport: Transport;
  private readonly toolAuthorizer: ToolAuthorizer;
  private readonly modelRegistry: ModelRegistry;
  private readonly cooldown: CooldownManager;
  private readonly routingPolicy: RoutingPolicy | null;
  private readonly estimateLimiter: EstimateRateLimiter;
  /** Session pins and last-served hops (Task 38). */
  private readonly sessions: SessionBindingStore;
  private cachedPolicyVersion?: string;
  /** The gateway access token, resolved once from inline or a credentialRef. */
  private readonly accessToken: string | undefined;
  /**
   * The dashboard summary, folded forward over the append-only history log
   * so a poll reads only what was appended since the last one (Task 84).
   * Created on first use: the data directory is only needed by the dashboard.
   */
  private historySummarizer?: HistorySummarizer;
  private server?: Server;
  /** Set by {@link beginShutdown}: new requests are refused (Task 105). */
  private draining = false;
  /** One promise per request being handled; each resolves, never rejects. */
  private readonly inFlight = new Set<Promise<void>>();

  constructor(deps: GatewayDeps) {
    this.deps = deps;
    this.transport = deps.transport ?? httpTransport;
    this.toolAuthorizer =
      deps.toolAuthorizer ?? new ToolAuthorizer(deps.config.tools);
    this.modelRegistry = deps.modelRegistry ?? buildModelRegistry();
    const cd = deps.config.routing.cooldown;
    this.cooldown =
      deps.cooldown ??
      new CooldownManager(
        {
          enabled: cd.enabled,
          allowedFails: cd.allowedFails,
          windowSeconds: cd.windowSeconds,
          cooldownSeconds: cd.cooldownSeconds,
          rateLimitSeconds: cd.rateLimitSeconds,
          maxRetryAfterSeconds: cd.maxRetryAfterSeconds,
          minFailureRatio: cd.minFailureRatio,
        },
        { now: deps.now },
      );
    // Load the agent-routing policy only when enforcement is on and none was
    // injected. A missing/invalid file yields null (enforcement is inert).
    this.routingPolicy =
      deps.routingPolicy !== undefined
        ? deps.routingPolicy
        : deps.config.routing.policy.enforce
          ? loadPolicyFile()
          : null;
    this.estimateLimiter = new EstimateRateLimiter({ now: deps.now });
    const sessionCfg = deps.config.routing.session;
    this.sessions = new SessionBindingStore({
      ttlMs: (sessionCfg?.ttlMinutes ?? 120) * 60_000,
      // A session holds a binding plus its origin record (Task 55).
      maxEntries: 2 * (sessionCfg?.maxSessions ?? 2000),
      now: deps.now,
    });
    this.accessToken = resolveSecret(deps.config.server.accessToken);
  }

  /** The session id a client sent, if any (Task 38). */
  private static sessionIdOf(
    headers: Record<string, string>,
  ): string | undefined {
    return (
      header(headers, 'x-aipp-session-id') ??
      header(headers, 'x-claude-code-session-id') ??
      // Codex CLI (observed with 0.114.0); Task 55.
      header(headers, 'session_id')
    );
  }

  /** Routing configuration a session pin is valid under. */
  private policyVersion(): string {
    this.cachedPolicyVersion ??= policyVersion(
      this.deps.config.routing,
      this.deps.config.models.overrides,
      this.routingPolicy,
    );
    return this.cachedPolicyVersion;
  }

  /**
   * Look up the request's session binding (Task 38) and, in a pinning mode,
   * route the request to the session's pinned model. Hard policies win: a
   * matched routing-policy rule is never overridden by a pin, a pin to a
   * disabled provider is ignored, and eligibility is still checked per hop.
   * A pin taken under other routing configuration, or (with
   * breakOnCompaction) before a compaction, is discarded.
   */
  private applySession(
    route: RoutingDecision,
    headers: Record<string, string>,
    surface: ContinuationSurface,
    requestedModel: string,
    messageCount: number,
    pinnable: boolean,
  ): RequestSession {
    const sessionId = Gateway.sessionIdOf(headers);
    const canPin =
      pinnable &&
      PINNING_MODES.has(this.deps.config.routing.mode) &&
      !route.policy.startsWith('policy:');
    const base: RequestSession = {
      surface,
      messageCount,
      canPin,
      planned: { provider: route.primary.provider, model: route.primary.model },
      routeReason: route.reason,
      pinned: false,
    };
    if (!sessionId) {
      return base;
    }
    const key = sessionKey(sessionId, surface, requestedModel);
    let binding = this.sessions.get(key);
    const breakOnCompaction =
      this.deps.config.routing.session?.breakOnCompaction ?? false;
    if (
      binding &&
      (binding.policyVersion !== this.policyVersion() ||
        (breakOnCompaction && messageCount < binding.messageCount))
    ) {
      this.sessions.delete(key);
      binding = undefined;
    }
    // The session's last served hop, whatever model it asked for: a model
    // switch keeps the origin of the state it carries (Task 55).
    const oKey = originKey(sessionId, surface);
    const session: RequestSession = {
      ...base,
      key,
      originKey: oKey,
      binding,
      origin: this.sessions.get(oKey)?.lastServed ?? binding?.lastServed,
    };
    const pin = binding?.pin;
    const disabled = this.deps.registry.disabledIds?.();
    if (pin && canPin && !disabled?.has(pin.provider)) {
      session.pinned = true;
      if (
        route.primary.provider !== pin.provider ||
        route.primary.model !== pin.model
      ) {
        route.fallbacks = route.fallbacks.filter(
          (f) => f.provider !== pin.provider || f.model !== pin.model,
        );
        route.primary = {
          ...route.primary,
          provider: pin.provider,
          model: pin.model,
          routedModel: pin.model,
        };
      }
      route.reason = `session pinned to ${pin.provider}/${pin.model} (${pin.reason})`;
    }
    return session;
  }

  /**
   * Remember where a session's turn was served (Task 38). The first served
   * turn in a pinning mode also takes the pin: the model routing chose for
   * it, not a reliability fallback that happened to serve it.
   */
  private recordServed(
    session: RequestSession,
    hop: RoutingHop,
    credential?: CredentialClass,
  ): void {
    if (!session.key) {
      return;
    }
    const now = this.sessions.timestamp();
    const existing = session.binding;
    const pin =
      existing?.pin ??
      (session.canPin
        ? { ...session.planned, reason: session.routeReason }
        : undefined);
    const lastServed = {
      provider: hop.provider,
      ...(hop.accountLabel ? { account: hop.accountLabel } : {}),
      ...(credential ? { credential } : {}),
    };
    this.sessions.set(session.key, {
      ...(pin ? { pin } : {}),
      lastServed,
      surface: session.surface,
      policyVersion: this.policyVersion(),
      messageCount: session.messageCount,
      createdAt: existing?.createdAt ?? now,
      lastUsedAt: now,
    });
    if (session.originKey) {
      this.sessions.set(session.originKey, {
        lastServed,
        surface: session.surface,
        policyVersion: this.policyVersion(),
        messageCount: session.messageCount,
        createdAt: existing?.createdAt ?? now,
        lastUsedAt: now,
      });
    }
  }

  /** The request's provider-bound state and how the guard treats it. */
  private continuationFor(
    surface: ContinuationSurface,
    body: unknown,
    origin: ContinuationOrigin | undefined,
    issuers: Partial<Record<BoundStateKind, string>> = {},
  ): ContinuationGuard {
    return {
      surface,
      kinds: detectBoundState(surface, body),
      origin,
      issuers,
      policy: this.deps.config.routing.continuation?.onBoundState ?? 'reject',
    };
  }

  /**
   * The continuation guard for a Responses request. With a known origin the
   * origin decides. Without one, encrypted reasoning is presumed to come from
   * the Responses provider the request is routed to (OpenAI, or Bedrock for
   * Ergo, Task 39) when OpenAI is the only possible issuer. When Bedrock is
   * usable as well the issuer cannot be told, so the reasoning is stripped
   * and declared on every hop, whatever onBoundState says: neither forwarded
   * on a guess nor refused (owner decision, Task 61.1).
   */
  private responsesGuard(
    body: unknown,
    origin: ContinuationOrigin | undefined,
    primaryProvider: string,
  ): ContinuationGuard {
    const native = this.speaks(primaryProvider, 'openai_responses');
    const guard = this.continuationFor(
      'openai_responses',
      body,
      origin,
      native ? { encrypted_reasoning: primaryProvider } : {},
    );
    if (
      origin === undefined &&
      guard.kinds.includes('encrypted_reasoning') &&
      this.reasoningIssuerAmbiguous()
    ) {
      return {
        ...guard,
        issuers: { encrypted_reasoning: UNKNOWN_ISSUER },
        policy: 'transform',
      };
    }
    return guard;
  }

  /**
   * Whether more than one provider could have issued encrypted reasoning:
   * OpenAI always can (a client may bring its own key), and any other
   * enabled, keyed provider that speaks Responses natively (Bedrock).
   */
  private reasoningIssuerAmbiguous(): boolean {
    const disabled = this.deps.registry.disabledIds?.();
    return (this.deps.registry.ids?.() ?? []).some(
      (id) =>
        id !== 'openai' &&
        !disabled?.has(id) &&
        this.deps.registry.hasKey?.(id) === true &&
        this.speaks(id, 'openai_responses'),
    );
  }

  /** The guard's verdict for one hop (Task 38). */
  private continuationCheck(
    guard: ContinuationGuard,
    hop: RoutingHop,
    native: boolean,
    credential?: CredentialClass,
  ): ContinuationDecision {
    if (guard.kinds.length === 0) {
      return { action: 'allow', transforms: [], strip: [] };
    }
    return checkContinuation(
      guard.kinds,
      {
        provider: hop.provider,
        account: hop.accountLabel,
        native,
        ...(credential ? { credential } : {}),
      },
      guard.origin,
      guard.policy,
      guard.issuers,
    );
  }

  /** Whether `provider`'s adapter speaks `protocol` natively. */
  private speaks(provider: string, protocol: string): boolean {
    try {
      return (
        this.deps.registry.get(provider).upstreamProtocols as readonly string[]
      ).includes(protocol);
    } catch {
      return false;
    }
  }

  /**
   * Drop the hops that cannot carry the request's bound state before any is
   * dispatched, so a failure can never fall back onto one (Task 38). A
   * removed primary hands over to the next admissible hop as a fallback.
   */
  private admissibleQueue(
    guard: ContinuationGuard,
    hops: RoutingHop[],
    native: (provider: string) => boolean,
    exclusions: string[],
    credentialOf?: (hop: RoutingHop, primary: boolean) => CredentialClass,
    /** Another reason to keep a hop out, as the text to report (Task 97). */
    unfit?: (hop: RoutingHop) => string | undefined,
  ): RoutingHop[] {
    const kept: RoutingHop[] = [];
    for (const [i, hop] of hops.entries()) {
      const reason = unfit?.(hop);
      if (reason !== undefined) {
        exclusions.push(reason);
        continue;
      }
      // Only the first hop dispatched may carry the client's key (Task 33).
      const decision = this.continuationCheck(
        guard,
        hop,
        native(hop.provider),
        credentialOf?.(hop, i === 0),
      );
      if (decision.action === 'reject') {
        exclusions.push(decision.reason);
      } else {
        kept.push(hop);
      }
    }
    if (kept.length > 0 && kept[0] !== hops[0]) {
      kept[0] = {
        ...kept[0],
        fallbackFrom: kept[0].fallbackFrom ?? hops[0].model,
        fallbackTrigger: kept[0].fallbackTrigger ?? 'eligibility',
      };
    }
    return kept;
  }

  /**
   * Keep a session on the account that served its last turn, so its bound
   * state stays valid and the provider's prompt cache stays warm.
   */
  private stickyAccount(
    hop: RoutingHop,
    origin: ContinuationOrigin | undefined,
  ): void {
    if (
      origin?.account &&
      origin.provider === hop.provider &&
      this.accountsFor(hop.provider).includes(origin.account)
    ) {
      hop.accountLabel = origin.account;
    }
  }

  /**
   * Plan the route for a request: resolve the requested model to a provider and
   * an ordered candidate list under the active routing mode. Returns null when
   * the requested model cannot be resolved at all (the caller surfaces the same
   * unknown-model error it did before routing existed). The request body is read
   * defensively so this works across all three surfaces (`messages` for
   * Anthropic/Chat, `input` for Responses).
   */
  /** `providers.<id>.credentialMode`, or the default (Task 33). */
  private credentialMode(provider: string): CredentialMode {
    const entry = (
      this.deps.config.providers as Record<
        string,
        { credentialMode?: CredentialMode } | undefined
      >
    )[provider];
    return entry?.credentialMode ?? DEFAULT_CREDENTIAL_MODE;
  }

  /**
   * The provider of the model the client named, from the built-in catalogue
   * only: an operator override or alias says where aipp sends the request,
   * not whose key the client holds (Task 54.2).
   */
  private requestedProvider(route: RoutingDecision): string | undefined {
    return resolveModel(route.requestedModel)?.provider;
  }

  /**
   * Headers for one upstream hop with the client-credential policy applied,
   * and the credential class the attempt records (Task 33).
   */
  private hopHeaders(
    headers: Record<string, string>,
    kind: ClientCredentialKind,
    hop: HopRoute,
  ): ReturnType<typeof headersForHop> {
    return headersForHop(headers, kind, hop, this.credentialMode(hop.provider));
  }

  /**
   * The eligibility of one hop's (provider, account, credential) tuple
   * (Task 34). Checked before every dispatch; only `allowed` is sent.
   */
  private hopEligibility(
    provider: string,
    accountLabel: string | undefined,
    credential: CredentialClass,
    model: string,
    headers: Record<string, string>,
  ): EligibilityDecision {
    const decision = checkEligibility(this.deps.config.routing.eligibility, {
      provider,
      account: accountLabel ?? 'default',
      credential,
    });
    if (!isDispatchable(decision)) {
      return decision;
    }
    // Task 80: session content goes only where the provider does not train
    // on it; `unknown` is refused like `training`.
    const contentUse = checkContentUse(this.deps.config.routing.contentUse, {
      provider,
      account: accountLabel ?? 'default',
      credential,
    });
    if (!contentUse.allowed) {
      return { status: 'disallowed', reason: contentUse.reason };
    }
    // Task 69: the hop's data region must be allowed for the request's
    // project; refused hops join the eligibility exclusions like any other.
    const region = checkDataRegion(this.deps.config.routing.dataRegion, {
      provider,
      model,
      project: projectFromHeader(header(headers, PROJECT_HEADER)),
    });
    if (!region.allowed) {
      return { status: 'disallowed', reason: region.reason };
    }
    // Task 77: provider limits bound API spend only; a subscription hop
    // costs nothing extra and has its own windows.
    if (credential !== 'subscription') {
      const limit = this.deps.providerLimits?.check(provider, model);
      if (limit && !limit.allowed) {
        return { status: 'disallowed', reason: limit.reason ?? 'limits' };
      }
    }
    return decision;
  }

  /**
   * Soft spend admission for one hop (Task 36): reserve its estimated
   * liability and commit the dispatch intent, immediately before sending.
   * Returns undefined when the hop may be sent, else why not. A client that
   * left while the ledger was consulted is not sent to: its reservation is
   * released. Subscription hops are not API spend and are not admitted.
   */
  private async admitHop(
    attempt: { attemptId: string },
    logicalRequestId: string,
    hop: {
      provider: string;
      model: string;
      body: unknown;
      fallbackTrigger?: FallbackTrigger;
    },
    credentialClass: CredentialClass,
    signal: AbortSignal | undefined,
  ): Promise<HopRefusal | undefined> {
    if (credentialClass === 'subscription') {
      return undefined;
    }
    // Task 102: an overflow hop reserves against the monthly overflow cap
    // before it is sent, so requests in flight at once cannot pass it
    // together. Released again when the hop is not sent after all.
    const overflow =
      hop.fallbackTrigger === 'overflow' ? this.deps.overflowSpend : undefined;
    if (overflow) {
      const cap = this.deps.config.routing.dynamic.overflowMonthlyUsd;
      if (!overflow.tryReserve(attempt.attemptId, hop, cap)) {
        return {
          kind: 'blocked',
          outcome: 'budget_exceeded',
          message:
            `Overflow budget reached: $${overflow.spent().toFixed(2)} of the ` +
            `$${cap.toFixed(2)} monthly overflow cap ` +
            '(routing.dynamic.overflowMonthlyUsd), counting requests in flight.',
        };
      }
    }
    const refusal = await this.admitToBudget(
      attempt,
      logicalRequestId,
      hop,
      signal,
    );
    if (refusal) {
      overflow?.release(attempt.attemptId);
    }
    return refusal;
  }

  /** The spend ledger's part of {@link admitHop}; nothing without a budget. */
  private async admitToBudget(
    attempt: { attemptId: string },
    logicalRequestId: string,
    hop: { provider: string; model: string; body: unknown },
    signal: AbortSignal | undefined,
  ): Promise<HopRefusal | undefined> {
    const budget = this.deps.budget;
    if (!budget) {
      return undefined;
    }
    try {
      const assessed = budget.assessHop(hop.provider, hop.model, hop.body);
      if (budget.refusesUnpriced(hop.provider, hop.model)) {
        // Task 102: with budget.unpriced.action "refuse", a model the price
        // snapshot does not know is not sent to at all.
        return {
          kind: 'blocked',
          outcome: 'budget_exceeded',
          message:
            `No price is known for ${hop.provider}/${hop.model}, and ` +
            'budget.unpriced.action is "refuse"; request blocked.',
        };
      }
      const result = await budget.admit({
        attemptId: attempt.attemptId,
        logicalRequestId,
        provider: hop.provider,
        model: hop.model,
        liabilityUsd: assessed.usd,
        // Sent right after: the intent commits with the admission (one fsync).
        dispatchNow: true,
      });
      if (!result.admitted) {
        return {
          kind: 'blocked',
          outcome: 'budget_exceeded',
          message: `Budget exceeded (${result.breachType} limit); request blocked.`,
        };
      }
      if (signal?.aborted) {
        // Admitted, but nothing will be sent: no liability is left behind.
        await budget.release(attempt.attemptId);
        return {
          kind: 'cancelled',
          outcome: 'client_cancelled',
          message: 'Client disconnected before dispatch.',
        };
      }
      return undefined;
    } catch (err) {
      if (err instanceof LedgerBusyError) {
        return {
          kind: 'busy',
          outcome: 'internal_error',
          message: 'Spend ledger busy; retry shortly.',
        };
      }
      throw err;
    }
  }

  /**
   * The saved upstream error, marked with the hops eligibility excluded.
   * A client retries a 429 or 5xx (honouring retry-after) but stops on a 403,
   * so an upstream failure followed only by excluded fallbacks is answered
   * with the upstream error (owner decision Q10, option B).
   */
  private static withExclusions(
    failure: GatewayResponse,
    reasons: readonly string[],
  ): GatewayResponse {
    return {
      ...failure,
      headers: {
        ...failure.headers,
        'x-aipp-eligibility-excluded': reasons.join(', '),
      },
    };
  }

  /** The client-facing text for a refused hop (Task 34). */
  private static eligibilityMessage(reasons: readonly string[]): string {
    return (
      'No eligible route: every candidate provider/account/credential is ' +
      'disallowed, has no eligibility record (routing.eligibility), is not ' +
      'known to keep content out of training (routing.contentUse), or is ' +
      "outside the project's data regions (routing.dataRegion). " +
      `Excluded: ${reasons.join(', ')}.`
    );
  }

  /**
   * The subscription gate (Task 33, OD-2 / D-012). Returns an error response
   * when the client sent a Claude subscription token and passthrough is off,
   * else undefined. Unset means on for this personal deployment.
   */
  private subscriptionRefusal(
    kind: ClientCredentialKind,
  ): GatewayResponse | undefined {
    if (kind !== 'anthropic-subscription') {
      return undefined;
    }
    const enabled =
      this.deps.config.providers.anthropic?.subscriptionPassthrough ?? true;
    if (enabled) {
      return undefined;
    }
    return errorResponse(
      anthropicError(
        'permission_error',
        'This request carries a Claude subscription (OAuth) credential, and ' +
          'aipp is configured not to forward subscription credentials ' +
          '(providers.anthropic.subscriptionPassthrough is false). Use an ' +
          'Anthropic API key, or set the flag after reading ' +
          'docs/subscription-credentials.md.',
      ),
    );
  }

  private planRouteFor(
    requestedModel: string,
    raw: unknown,
    warn?: (message: string) => void,
    headers?: Record<string, string>,
    /**
     * Pin the route (Task 33, subscription passthrough): resolve the requested
     * model only, with no complexity, cascade, cross-provider or policy
     * rewrite, and no fallbacks.
     */
    pin = false,
  ): RoutingDecision | null {
    const body = (raw ?? {}) as Record<string, unknown>;
    const messages = requestMessages(body);
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    const hasReasoning =
      body.thinking != null ||
      body.reasoning != null ||
      body.reasoning_effort != null;
    const decision = planRoute(
      {
        requestedModel,
        messages,
        requiredCapabilities: requiredCapabilitiesFor({
          tools: hasTools,
          reasoning: hasReasoning,
        }),
      },
      {
        routing: pin
          ? {
              ...this.deps.config.routing,
              mode: 'passthrough',
              crossProviderCascade: {
                ...this.deps.config.routing.crossProviderCascade,
                enabled: false,
              },
            }
          : this.deps.config.routing,
        overrides: this.deps.config.models.overrides,
        registry: this.modelRegistry,
        warn,
        disabledProviders: this.deps.registry.disabledIds?.(),
      },
    );
    if (decision && pin) {
      decision.fallbacks = [];
      decision.neverDowngrade = true;
      return decision;
    }
    if (decision && this.deps.config.routing.policy.enforce) {
      this.enforcePolicy(decision, messages, headers ?? {});
    }
    return decision;
  }

  /**
   * Apply the agent-routing policy to a decision in place (FR-ROUTE-007/015).
   * A matching rule overrides the primary selection and records the policy name
   * and reason; a `neverDowngrade` rule blocks any later budget downgrade. Agent
   * identity and task type come from request headers. Inert when no policy is
   * loaded or no rule matches.
   */
  private enforcePolicy(
    decision: RoutingDecision,
    messages: Array<{ role: string; text: string }>,
    headers: Record<string, string>,
  ): void {
    if (!this.routingPolicy) {
      return;
    }
    const candidateModel = `${decision.primary.provider}/${decision.primary.model}`;
    const complexity =
      decision.complexity ?? classifyComplexity(messages).complexity;
    const resolution = resolvePolicy(
      this.routingPolicy,
      header(headers, 'x-aipp-agent-fingerprint'),
      header(headers, 'x-aipp-agent'),
      header(headers, 'x-aipp-task-type') ?? 'general',
      complexity,
      candidateModel,
    );
    decision.neverDowngrade = resolution.neverDowngrade;
    if (resolution.model === candidateModel) {
      return;
    }
    const resolved = resolveModel(resolution.model, {
      overrides: this.deps.config.models.overrides,
    });
    if (!resolved) {
      return; // unknown policy target: leave the mode selection untouched
    }
    decision.primary = {
      provider: resolved.provider,
      model: resolved.model,
      routedModel: resolved.model,
    };
    decision.policy = `policy:${resolution.resolvedBy}`;
    decision.reason = resolution.reason;
  }

  /**
   * The Messages route (Task 33): a subscription token pins it to the
   * requested Anthropic model, with no rewrite and no fallback (D-012).
   * Shared by the request path and policy explain (Task 58).
   */
  private planMessagesRoute(
    model: string,
    raw: unknown,
    headers: Record<string, string>,
    kind: ClientCredentialKind,
  ): { route: RoutingDecision; pinned: boolean } | null {
    if (kind === 'anthropic-subscription') {
      const pinnedRoute = this.planRouteFor(
        model,
        raw,
        undefined,
        headers,
        true,
      );
      if (pinnedRoute?.primary.provider === 'anthropic') {
        return { route: pinnedRoute, pinned: true };
      }
    }
    const route = this.planRouteFor(model, raw, undefined, headers);
    return route ? { route, pinned: false } : null;
  }

  /**
   * Where dynamic routing would send a Messages request (Tasks 68, 73): the
   * candidates are the rated models with a price, a key, an allowed data
   * region and a `no-training` record; the subscription is priced by its
   * window pressure. Shared by shadow and live mode so they cannot drift.
   *
   * @param requested The planned `provider/model`.
   * @param subscription Whether it is pinned to the client's subscription.
   */
  private decideDynamic(
    raw: unknown,
    headers: Record<string, string>,
    requested: string,
    subscription: boolean,
  ): {
    decision: DynamicDecision;
    complexity: Complexity;
    inputTokens: number;
  } {
    const cfg = this.deps.config.routing.dynamic;
    const snapshot = this.deps.pricing?.current();
    const body = (raw ?? {}) as Record<string, unknown>;
    const messages = requestMessages(body);
    const priced = (id: string) => {
      const slash = id.indexOf('/');
      return snapshot
        ? ratesFor(snapshot, id.slice(0, slash), id.slice(slash + 1))
        : undefined;
    };
    const candidates: Candidate[] = [];
    const table = qualityTable(cfg.qualityTiers);
    // Task 107: the requested Claude model on Bedrock and on Vertex. It is
    // the same model, so it takes the rating of the requested one.
    const twins = new Map<string, QualityEntry>();
    const requestedQuality = table[requested];
    if (requested.startsWith('anthropic/') && requestedQuality) {
      const model = requested.slice('anthropic/'.length);
      for (const platform of CLAUDE_PLATFORMS) {
        const entry = this.deps.config.providers[platform];
        const id = `${platform}/${platformModelId(platform, model, {
          bedrockProfile: this.deps.config.providers.bedrock?.inferenceProfile,
          models: entry?.models,
        })}`;
        if (!(id in table)) {
          twins.set(id, requestedQuality);
        }
      }
    }
    for (const [id, quality] of [...Object.entries(table), ...twins]) {
      const provider = id.slice(0, id.indexOf('/'));
      const rates = priced(id);
      // Task 69/70: never propose a model outside the project's regions.
      const region = checkDataRegion(this.deps.config.routing.dataRegion, {
        provider,
        model: id.slice(id.indexOf('/') + 1),
        project: projectFromHeader(header(headers, PROJECT_HEADER)),
      });
      // Task 80: overflow runs on aipp's configured keys, so a provider
      // that may train on content is never proposed.
      const contentUse = checkContentUse(this.deps.config.routing.contentUse, {
        provider,
        account: 'default',
        credential: 'configured',
      });
      if (
        rates &&
        region.allowed &&
        contentUse.allowed &&
        (this.deps.providerLimits?.check(
          provider,
          id.slice(id.indexOf('/') + 1),
        ).allowed ??
          true) &&
        this.deps.registry.has(provider) &&
        !this.deps.registry.disabledIds?.().has(provider) &&
        (this.deps.registry.hasKey?.(provider) ?? false)
      ) {
        candidates.push({
          id,
          quality,
          rates,
          ...(twins.has(id) ? { sameModel: true } : {}),
        });
      }
    }
    const account = subscriptionAccount(headers);
    const reading = this.deps.subscriptionWindows?.snapshotFor(account);
    // Task 77: subscriptions.claude may override the global limits.
    const own = this.deps.config.subscriptions.claude;
    const pressure = subscription
      ? windowPressure(
          reading,
          {
            softLimit: own?.softLimit ?? cfg.softLimit,
            hardLimit: own?.hardLimit ?? cfg.hardLimit,
          },
          Date.now(),
        )
      : { factor: 0 };
    const complexity = classifyComplexity(messages).complexity;
    const inputTokens = estimateInputTokens(body);
    const decision = chooseDynamic(
      {
        complexity,
        requested,
        subscription,
        needsTools: Array.isArray(body.tools) && body.tools.length > 0,
        needsVision: JSON.stringify(body.messages ?? '').includes(
          '"type":"image"',
        ),
        inputTokens,
        outputTokens: cfg.expectedOutputTokens,
        cachedShare: cfg.cachedShare,
        sessionTurns: cfg.sessionTurns,
      },
      priced(requested),
      candidates,
      pressure,
      cfg.preferSameModel,
    );
    return { decision, complexity, inputTokens };
  }

  /**
   * Shadow mode (Task 68.2): on a session's first Messages request, work out
   * where dynamic routing would send it and append that to the shadow log.
   * Never changes the route and never throws.
   *
   * @param requested The planned `provider/model`.
   * @param subscription Whether it is pinned to the client's subscription.
   */
  private recordDynamicShadow(
    raw: unknown,
    headers: Record<string, string>,
    requested: string,
    subscription: boolean,
  ): void {
    const recorder = this.deps.dynamicShadow;
    const sessionId = Gateway.sessionIdOf(headers);
    if (!recorder || !sessionId || recorder.has(sessionId)) {
      return;
    }
    try {
      const cfg = this.deps.config.routing.dynamic;
      const { decision, complexity, inputTokens } = this.decideDynamic(
        raw,
        headers,
        requested,
        subscription,
      );
      recorder.record({
        ts: new Date().toISOString(),
        sessionId,
        surface: 'anthropic_messages',
        complexity,
        requested,
        subscription,
        choice: decision.choice,
        stay: decision.stay,
        floor: decision.floor,
        pressure: finiteOrNull(decision.pressure.factor),
        ...(decision.pressure.window
          ? { window: decision.pressure.window }
          : {}),
        reason: decision.reason,
        options: decision.options
          .slice(0, 5)
          .map((o) => ({ id: o.id, usd: finiteOrNull(o.usd) })),
        inputTokens,
        ...downshiftOf(cfg.downshift, requested, subscription, complexity),
      });
    } catch {
      // Shadow mode is an observation; it must never fail a request.
    }
  }

  /**
   * Live overflow (Task 73, D-012 amendment of 2026-12-16). A canary share of
   * new subscription sessions may move, once at their first real turn, to the
   * model dynamic routing chooses when it beats the window-priced
   * subscription. The decision is kept per session and requested model, so a
   * session never moves mid-way. The moved hop is marked `overflow`: not the
   * primary, so the credential policy strips the client's token and the
   * configured key is used; the token never leaves Anthropic.
   *
   * At the overflow cap new sessions stay on the subscription, and a session
   * already moved is refused (moving it back would be a mid-session move).
   *
   * @param requested The planned primary (the requested Anthropic model).
   * @param subscription Whether the request is pinned to the subscription.
   * @param carries Whether a hop can carry the conversation's bound state.
   * @returns The hop to use as primary, a refusal, or neither (unchanged).
   */
  private liveOverflow(
    raw: unknown,
    headers: Record<string, string>,
    requested: { provider: string; model: string },
    subscription: boolean,
    carries: (hop: RoutingHop) => boolean,
  ): { hop?: RoutingHop; refusal?: string } {
    const cfg = this.deps.config.routing.dynamic;
    const store = this.deps.overflowDecisions;
    const sessionId = Gateway.sessionIdOf(headers);
    if (cfg.mode !== 'live' || !store || !subscription || !sessionId) {
      return {};
    }
    const maxTokens = (raw as { max_tokens?: unknown } | null)?.max_tokens;
    if (typeof maxTokens === 'number' && maxTokens < PROBE_MAX_TOKENS) {
      // Claude Code's probes check the subscription itself; never decided on.
      return {};
    }
    const requestedId = `${requested.provider}/${requested.model}`;
    const cap = cfg.overflowMonthlyUsd;
    const spent = this.deps.overflowSpend?.spent() ?? 0;
    const hopFor = (choice: string): RoutingHop => {
      const slash = choice.indexOf('/');
      return {
        provider: choice.slice(0, slash),
        model: choice.slice(slash + 1),
        fallbackFrom: requested.model,
        fallbackTrigger: 'overflow',
      };
    };
    const known = store.get(sessionId, requestedId);
    if (known) {
      if (known.outcome !== 'moved' || !known.choice) {
        return {};
      }
      if (spent >= cap) {
        return {
          refusal:
            `Overflow budget reached: $${spent.toFixed(2)} of the ` +
            `$${cap.toFixed(2)} monthly overflow cap ` +
            '(routing.dynamic.overflowMonthlyUsd). This session was moved ' +
            `off the subscription to ${known.choice} and cannot move back ` +
            'mid-session; start a new session to use the subscription.',
        };
      }
      return { hop: hopFor(known.choice) };
    }
    const record = (
      outcome: OverflowDecision['outcome'],
      extra: Partial<OverflowDecision> = {},
    ): void =>
      store.set({
        ts: new Date().toISOString(),
        sessionId,
        requested: requestedId,
        outcome,
        ...extra,
      });
    if (!inCanary(sessionId, cfg.canaryPercent)) {
      record('control');
      return {};
    }
    let decided: ReturnType<Gateway['decideDynamic']>;
    try {
      decided = this.decideDynamic(raw, headers, requestedId, subscription);
    } catch {
      // No decision is a decision to stay; the session is not asked again.
      record('stayed', { reason: 'no decision' });
      return {};
    }
    const { decision, complexity } = decided;
    const detail: Partial<OverflowDecision> = {
      complexity,
      pressure: finiteOrNull(decision.pressure.factor),
      reason: decision.reason,
    };
    if (decision.stay || decision.choice === requestedId) {
      record('stayed', detail);
      return {};
    }
    const hop = hopFor(decision.choice);
    if (!carries(hop)) {
      record('guard', { ...detail, choice: decision.choice });
      return {};
    }
    if (spent >= cap) {
      record('cap', { ...detail, choice: decision.choice });
      return {};
    }
    record('moved', { ...detail, choice: decision.choice });
    return { hop };
  }

  /** The live budget state a downgrade is decided on. */
  private liveBudgetState(): BudgetDowngradeState {
    const breach = this.deps.budget?.breachDowngrade();
    return { percent: this.budgetPercent(), ...(breach ? { breach } : {}) };
  }

  /**
   * Budget downgrade: swap the primary model for a cheaper one when the budget
   * threshold is crossed. The swap is a distinct, header-marked routing event
   * (fallbackTrigger 'downgrade'), not a post-failure hop. A policy that pins
   * the model (neverDowngrade) suppresses it (FR-ROUTE-015). A reached budget
   * ceiling under onBreach 'downgrade' routes to budget.downgradeTo (Task
   * 60.2); the threshold downgrade wins.
   */
  private messagesDowngrade(
    route: RoutingDecision,
    budget: BudgetDowngradeState,
  ): DowngradeResult {
    const model = route.primary.model;
    if (route.neverDowngrade) {
      return checkDowngrade(model, 0, {
        enabled: false,
        thresholdPercent: 100,
        mapping: {},
      });
    }
    const dgCfg = this.deps.config.routing.downgrade;
    const downgrade = checkDowngrade(model, budget.percent, {
      enabled: dgCfg.enabled,
      thresholdPercent: dgCfg.thresholdPercent,
      mapping:
        Object.keys(dgCfg.mapping).length > 0
          ? dgCfg.mapping
          : DEFAULT_DOWNGRADE_MAPPING,
    });
    const breach = budget.breach;
    if (!downgrade.downgraded && breach && breach.model !== model) {
      return {
        downgraded: true,
        originalModel: model,
        newModel: breach.model,
        reason: `budget ${breach.breachType} ceiling reached (onBreach: downgrade)`,
      };
    }
    return downgrade;
  }

  /** The primary hop after a downgrade, marked as one. */
  private downgradedPrimary(
    resolved: { provider: string; model: string },
    downgrade: DowngradeResult,
  ): RoutingHop {
    if (!downgrade.downgraded) {
      return { provider: resolved.provider, model: resolved.model };
    }
    const re = resolveModel(downgrade.newModel, {
      overrides: this.deps.config.models.overrides,
    }) ?? { provider: resolved.provider, model: downgrade.newModel };
    return {
      provider: re.provider,
      model: re.model,
      fallbackFrom: downgrade.originalModel,
      fallbackTrigger: 'downgrade',
    };
  }

  /**
   * Explain how a request would be routed, without dispatching anything
   * (`aipp policy explain`, Task 41). Uses the same planning, credential,
   * eligibility, continuation and cooldown logic as a real request, so the
   * explanation cannot drift from behaviour: a subscription token pins a
   * Messages route and a budget downgrade is applied to its primary (Task
   * 58). Session pins and live overflow (Task 73) are not applied: the CLI
   * has no session.
   * @returns null when the requested model resolves to no provider.
   */
  explain(input: {
    surface: ContinuationSurface;
    body: Record<string, unknown>;
    headers?: Record<string, string>;
    /** Budget state to decide a downgrade on; the live one by default. */
    budget?: BudgetDowngradeState;
  }): RouteExplanation | null {
    const headers = input.headers ?? {};
    const requestedModel =
      typeof input.body.model === 'string' ? input.body.model : '';
    const kind = classifyClientCredential(headers);
    const messages = input.surface === 'anthropic_messages';
    const planned = messages
      ? this.planMessagesRoute(requestedModel, input.body, headers, kind)
      : (() => {
          const r = this.planRouteFor(
            requestedModel,
            input.body,
            undefined,
            headers,
          );
          return r ? { route: r, pinned: false } : null;
        })();
    if (!planned) {
      return null;
    }
    const route = planned.route;
    // The budget downgrade exists on /v1/messages only, as on the live path.
    const downgrade = messages
      ? this.messagesDowngrade(route, input.budget ?? this.liveBudgetState())
      : undefined;
    const primary = downgrade?.downgraded
      ? this.downgradedPrimary(route.primary, downgrade)
      : route.primary;
    const clientProtocol =
      input.surface === 'anthropic_messages' ? 'anthropic' : input.surface;
    // Task 107: on the Messages surface the model decides too (Claude on
    // Bedrock is native, Ergo on Bedrock is not), as in the request path.
    const native = (provider: string, model: string): boolean =>
      input.surface === 'anthropic_messages'
        ? speaksAnthropicMessages(provider, model)
        : this.speaks(provider, input.surface);
    const guard =
      input.surface === 'openai_responses'
        ? this.responsesGuard(input.body, undefined, route.primary.provider)
        : this.continuationFor(input.surface, input.body, undefined);
    const candidates = [primary, ...route.fallbacks];
    const hops = candidates.map((c, i): ExplainedHop => {
      const hop: RoutingHop = { provider: c.provider, model: c.model };
      const accounts = this.accountsFor(c.provider);
      if (accounts.length > 0) {
        hop.accountLabel = accounts[0];
      }
      const isNative = native(c.provider, c.model);
      const auth = this.hopHeaders(headers, kind, {
        provider: c.provider,
        native: isNative,
        primary: i === 0,
        requestedProvider: this.requestedProvider(route),
      });
      const eligibility = this.hopEligibility(
        c.provider,
        hop.accountLabel,
        auth.credentialClass,
        c.model,
        headers,
      );
      const continuation = this.continuationCheck(
        guard,
        hop,
        isNative,
        auth.credentialClass,
      );
      let upstream = 'unknown';
      // A native hop's own rewrites (model alias, Bedrock store:false) are
      // found the way the request path finds them: serialize and compare.
      let nativeChanges: string[] = [];
      try {
        const adapter = this.deps.registry.get(c.provider);
        upstream =
          isNative && input.surface === 'anthropic_messages'
            ? 'anthropic'
            : adapter.upstreamProtocols[0];
        if (isNative) {
          const serialized = adapter.serializeRequest({
            model: c.model,
            stream: false,
            body: { ...input.body, model: c.model },
            headers: {},
            upstreamProtocol: clientProtocol as UpstreamProtocol,
          });
          nativeChanges = nativeBody(
            JSON.stringify(input.body),
            serialized.body ?? '',
            { model: i === 0 ? 'alias' : 'reliability' },
          ).transforms;
        }
      } catch {
        // an unregistered provider is reported through `upstream: unknown`
      }
      return {
        role: i === 0 ? 'primary' : 'fallback',
        provider: c.provider,
        model: c.model,
        ...(hop.accountLabel ? { account: hop.accountLabel } : {}),
        native: isNative,
        credentialClass: auth.credentialClass,
        eligibility: {
          status: eligibility.status,
          reason: eligibility.reason,
        },
        continuation:
          continuation.action === 'reject'
            ? { action: 'reject', reason: continuation.reason }
            : { action: 'allow' },
        transforms: [
          ...(isNative
            ? nativeChanges
            : [protocolTransform(clientProtocol, upstream)]),
          ...(continuation.action === 'allow' ? continuation.transforms : []),
        ],
        // By model too (Task 106): a model can cool while its provider
        // serves the others. An account's own rate limit is not shown
        // here; the credential is not known before a request arrives.
        coolingDown: !this.cooldown.isAvailable({
          provider: c.provider,
          model: c.model,
        }),
      };
    });
    return {
      requestedModel,
      policy: route.policy,
      reason: route.reason,
      ...(route.complexity ? { complexity: route.complexity } : {}),
      pinned: planned.pinned,
      ...(downgrade?.downgraded
        ? {
            downgrade: {
              from: downgrade.originalModel,
              to: downgrade.newModel,
              reason: downgrade.reason,
            },
          }
        : {}),
      boundState: guard.kinds,
      continuationPolicy: guard.policy,
      hops,
    };
  }

  /** Handle a single request. Never throws for ordinary errors. */
  async handle(incoming: GatewayRequest): Promise<GatewayResponse> {
    const path = incoming.url.split('?')[0];
    if (
      incoming.method === 'GET' &&
      (path === '/health' || path === '/healthz')
    ) {
      return json(200, { status: 'ok', service: 'aiproviderproxy' });
    }
    // Inference endpoints spend provider credentials, so off loopback they need
    // the gateway token exactly like management endpoints (Task 26, OD-1). The
    // model list is gated too (owner decision Q4): it holds nothing secret,
    // but it would tell a network scanner what this gateway is. Only /health
    // stays open, for monitoring.
    if (
      ((incoming.method === 'POST' && path.startsWith('/v1/')) ||
        (incoming.method === 'GET' && path === '/v1/models') ||
        // The council spends API money: the same gate as inference.
        (incoming.method === 'POST' && path === '/api/council')) &&
      !gatewayAuthorized(incoming.headers, this.deps.config, this.accessToken)
    ) {
      return inferenceUnauthorized(path);
    }
    // From here on the gateway token can never reach an upstream provider. Only
    // POST routes dispatch upstream; GET management routes keep the original
    // headers so their own token check still sees x-aipp-token.
    const request: GatewayRequest =
      incoming.method === 'POST'
        ? {
            ...incoming,
            headers: stripGatewayToken(incoming.headers, this.accessToken),
          }
        : incoming;
    // Reject oversized or pathologically nested request bodies before any parse
    // (NFR-SEC-008): a hard resource limit on every POST body.
    if (request.method === 'POST' && request.body.length > 0) {
      const limit = checkRequestLimits(request.body, this.deps.limits);
      if (!limit.ok) {
        return {
          status: 400,
          headers: { 'content-type': 'application/json' },
          body: surfaceErrorBody(
            path,
            'invalid_request_error',
            limit.reason ?? 'request too large',
          ),
        };
      }
    }
    if (request.method === 'POST' && path === '/v1/messages') {
      return this.handleMessages(request);
    }
    if (request.method === 'POST' && path === '/v1/messages/count_tokens') {
      return this.handleCountTokens(request);
    }
    if (request.method === 'POST' && path === '/v1/responses') {
      return this.handleResponses(request);
    }
    if (request.method === 'POST' && path === '/v1/chat/completions') {
      return this.handleChat(request);
    }
    if (request.method === 'GET' && path === '/v1/models') {
      return json(200, listModels());
    }
    if (request.method === 'POST' && path === '/v1/estimate') {
      return this.handleEstimate(request);
    }
    if (request.method === 'POST' && path === '/api/council') {
      return this.handleCouncil(request);
    }
    if (
      request.method === 'GET' &&
      (path === '/v1/mesh/stats' ||
        path === '/v1/memory/semantic' ||
        path === '/v1/memory/episodic')
    ) {
      return this.handleMemory(request, path);
    }
    if (request.method === 'GET' && (path === '/' || path === '/dashboard')) {
      if (
        !gatewayAuthorized(request.headers, this.deps.config, this.accessToken)
      ) {
        return json(403, { error: 'dashboard requires authorization' });
      }
      return {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          // The page is self-contained: inline script and style only, and it
          // may fetch nothing but this gateway's own API (Task 93).
          'content-security-policy': DASHBOARD_CSP,
          'x-content-type-options': 'nosniff',
          'x-frame-options': 'DENY',
        },
        body: dashboardHtml(),
      };
    }
    if (request.method === 'GET' && path.startsWith('/api/')) {
      return this.handleDashboardApi(request, path);
    }
    return {
      status: 404,
      headers: { 'content-type': 'application/json' },
      body: surfaceErrorBody(
        path,
        'not_found_error',
        `No route for ${request.method} ${path}`,
      ),
    };
  }

  /**
   * The local dashboard's read-only JSON API (behind the management-auth rule).
   * Request/response content is exposed only when content logging is on. Never
   * performs network I/O. History reads are chunked and asynchronous (Task 84):
   * the log can be gigabytes, so it is never loaded whole.
   */
  private async handleDashboardApi(
    request: GatewayRequest,
    path: string,
  ): Promise<GatewayResponse> {
    if (
      !gatewayAuthorized(request.headers, this.deps.config, this.accessToken)
    ) {
      return json(403, { error: 'dashboard API requires authorization' });
    }
    const historyPath = dataFile(DATA_FILES.history, this.deps.dataDir);
    const contentOn = this.deps.config.contentLog.enabled;

    if (path === '/api/summary') {
      this.historySummarizer ??= new HistorySummarizer(historyPath);
      return json(200, await this.historySummarizer.read());
    }
    if (path === '/api/runs') {
      return json(200, await listRuns(historyPath, contentOn));
    }
    if (path.startsWith('/api/runs/')) {
      let id: string;
      try {
        id = decodeURIComponent(path.slice('/api/runs/'.length));
      } catch {
        return json(400, { error: 'run id is not valid percent-encoding' });
      }
      const run = await getRun(historyPath, id, contentOn);
      return run ? json(200, run) : json(404, { error: 'run not found' });
    }
    if (path === '/api/exporter') {
      const health = this.deps.outbox
        ? exporterHealth(this.deps.outbox)
        : { pending: 0, exported: 0, dead: 0, expired: 0, healthy: true };
      return json(200, health);
    }
    if (path === '/api/subscription-windows') {
      return json(200, {
        enabled: this.deps.config.subscriptionWindows.enabled,
        thresholds: this.deps.config.subscriptionWindows.thresholds,
        snapshots: this.deps.subscriptionWindows?.snapshots() ?? [],
      });
    }
    if (path === '/api/budget') {
      return json(200, this.deps.budget?.getStatus() ?? { enabled: false });
    }
    return json(404, { error: `no dashboard route for ${path}` });
  }

  /**
   * Read-only local memory endpoints (mesh stats, semantic and episodic
   * memory). Behind the management-auth rule; 404 when mesh is disabled or no
   * store is wired. Never performs network I/O.
   */
  private handleMemory(request: GatewayRequest, path: string): GatewayResponse {
    if (
      !gatewayAuthorized(request.headers, this.deps.config, this.accessToken)
    ) {
      return json(403, { error: 'management endpoint requires authorization' });
    }
    if (!this.deps.mesh || !this.deps.config.mesh.enabled) {
      return json(404, { error: 'mesh is disabled' });
    }
    const store = this.deps.mesh;
    if (path === '/v1/mesh/stats') {
      return json(200, store.stats());
    }
    if (path === '/v1/memory/semantic') {
      return json(200, { atoms: store.querySemantic() });
    }
    const session = queryParam(request.url, 'session');
    return json(200, { events: store.queryEpisodic(session) });
  }

  private emitEvent(
    kind: 'attempt' | 'logical_request',
    ctx: RequestContext,
    attempt: RequestContext['attempts'][number],
    input: {
      success: boolean;
      outcome: string;
      httpStatus?: number;
      providerRequestId?: string;
      providerResponseId?: string;
      stopReason?: string;
      usage?: ProviderUsage;
      /** Skip the Tokemetry outbox (e.g. a cache hit consumed no tokens). */
      skipExport?: boolean;
      /**
       * Nothing was sent upstream (cache hit, budget or policy rejection,
       * cooldown, unsupported capability): usage is an exact zero, not unknown.
       */
      notDispatched?: boolean;
      /** Overrides the provenance derived from `usage` (Task 32.3). */
      provenance?: UsageProvenance;
    },
  ): void {
    // Task 32: usage the provider did not report is unknown (null counts,
    // provenance `uncertain`), never zero. Only a request that was never
    // dispatched has a known zero usage.
    const usage: ProviderUsage | undefined =
      input.usage ??
      (input.notDispatched ? { inputTokens: 0, outputTokens: 0 } : undefined);
    const event = buildUsageEvent({
      ctx,
      attempt,
      eventKind: kind,
      finality: 'final',
      sequence: 0,
      success: input.success,
      outcome: input.outcome,
      httpStatus: input.httpStatus,
      providerRequestId: input.providerRequestId,
      providerResponseId: input.providerResponseId,
      stopReason: input.stopReason,
      streaming: ctx.streaming,
      tokens: usage
        ? {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            cacheWriteShortTokens: usage.cacheWriteShortTokens,
            cacheWriteLongTokens: usage.cacheWriteLongTokens,
            reasoningTokens: usage.reasoningTokens,
            subInferences: usage.subInferences,
            extra: usage.extra,
          }
        : { inputTokens: null, outputTokens: null },
      provenance: usage ? (input.provenance ?? 'observed') : 'uncertain',
    });
    try {
      if (kind === 'attempt') {
        this.deps.sinks?.emitAttemptFinal(event);
      } else {
        this.deps.sinks?.emitLogicalRequestFinal(event);
      }
      if (!input.skipExport) {
        this.deps.outbox?.enqueue(event);
      }
    } catch {
      // telemetry is best-effort and must never affect the response
    }
  }

  /** Emit the terminal event for a logical request (winner or final error). */
  private emit(
    ctx: RequestContext,
    attempt: RequestContext['attempts'][number],
    input: {
      success: boolean;
      outcome: string;
      httpStatus?: number;
      providerRequestId?: string;
      providerResponseId?: string;
      stopReason?: string;
      usage?: ProviderUsage;
      skipExport?: boolean;
      notDispatched?: boolean;
      provenance?: UsageProvenance;
    },
  ): void {
    this.emitEvent('logical_request', ctx, attempt, input);
  }

  /**
   * Record how a hop that answered 2xx ended (Task 104). The returned
   * function is called once: at once for a buffered answer, and when the
   * stream ends for a streamed one.
   *
   * Before, a streamed hop was recorded as a success when its headers
   * arrived: the attempt's latency was the time to the headers, the session
   * was marked as served by it, and the provider's cooldown counter was
   * reset, even when the stream then died. Now a stream that fails counts
   * against the provider like any other failed call, and one the client
   * abandoned counts neither way.
   *
   * @param served Marks the session as served by this hop (success only).
   */
  private settleHop(
    ctx: RequestContext,
    attempt: RequestContext['attempts'][number],
    target: CooldownTarget,
    httpStatus: number,
    served: () => void,
  ): (end: StreamEnd) => void {
    let settled = false;
    return (end) => {
      if (settled) {
        return;
      }
      settled = true;
      if (end === 'complete') {
        attempt.complete('success', httpStatus);
        ctx.complete('success');
        served();
        this.cooldown.recordSuccess(target);
        return;
      }
      const state = categoryToTerminalState(
        end === 'cancelled' ? 'client_cancelled' : 'provider_stream_error',
      );
      attempt.complete(state, httpStatus);
      ctx.complete(state);
      if (end === 'error') {
        // The stream of this model broke; other models are not implicated.
        this.cooldown.recordFailure(target, 'model');
      }
    };
  }

  /**
   * Build the completion callback that emits a streaming response's usage event
   * (Task 17, subtask 17.6).
   *
   * A streaming request's token counts only exist once the upstream's trailing
   * frames arrive -- long after the status and headers were committed -- so
   * emitting at dispatch time reports zero tokens for every stream. The emit is
   * therefore deferred to the pipeline's completion callback, which fires on a
   * normal end, a truncated stream, or a client disconnect.
   *
   * @param emit Called once with the upstream-reported usage, or undefined when
   *   the upstream reported none (which marks the event a local estimate).
   * @param capture Records the response content, when content logging is on.
   * @param clientSignal The client's abort signal. When it fired, a failed
   *   upstream read is the cancelled fetch, not a provider fault (Task 54.3).
   * @param settle Records how the hop ended (see {@link settleHop}), called
   *   once, before the event is emitted.
   * @returns A completion callback safe to pass to a stream pipeline.
   */
  private emitOnStreamEnd(
    emit: (usage: ProviderUsage | undefined, failure?: StreamFailure) => void,
    capture?: (response: unknown) => void,
    clientSignal?: AbortSignal,
    settle?: (end: StreamEnd) => void,
  ): (result: StreamCompletion) => void {
    let emitted = false;
    return ({ usage, response, end: reportedEnd, relayedChars }) => {
      // The client leaving aborts the upstream fetch, so the pipeline sees a
      // read error; that is still the client's cancellation (Task 54.3).
      const end =
        reportedEnd === 'error' && clientSignal?.aborted
          ? 'cancelled'
          : reportedEnd;
      if (emitted) {
        return; // a pipeline completes once; guard against a double drain
      }
      emitted = true;
      // Before the event is built: it reads the attempt's terminal state,
      // latency and first-token time (Task 104).
      settle?.(end ?? 'complete');
      // Content first: the sink drains the buffer as part of the usage event,
      // so recording afterwards would always miss (see captureContent).
      if (response !== undefined) {
        capture?.(response);
      }
      const counters = {
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteShortTokens: usage.cacheWriteShortTokens,
        cacheWriteLongTokens: usage.cacheWriteLongTokens,
        reasoningTokens: usage.reasoningTokens,
        subInferences: usage.subInferences,
        extra: usage.extra,
      };
      if (end === 'cancelled' || end === 'error') {
        // Tasks 32.3 and 32.6 (errata E-01): the stream stopped before the
        // provider's final usage, because the client left or the upstream
        // failed. The provider still bills what it generated, so the output is
        // estimated from the relayed text (never below what was reported).
        // Without a reported input count there is nothing honest to estimate
        // from: the usage stays uncertain.
        const outcome =
          end === 'cancelled' ? 'client_cancelled' : 'provider_stream_error';
        if (usage.inputTokens === undefined) {
          emit(undefined, { outcome, provenance: 'uncertain' });
          return;
        }
        // One characters-per-token setting serves both admission and this
        // estimate (owner decision Q6). Low on purpose, so it leans high:
        // hidden reasoning and unrelayed tokens are billed but never seen.
        const charsPerToken =
          this.deps.config.budget.admission?.charsPerToken ??
          DEFAULT_LIABILITY_SETTINGS.charsPerToken;
        const estimated = Math.ceil(
          (relayedChars ?? 0) / Math.max(1, charsPerToken),
        );
        emit(
          {
            inputTokens: usage.inputTokens,
            outputTokens: Math.max(usage.outputTokens ?? 0, estimated),
            ...counters,
          },
          { outcome, provenance: 'abort-estimated' },
        );
        return;
      }
      const reported =
        usage.inputTokens !== undefined || usage.outputTokens !== undefined;
      emit(
        reported
          ? {
              inputTokens: usage.inputTokens ?? 0,
              outputTokens: usage.outputTokens ?? 0,
              ...counters,
            }
          : undefined,
      );
    };
  }

  /**
   * Record the winning attempt's request/response into the local content buffer
   * so the HistorySink can write them to history.jsonl. Gated on
   * `contentLog.enabled`; a no-op when content logging is off or no buffer is
   * wired. Must be called BEFORE {@link emit}, since the sink drains the buffer
   * (asynchronously) as part of the logical-request event. Content recorded
   * here never reaches the canonical usage event or the Tokemetry export.
   */
  private captureContent(
    logicalRequestId: string,
    request: unknown,
    response: unknown,
  ): void {
    if (!this.deps.config.contentLog.enabled) {
      return;
    }
    this.deps.contentBuffer?.record(logicalRequestId, request, response);
  }

  /** Emit an event for a non-winning (superseded) fallback attempt. */
  private emitAttempt(
    ctx: RequestContext,
    attempt: RequestContext['attempts'][number],
    input: {
      success: boolean;
      outcome: string;
      httpStatus?: number;
      providerRequestId?: string;
      usage?: ProviderUsage;
      /** Never reached the provider: a known zero (Task 60.3). */
      notDispatched?: boolean;
      provenance?: UsageProvenance;
    },
  ): void {
    this.emitEvent('attempt', ctx, attempt, input);
  }

  /** Current budget utilisation percent (ledger daily percent, else 0). */
  private budgetPercent(): number {
    if (this.deps.budgetPercent) {
      return this.deps.budgetPercent();
    }
    return this.deps.budget?.dailyPercent() ?? 0;
  }

  /** Ordered account labels for a provider (empty when rotation is unavailable). */
  private accountsFor(provider: string): string[] {
    return this.deps.accountsFor?.(provider) ?? [];
  }

  /**
   * The upstream timeouts of a hop (Task 104): the adapter's defaults with
   * `providers.<id>.timeouts` from the config on top.
   */
  private timeoutsFor(
    provider: string,
    adapter: ProviderAdapter,
  ): AdapterTimeouts {
    const configured = (
      this.deps.config.providers as Record<
        string,
        { timeouts?: Partial<AdapterTimeouts> } | undefined
      >
    )[provider]?.timeouts;
    if (!configured) {
      return adapter.timeouts;
    }
    const set = Object.fromEntries(
      Object.entries(configured).filter(([, v]) => v !== undefined),
    );
    return { ...adapter.timeouts, ...set };
  }

  /**
   * Sleep for a backoff interval (injectable for deterministic tests). Ends
   * at once when `signal` aborts (Task 104): before, a client that left
   * during the backoff kept its request alive until the sleep was over.
   */
  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      signal?.addEventListener('abort', done, { once: true });
      if (this.deps.sleep) {
        void this.deps.sleep(ms).then(done, done);
      } else {
        timer = setTimeout(done, ms);
      }
    });
  }

  /** The active pre-stream retry policy (from config, with defaults). */
  private retryPolicy(): RetryPolicy {
    const r = this.deps.config.routing.retry;
    return {
      maxRetries: r.maxRetries,
      baseDelayMs: r.baseDelayMs,
      maxDelayMs: r.maxDelayMs,
      jitter: r.jitter,
    };
  }

  /**
   * Decide what to do after a failed hop and mutate the work queue accordingly.
   * A same-model pre-stream retry (bounded, backoff, adapter-gated) is preferred
   * for transient connection/timeout failures; otherwise a reliability fallback
   * or account rotation. Returns true when the loop should continue (the failed
   * attempt was superseded), false when the failure is terminal.
   */
  private async advanceAfterFailure(
    category: ErrorCategory,
    httpStatus: number | undefined,
    adapter: ProviderAdapter,
    queue: RoutingHop[],
    hop: RoutingHop,
    accountCursor: Map<string, number>,
    admissible?: (hop: RoutingHop) => boolean,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const retryCount = hop.retryCount ?? 0;
    const policy = this.retryPolicy();
    if (
      shouldPreStreamRetry(category, retryCount, policy, adapter.retrySafety)
    ) {
      // Same-model retry: sleep the backoff, then re-queue this hop. Runs before
      // any client output, so it is always safe (post-stream retry is forbidden).
      const retry: RoutingHop = {
        ...hop,
        retryCount: retryCount + 1,
        fallbackFrom: hop.model,
        fallbackTrigger: 'reliability',
      };
      // A retry is sent with the configured key, never the client's, so it
      // must still be able to carry the request's bound state (Task 56).
      if (!admissible || admissible(retry)) {
        await this.sleep(
          backoffDelayMs(retryCount, policy, this.deps.random ?? Math.random),
          signal,
        );
        if (signal?.aborted) {
          // Task 104: the client left during the backoff. Nobody is waiting
          // for a retry, so the failure stands.
          return false;
        }
        queue.unshift(retry);
        return true;
      }
    }
    return this.nextFallbackHop(
      category,
      httpStatus,
      queue,
      hop,
      accountCursor,
      admissible,
    );
  }

  /**
   * Feed a failed attempt to the cooldown breaker, but only for the transient
   * upstream categories that reflect provider health (rate-limit / overload /
   * timeout / connection), never client or validation faults.
   */
  private recordProviderFailure(
    target: CooldownTarget,
    category: ErrorCategory,
    httpStatus: number | undefined,
    detail: { headers?: Record<string, string>; neverSent?: boolean } = {},
  ): void {
    const wait = detail.headers
      ? retryAfterMs(lowerCaseKeys(detail.headers), this.deps.now?.())
      : undefined;
    // Task 106. A 429 is this account's quota for this model: skip exactly
    // that, at once, for as long as the provider says. Counting to a
    // threshold first would only spend two more refused calls.
    if (category === 'provider_rate_limited') {
      this.cooldown.recordRateLimit(target, wait, 'target');
      return;
    }
    const triggerStatuses =
      this.deps.config.routing.crossProviderCascade.triggerStatuses;
    if (
      !isReliabilityCategory(category) &&
      !isReliabilityStatus(httpStatus, triggerStatuses)
    ) {
      if (httpStatus !== undefined) {
        // The provider answered (a 400, a 404): not its failure, and if
        // this call was a probe, the answer the probe was sent for.
        this.cooldown.recordAnswered(target);
      }
      return;
    }
    // An overloaded provider that names a time (503 with retry-after) is
    // believed too; the overload is the model's, whoever calls it.
    if (wait !== undefined && httpStatus !== undefined) {
      this.cooldown.recordRateLimit(target, wait, 'model');
      return;
    }
    // A request that never left this machine says the endpoint is
    // unreachable, for every model. Anything else is about this model.
    this.cooldown.recordFailure(
      target,
      detail.neverSent ? 'provider' : 'model',
    );
  }

  /**
   * Carry the provider's "come back later" onto a translated error (Task
   * 106). A native route relays the provider's headers as they are; a
   * translated error is a new response and would otherwise lose it, and
   * with it the client SDK's reason to wait before it retries.
   */
  private withUpstreamRetryAfter(
    response: GatewayResponse,
    upstream: Record<string, string>,
  ): GatewayResponse {
    const wait = retryAfterMs(lowerCaseKeys(upstream), this.deps.now?.());
    return wait === undefined
      ? response
      : withHeader(response, 'retry-after', retryAfterHeader(wait));
  }

  /**
   * One upstream call (Task 107): let the adapter add a credential that
   * depends on the final request (a signature, a fetched token), send it,
   * and turn a provider's binary stream into the event text the stream
   * pipelines read. For every other adapter this is the transport, as it
   * was.
   */
  private async send(
    adapter: ProviderAdapter,
    request: TransportRequest,
    options: TransportOptions,
  ): Promise<TransportResponse> {
    const authorized = adapter.authorize
      ? await adapter.authorize(request, {
          transport: this.transport,
          signal: options.signal,
        })
      : request;
    const response = await this.transport(
      authorized,
      adapter.byteStreamType
        ? { ...options, byteStreamType: adapter.byteStreamType }
        : options,
    );
    return response.bytes && adapter.decodeByteStream
      ? { ...response, stream: adapter.decodeByteStream(response.bytes) }
      : response;
  }

  /** The breaker key of a hop: provider, model and which credential. */
  private cooldownTarget(
    hop: RoutingHop,
    credentialClass: CredentialClass,
  ): CooldownTarget {
    return {
      provider: hop.provider,
      model: hop.model,
      account: hop.accountLabel ?? credentialClass,
    };
  }

  /**
   * What the client is told when the only candidate left is cooling down
   * (Task 106): which error, and after how many seconds to come back.
   */
  private coolingRefusal(
    hop: RoutingHop,
    block: CooldownBlock,
  ): { category: ErrorCategory; message: string; retryAfter: string } {
    const waitMs = Math.max(
      0,
      block.retryAt - (this.deps.now?.() ?? Date.now()),
    );
    const retryAfter = retryAfterHeader(waitMs);
    if (block.reason === 'rate_limited') {
      return {
        category: 'provider_rate_limited',
        retryAfter,
        message:
          block.scope === 'target'
            ? `Provider ${hop.provider} rate limited ${hop.model}; retry in ${retryAfter} s`
            : `Provider ${hop.provider} asked to wait before ${hop.model} is called again; retry in ${retryAfter} s`,
      };
    }
    return {
      category: 'provider_overloaded',
      retryAfter,
      message: `Provider ${hop.provider} is cooling down after repeated failures; retry in ${retryAfter} s`,
    };
  }

  /**
   * Queue the next account of the same provider and model, if one is left
   * (account rotation). Used after an auth failure and when an account is
   * skipped as not eligible (Task 34).
   */
  private queueNextAccount(
    queue: RoutingHop[],
    hop: RoutingHop,
    accountCursor: Map<string, number>,
    admissible: (hop: RoutingHop) => boolean = () => true,
  ): boolean {
    const accounts = this.accountsFor(hop.provider);
    // Rotation starts after the hop's own account, which a session may have
    // made sticky (Task 38), and wraps until every account was tried once.
    let index = Math.max(0, accounts.indexOf(hop.accountLabel ?? ''));
    let used = accountCursor.get(hop.provider) ?? 0;
    while (used + 1 < accounts.length) {
      used += 1;
      index = (index + 1) % accounts.length;
      accountCursor.set(hop.provider, used);
      const next: RoutingHop = {
        provider: hop.provider,
        model: hop.model,
        accountLabel: accounts[index],
        fallbackFrom: hop.model,
        fallbackTrigger: 'rotation',
      };
      // An account that cannot carry the bound state is never rotated onto.
      if (admissible(next)) {
        queue.unshift(next);
        return true;
      }
    }
    return false;
  }

  /**
   * A single planned upstream attempt within a logical request: a resolved
   * provider/model plus the linkage explaining why this attempt exists.
   */
  private nextFallbackHop(
    category: ErrorCategory,
    httpStatus: number | undefined,
    queue: RoutingHop[],
    hop: RoutingHop,
    accountCursor: Map<string, number>,
    admissible?: (hop: RoutingHop) => boolean,
  ): boolean {
    // Client and validation faults are deterministic: never retry them.
    if (
      category === 'client_cancelled' ||
      category === 'client_validation_error' ||
      category === 'client_auth_error' ||
      category === 'policy_rejected' ||
      category === 'capability_unsupported' ||
      category === 'provider_validation_error' ||
      category === 'budget_exceeded'
    ) {
      return false;
    }
    // Account rotation: on an auth failure, switch to the next account of the
    // SAME provider/model before considering a cross-provider fallback.
    if (category === 'provider_auth_error') {
      return this.queueNextAccount(queue, hop, accountCursor, admissible);
    }
    // Task 106: a rate limit is this account's quota. Another account of
    // the same provider has its own, so it is tried before another provider.
    // An overloaded model is overloaded for every account: no rotation.
    if (
      category === 'provider_rate_limited' &&
      this.queueNextAccount(queue, hop, accountCursor, admissible)
    ) {
      return true;
    }
    // Reliability fallback: on a transient upstream failure, advance to the next
    // queued candidate and stamp the linkage onto it.
    const triggerStatuses =
      this.deps.config.routing.crossProviderCascade.triggerStatuses;
    if (
      queue.length > 0 &&
      (isReliabilityCategory(category) ||
        isReliabilityStatus(httpStatus, triggerStatuses))
    ) {
      queue[0] = {
        ...queue[0],
        fallbackFrom: hop.model,
        fallbackTrigger: 'reliability',
      };
      return true;
    }
    return false;
  }

  private async handleMessages(
    request: GatewayRequest,
  ): Promise<GatewayResponse> {
    const parsed = parseMessagesRequest(request.body);
    if (!parsed.ok) {
      return errorResponse(parsed.error);
    }

    // Task 33: whose credential the client sent decides what each hop may
    // carry. A subscription token pins the route to the requested Anthropic
    // model: no rewrite, no fallback, no retry (D-012).
    const credentialKind = classifyClientCredential(request.headers);
    const refusal = this.subscriptionRefusal(credentialKind);
    if (refusal) {
      return refusal;
    }
    const planned = this.planMessagesRoute(
      parsed.request.model,
      parsed.request.raw,
      request.headers,
      credentialKind,
    );
    const route = planned?.route;
    const pinned = planned?.pinned ?? false;
    if (!route) {
      return errorResponse(
        anthropicError(
          'invalid_request_error',
          `Unknown model "${parsed.request.model}"`,
        ),
      );
    }
    // Task 38: a pinned session keeps its model; its last served hop is the
    // origin of any provider-bound state the request carries.
    const rawMessages = (parsed.request.raw as { messages?: unknown }).messages;
    const session = this.applySession(
      route,
      request.headers,
      'anthropic_messages',
      parsed.request.model,
      Array.isArray(rawMessages) ? rawMessages.length : 0,
      !pinned,
    );
    const resolved = route.primary;
    // Task 68: shadow mode only observes; the route above is unchanged.
    this.recordDynamicShadow(
      parsed.request.raw,
      request.headers,
      `${resolved.provider}/${resolved.model}`,
      pinned,
    );

    const ctx = new RequestContext(
      {
        clientProtocol: 'anthropic_messages',
        requestedModel: parsed.request.model,
        // The headers the session pin is keyed by (Task 99).
        sessionId: Gateway.sessionIdOf(request.headers),
        streaming: parsed.request.stream,
      },
      { clock: this.deps.clock, genId: this.deps.genId },
    );

    const guard = this.continuationFor(
      'anthropic_messages',
      parsed.request.raw,
      session.origin,
    );
    // Task 73: live overflow may move a new subscription session; only to a
    // model that can carry the conversation's bound state on aipp's key.
    const overflow = this.liveOverflow(
      parsed.request.raw,
      request.headers,
      resolved,
      pinned,
      (h) =>
        this.continuationCheck(
          guard,
          h,
          speaksAnthropicMessages(h.provider, h.model),
          'configured',
        ).action === 'allow',
    );
    if (overflow.refusal) {
      const attempt = ctx.startAttempt({
        provider: resolved.provider,
        upstreamProtocol: 'unknown',
        routedModel: resolved.model,
        nativeModel: resolved.model,
        routing: {
          ...this.hopRouting(route, resolved),
          fallbackTrigger: 'overflow',
        },
      });
      attempt.complete('policy_rejected');
      ctx.complete('policy_rejected');
      this.emit(ctx, attempt, {
        notDispatched: true,
        success: false,
        outcome: 'budget_exceeded',
      });
      return errorResponse(
        anthropicError('rate_limit_error', overflow.refusal),
      );
    }

    // Budget downgrade (shared with policy explain, Task 58); an overflow
    // hop was already chosen as the cheapest adequate model.
    const downgrade: DowngradeResult = overflow.hop
      ? {
          downgraded: false,
          originalModel: resolved.model,
          newModel: resolved.model,
          reason: '',
        }
      : this.messagesDowngrade(route, this.liveBudgetState());
    // Ordered hop queue: the overflow or (possibly downgraded) primary, then
    // the capability-filtered cross-provider fallbacks from the routing
    // decision (none for a pinned subscription route).
    const primaryHop =
      overflow.hop ?? this.downgradedPrimary(resolved, downgrade);
    const primaryAccounts = this.accountsFor(primaryHop.provider);
    if (primaryAccounts.length > 0) {
      primaryHop.accountLabel = primaryAccounts[0];
    }
    this.stickyAccount(primaryHop, session.origin);
    // Hops skipped by eligibility (Task 34) or the continuation guard
    // (Task 38), carried on every later attempt.
    const exclusions: string[] = [];
    // The credential class a hop would be sent with (Task 56): retries,
    // rotations and fallbacks are never the primary.
    const credentialOf = (h: RoutingHop, primary: boolean): CredentialClass =>
      this.hopHeaders(request.headers, credentialKind, {
        provider: h.provider,
        native: h.provider === 'anthropic',
        primary,
        requestedProvider: this.requestedProvider(route),
      }).credentialClass;
    // Task 97: tools Anthropic defines or runs itself (web search, bash,
    // computer use) exist only on a native route. A translated hop would have
    // to drop them, and the model would answer as if it had searched; like
    // hosted tools on the Responses surface, they are never faked.
    const anthropicTools = anthropicDefinedTools(parsed.request.tools);
    const unfit = (h: RoutingHop): string | undefined =>
      anthropicTools.length > 0 && h.provider !== 'anthropic'
        ? `Anthropic tools (${anthropicTools.join(', ')}) cannot run on ` +
          `${h.provider} (translated route)`
        : undefined;
    const admissible = (h: RoutingHop): boolean => {
      const reason = unfit(h);
      if (reason !== undefined) {
        exclusions.push(reason);
        return false;
      }
      const d = this.continuationCheck(
        guard,
        h,
        speaksAnthropicMessages(h.provider, h.model),
        credentialOf(h, false),
      );
      if (d.action === 'reject') {
        exclusions.push(d.reason);
      }
      return d.action === 'allow';
    };
    // Hops that cannot carry the request's bound state never enter the queue,
    // so no failure can fall back onto one.
    const queue = this.admissibleQueue(
      guard,
      [
        primaryHop,
        ...route.fallbacks.map((f) => ({
          provider: f.provider,
          model: f.model,
        })),
      ],
      (provider) => provider === 'anthropic',
      exclusions,
      credentialOf,
      unfit,
    );
    if (queue.length === 0) {
      const attempt = ctx.startAttempt({
        provider: primaryHop.provider,
        upstreamProtocol: 'unknown',
        routedModel: primaryHop.model,
        nativeModel: primaryHop.model,
        routing: {
          ...this.hopRouting(route, primaryHop),
          eligibilityExclusions: [...exclusions],
        },
      });
      attempt.complete('policy_rejected');
      ctx.complete('policy_rejected');
      this.emit(ctx, attempt, {
        notDispatched: true,
        success: false,
        outcome: 'policy_rejected',
      });
      return errorResponse(
        anthropicError(
          'invalid_request_error',
          anthropicTools.length > 0
            ? `No route can serve this request: ${exclusions.join('; ')}. ` +
                'Tools that Anthropic defines or runs are available only on ' +
                'a direct Anthropic route; aipp never emulates them.'
            : continuationMessage(exclusions),
        ),
      );
    }

    // Budget admission runs per hop, right before dispatch (Task 36).

    // Tool authorization runs once (pack policy is provider-agnostic) against a
    // primary attempt so a full denial is recorded and returned before dispatch.
    let toolsDeniedHeader: string | undefined;
    const requestedTools = requestedToolNames(parsed.request.tools);
    if (requestedTools.length > 0) {
      const decision = decideToolEnforcement(
        this.toolAuthorizer,
        request.headers,
        header(request.headers, 'x-claude-code-session-id') ?? '',
        requestedTools,
      );
      if (decision.action === 'reject') {
        const attempt = ctx.startAttempt({
          provider: primaryHop.provider,
          upstreamProtocol: speaksAnthropicMessages(
            primaryHop.provider,
            primaryHop.model,
          )
            ? 'anthropic'
            : 'openai_chat',
          routedModel: primaryHop.model,
          nativeModel: primaryHop.model,
          routing: this.hopRouting(route, primaryHop),
        });
        attempt.complete('policy_rejected');
        ctx.complete('policy_rejected');
        this.emit(ctx, attempt, {
          notDispatched: true,
          success: false,
          outcome: 'policy_rejected',
        });
        return errorResponse(
          anthropicError(
            'permission_error',
            'All requested tools are denied by the active tool pack policy ' +
              `(denied: ${decision.result.deniedHeader}).`,
          ),
        );
      }
      if (decision.action === 'strip') {
        stripDeniedTools(parsed.request, new Set(decision.result.allowed));
        toolsDeniedHeader = decision.result.deniedHeader;
      }
    }

    // Response cache: on a deterministic request, replay an exact-match hit
    // without dispatching upstream. A hit consumed no provider tokens, so its
    // event is emitted locally but excluded from Tokemetry export. It runs
    // after tool authorization, and the tool decision is part of the key, so
    // a cached answer never reaches a request the policy refuses or strips
    // differently (Task 54.10).
    const cacheBody = parsed.request.raw as Record<string, unknown>;
    const cacheKey =
      this.deps.cache && !this.deps.cache.shouldBypass(cacheBody)
        ? computeCacheKey(cacheBody, {
            ...cacheScopeFor(request.headers, primaryHop),
            toolsDenied: toolsDeniedHeader,
          })
        : undefined;
    if (this.deps.cache && cacheKey) {
      const cached = this.deps.cache.get(cacheKey);
      if (cached !== undefined) {
        const attempt = ctx.startAttempt({
          provider: primaryHop.provider,
          upstreamProtocol: speaksAnthropicMessages(
            primaryHop.provider,
            primaryHop.model,
          )
            ? 'anthropic'
            : 'openai_chat',
          routedModel: primaryHop.model,
          nativeModel: primaryHop.model,
          routing: this.hopRouting(route, primaryHop),
        });
        attempt.complete('success');
        ctx.complete('success');
        this.emit(ctx, attempt, {
          notDispatched: true,
          success: true,
          outcome: 'cache_hit',
          skipExport: true,
        });
        const hitHeaders: Record<string, string> = {
          'content-type': 'application/json',
          'x-aipp-cache': 'hit',
        };
        // A streaming client gets the same wire format as on the miss path:
        // the cached message re-synthesized as an Anthropic SSE transcript.
        if (parsed.request.stream) {
          applySseHeaders(hitHeaders);
          return {
            status: 200,
            headers: hitHeaders,
            body: encodeAnthropicStream(
              streamEventsForAnthropicMessage(cached, primaryHop.model),
            ),
          };
        }
        return {
          status: 200,
          headers: hitHeaders,
          body: JSON.stringify(cached),
        };
      }
    }

    // Attempt loop: dispatch each hop; on a transient failure fall back to the
    // next candidate (reliability) or rotate accounts (rotation), emitting one
    // attempt-final event per superseded hop. The winner (or the final error)
    // emits the logical-request event.
    const accountCursor = new Map<string, number>();
    let firstHop = true;
    // The error the client would have got from the last upstream failure,
    // kept in case every remaining hop is then excluded (owner decision Q10).
    let lastFailure: GatewayResponse | undefined;
    // What the dispatched hop changed in the request (Task 35).
    let transforms: string[] = [];
    while (queue.length > 0) {
      const hop = queue.shift() as RoutingHop;
      // Only the original hop may carry the client's credential: never a
      // retry, rotation, downgrade or fallback (Task 33).
      const hopAuth = this.hopHeaders(request.headers, credentialKind, {
        provider: hop.provider,
        native: hop.provider === 'anthropic',
        primary: firstHop && !hop.fallbackFrom,
        requestedProvider: this.requestedProvider(route),
      });
      firstHop = false;
      const routingCtx = {
        ...this.hopRouting(route, hop),
        credentialClass: hopAuth.credentialClass,
        ...(exclusions.length > 0
          ? { eligibilityExclusions: [...exclusions] }
          : {}),
      };

      // Eligibility (Task 34): a hard filter before every dispatch, retries
      // and fallbacks included. A skipped hop is not an attempt: the next
      // candidate becomes a fallback from it, and the reason rides along.
      const eligibility = this.hopEligibility(
        hop.provider,
        hop.accountLabel,
        hopAuth.credentialClass,
        hop.model,
        request.headers,
      );
      if (!isDispatchable(eligibility)) {
        exclusions.push(eligibility.reason);
        // A skipped account moves on to the provider's next account first,
        // as an auth failure would. Not a pinned subscription request: on any
        // other account its token is stripped and the operator's key would
        // serve it (D-012; Task 59).
        if (hop.accountLabel !== undefined && !pinned) {
          this.queueNextAccount(queue, hop, accountCursor, admissible);
        }
        if (queue.length > 0) {
          queue[0] = {
            ...queue[0],
            fallbackFrom: queue[0].fallbackFrom ?? hop.model,
            fallbackTrigger: queue[0].fallbackTrigger ?? 'eligibility',
          };
          continue;
        }
        const attempt = ctx.startAttempt({
          provider: hop.provider,
          upstreamProtocol: 'unknown',
          routedModel: hop.model,
          nativeModel: hop.model,
          routing: { ...routingCtx, eligibilityExclusions: [...exclusions] },
        });
        attempt.complete('policy_rejected');
        ctx.complete('policy_rejected');
        this.emit(ctx, attempt, {
          notDispatched: true,
          success: false,
          outcome: 'policy_rejected',
        });
        if (lastFailure) {
          return Gateway.withExclusions(lastFailure, exclusions);
        }
        return errorResponse(
          anthropicError(
            'permission_error',
            Gateway.eligibilityMessage(exclusions),
          ),
        );
      }

      // Cooldown: skip a cooling provider without an upstream call. Advance to
      // the next candidate (stamping reliability linkage); if none remain, the
      // request fails with an overloaded error.
      // Task 106: a pinned route (the client's own subscription, no
      // fallback) is never refused here. Skipping exists to reach another
      // candidate; with none, the provider's own answer is worth more than
      // one the gateway makes up.
      const coolTarget = this.cooldownTarget(hop, hopAuth.credentialClass);
      const cooling = pinned ? undefined : this.cooldown.admit(coolTarget);
      if (cooling && !cooling.admitted) {
        // One account's rate limit: the next account has its own quota.
        if (
          cooling.scope === 'target' &&
          this.queueNextAccount(queue, hop, accountCursor, admissible)
        ) {
          continue;
        }
        if (queue.length > 0) {
          queue[0] = {
            ...queue[0],
            fallbackFrom: hop.model,
            fallbackTrigger: 'reliability',
          };
          continue;
        }
        const attempt = ctx.startAttempt({
          provider: hop.provider,
          upstreamProtocol: 'unknown',
          routedModel: hop.model,
          nativeModel: hop.model,
          routing: routingCtx,
        });
        attempt.complete('upstream_error');
        ctx.complete('upstream_error');
        const refusal = this.coolingRefusal(hop, cooling);
        this.emit(ctx, attempt, {
          notDispatched: true,
          success: false,
          outcome: refusal.category,
        });
        return withHeader(
          errorResponse(
            anthropicError(
              categoryToAnthropicError(refusal.category),
              refusal.message,
            ),
          ),
          'retry-after',
          refusal.retryAfter,
        );
      }

      let adapter: ProviderAdapter;
      try {
        adapter = this.deps.registry.get(hop.provider);
      } catch (err) {
        if (err instanceof ProviderRegistryError) {
          const attempt = ctx.startAttempt({
            provider: hop.provider,
            upstreamProtocol: 'unknown',
            routedModel: hop.model,
            nativeModel: hop.model,
            routing: routingCtx,
          });
          attempt.complete('internal_error');
          ctx.complete('internal_error');
          this.emit(ctx, attempt, {
            notDispatched: true,
            success: false,
            outcome: 'capability_unsupported',
          });
          return errorResponse(anthropicError('not_found_error', err.message));
        }
        throw err;
      }

      // Task 107: Claude on Bedrock or Vertex takes the Messages body and
      // answers in the Messages format too, so it runs the native path:
      // nothing is translated. What differs from Anthropic itself is the
      // envelope (URL, credential, version field), which the adapter
      // writes, and the provider's own errors and headers, which only a
      // first-party hop relays as they are.
      const verbatim = speaksAnthropicMessages(hop.provider, hop.model);
      const firstParty = hop.provider === 'anthropic';
      // Task 75.4: OpenAI models that take tools only through the Responses
      // API get the translated chat body re-shaped for it, and their reply
      // re-shaped back into chat before the usual Anthropic translation.
      const viaResponses =
        !verbatim &&
        hop.provider === 'openai' &&
        usesResponsesApi(
          hop.model,
          this.deps.config.providers.openai?.responsesModels ??
            DEFAULT_RESPONSES_MODELS,
        );
      const upstreamProtocol = verbatim
        ? 'anthropic'
        : viaResponses
          ? 'openai_responses'
          : 'openai_chat';
      // Task 38: what this hop must drop of the bound state, and declare.
      const continuation = this.continuationCheck(guard, hop, verbatim);
      const strip = continuation.action === 'allow' ? continuation.strip : [];
      const declared =
        continuation.action === 'allow' ? continuation.transforms : [];
      const attempt = ctx.startAttempt({
        provider: hop.provider,
        upstreamProtocol,
        routedModel: hop.model,
        nativeModel: hop.model,
        routing: routingCtx,
      });

      const translated = verbatim
        ? undefined
        : anthropicToOpenAIRequest(parsed.request, hop.model);
      const providerRequest: CanonicalProviderRequest = verbatim
        ? {
            model: hop.model,
            stream: parsed.request.stream,
            body: stripBoundState(
              'anthropic_messages',
              { ...parsed.request.raw, model: hop.model },
              strip,
            ),
            headers: hopAuth.headers,
            upstreamProtocol: 'anthropic',
          }
        : {
            model: hop.model,
            // A translated upstream streams too: its chat SSE is decoded and
            // re-encoded as Anthropic events chunk by chunk (subtask 17.5).
            stream: parsed.request.stream,
            body: ((chat: Record<string, unknown>) =>
              viaResponses ? chatToResponsesRequest(chat) : chat)(
              withStreamUsage(
                {
                  ...withChatMaxTokensField(
                    (translated as TranslatedRequest).body as unknown as Record<
                      string,
                      unknown
                    >,
                    adapter,
                  ),
                  stream: parsed.request.stream,
                },
                parsed.request.stream,
              ),
            ),
            headers: hopAuth.headers,
            upstreamProtocol: viaResponses ? 'openai_responses' : 'openai_chat',
          };

      // GLM (Z.ai) reasoning: map the Anthropic thinking budget onto GLM's
      // thinking / reasoning_effort controls (subtask 9.3). Ergo on Bedrock
      // (Task 53): the thinking budget becomes reasoning_effort; never
      // "none", which Ergo rejects.
      const askedThinking = (parsed.request.raw as { thinking?: unknown })
        .thinking;
      const reasoningControls: Record<string, unknown> = verbatim
        ? {}
        : hop.provider === 'zai'
          ? { ...anthropicThinkingToGlm(askedThinking) }
          : hop.provider === 'bedrock'
            ? { ...anthropicThinkingToErgo(askedThinking) }
            : {};
      Object.assign(providerRequest.body, reasoningControls);
      // Task 101: a thinking request that no control of this provider
      // stands for is declared, not left out in silence.
      const thinkingDropped =
        !verbatim &&
        thinkingRequested(askedThinking) &&
        Object.keys(reasoningControls).length === 0;

      // Task 35: a native hop forwards the client's bytes when nothing in the
      // body changed; otherwise the changed fields are declared.
      const serialized = adapter.serializeRequest(providerRequest);
      const outbound: NativeBody = verbatim
        ? nativeBody(request.body, serialized.body ?? '', {
            model: hop.fallbackTrigger ?? 'alias',
            ...(toolsDeniedHeader ? { tools: 'policy' } : {}),
            ...(strip.length > 0 ? { messages: 'continuation' } : {}),
          })
        : {
            body: serialized.body ?? '',
            preserved: false,
            transforms: [
              protocolTransform('anthropic', upstreamProtocol),
              ...(translated?.transforms ?? []),
              ...(thinkingDropped ? [THINKING_CONTROL_TRANSFORM] : []),
              ...adapterDropsOf(adapter, providerRequest.body),
            ],
          };
      transforms = [...outbound.transforms, ...declared];

      // Task 36: soft admission, then the dispatch intent, right before send.
      // Without a budget (or the overflow cap, Task 102) nothing is awaited,
      // so dispatch timing is unchanged.
      const refusal =
        this.deps.budget || this.deps.overflowSpend
          ? await this.admitHop(
              attempt,
              ctx.logicalRequestId,
              {
                provider: hop.provider,
                model: hop.model,
                body: providerRequest.body,
                fallbackTrigger: hop.fallbackTrigger,
              },
              hopAuth.credentialClass,
              request.signal,
            )
          : undefined;
      if (refusal) {
        const terminal =
          refusal.kind === 'cancelled' ? 'client_cancelled' : 'policy_rejected';
        attempt.complete(terminal);
        ctx.complete(terminal);
        this.emit(ctx, attempt, {
          notDispatched: true,
          success: false,
          outcome: refusal.outcome,
        });
        return errorResponse(
          anthropicError(
            refusal.kind === 'blocked'
              ? 'rate_limit_error'
              : 'overloaded_error',
            refusal.message,
          ),
        );
      }

      let transportResponse;
      try {
        transportResponse = await this.send(
          adapter,
          { ...serialized, body: outbound.body },
          // Both paths stream: a verbatim Anthropic upstream passes through,
          // a chat upstream is translated chunk by chunk (subtasks 17.3/17.5).
          {
            signal: request.signal,
            stream: parsed.request.stream,
            timeouts: this.timeoutsFor(hop.provider, adapter),
          },
        );
      } catch (cause) {
        // A hop that never reached the provider is a known zero, so its
        // reservation is released (Task 60.3).
        const neverSent = requestNeverSent(cause);
        // A client disconnect surfaces as an abort; disambiguate it from an
        // upstream timeout (which the classifier cannot tell apart) so the
        // attempt is recorded as client_cancelled (FR-ANTH-016, FR-USAGE-012).
        const category: ErrorCategory = request.signal?.aborted
          ? 'client_cancelled'
          : adapter.classifyError({ cause });
        attempt.complete(categoryToTerminalState(category));
        this.recordProviderFailure(coolTarget, category, undefined, {
          neverSent,
        });
        const failure = errorResponse(
          anthropicError(
            categoryToAnthropicError(category),
            'Upstream request failed',
          ),
        );
        if (
          !pinned &&
          // Task 104: the provider may still be generating, and billing,
          // this answer; a second call would be paid on top of it.
          !timedOutAfterSend(category, cause) &&
          (await this.advanceAfterFailure(
            category,
            undefined,
            adapter,
            queue,
            hop,
            accountCursor,
            admissible,
            request.signal,
          ))
        ) {
          this.emitAttempt(ctx, attempt, {
            success: false,
            outcome: category,
            notDispatched: neverSent,
          });
          lastFailure = failure;
          continue;
        }
        ctx.complete(categoryToTerminalState(category));
        this.emit(ctx, attempt, {
          success: false,
          outcome: category,
          notDispatched: neverSent,
        });
        return failure;
      }

      const parsedResponse = adapter.parseResponse(transportResponse);
      // Task 67: a refusal (429) carries the window readings too, and is the
      // reading that matters most, so this runs before the status check.
      if (hopAuth.credentialClass === 'subscription') {
        this.deps.subscriptionWindows?.observe(
          transportResponse.headers,
          subscriptionAccount(request.headers),
        );
      }

      if (transportResponse.status < 200 || transportResponse.status >= 300) {
        const category = adapter.classifyError({
          status: transportResponse.status,
          body: parsedResponse.body,
        });
        attempt.complete(
          categoryToTerminalState(category),
          transportResponse.status,
        );
        this.recordProviderFailure(
          coolTarget,
          category,
          transportResponse.status,
          { headers: transportResponse.headers },
        );
        // Task 35: a native route relays the provider's own error.
        const failure = firstParty
          ? relayUpstreamError(transportResponse, transforms)
          : this.withUpstreamRetryAfter(
              errorResponse(
                anthropicError(
                  categoryToAnthropicError(category),
                  translatedUpstreamErrorMessage(transportResponse),
                ),
              ),
              transportResponse.headers,
            );
        if (
          !pinned &&
          (await this.advanceAfterFailure(
            category,
            transportResponse.status,
            adapter,
            queue,
            hop,
            accountCursor,
            admissible,
            request.signal,
          ))
        ) {
          this.emitAttempt(ctx, attempt, {
            success: false,
            outcome: category,
            httpStatus: transportResponse.status,
            providerRequestId: parsedResponse.providerRequestId,
            ...errorUsage(parsedResponse.usage),
          });
          lastFailure = failure;
          continue;
        }
        ctx.complete(categoryToTerminalState(category));
        this.emit(ctx, attempt, {
          success: false,
          outcome: category,
          httpStatus: transportResponse.status,
          providerRequestId: parsedResponse.providerRequestId,
          ...errorUsage(parsedResponse.usage),
        });
        return failure;
      }

      // Success: this hop wins the request.
      const settle = this.settleHop(
        ctx,
        attempt,
        coolTarget,
        transportResponse.status,
        () => this.recordServed(session, hop, hopAuth.credentialClass),
      );
      if (!transportResponse.stream) {
        settle('complete');
      }
      // A streamed response has no body here; its content is reconstructed from
      // the deltas and recorded when the stream ends (Task 21).
      const captureResponse = (response: unknown): void => {
        this.captureContent(
          ctx.logicalRequestId,
          providerRequest.body,
          response,
        );
      };
      if (!transportResponse.stream) {
        captureResponse(parsedResponse.body);
      }
      const emitSuccess = (
        usage: ProviderUsage | undefined,
        failure?: StreamFailure,
      ): void => {
        this.emit(ctx, attempt, {
          success: !failure,
          outcome: failure ? failure.outcome : 'success',
          provenance: failure?.provenance,
          httpStatus: transportResponse.status,
          providerRequestId: parsedResponse.providerRequestId,
          providerResponseId: parsedResponse.providerResponseId,
          stopReason: parsedResponse.stopReason,
          usage,
        });
      };

      // Streaming paths. A verbatim Anthropic upstream is already emitting the
      // client's wire format, so its bytes are forwarded as they arrive; a chat
      // upstream is decoded and re-encoded as Anthropic events chunk by chunk
      // (subtask 17.5). Neither buffers a transcript, and both report usage only
      // once the stream ends (subtask 17.6).
      if (transportResponse.stream) {
        const outHeaders: Record<string, string> = firstParty
          ? relayedHeaders(transportResponse.headers)
          : {};
        applySseHeaders(outHeaders);
        if (parsedResponse.providerRequestId) {
          outHeaders['request-id'] = parsedResponse.providerRequestId;
        }
        if (toolsDeniedHeader) {
          outHeaders['x-aipp-tools-denied'] = toolsDeniedHeader;
        }
        applyTransformHeader(outHeaders, transforms);
        applyDowngradeHeaders(outHeaders, downgrade);
        applyOverflowHeaders(outHeaders, hop);
        const onComplete = this.emitOnStreamEnd(
          emitSuccess,
          captureResponse,
          request.signal,
          settle,
        );
        return {
          status: 200,
          headers: outHeaders,
          body: '',
          stream: relayWithFailure(
            'messages',
            verbatim
              ? observeVerbatimStream(transportResponse.stream, {
                  adapter,
                  protocol: 'anthropic',
                  onComplete,
                })
              : chatToAnthropicStream(
                  viaResponses
                    ? responsesSseToChatSse(transportResponse.stream)
                    : transportResponse.stream,
                  { adapter, model: hop.model, onComplete },
                  { genId: this.deps.genId },
                ),
            () => attempt.markFirstToken(),
          ),
        };
      }

      emitSuccess(parsedResponse.usage);

      // Fast path: return the Anthropic body verbatim; otherwise translate.
      const responseBody = verbatim
        ? parsedResponse.body
        : openAIResponseToAnthropic(
            viaResponses && isResponsesObject(parsedResponse.body)
              ? responsesToChatCompletion(parsedResponse.body)
              : parsedResponse.body,
            hop.model,
          );
      // GLM reasoning: surface reasoning_content as a leading (unsigned) thinking
      // block on the translated Anthropic message (subtask 9.3).
      if (!verbatim && hop.provider === 'zai') {
        const block = glmReasoningToAnthropicBlock(
          extractGlmReasoningContent(parsedResponse.body),
        );
        if (block) {
          (responseBody as { content: unknown[] }).content.unshift(block);
        }
      }
      const outHeaders: Record<string, string> = {
        ...(firstParty ? relayedHeaders(transportResponse.headers) : {}),
        'content-type': 'application/json',
      };
      if (parsedResponse.providerRequestId) {
        outHeaders['request-id'] = parsedResponse.providerRequestId;
      }
      if (toolsDeniedHeader) {
        outHeaders['x-aipp-tools-denied'] = toolsDeniedHeader;
      }
      applyTransformHeader(outHeaders, transforms);
      applyDowngradeHeaders(outHeaders, downgrade);
      applyOverflowHeaders(outHeaders, hop);
      // Populate the response cache for a deterministic request (miss path).
      if (this.deps.cache && cacheKey) {
        this.deps.cache.set(cacheKey, hop.model, responseBody);
      }
      // A streaming client on a translated upstream: re-synthesize the message
      // as an Anthropic SSE transcript. Still buffered -- the upstream was
      // dispatched non-streaming -- but at least a spec-valid event stream
      // rather than a JSON body; subtask 17.5 makes it incremental.
      if (parsed.request.stream) {
        applySseHeaders(outHeaders);
        return {
          status: 200,
          headers: outHeaders,
          body: encodeAnthropicStream(
            streamEventsForAnthropicMessage(responseBody, hop.model),
          ),
        };
      }
      return {
        status: 200,
        headers: outHeaders,
        body: JSON.stringify(responseBody),
      };
    }

    // Unreachable: the loop returns on the terminal (last) hop.
    throw new Error('routing exhausted without a terminal response');
  }

  /** Build the lifecycle routing context for one hop of a decision. */
  private hopRouting(
    route: RoutingDecision,
    hop: RoutingHop,
  ): {
    policy: string;
    reason: string;
    fallbackFrom?: string;
    fallbackTrigger?: string;
    accountLabel?: string;
  } {
    return {
      policy: route.policy,
      reason: route.reason,
      fallbackFrom: hop.fallbackFrom,
      fallbackTrigger: hop.fallbackTrigger,
      accountLabel: hop.accountLabel,
    };
  }

  /**
   * Anthropic `POST /v1/messages/count_tokens` passthrough. Anthropic-only:
   * requests routed to any other provider get an explicit capability error
   * rather than a misrouted or bogus count (port of legacy
   * standalone-proxy.ts:6253-6269).
   */
  private async handleCountTokens(
    request: GatewayRequest,
  ): Promise<GatewayResponse> {
    let body: unknown;
    try {
      body = JSON.parse(request.body);
    } catch {
      return errorResponse(
        anthropicError('invalid_request_error', 'Request body is not JSON'),
      );
    }
    const model = (body as { model?: unknown }).model;
    if (typeof model !== 'string') {
      return errorResponse(
        anthropicError('invalid_request_error', 'Missing "model"'),
      );
    }

    const resolved = resolveModel(model, {
      overrides: this.deps.config.models.overrides,
    });
    if (!resolved) {
      return errorResponse(
        anthropicError('invalid_request_error', `Unknown model "${model}"`),
      );
    }
    if (resolved.provider !== 'anthropic') {
      return errorResponse(
        anthropicError(
          'invalid_request_error',
          `count_tokens is only supported for Anthropic models, ` +
            `not "${model}" (provider "${resolved.provider}")`,
        ),
      );
    }
    if (!this.deps.registry.has('anthropic')) {
      return errorResponse(
        anthropicError('not_found_error', 'Anthropic provider not configured'),
      );
    }

    const adapter = this.deps.registry.get('anthropic');
    // Reuse the adapter's authed serialization for /messages, then retarget the
    // path to the count_tokens endpoint.
    // Task 33: count_tokens is native Anthropic with a single hop.
    const credentialKind = classifyClientCredential(request.headers);
    const refusal = this.subscriptionRefusal(credentialKind);
    if (refusal) {
      return refusal;
    }
    const countAuth = this.hopHeaders(request.headers, credentialKind, {
      provider: 'anthropic',
      native: true,
      primary: true,
    });
    const countEligibility = this.hopEligibility(
      'anthropic',
      undefined,
      countAuth.credentialClass,
      '',
      request.headers,
    );
    if (!isDispatchable(countEligibility)) {
      return errorResponse(
        anthropicError(
          'permission_error',
          Gateway.eligibilityMessage([countEligibility.reason]),
        ),
      );
    }
    const serialized = adapter.serializeRequest({
      model: resolved.model,
      stream: false,
      body: { ...(body as Record<string, unknown>), model: resolved.model },
      headers: countAuth.headers,
      upstreamProtocol: 'anthropic',
    });
    // Task 35: count_tokens is native; unchanged bodies keep their bytes.
    const outbound = nativeBody(request.body, serialized.body ?? '', {
      model: 'alias',
    });
    let transportResponse;
    try {
      transportResponse = await this.send(
        adapter,
        {
          ...serialized,
          url: `${serialized.url}/count_tokens`,
          body: outbound.body,
        },
        {
          signal: request.signal,
          timeouts: this.timeoutsFor(resolved.provider, adapter),
        },
      );
    } catch (cause) {
      const category: ErrorCategory = request.signal?.aborted
        ? 'client_cancelled'
        : adapter.classifyError({ cause });
      return errorResponse(
        anthropicError(
          categoryToAnthropicError(category),
          'Upstream count_tokens request failed',
        ),
      );
    }
    const outHeaders: Record<string, string> = {
      ...relayedHeaders(transportResponse.headers),
      'content-type': 'application/json',
    };
    const requestId =
      transportResponse.headers['request-id'] ??
      transportResponse.headers['anthropic-request-id'];
    if (requestId) {
      outHeaders['request-id'] = requestId;
    }
    applyTransformHeader(outHeaders, outbound.transforms);
    // An error body may echo the credential, which on a configured-key route
    // is the operator's: redact it like every other native relay (Task 54.9).
    const ok =
      transportResponse.status >= 200 && transportResponse.status < 300;
    return {
      status: transportResponse.status,
      headers: outHeaders,
      body: ok ? transportResponse.body : redactString(transportResponse.body),
    };
  }

  /**
   * OpenAI Responses `POST /v1/responses` (epic AIPP-7). Serves Codex and
   * OpenAI-SDK Responses clients: a provider that speaks the Responses protocol
   * natively (OpenAI) is forwarded verbatim; a chat-protocol upstream is served
   * by translating the request to Chat Completions and reconstructing a
   * Responses object/stream. Function tools go through the shared tool router;
   * hosted tools pass through only to a direct OpenAI upstream that runs them.
   */
  private async handleResponses(
    request: GatewayRequest,
  ): Promise<GatewayResponse> {
    const parsed = parseResponsesRequest(request.body);
    if (!parsed.ok) {
      return responsesErrorResponse(parsed.status, parsed.error);
    }

    const route = this.planRouteFor(
      parsed.request.model,
      parsed.request.raw,
      undefined,
      request.headers,
    );
    if (!route) {
      return responsesErrorResponse(
        400,
        responsesError(
          'invalid_request_error',
          `Unknown model "${parsed.request.model}"`,
          { param: 'model' },
        ),
      );
    }
    // Task 38: a pinned session keeps its model; its last served hop is the
    // origin of any provider-bound state the request carries.
    const inputItems = (parsed.request.raw as { input?: unknown }).input;
    const session = this.applySession(
      route,
      request.headers,
      'openai_responses',
      parsed.request.model,
      Array.isArray(inputItems) ? inputItems.length : 1,
      true,
    );

    const sessionId = Gateway.sessionIdOf(request.headers);
    const ctx = new RequestContext(
      {
        clientProtocol: 'openai_responses',
        requestedModel: parsed.request.model,
        sessionId,
        streaming: parsed.request.stream,
      },
      { clock: this.deps.clock, genId: this.deps.genId },
    );
    const credentialKind = classifyClientCredential(request.headers);

    // Tool-router authorization on the requested function tools (FR-TOOLS-008).
    let toolsDeniedHeader: string | undefined;
    const requestedTools = responsesRequestedToolNames(parsed.request);
    if (requestedTools.length > 0) {
      const decision = decideToolEnforcement(
        this.toolAuthorizer,
        request.headers,
        sessionId ?? '',
        requestedTools,
      );
      if (decision.action === 'reject') {
        const attempt = ctx.startAttempt({
          provider: route.primary.provider,
          upstreamProtocol: 'unknown',
          routedModel: route.primary.model,
          nativeModel: route.primary.model,
          routing: { policy: route.policy, reason: route.reason },
        });
        attempt.complete('policy_rejected');
        ctx.complete('policy_rejected');
        this.emit(ctx, attempt, {
          notDispatched: true,
          success: false,
          outcome: 'policy_rejected',
        });
        return responsesErrorResponse(
          403,
          responsesError(
            'permission_error',
            'All requested tools are denied by the active tool pack policy ' +
              `(denied: ${decision.result.deniedHeader}).`,
            { param: 'tools', code: 'tools_denied' },
          ),
        );
      }
      if (decision.action === 'strip') {
        stripDeniedFunctionTools(
          parsed.request,
          new Set(decision.result.allowed),
        );
        toolsDeniedHeader = decision.result.deniedHeader;
      }
    }

    // Ordered hop queue (Task 38): the primary, then the fallbacks, minus
    // the hops that cannot carry the request's bound state or its hosted
    // tools, so no failure can fall back onto one.
    const primaryHop: RoutingHop = {
      provider: route.primary.provider,
      model: route.primary.model,
    };
    const primaryAccounts = this.accountsFor(primaryHop.provider);
    if (primaryAccounts.length > 0) {
      primaryHop.accountLabel = primaryAccounts[0];
    }
    this.stickyAccount(primaryHop, session.origin);
    const exclusions: string[] = [];
    const nativeFor = (provider: string): boolean =>
      this.speaks(provider, 'openai_responses');
    const guard = this.responsesGuard(
      parsed.request.raw,
      session.origin,
      route.primary.provider,
    );
    const credentialOf = (h: RoutingHop, primary: boolean): CredentialClass =>
      this.hopHeaders(request.headers, credentialKind, {
        provider: h.provider,
        native: nativeFor(h.provider),
        primary,
        requestedProvider: this.requestedProvider(route),
      }).credentialClass;
    // Task 99: what only a native OpenAI route can carry (an effort value,
    // tool type or input item type this gateway cannot translate) keeps the
    // request off translated hops, instead of failing it at the parser.
    const blockers = parsed.request.translationBlockers;
    // Task 100: a translated Responses hop is sent a Chat Completions body.
    // An adapter that speaks only the Anthropic Messages protocol posted
    // that body to /v1/messages as it was (no max_tokens, chat-shaped
    // messages) and the answer was then read as a chat completion and came
    // out empty. Until there is a Responses-to-Messages translation, such a
    // hop is not a route for this surface.
    let noMessagesTranslation = false;
    const unfit = (h: RoutingHop): string | undefined => {
      if (nativeFor(h.provider)) {
        return undefined;
      }
      if (this.speaks(h.provider, 'anthropic')) {
        noMessagesTranslation = true;
        return `${h.provider} cannot serve /v1/responses (no translation to the Messages API)`;
      }
      return blockers.length > 0
        ? `${blockers.join(', ')} cannot be translated for ${h.provider}`
        : undefined;
    };
    const admissible = (h: RoutingHop): boolean => {
      const reason = unfit(h);
      if (reason !== undefined) {
        exclusions.push(reason);
        return false;
      }
      const d = this.continuationCheck(
        guard,
        h,
        nativeFor(h.provider),
        credentialOf(h, false),
      );
      if (d.action === 'reject') {
        exclusions.push(d.reason);
      }
      return d.action === 'allow';
    };
    const queue = this.admissibleQueue(
      guard,
      [
        primaryHop,
        ...route.fallbacks.map((f) => ({
          provider: f.provider,
          model: f.model,
        })),
      ],
      nativeFor,
      exclusions,
      credentialOf,
      unfit,
    ).filter((h, i) => {
      if (i === 0) {
        return true;
      }
      const hostedDecision = decideHostedTools(parsed.request.hostedTools, {
        upstreamProvider: h.provider,
        allowedHostedTools:
          this.deps.config.protocols.openaiResponses.allowedHostedTools,
      });
      if (hostedDecision.action === 'reject') {
        exclusions.push(`hosted tools not available on ${h.provider}`);
        return false;
      }
      return true;
    });
    if (queue.length === 0) {
      const attempt = ctx.startAttempt({
        provider: primaryHop.provider,
        upstreamProtocol: 'unknown',
        routedModel: primaryHop.model,
        nativeModel: primaryHop.model,
        routing: {
          ...this.hopRouting(route, primaryHop),
          eligibilityExclusions: [...exclusions],
        },
      });
      attempt.complete('policy_rejected');
      ctx.complete('policy_rejected');
      this.emit(ctx, attempt, {
        notDispatched: true,
        success: false,
        outcome: 'policy_rejected',
      });
      return responsesErrorResponse(
        400,
        blockers.length > 0 || noMessagesTranslation
          ? responsesError(
              'invalid_request_error',
              `No route can serve this request: ${[...new Set(exclusions)].join('; ')}.` +
                (blockers.length > 0
                  ? ' These are available only on a direct OpenAI route.'
                  : '') +
                (noMessagesTranslation
                  ? ' Claude models are served on /v1/messages and /v1/chat/completions.'
                  : ''),
              { code: 'unsupported_on_translated_route' },
            )
          : responsesError(
              'invalid_request_error',
              continuationMessage(exclusions),
              { code: 'continuation_state_bound' },
            ),
      );
    }

    // Attempt loop, as on /v1/messages: every hop is a distinct attempt with
    // its own eligibility check, continuation check and budget admission.
    const accountCursor = new Map<string, number>();
    let firstHop = true;
    // The error the client would have got from the last upstream failure,
    // kept in case every remaining hop is then excluded (owner decision Q10).
    let lastFailure: GatewayResponse | undefined;
    while (queue.length > 0) {
      const resolved = queue.shift() as RoutingHop;
      // A Responses upstream receives the client's body as sent.
      const native = nativeFor(resolved.provider);
      // Only the original hop may carry the client's credential (Task 33).
      const hopAuth = this.hopHeaders(request.headers, credentialKind, {
        provider: resolved.provider,
        native,
        primary: firstHop && !resolved.fallbackFrom,
        requestedProvider: this.requestedProvider(route),
      });
      firstHop = false;
      const routing = {
        ...this.hopRouting(route, resolved),
        credentialClass: hopAuth.credentialClass,
        ...(exclusions.length > 0
          ? { eligibilityExclusions: [...exclusions] }
          : {}),
      };

      // Eligibility (Task 34): a hard filter before every dispatch.
      const eligibility = this.hopEligibility(
        resolved.provider,
        resolved.accountLabel,
        hopAuth.credentialClass,
        resolved.model,
        request.headers,
      );
      if (!isDispatchable(eligibility)) {
        exclusions.push(eligibility.reason);
        if (resolved.accountLabel !== undefined) {
          this.queueNextAccount(queue, resolved, accountCursor, admissible);
        }
        if (queue.length > 0) {
          queue[0] = {
            ...queue[0],
            fallbackFrom: queue[0].fallbackFrom ?? resolved.model,
            fallbackTrigger: queue[0].fallbackTrigger ?? 'eligibility',
          };
          continue;
        }
        const attempt = ctx.startAttempt({
          provider: resolved.provider,
          upstreamProtocol: 'unknown',
          routedModel: resolved.model,
          nativeModel: resolved.model,
          routing: { ...routing, eligibilityExclusions: [...exclusions] },
        });
        attempt.complete('policy_rejected');
        ctx.complete('policy_rejected');
        this.emit(ctx, attempt, {
          notDispatched: true,
          success: false,
          outcome: 'policy_rejected',
        });
        if (lastFailure) {
          return Gateway.withExclusions(lastFailure, exclusions);
        }
        return responsesErrorResponse(
          403,
          responsesError(
            'permission_error',
            Gateway.eligibilityMessage(exclusions),
            { code: 'route_not_eligible' },
          ),
        );
      }

      // Cooldown: skip a cooling provider without an upstream call.
      const coolTarget = this.cooldownTarget(resolved, hopAuth.credentialClass);
      const cooling = this.cooldown.admit(coolTarget);
      if (!cooling.admitted) {
        // One account's rate limit: the next account has its own quota.
        if (
          cooling.scope === 'target' &&
          this.queueNextAccount(queue, resolved, accountCursor, admissible)
        ) {
          continue;
        }
        if (queue.length > 0) {
          queue[0] = {
            ...queue[0],
            fallbackFrom: resolved.model,
            fallbackTrigger: 'reliability',
          };
          continue;
        }
        const attempt = ctx.startAttempt({
          provider: resolved.provider,
          upstreamProtocol: 'unknown',
          routedModel: resolved.model,
          nativeModel: resolved.model,
          routing,
        });
        attempt.complete('upstream_error');
        ctx.complete('upstream_error');
        const refusal = this.coolingRefusal(resolved, cooling);
        this.emit(ctx, attempt, {
          notDispatched: true,
          success: false,
          outcome: refusal.category,
        });
        const mapped = categoryToResponsesError(refusal.category);
        return withHeader(
          responsesErrorResponse(
            mapped.status,
            responsesError(mapped.type, refusal.message),
          ),
          'retry-after',
          refusal.retryAfter,
        );
      }

      let adapter: ProviderAdapter;
      try {
        adapter = this.deps.registry.get(resolved.provider);
      } catch (err) {
        if (err instanceof ProviderRegistryError) {
          const attempt = ctx.startAttempt({
            provider: resolved.provider,
            upstreamProtocol: 'unknown',
            routedModel: resolved.model,
            nativeModel: resolved.model,
            routing,
          });
          attempt.complete('internal_error');
          ctx.complete('internal_error');
          this.emit(ctx, attempt, {
            notDispatched: true,
            success: false,
            outcome: 'capability_unsupported',
          });
          return responsesErrorResponse(
            404,
            responsesError('not_found_error', err.message),
          );
        }
        throw err;
      }

      // Task 38: what this hop must drop of the bound state, and declare.
      const continuation = this.continuationCheck(guard, resolved, native);
      const strip = continuation.action === 'allow' ? continuation.strip : [];
      const declared =
        continuation.action === 'allow' ? continuation.transforms : [];
      const attempt = ctx.startAttempt({
        provider: resolved.provider,
        upstreamProtocol: native ? 'openai_responses' : 'openai_chat',
        routedModel: resolved.model,
        nativeModel: resolved.model,
        routing,
      });

      // Hosted tools: pass through only to a direct OpenAI upstream that runs them
      // and only when configured as allowed; otherwise a capability error.
      const hosted = decideHostedTools(parsed.request.hostedTools, {
        upstreamProvider: resolved.provider,
        allowedHostedTools:
          this.deps.config.protocols.openaiResponses.allowedHostedTools,
      });
      if (hosted.action === 'reject') {
        attempt.complete('validation_error');
        ctx.complete('validation_error');
        this.emit(ctx, attempt, {
          notDispatched: true,
          success: false,
          outcome: 'capability_unsupported',
        });
        return responsesErrorResponse(hosted.status, hosted.error);
      }

      const providerRequest: CanonicalProviderRequest = native
        ? {
            model: resolved.model,
            stream: parsed.request.stream,
            body: stripBoundState(
              'openai_responses',
              { ...parsed.request.raw, model: resolved.model },
              strip,
            ),
            headers: hopAuth.headers,
            upstreamProtocol: 'openai_responses',
          }
        : {
            model: resolved.model,
            stream: parsed.request.stream,
            body: withStreamUsage(
              withChatMaxTokensField(
                responsesToChatBody(parsed.request, resolved.model, {
                  provider: resolved.provider,
                  reasoningCapable: adapter.capabilities.reasoning,
                  toolsCapable: adapter.capabilities.tools,
                }) as unknown as Record<string, unknown>,
                adapter,
              ),
              parsed.request.stream,
            ),
            headers: hopAuth.headers,
            upstreamProtocol: 'openai_chat',
          };

      // Task 35: byte-preserving when the native body is unchanged.
      const serialized = adapter.serializeRequest(providerRequest);
      const outbound: NativeBody = native
        ? nativeBody(request.body, serialized.body ?? '', {
            model: resolved.fallbackTrigger ?? 'alias',
            ...(toolsDeniedHeader ? { tools: 'policy' } : {}),
            ...(strip.length > 0 ? { input: 'continuation' } : {}),
          })
        : {
            body: serialized.body ?? '',
            preserved: false,
            transforms: [
              protocolTransform('openai_responses', 'openai_chat'),
              ...responsesToChatDrops(parsed.request),
              // A reasoning effort the routed model has no control for.
              ...(parsed.request.reasoningEffort !== undefined &&
              !('reasoning_effort' in providerRequest.body)
                ? ['reasoning.effort(dropped)']
                : []),
              ...adapterDropsOf(adapter, providerRequest.body),
            ],
          };

      outbound.transforms.push(...declared);

      // Task 36: soft admission, then the dispatch intent, right before send.
      // Without a budget (or the overflow cap, Task 102) nothing is awaited,
      // so dispatch timing is unchanged.
      const refusal =
        this.deps.budget || this.deps.overflowSpend
          ? await this.admitHop(
              attempt,
              ctx.logicalRequestId,
              {
                provider: resolved.provider,
                model: resolved.model,
                body: providerRequest.body,
                fallbackTrigger: resolved.fallbackTrigger,
              },
              hopAuth.credentialClass,
              request.signal,
            )
          : undefined;
      if (refusal) {
        const terminal =
          refusal.kind === 'cancelled' ? 'client_cancelled' : 'policy_rejected';
        attempt.complete(terminal);
        ctx.complete(terminal);
        this.emit(ctx, attempt, {
          notDispatched: true,
          success: false,
          outcome: refusal.outcome,
        });
        return refusal.kind === 'blocked'
          ? responsesErrorResponse(
              429,
              responsesError('rate_limit_error', refusal.message, {
                code: 'budget_exceeded',
              }),
            )
          : responsesErrorResponse(
              503,
              responsesError('server_error', refusal.message, {
                code:
                  refusal.kind === 'busy' ? 'ledger_busy' : 'client_cancelled',
              }),
            );
      }

      let transportResponse;
      try {
        transportResponse = await this.send(
          adapter,
          { ...serialized, body: outbound.body },
          // Both upstream protocols stream: a native one passes through, a chat
          // one is translated chunk by chunk (subtask 17.4).
          {
            signal: request.signal,
            stream: parsed.request.stream,
            timeouts: this.timeoutsFor(resolved.provider, adapter),
          },
        );
      } catch (cause) {
        // A hop that never reached the provider is a known zero, so its
        // reservation is released (Task 60.3).
        const neverSent = requestNeverSent(cause);
        const category: ErrorCategory = request.signal?.aborted
          ? 'client_cancelled'
          : adapter.classifyError({ cause });
        attempt.complete(categoryToTerminalState(category));
        this.recordProviderFailure(coolTarget, category, undefined, {
          neverSent: requestNeverSent(cause),
        });
        const mapped = categoryToResponsesError(category);
        const failure = responsesErrorResponse(
          mapped.status,
          responsesError(mapped.type, 'Upstream request failed'),
        );
        if (
          // Task 104: no second call after a timeout once the request was
          // sent; the first one may still be billed.
          !timedOutAfterSend(category, cause) &&
          (await this.advanceAfterFailure(
            category,
            undefined,
            adapter,
            queue,
            resolved,
            accountCursor,
            admissible,
            request.signal,
          ))
        ) {
          this.emitAttempt(ctx, attempt, {
            success: false,
            outcome: category,
            notDispatched: neverSent,
          });
          lastFailure = failure;
          continue;
        }
        ctx.complete(categoryToTerminalState(category));
        this.emit(ctx, attempt, {
          success: false,
          outcome: category,
          notDispatched: neverSent,
        });
        return failure;
      }

      const parsedResponse = adapter.parseResponse(transportResponse);

      if (transportResponse.status < 200 || transportResponse.status >= 300) {
        const category = adapter.classifyError({
          status: transportResponse.status,
          body: parsedResponse.body,
        });
        attempt.complete(
          categoryToTerminalState(category),
          transportResponse.status,
        );
        this.recordProviderFailure(
          coolTarget,
          category,
          transportResponse.status,
          { headers: transportResponse.headers },
        );
        // Task 35: a native route relays the provider's own error.
        const mapped = categoryToResponsesError(category);
        const failure = native
          ? relayUpstreamError(transportResponse, outbound.transforms)
          : this.withUpstreamRetryAfter(
              responsesErrorResponse(
                mapped.status,
                responsesError(
                  mapped.type,
                  translatedUpstreamErrorMessage(transportResponse),
                ),
              ),
              transportResponse.headers,
            );
        if (
          await this.advanceAfterFailure(
            category,
            transportResponse.status,
            adapter,
            queue,
            resolved,
            accountCursor,
            admissible,
            request.signal,
          )
        ) {
          this.emitAttempt(ctx, attempt, {
            success: false,
            outcome: category,
            httpStatus: transportResponse.status,
            providerRequestId: parsedResponse.providerRequestId,
            ...errorUsage(parsedResponse.usage),
          });
          lastFailure = failure;
          continue;
        }
        ctx.complete(categoryToTerminalState(category));
        this.emit(ctx, attempt, {
          success: false,
          outcome: category,
          httpStatus: transportResponse.status,
          providerRequestId: parsedResponse.providerRequestId,
          ...errorUsage(parsedResponse.usage),
        });
        return failure;
      }

      const settle = this.settleHop(
        ctx,
        attempt,
        coolTarget,
        transportResponse.status,
        () => this.recordServed(session, resolved, hopAuth.credentialClass),
      );
      if (!transportResponse.stream) {
        settle('complete');
      }
      // A streamed response has no body here; its content is reconstructed from
      // the deltas and recorded when the stream ends (Task 21).
      const captureResponse = (response: unknown): void => {
        this.captureContent(
          ctx.logicalRequestId,
          providerRequest.body,
          response,
        );
      };
      if (!transportResponse.stream) {
        captureResponse(parsedResponse.body);
      }
      const emitSuccess = (
        usage: ProviderUsage | undefined,
        failure?: StreamFailure,
      ): void => {
        this.emit(ctx, attempt, {
          success: !failure,
          outcome: failure ? failure.outcome : 'success',
          provenance: failure?.provenance,
          httpStatus: transportResponse.status,
          providerRequestId: parsedResponse.providerRequestId,
          providerResponseId: parsedResponse.providerResponseId,
          stopReason: parsedResponse.stopReason,
          usage,
        });
      };

      const outHeaders: Record<string, string> = {
        ...(native ? relayedHeaders(transportResponse.headers) : {}),
        'content-type': 'application/json',
      };
      if (parsedResponse.providerRequestId) {
        outHeaders['request-id'] = parsedResponse.providerRequestId;
      }
      if (toolsDeniedHeader) {
        outHeaders['x-aipp-tools-denied'] = toolsDeniedHeader;
      }
      applyTransformHeader(outHeaders, outbound.transforms);

      // Native upstream: forward the Responses body verbatim (object or SSE). A
      // streamed body is piped through chunk by chunk (Task 17).
      if (native) {
        if (transportResponse.stream) {
          applySseHeaders(outHeaders);
          return {
            status: 200,
            headers: outHeaders,
            body: '',
            stream: relayWithFailure(
              'responses',
              observeVerbatimStream(transportResponse.stream, {
                adapter,
                protocol: 'openai_responses',
                onComplete: this.emitOnStreamEnd(
                  emitSuccess,
                  captureResponse,
                  request.signal,
                  settle,
                ),
              }),
              () => attempt.markFirstToken(),
            ),
          };
        }
        emitSuccess(parsedResponse.usage);
        if (parsed.request.stream) {
          applySseHeaders(outHeaders);
        }
        return {
          status: 200,
          headers: outHeaders,
          body: transportResponse.body,
        };
      }

      const echo = buildResponsesEcho(parsed.request);

      // Chat upstream, streaming: decode the upstream chunks and re-encode them as
      // Responses events as they arrive (subtask 17.4). Nothing is reconstructed,
      // so output text reaches the client at the upstream's own pace.
      if (transportResponse.stream) {
        applySseHeaders(outHeaders);
        return {
          status: 200,
          headers: outHeaders,
          body: '',
          stream: relayWithFailure(
            'responses',
            chatToResponsesStream(
              transportResponse.stream,
              {
                adapter,
                model: resolved.model,
                onComplete: this.emitOnStreamEnd(
                  emitSuccess,
                  captureResponse,
                  request.signal,
                  settle,
                ),
              },
              { genId: this.deps.genId, now: this.deps.now, echo },
            ),
            () => attempt.markFirstToken(),
          ),
        };
      }

      emitSuccess(parsedResponse.usage);

      // Chat upstream: reconstruct a canonical result, then render the object or
      // synthesize the streaming transcript from it.
      const result = chatResponseToCanonical(
        parsedResponse.body,
        resolved.model,
      );
      if (parsed.request.stream) {
        applySseHeaders(outHeaders);
        const sse = encodeResponsesStream(streamEventsForResult(result), {
          genId: this.deps.genId,
          now: this.deps.now,
          echo,
        });
        return { status: 200, headers: outHeaders, body: sse };
      }
      const obj = buildResponsesObject(result, {
        genId: this.deps.genId,
        now: this.deps.now,
        echo,
      });
      return { status: 200, headers: outHeaders, body: JSON.stringify(obj) };
    }
    // Unreachable: every exhausted-queue path above returns.
    return responsesErrorResponse(
      503,
      responsesError('server_error', 'No route could serve the request'),
    );
  }

  /**
   * OpenAI Chat Completions `POST /v1/chat/completions` (epic AIPP-8). Serves
   * OpenAI-SDK chat clients across upstreams: a provider that speaks Chat
   * Completions natively (OpenAI and the OpenAI-compatible providers) is
   * forwarded verbatim; an Anthropic upstream is served by translating the
   * request to Messages and reconstructing a chat.completion, with the cache-
   * token and thinking-diagnostic fixes (subtask 8.2).
   */
  private async handleChat(request: GatewayRequest): Promise<GatewayResponse> {
    const parsed = parseChatRequest(request.body);
    if (!parsed.ok) {
      return chatErrorResponse(parsed.status, parsed.error);
    }

    // Legacy rp:/relayplane: aliases still resolve, with a deprecation warning
    // surfaced to the client (FR-CHAT-005).
    const deprecations: string[] = [];
    const route = this.planRouteFor(
      parsed.request.model,
      parsed.request.raw,
      (message) => deprecations.push(message),
      request.headers,
    );
    if (!route) {
      return chatErrorResponse(
        400,
        chatError(
          'invalid_request_error',
          `Unknown model "${parsed.request.model}"`,
          { param: 'model' },
        ),
      );
    }
    // Task 38: a pinned session keeps its model. Chat Completions carries no
    // provider-bound state, so only the pin and the sticky account apply.
    const session = this.applySession(
      route,
      request.headers,
      'openai_chat',
      parsed.request.model,
      Array.isArray(parsed.request.raw.messages)
        ? parsed.request.raw.messages.length
        : 0,
      true,
    );

    // The same headers the session pin above is keyed by (Task 99); before,
    // only Claude Code's header was read here, so a chat client's
    // x-aipp-session-id pinned the route but was missing from its records.
    const sessionId = Gateway.sessionIdOf(request.headers);
    const ctx = new RequestContext(
      {
        clientProtocol: 'openai_chat',
        requestedModel: parsed.request.model,
        sessionId,
        streaming: parsed.request.stream,
      },
      { clock: this.deps.clock, genId: this.deps.genId },
    );
    const credentialKind = classifyClientCredential(request.headers);

    // Tool-router authorization on the requested function tools (FR-TOOLS-008).
    let toolsDeniedHeader: string | undefined;
    const requestedTools = requestedChatToolNames(parsed.request.tools);
    if (requestedTools.length > 0) {
      const decision = decideToolEnforcement(
        this.toolAuthorizer,
        request.headers,
        sessionId ?? '',
        requestedTools,
      );
      if (decision.action === 'reject') {
        const attempt = ctx.startAttempt({
          provider: route.primary.provider,
          upstreamProtocol: 'unknown',
          routedModel: route.primary.model,
          nativeModel: route.primary.model,
          routing: { policy: route.policy, reason: route.reason },
        });
        attempt.complete('policy_rejected');
        ctx.complete('policy_rejected');
        this.emit(ctx, attempt, {
          notDispatched: true,
          success: false,
          outcome: 'policy_rejected',
        });
        return chatErrorResponse(
          403,
          chatError(
            'permission_error',
            'All requested tools are denied by the active tool pack policy ' +
              `(denied: ${decision.result.deniedHeader}).`,
            { param: 'tools', code: 'tools_denied' },
          ),
        );
      }
      if (decision.action === 'strip') {
        stripDeniedChatTools(parsed.request, new Set(decision.result.allowed));
        toolsDeniedHeader = decision.result.deniedHeader;
      }
    }

    // Ordered hop queue: the primary, then the fallbacks.
    const primaryHop: RoutingHop = {
      provider: route.primary.provider,
      model: route.primary.model,
    };
    const primaryAccounts = this.accountsFor(primaryHop.provider);
    if (primaryAccounts.length > 0) {
      primaryHop.accountLabel = primaryAccounts[0];
    }
    this.stickyAccount(primaryHop, session.origin);
    const queue: RoutingHop[] = [
      primaryHop,
      ...route.fallbacks.map((f) => ({ provider: f.provider, model: f.model })),
    ];
    const exclusions: string[] = [];

    // Attempt loop, as on /v1/messages (Task 38): every hop is a distinct
    // attempt with its own eligibility check and budget admission.
    const accountCursor = new Map<string, number>();
    let firstHop = true;
    // The error the client would have got from the last upstream failure,
    // kept in case every remaining hop is then excluded (owner decision Q10).
    let lastFailure: GatewayResponse | undefined;
    while (queue.length > 0) {
      const resolved = queue.shift() as RoutingHop;
      // Only the original hop may carry the client's credential (Task 33),
      // and only when forwarded verbatim.
      const hopAuth = this.hopHeaders(request.headers, credentialKind, {
        provider: resolved.provider,
        native: this.speaks(resolved.provider, 'openai_chat'),
        primary: firstHop && !resolved.fallbackFrom,
        requestedProvider: this.requestedProvider(route),
      });
      firstHop = false;
      const routing = {
        ...this.hopRouting(route, resolved),
        credentialClass: hopAuth.credentialClass,
        ...(exclusions.length > 0
          ? { eligibilityExclusions: [...exclusions] }
          : {}),
      };

      // Eligibility (Task 34): a hard filter before every dispatch.
      const eligibility = this.hopEligibility(
        resolved.provider,
        resolved.accountLabel,
        hopAuth.credentialClass,
        resolved.model,
        request.headers,
      );
      if (!isDispatchable(eligibility)) {
        exclusions.push(eligibility.reason);
        if (resolved.accountLabel !== undefined) {
          this.queueNextAccount(queue, resolved, accountCursor);
        }
        if (queue.length > 0) {
          queue[0] = {
            ...queue[0],
            fallbackFrom: queue[0].fallbackFrom ?? resolved.model,
            fallbackTrigger: queue[0].fallbackTrigger ?? 'eligibility',
          };
          continue;
        }
        const attempt = ctx.startAttempt({
          provider: resolved.provider,
          upstreamProtocol: 'unknown',
          routedModel: resolved.model,
          nativeModel: resolved.model,
          routing: { ...routing, eligibilityExclusions: [...exclusions] },
        });
        attempt.complete('policy_rejected');
        ctx.complete('policy_rejected');
        this.emit(ctx, attempt, {
          notDispatched: true,
          success: false,
          outcome: 'policy_rejected',
        });
        if (lastFailure) {
          return Gateway.withExclusions(lastFailure, exclusions);
        }
        return chatErrorResponse(
          403,
          chatError(
            'permission_error',
            Gateway.eligibilityMessage(exclusions),
            { code: 'route_not_eligible' },
          ),
        );
      }

      // Cooldown: skip a cooling provider without an upstream call.
      const coolTarget = this.cooldownTarget(resolved, hopAuth.credentialClass);
      const cooling = this.cooldown.admit(coolTarget);
      if (!cooling.admitted) {
        // One account's rate limit: the next account has its own quota.
        if (
          cooling.scope === 'target' &&
          this.queueNextAccount(queue, resolved, accountCursor)
        ) {
          continue;
        }
        if (queue.length > 0) {
          queue[0] = {
            ...queue[0],
            fallbackFrom: resolved.model,
            fallbackTrigger: 'reliability',
          };
          continue;
        }
        const attempt = ctx.startAttempt({
          provider: resolved.provider,
          upstreamProtocol: 'unknown',
          routedModel: resolved.model,
          nativeModel: resolved.model,
          routing,
        });
        attempt.complete('upstream_error');
        ctx.complete('upstream_error');
        const refusal = this.coolingRefusal(resolved, cooling);
        this.emit(ctx, attempt, {
          notDispatched: true,
          success: false,
          outcome: refusal.category,
        });
        const mapped = categoryToChatError(refusal.category);
        return withHeader(
          chatErrorResponse(
            mapped.status,
            chatError(mapped.type, refusal.message),
          ),
          'retry-after',
          refusal.retryAfter,
        );
      }

      let adapter: ProviderAdapter;
      try {
        adapter = this.deps.registry.get(resolved.provider);
      } catch (err) {
        if (err instanceof ProviderRegistryError) {
          const attempt = ctx.startAttempt({
            provider: resolved.provider,
            upstreamProtocol: 'unknown',
            routedModel: resolved.model,
            nativeModel: resolved.model,
            routing,
          });
          attempt.complete('internal_error');
          ctx.complete('internal_error');
          this.emit(ctx, attempt, {
            notDispatched: true,
            success: false,
            outcome: 'capability_unsupported',
          });
          return chatErrorResponse(
            404,
            chatError('not_found_error', err.message),
          );
        }
        throw err;
      }

      // Routing mode by upstream protocol: a native chat upstream (OpenAI +
      // OpenAI-compatible) is forwarded verbatim; an Anthropic upstream is
      // translated in the protocol layer; every other adapter (Gemini, Ollama)
      // translates internally and presents a chat.completion via parseResponse.
      const upstreamProtocol = adapter.upstreamProtocols[0];
      const chatMode: 'verbatim' | 'anthropic' | 'translating' =
        adapter.upstreamProtocols.includes('openai_chat')
          ? 'verbatim'
          : adapter.upstreamProtocols.includes('anthropic')
            ? 'anthropic'
            : 'translating';
      const attempt = ctx.startAttempt({
        provider: resolved.provider,
        upstreamProtocol,
        routedModel: resolved.model,
        nativeModel: resolved.model,
        routing,
      });

      // A verbatim upstream streams through unchanged. An Anthropic upstream is
      // translated chunk by chunk (subtask 17.4), so it streams too. Gemini and
      // Ollama have no incremental translator yet and stay non-streaming: their
      // transcript is reconstructed from the completed chat.completion.
      const streamAnthropic = chatMode === 'anthropic' && parsed.request.stream;
      // Task 102: a relayed chat stream reports its token usage only when
      // asked. A client that did not ask left the gateway with no usage at
      // all: nothing booked, and the hop's reservation open as uncertain.
      // The gateway asks on the client's behalf and takes the extra chunk
      // out of the stream again.
      const clientStreamOptions = (
        parsed.request.raw as {
          stream_options?: Record<string, unknown> | null;
        }
      ).stream_options;
      const usageInjected =
        chatMode === 'verbatim' &&
        parsed.request.stream &&
        this.deps.config.protocols.chatStreamUsage &&
        clientStreamOptions?.include_usage !== true;
      const chatTranslation =
        chatMode === 'anthropic'
          ? translateChatRequest(parsed.request, resolved.model, {
              defaultMaxTokens: this.deps.config.protocols.chatDefaultMaxTokens,
            })
          : { body: undefined, transforms: [] as string[] };
      // Task 101: what the Gemini and Ollama translators cannot carry. The
      // adapters translate the body themselves; the gateway asks the same
      // translator what it leaves out, so that the response declares it.
      const adapterDrops = adapterDropsOf(adapter, parsed.request.raw);
      const providerRequest: CanonicalProviderRequest =
        chatMode === 'verbatim'
          ? {
              model: resolved.model,
              stream: parsed.request.stream,
              body: {
                ...parsed.request.raw,
                model: resolved.model,
                ...(usageInjected
                  ? {
                      stream_options: {
                        ...(clientStreamOptions ?? {}),
                        include_usage: true,
                      },
                    }
                  : {}),
              },
              headers: hopAuth.headers,
              upstreamProtocol: 'openai_chat',
            }
          : chatMode === 'anthropic'
            ? {
                model: resolved.model,
                stream: streamAnthropic,
                body: {
                  ...(chatTranslation.body as unknown as Record<
                    string,
                    unknown
                  >),
                  stream: streamAnthropic,
                },
                headers: hopAuth.headers,
                upstreamProtocol: 'anthropic',
              }
            : {
                model: resolved.model,
                stream: false,
                body: {
                  ...parsed.request.raw,
                  model: resolved.model,
                  // The adapters read max_tokens; a client may have sent
                  // only max_completion_tokens (Task 99).
                  ...(parsed.request.maxTokens !== undefined
                    ? { max_tokens: parsed.request.maxTokens }
                    : {}),
                },
                headers: hopAuth.headers,
                upstreamProtocol,
              };

      // Task 35: byte-preserving when the verbatim body is unchanged.
      const serialized = adapter.serializeRequest(providerRequest);
      const outbound: NativeBody =
        chatMode === 'verbatim'
          ? nativeBody(request.body, serialized.body ?? '', {
              model: resolved.fallbackTrigger ?? 'alias',
              ...(toolsDeniedHeader ? { tools: 'policy' } : {}),
              ...(usageInjected ? { stream_options: 'usage' } : {}),
            })
          : {
              body: serialized.body ?? '',
              preserved: false,
              transforms: [
                protocolTransform(
                  'openai_chat',
                  chatMode === 'anthropic' ? 'anthropic' : adapter.id,
                ),
                ...chatTranslation.transforms,
                ...adapterDrops,
              ],
            };

      // Task 36: soft admission, then the dispatch intent, right before send.
      // Without a budget (or the overflow cap, Task 102) nothing is awaited,
      // so dispatch timing is unchanged.
      const refusal =
        this.deps.budget || this.deps.overflowSpend
          ? await this.admitHop(
              attempt,
              ctx.logicalRequestId,
              {
                provider: resolved.provider,
                model: resolved.model,
                body: providerRequest.body,
                fallbackTrigger: resolved.fallbackTrigger,
              },
              hopAuth.credentialClass,
              request.signal,
            )
          : undefined;
      if (refusal) {
        const terminal =
          refusal.kind === 'cancelled' ? 'client_cancelled' : 'policy_rejected';
        attempt.complete(terminal);
        ctx.complete(terminal);
        this.emit(ctx, attempt, {
          notDispatched: true,
          success: false,
          outcome: refusal.outcome,
        });
        return refusal.kind === 'blocked'
          ? chatErrorResponse(
              429,
              chatError('rate_limit_error', refusal.message, {
                code: 'budget_exceeded',
              }),
            )
          : chatErrorResponse(
              503,
              chatError('server_error', refusal.message, {
                code:
                  refusal.kind === 'busy' ? 'ledger_busy' : 'client_cancelled',
              }),
            );
      }

      let transportResponse;
      try {
        transportResponse = await this.send(
          adapter,
          { ...serialized, body: outbound.body },
          // Verbatim streams through; an Anthropic upstream is translated chunk by
          // chunk. Everything else is reconstructed from a completed body.
          {
            signal: request.signal,
            timeouts: this.timeoutsFor(resolved.provider, adapter),
            stream:
              (chatMode === 'verbatim' && parsed.request.stream) ||
              streamAnthropic,
          },
        );
      } catch (cause) {
        // A hop that never reached the provider is a known zero, so its
        // reservation is released (Task 60.3).
        const neverSent = requestNeverSent(cause);
        const category: ErrorCategory = request.signal?.aborted
          ? 'client_cancelled'
          : adapter.classifyError({ cause });
        attempt.complete(categoryToTerminalState(category));
        this.recordProviderFailure(coolTarget, category, undefined, {
          neverSent: requestNeverSent(cause),
        });
        const mapped = categoryToChatError(category);
        const failure = chatErrorResponse(
          mapped.status,
          chatError(mapped.type, 'Upstream request failed'),
        );
        if (
          // Task 104: no second call after a timeout once the request was
          // sent; the first one may still be billed.
          !timedOutAfterSend(category, cause) &&
          (await this.advanceAfterFailure(
            category,
            undefined,
            adapter,
            queue,
            resolved,
            accountCursor,
            undefined,
            request.signal,
          ))
        ) {
          this.emitAttempt(ctx, attempt, {
            success: false,
            outcome: category,
            notDispatched: neverSent,
          });
          lastFailure = failure;
          continue;
        }
        ctx.complete(categoryToTerminalState(category));
        this.emit(ctx, attempt, {
          success: false,
          outcome: category,
          notDispatched: neverSent,
        });
        return failure;
      }

      const parsedResponse = adapter.parseResponse(transportResponse);

      if (transportResponse.status < 200 || transportResponse.status >= 300) {
        const category = adapter.classifyError({
          status: transportResponse.status,
          body: parsedResponse.body,
        });
        attempt.complete(
          categoryToTerminalState(category),
          transportResponse.status,
        );
        this.recordProviderFailure(
          coolTarget,
          category,
          transportResponse.status,
          { headers: transportResponse.headers },
        );
        // Task 35: a verbatim route relays the provider's own error.
        const mapped = categoryToChatError(category);
        const failure =
          chatMode === 'verbatim'
            ? relayUpstreamError(transportResponse, outbound.transforms)
            : this.withUpstreamRetryAfter(
                chatErrorResponse(
                  mapped.status,
                  chatError(
                    mapped.type,
                    translatedUpstreamErrorMessage(transportResponse),
                  ),
                ),
                transportResponse.headers,
              );
        if (
          await this.advanceAfterFailure(
            category,
            transportResponse.status,
            adapter,
            queue,
            resolved,
            accountCursor,
            undefined,
            request.signal,
          )
        ) {
          this.emitAttempt(ctx, attempt, {
            success: false,
            outcome: category,
            httpStatus: transportResponse.status,
            providerRequestId: parsedResponse.providerRequestId,
            ...errorUsage(parsedResponse.usage),
          });
          lastFailure = failure;
          continue;
        }
        ctx.complete(categoryToTerminalState(category));
        this.emit(ctx, attempt, {
          success: false,
          outcome: category,
          httpStatus: transportResponse.status,
          providerRequestId: parsedResponse.providerRequestId,
          ...errorUsage(parsedResponse.usage),
        });
        return failure;
      }

      const settle = this.settleHop(
        ctx,
        attempt,
        coolTarget,
        transportResponse.status,
        () => this.recordServed(session, resolved, hopAuth.credentialClass),
      );
      if (!transportResponse.stream) {
        settle('complete');
      }
      // A streamed response has no body here; its content is reconstructed from
      // the deltas and recorded when the stream ends (Task 21).
      const captureResponse = (response: unknown): void => {
        this.captureContent(
          ctx.logicalRequestId,
          providerRequest.body,
          response,
        );
      };
      if (!transportResponse.stream) {
        captureResponse(parsedResponse.body);
      }
      const emitSuccess = (
        usage: ProviderUsage | undefined,
        failure?: StreamFailure,
      ): void => {
        this.emit(ctx, attempt, {
          success: !failure,
          outcome: failure ? failure.outcome : 'success',
          provenance: failure?.provenance,
          httpStatus: transportResponse.status,
          providerRequestId: parsedResponse.providerRequestId,
          providerResponseId: parsedResponse.providerResponseId,
          stopReason: parsedResponse.stopReason,
          usage,
        });
      };

      const outHeaders: Record<string, string> = {
        ...(chatMode === 'verbatim'
          ? relayedHeaders(transportResponse.headers)
          : {}),
        'content-type': 'application/json',
      };
      if (parsedResponse.providerRequestId) {
        outHeaders['request-id'] = parsedResponse.providerRequestId;
      }
      if (toolsDeniedHeader) {
        outHeaders['x-aipp-tools-denied'] = toolsDeniedHeader;
      }
      applyTransformHeader(outHeaders, outbound.transforms);
      if (deprecations.length > 0) {
        outHeaders['x-aipp-deprecation'] = deprecations.join('; ');
      }

      // Verbatim upstream: forward the chat body unchanged (object or SSE). A
      // streamed body is piped through chunk by chunk (Task 17).
      if (chatMode === 'verbatim') {
        if (transportResponse.stream) {
          applySseHeaders(outHeaders);
          return {
            status: 200,
            headers: outHeaders,
            body: '',
            stream: relayWithFailure(
              'chat',
              observeVerbatimStream(transportResponse.stream, {
                adapter,
                protocol: 'openai_chat',
                dropUsageChunk: usageInjected,
                onComplete: this.emitOnStreamEnd(
                  emitSuccess,
                  captureResponse,
                  request.signal,
                  settle,
                ),
              }),
              () => attempt.markFirstToken(),
            ),
          };
        }
        emitSuccess(parsedResponse.usage);
        if (parsed.request.stream) {
          applySseHeaders(outHeaders);
        }
        return {
          status: 200,
          headers: outHeaders,
          // A buffered transcript loses the injected usage chunk as well.
          body: usageInjected
            ? withoutChatUsageFrames(transportResponse.body)
            : transportResponse.body,
        };
      }

      // Incremental translation: an Anthropic upstream stream is decoded and
      // re-encoded as chat chunks as its deltas arrive (subtask 17.4), so the
      // client sees tokens instead of one transcript at completion.
      if (transportResponse.stream) {
        applySseHeaders(outHeaders);
        return {
          status: 200,
          headers: outHeaders,
          body: '',
          stream: relayWithFailure(
            'chat',
            anthropicToChatStream(
              transportResponse.stream,
              {
                adapter,
                model: resolved.model,
                onComplete: this.emitOnStreamEnd(
                  emitSuccess,
                  captureResponse,
                  request.signal,
                  settle,
                ),
              },
              { genId: this.deps.genId, now: this.deps.now },
            ),
            () => attempt.markFirstToken(),
          ),
        };
      }

      emitSuccess(parsedResponse.usage);

      // Reconstruct a canonical chat result. The Anthropic path additionally
      // surfaces cache tokens (fix 1) and diagnoses dropped thinking blocks
      // (fix 2); Gemini/Ollama adapters already return a chat.completion.
      let result;
      if (chatMode === 'anthropic') {
        const translated = anthropicResponseToChat(
          parsedResponse.body,
          resolved.model,
        );
        result = translated.result;
        if (translated.diagnostics.length > 0) {
          outHeaders['x-aipp-thinking-diagnostics'] = translated.diagnostics
            .map((d) => `${d.kind}=${d.count}`)
            .join(', ');
        }
      } else {
        // Stamp the routed model onto the adapter-produced chat.completion.
        if (parsedResponse.body && typeof parsedResponse.body === 'object') {
          (parsedResponse.body as { model?: string }).model = resolved.model;
        }
        result = chatCompletionToCanonical(parsedResponse.body);
        result.model = resolved.model;
      }

      if (parsed.request.stream) {
        // The transcript is complete, but it is still an event stream to
        // whatever sits between: no caching, no buffering (Task 98).
        applySseHeaders(outHeaders);
        const sse = encodeChatStream(streamEventsForChatResult(result), {
          genId: this.deps.genId,
          now: this.deps.now,
        });
        return { status: 200, headers: outHeaders, body: sse };
      }
      // Gemini/Ollama already produced a spec chat.completion; forward it. The
      // Anthropic path renders one from the canonical result.
      if (chatMode === 'anthropic') {
        const obj = buildChatCompletion(result, {
          genId: this.deps.genId,
          now: this.deps.now,
        });
        return { status: 200, headers: outHeaders, body: JSON.stringify(obj) };
      }
      return {
        status: 200,
        headers: outHeaders,
        body: JSON.stringify(parsedResponse.body),
      };
    }
    // Unreachable: every exhausted-queue path above returns.
    return chatErrorResponse(
      503,
      chatError('server_error', 'No route could serve the request'),
    );
  }

  /**
   * `POST /v1/estimate` (epic AIPP-8). Pre-flight token and cost estimate,
   * priced from the Tokemetry snapshot only (unpriced models get no cost);
   * never forwards to a provider. Rate-limited per
   * client to 60/min (legacy parity).
   */
  private handleEstimate(request: GatewayRequest): GatewayResponse {
    const clientKey =
      header(request.headers, 'x-client-id') ??
      header(request.headers, 'x-forwarded-for') ??
      header(request.headers, 'x-claude-code-session-id') ??
      'anonymous';
    const limit = this.estimateLimiter.check(clientKey);
    if (!limit.allowed) {
      return {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'retry-after': String(
            Math.ceil((limit.retryAfterMs ?? 60_000) / 1000),
          ),
        },
        body: JSON.stringify(
          chatError(
            'rate_limit_error',
            'Estimate rate limit exceeded (60/min)',
            {
              code: 'rate_limited',
            },
          ),
        ),
      };
    }

    let body: unknown;
    try {
      body = JSON.parse(request.body);
    } catch {
      return chatErrorResponse(
        400,
        chatError('invalid_request_error', 'Request body is not valid JSON'),
      );
    }
    const model = (body as { model?: unknown }).model;
    if (typeof model !== 'string' || model.length === 0) {
      return chatErrorResponse(
        400,
        chatError('invalid_request_error', 'model: Field required', {
          param: 'model',
        }),
      );
    }
    const snapshot = this.deps.pricing?.current();
    const estimate = estimateChat(body as { model: string }, {
      overrides: this.deps.config.models.overrides,
      // Task 25: Tokemetry's prices when the snapshot has the model;
      // otherwise unpriced (no cost), never a guess (Q7).
      price: (model, provider) => {
        const rates = snapshot && ratesFor(snapshot, provider, model);
        return rates?.input !== undefined && rates.output !== undefined
          ? {
              inputPerM: rates.input * 1_000_000,
              outputPerM: rates.output * 1_000_000,
              source: 'tokemetry' as const,
            }
          : undefined;
      },
    });
    if (!estimate) {
      return chatErrorResponse(
        400,
        chatError('invalid_request_error', `Unknown model "${model}"`, {
          param: 'model',
        }),
      );
    }
    return json(200, estimate);
  }

  /**
   * Codex ChatGPT-login pass-through (Task 47, D-021): gated like inference
   * by the gateway token off loopback, refused when the owner turned it off,
   * then forwarded unchanged; the plan's window readings feed the tracker.
   */
  private codexPassthrough(
    req: IncomingMessage,
    res: ServerResponse,
    maxBytes: number,
  ): void {
    const refuse = (status: number, message: string): void => {
      req.resume();
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { type: 'aipp_codex_passthrough', message },
        }),
      );
    };
    if (
      !gatewayAuthorized(
        req.headers as Record<string, string>,
        this.deps.config,
        this.accessToken,
      )
    ) {
      refuse(401, 'gateway access token required (x-aipp-token)');
      return;
    }
    if (this.deps.config.providers.openai?.subscriptionPassthrough === false) {
      refuse(
        403,
        'Codex ChatGPT-login pass-through is off ' +
          '(providers.openai.subscriptionPassthrough is false).',
      );
      return;
    }
    // The gateway token never leaves the gateway (Task 94): the text
    // surfaces strip it in handle(); this raw path must do the same before
    // the client's headers are forwarded to chatgpt.com.
    const kept = stripGatewayToken(
      req.headers as Record<string, string>,
      this.accessToken,
    );
    for (const name of Object.keys(req.headers)) {
      if (!(name in kept)) {
        delete req.headers[name];
      }
    }
    handleCodexPassthrough(req, res, {
      maxBytes,
      onWindows: (snapshot) =>
        this.deps.subscriptionWindows?.observeSnapshot(snapshot),
      ...(this.deps.codexRequest
        ? { requestImpl: this.deps.codexRequest }
        : {}),
    });
  }

  /**
   * `POST /api/council` (Task 74.2): run the council on one question. Every
   * stage goes back through {@link handle} as an ordinary request.
   */
  private async handleCouncil(
    request: GatewayRequest,
  ): Promise<GatewayResponse> {
    const cfg = this.deps.config.council;
    if (!cfg.enabled) {
      return json(403, {
        error: 'the council is off (council.enabled is false)',
      });
    }
    let body: CouncilRequest;
    try {
      body = councilRequestSchema.parse(JSON.parse(request.body));
    } catch (err) {
      return json(400, {
        error: `bad council request: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    const project = body.project ?? header(request.headers, 'x-aipp-project');
    const deps = councilHost({
      handle: (r) => this.handle(r),
      pricing: () => this.deps.pricing?.current(),
      charsPerToken:
        this.deps.config.budget.admission?.charsPerToken ??
        DEFAULT_LIABILITY_SETTINGS.charsPerToken,
      ...(this.accessToken ? { gatewayToken: this.accessToken } : {}),
      ...(project ? { project } : {}),
    });
    try {
      const result = await runCouncil(
        body.question,
        councilSettings(cfg, body),
        deps,
      );
      return json(200, result);
    } catch (err) {
      if (err instanceof CouncilError) {
        return json(422, { error: err.message });
      }
      throw err;
    }
  }

  /** Start a node:http server bound to the configured host/port. */
  async listen(): Promise<{ host: string; port: number }> {
    const { host, port } = this.deps.config.server;
    this.server = createServer((req, res) => {
      // Task 105: a stopping gateway takes no new work. Connections are no
      // longer accepted, but a request can still arrive on one that was kept
      // alive; `connection: close` makes the client open a new one, which
      // reaches the next process.
      if (this.draining) {
        // Counted until it is written out, so the shutdown does not cut
        // the connection under the refusal.
        this.track(new Promise((resolve) => res.once('close', resolve)));
        req.resume();
        res.writeHead(503, {
          'content-type': 'application/json',
          connection: 'close',
          'retry-after': '1',
        });
        res.end(
          JSON.stringify(
            anthropicError('api_error', 'aipp is restarting; retry shortly'),
          ),
        );
        return;
      }
      // Abort the upstream request if the client hangs up before we respond.
      const controller = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) {
          controller.abort();
        }
        // Task 105: while stopping, a connection whose response is done is
        // closed instead of kept alive. Done here and not when the handler
        // returns: only now has Node attached the next queued response, if
        // there is one, so its connection no longer looks idle.
        if (this.draining) {
          this.server?.closeIdleConnections();
        }
      });
      // Task 93: refuse browser-borne requests (cross-site POST, DNS
      // rebinding) before any body is read or any credential is spent.
      const refusal = guardRequest(
        {
          method: req.method ?? 'GET',
          path: (req.url ?? '/').split('?')[0],
          host: req.headers.host,
          origin: req.headers.origin,
          contentType: req.headers['content-type'],
          rawRelay: isCodexPath(req.url ?? ''),
        },
        this.deps.config,
      );
      if (refusal) {
        req.resume();
        res.writeHead(refusal.status, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(anthropicError('permission_error', refusal.message)),
        );
        return;
      }
      const maxBytes = this.deps.limits?.maxBytes ?? MAX_REQUEST_BYTES;
      // Task 47: a ChatGPT-login Codex's own traffic is forwarded as raw
      // bytes (its bodies are compressed), so it skips the text intake.
      if (isCodexPath(req.url ?? '')) {
        this.track(new Promise((resolve) => res.once('close', resolve)));
        this.codexPassthrough(req, res, maxBytes);
        return;
      }
      // Bounded, Buffer-based intake (Task 27): the cap is enforced while the
      // body streams in, and chunks are decoded once so split multi-byte
      // characters survive.
      // Tracked to its end (Task 105): for a stream that is after the
      // usage event was emitted, which is what a shutdown waits for.
      this.track(
        readRequestBody(req, maxBytes, req.headers['content-length'])
          .then((read) => {
            if (!read.ok) {
              rejectOversizedBody(req, res, read.reason);
              return;
            }
            const request = {
              method: req.method ?? 'GET',
              url: req.url ?? '/',
              headers: req.headers as Record<string, string>,
              body: read.body,
              signal: controller.signal,
            };
            return this.handle(request).then((response) =>
              // Fixture recording (subtask 1.3) sits here, at the client
              // boundary, so it observes the exchange the client actually had.
              // It returns the same object untouched unless
              // AIPP_RECORD_FIXTURES is set.
              writeResponse(
                res,
                tapExchange(request, response),
                controller.signal,
              ),
            );
          })
          .catch((cause: unknown) =>
            // The body stream failed, a handler threw, or the response could
            // not be written: answer or close, never leave the client waiting.
            // The query string is left out: it can carry a key (?key=...).
            failResponse(
              res,
              `${req.method ?? 'GET'} ${(req.url ?? '/').split('?')[0]}`,
              cause,
            ),
          ),
      );
    });
    await new Promise<void>((resolve) =>
      this.server!.listen(port, host, resolve),
    );
    const address = this.server.address() as AddressInfo | null;
    return { host, port: address?.port ?? port };
  }

  /** Count a request as running until `work` settles. */
  private track(work: Promise<unknown>): void {
    const done = (): void => {
      this.inFlight.delete(tracked);
    };
    const tracked: Promise<void> = work.then(done, done);
    this.inFlight.add(tracked);
  }

  /** How many requests are being handled right now (Task 105). */
  activeRequests(): number {
    return this.inFlight.size;
  }

  /**
   * First step of an orderly stop (Task 105): accept no new connections,
   * refuse new requests on kept-alive ones, close idle connections. Requests
   * already running continue; wait for them with {@link whenIdle}.
   */
  beginShutdown(): void {
    if (this.draining) {
      return;
    }
    this.draining = true;
    this.server?.close();
    this.server?.closeIdleConnections();
  }

  /**
   * Resolves when no request is running. For a streamed request that is
   * after its usage event was handed to the sinks.
   */
  async whenIdle(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.all([...this.inFlight]);
    }
  }

  /**
   * Cut every open connection (Task 105). A running stream is recorded as
   * cancelled, with its usage estimated, exactly as when its client leaves.
   */
  closeConnections(): void {
    this.server?.closeAllConnections();
  }

  close(): void {
    if (!this.draining) {
      this.server?.close();
    }
    this.server = undefined;
  }
}

/**
 * How long a rejected upload may keep streaming (into a discard sink) before
 * its socket is destroyed. Closing the socket while upload bytes are still
 * arriving makes the kernel answer with a TCP reset, and on some stacks
 * (Windows) that reset discards the 413 the client has not read yet; a short
 * lingering close lets the client read the response first.
 */
const OVERSIZE_LINGER_MS = 1000;

/** An issuer no hop matches: the bound state is incompatible everywhere. */
const UNKNOWN_ISSUER = '(unknown issuer)';

/**
 * Answer an oversized request with 413 without buffering the rest of the body
 * (Task 27). The request stream is resumed into a discard sink so the client
 * can finish writing and read the 413; if the upload is still going after
 * {@link OVERSIZE_LINGER_MS} the socket is destroyed.
 */
function rejectOversizedBody(
  req: IncomingMessage,
  res: ServerResponse,
  reason: string,
): void {
  res.on('finish', () => {
    setTimeout(() => {
      if (!req.complete) {
        req.destroy();
      }
    }, OVERSIZE_LINGER_MS).unref();
  });
  // Discard the remaining upload instead of buffering it.
  req.resume();
  res.writeHead(413, { 'content-type': 'application/json' });
  res.end(
    surfaceErrorBody(
      (req.url ?? '').split('?')[0],
      'invalid_request_error',
      reason,
    ),
  );
}

/**
 * Wait for the socket's write buffer to drain, or for the client to hang up.
 *
 * Racing `close` against `drain` matters: a client that disappears mid-stream
 * never drains, so awaiting `drain` alone would hang the handler forever.
 */
function drained(res: ServerResponse): Promise<void> {
  return new Promise<void>((resolve) => {
    const finish = (): void => {
      res.off('drain', finish);
      res.off('close', finish);
      resolve();
    };
    res.once('drain', finish);
    res.once('close', finish);
  });
}

/**
 * Write a gateway response to the node:http socket (Task 17, subtask 17.2).
 *
 * A buffered response is a single `end()`, exactly as before. A streamed
 * response flushes the headers immediately -- so a streaming client sees the
 * response open before the first token exists -- then writes each chunk the
 * moment it is produced, honouring backpressure so a slow client cannot make
 * the gateway buffer the whole transcript in memory.
 *
 * @param res The node response.
 * @param response The gateway response, buffered or streamed.
 * @param signal Aborted when the client disconnects.
 */
/**
 * Close a stream nobody will read (Task 32.3). An async generator that never
 * started ignores `return()` without running its `finally`, so it is stepped
 * once first; that costs at most one upstream chunk.
 */
async function abandonStream(stream: AsyncIterable<string>): Promise<void> {
  const iterator = stream[Symbol.asyncIterator]();
  try {
    const first = await iterator.next();
    if (!first.done) {
      await iterator.return?.();
    }
  } catch {
    // The upstream failed while being abandoned; nothing is left to release.
  }
}

export async function writeResponse(
  res: ServerResponse,
  response: GatewayResponse,
  signal: AbortSignal,
): Promise<void> {
  if (res.writableEnded || signal.aborted) {
    // Client already gone; nothing to write. A stream must still be closed:
    // its pipeline records the usage event (as client_cancelled) and releases
    // the upstream reader in its `finally`, which only runs once started.
    if (response.stream) {
      await abandonStream(response.stream);
    }
    return;
  }
  // Chunks handed to the socket but not yet written out by it. Only the
  // failure path below needs the count: it must not cut the connection
  // while the error frame is still queued.
  let unflushed = 0;
  let onFlushed: (() => void) | undefined;
  const wrote = (): void => {
    unflushed -= 1;
    if (unflushed === 0) {
      onFlushed?.();
    }
  };
  try {
    res.writeHead(response.status, response.headers);
    if (!response.stream) {
      res.end(response.body);
      return;
    }
    res.flushHeaders();
    for await (const chunk of response.stream) {
      if (res.writableEnded || signal.aborted) {
        // Client hung up mid-stream. Leaving the loop closes the iterator,
        // which releases the upstream reader.
        return;
      }
      unflushed += 1;
      if (!res.write(chunk, wrote)) {
        await drained(res);
      }
    }
  } catch (cause) {
    // The upstream stream broke after the status was committed. Nothing can
    // be renegotiated -- post-stream retry is forbidden -- and the surface's
    // error frame has already been written. Ending the body here would send
    // the final chunk marker, which tells the client the response arrived
    // whole; destroying the socket shows it was cut short (Task 104).
    if (cause instanceof UpstreamStreamError) {
      if (unflushed > 0) {
        // Let the error frame reach the client first. `close` covers a
        // client that is already gone.
        await new Promise<void>((resolve) => {
          onFlushed = resolve;
          res.once('close', resolve);
        });
      }
      res.destroy();
      return;
    }
    // Anything else is the client's socket failing: close what is left.
  }
  if (!res.writableEnded) {
    res.end();
  }
}

/**
 * Finish a request whose handler threw or whose body could not be read (Task
 * 84). Before any byte of the response went out, the client gets a complete
 * 500; after that, the socket is destroyed so the client sees the response cut
 * short.
 *
 * `req.destroy()` is not enough: once a request body has been read to the end,
 * node:http no longer treats the request as aborted and leaves the socket
 * open, so the client waits for a response that never comes.
 *
 * @param res The node response.
 * @param context What failed, e.g. `GET /api/summary`, for the log line.
 * @param cause The thrown value.
 * @param warn Where the log line goes; stderr (the gateway's error log) by
 *   default.
 */
export function failResponse(
  res: ServerResponse,
  context: string,
  cause: unknown,
  warn: (message: string) => void = (m) =>
    process.stderr.write(`[gateway] ${m}\n`),
): void {
  warn(
    `${context} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
  );
  if (res.writableEnded) {
    return;
  }
  if (res.headersSent) {
    res.destroy();
    return;
  }
  try {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify(
        anthropicError(
          'api_error',
          'internal gateway error; see the gateway log',
        ),
      ),
    );
  } catch {
    res.destroy();
  }
}

/** Construct a gateway. */
export function createGateway(deps: GatewayDeps): Gateway {
  return new Gateway(deps);
}
