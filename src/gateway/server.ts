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

import { redactStream, redactString } from '../config/redact.js';
import { failedAnswerStatus } from './answer-check.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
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
  type Clock,
  type EventSinkRegistry,
  type IdGen,
} from '../lifecycle/index.js';
import { requestNeverSent, timedOutAfterSend } from '../providers/errors.js';
import { relayWithFailure } from './stream-failure.js';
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
  MODEL_ALIAS_HEADER,
  speaksAnthropicMessages,
} from '../models/index.js';
import type { ModelRegistry } from '../models/registry.js';
import type { ReadinessReport } from '../ops/readiness/readiness.js';
import {
  applyDowngradeHeaders,
  applyOverflowHeaders,
  isReliabilityStatus,
  isReliabilityCategory,
  backoffDelayMs,
  shouldPreStreamRetry,
  CooldownManager,
  type CooldownConfig,
  type OpenBreaker,
  type CooldownBlock,
  type CooldownTarget,
  type RoutingDecision,
  type FallbackTrigger,
  type RetryPolicy,
  type RoutingPolicy,
  type DowngradeResult,
} from '../routing/index.js';
import {
  continuationMessage,
  stripBoundState,
  type BoundStateKind,
  type ContinuationOrigin,
  type ContinuationPolicy,
  type ContinuationSurface,
} from '../routing/continuation.js';
import { type SessionBinding } from '../routing/session.js';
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
  streamEventsForResult,
  type ResponsesEcho,
  type ResponsesErrorEnvelope,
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
} from '../protocols/openai-chat/index.js';
import { anthropicThinkingToGlm } from '../providers/zai/index.js';
import { anthropicThinkingToErgo } from '../providers/bedrock/index.js';
import { writeGemini } from '../providers/google/translate.js';
import { writeOllama } from '../providers/ollama/translate.js';
import type { CanonRequest } from '../protocols/canonical/model.js';
import { readChat } from '../protocols/canonical/read-chat.js';
import { readMessages } from '../protocols/canonical/read-messages.js';
import { readResponses } from '../protocols/canonical/read-responses.js';
import {
  ToolAuthorizer,
  decideToolEnforcement,
  requestedToolNames,
  stripDenied,
  toolAllowed,
} from '../tools/index.js';
import type { BudgetManager } from '../ops/budget/index.js';
import { LedgerBusyError } from '../ops/budget/ledger.js';
import {
  computeCacheKey,
  credentialFingerprint,
  type CacheScope,
  type ResponseCache,
} from '../ops/cache/index.js';
import type { MeshStore } from '../ops/mesh/index.js';
import { resolveSecret } from '../config/credentials.js';
import {
  LOCAL_KEY_HEADER,
  LocalKeyGate,
  isBudgeted,
  keyAllowsModel,
  stripLocalKey,
  type KeyRefusal,
  type LocalKeyRecord,
} from '../clients/local-keys.js';
import { chatFeatures, type ChatFeatures } from '../providers/chat-features.js';
import type { ConformanceService } from '../ops/conformance/index.js';
import { checkRequestLimits, type LimitPolicy } from './limits.js';
import {
  handleCodexPassthrough,
  type CodexPassthroughDeps,
} from './codex-passthrough.js';
import type { ContentBuffer } from './content-buffer.js';
import { listModels } from './openai-endpoints.js';
import { httpTransport } from './transport.js';
import {
  anthropicToChatStream,
  chatToAnthropicStream,
  chatToResponsesStream,
  observeVerbatimStream,
  withoutChatUsageFrames,
} from './stream-pipeline.js';
import type { UsageProvenance } from '../lifecycle/usage-event.js';
import type { PriceSource } from '../ops/pricing/store.js';
import {
  isDispatchable,
  type CredentialClass,
} from '../routing/eligibility.js';
import type { SubscriptionWindowTracker } from '../ops/subscription/windows.js';
import { promptShape } from '../ops/cache-health/cache-health.js';
import type {
  SecretFinding,
  SecretScanRecorder,
} from '../routing/secret-scan.js';
import type {
  ClassOutcome,
  SessionClass,
  SessionClassRecorder,
} from '../routing/session-class.js';
import {
  OVERRIDES_RESPONSE_HEADER,
  overridesNotice,
} from './request-overrides.js';
import type { CacheHealthMonitor } from '../ops/cache-health/monitor.js';
import { type ShadowRecorder } from '../routing/dynamic-shadow.js';
import {
  type OverflowDecisionStore,
  type OverflowSpend,
} from '../routing/overflow.js';
import type { ProviderLimitTracker } from '../ops/limits/provider-limits.js';
import { HttpFront } from './http-front.js';
import { Telemetry } from './telemetry.js';
import { RoutePlanner, subscriptionAccount } from './route-planner.js';
import {
  categoryToAnthropicError,
  categoryToChatError,
  categoryToResponsesError,
  categoryToTerminalState,
} from './error-categories.js';
import { isHopRejection, type SurfaceCodec } from './surface-codec.js';
import { ManagementApi } from './management-api.js';
import { chatErrorResponse, header, json } from './request-util.js';
import { gatewayAuthorized, stripGatewayToken } from './gateway-auth.js';

// The response writer lives with the HTTP front (Task 108); re-exported so
// existing importers of this module keep working.
export { failResponse, writeResponse } from './http-front.js';
import { surfaceErrorBody } from './surface-error.js';

export { surfaceErrorBody };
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
  classifyClientCredential,
  credentialValues,
  type ClientCredentialKind,
} from './credential-policy.js';

/**
 * A stream that did not complete: the client abandoned it (Task 32.3) or the
 * upstream failed mid-way (Task 32.6), and how its usage is labelled.
 */
export interface StreamFailure {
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
  /**
   * The local key the request presented (Task 122). Set by the gateway
   * itself: {@link Gateway.handle} fills it in from the `x-aipp-key`
   * header, and the gateway's own follow-up requests (the council's
   * stages) carry their caller's. The HTTP listener never sets it.
   */
  client?: LocalKeyRecord;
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

/** The circuit-breaker settings of a configuration. */
function cooldownSettings(config: Config): Partial<CooldownConfig> {
  const cd = config.routing.cooldown;
  return {
    enabled: cd.enabled,
    allowedFails: cd.allowedFails,
    windowSeconds: cd.windowSeconds,
    cooldownSeconds: cd.cooldownSeconds,
    rateLimitSeconds: cd.rateLimitSeconds,
    maxRetryAfterSeconds: cd.maxRetryAfterSeconds,
    minFailureRatio: cd.minFailureRatio,
  };
}

export interface GatewayDeps {
  config: Config;
  registry: {
    get(id: string, account?: string): ProviderAdapter;
    /** Accounts of a provider with more than one key (Task 129). */
    accounts?(id: string): string[];
    has(id: string): boolean;
    /** Providers disabled in config, kept out of fallbacks (Task 24). */
    disabledIds?(): ReadonlySet<string>;
    /** Every registered provider id. */
    ids?(): string[];
    /** Whether a provider has a configured API key (Task 61.1). */
    hasKey?(id: string): boolean;
    /** Providers the configuration defined (Task 114). */
    customIds?(): ReadonlySet<string>;
  };
  /**
   * What `GET /readyz` reports (Task 115). Built by the runtime, which
   * knows the stores, the proxy and the outbox. Without it the gateway
   * has nothing to check and reports ready.
   */
  readiness?: () => ReadinessReport;
  /**
   * The metrics `GET /metrics` serves (Task 115), in the Prometheus text
   * format. Absent when `metrics.enabled` is off: the route then answers
   * 404.
   */
  metrics?: { render(): string };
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
  /** Prompt-cache health per session (Task 118), for the dashboard. */
  cacheHealth?: CacheHealthMonitor;
  /** Dynamic-routing shadow log (Task 68.2); present in shadow and live mode. */
  dynamicShadow?: ShadowRecorder;
  /** Session-class shadow log (Task 119); present in shadow mode. */
  sessionClasses?: SessionClassRecorder;
  /** Log of the outbound secret scan's findings (Task 120). */
  secretScans?: SecretScanRecorder;
  /**
   * Stopping the gateway over its own port (Task 128): the token a caller
   * must present, and what starts the orderly stop. Present when the
   * gateway runs in a runtime that can be stopped.
   */
  control?: { token: string; requestStop(force: boolean): void };
  /** The live conformance probe (Task 124); absent: its routes say so. */
  conformance?: ConformanceService;
  /**
   * The routing settings of a preset a local key names (Task 136);
   * undefined when there is no such preset.
   */
  presetRouting?: (name: string) => Config['routing'] | undefined;
  /** The local keys (Task 122); without it no key is asked for or read. */
  localKeys?: LocalKeyGate;
  /** Live overflow decisions per session (Task 73); present in live mode. */
  overflowDecisions?: OverflowDecisionStore;
  /** Overflow spend this month, for the overflow cap (Task 73). */
  overflowSpend?: OverflowSpend;
  /**
   * The worst-case cost of a hop in USD, for the reservations against the
   * provider and key budgets; undefined when it has no price (Task 143).
   */
  estimateHop?: (hop: {
    provider: string;
    model: string;
    body: unknown;
  }) => number | undefined;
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
   * Ordered account labels available for a provider, used for account
   * rotation on a rate limit or an auth failure. Defaults to the accounts of
   * the registry (`providers.<id>.accounts`, Task 129).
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

/**
 * The response-cache scope of a request (Task 29): a fingerprint of the
 * credential that will be used upstream (the client's own credential when it
 * sent one, otherwise the configured provider/account), plus the Anthropic beta
 * and version headers. Runs after gateway-token stripping, so the gateway token
 * never contributes.
 */
function cacheScopeFor(
  headers: Record<string, string>,
  hop: { provider: string; model: string; accountLabel?: string },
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
    // Task 141: a header, a downgrade or a routing rule may send the same
    // body to another model.
    servedBy: `${hop.provider}/${hop.model}`,
  };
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

/** The answer to a request refused for its local key (Task 122). */
function keyRefusalResponse(
  path: string,
  refusal: KeyRefusal,
): GatewayResponse {
  const type =
    refusal.kind === 'authentication'
      ? 'authentication_error'
      : refusal.kind === 'permission'
        ? 'permission_error'
        : 'rate_limit_error';
  if (path === '/v1/responses') {
    return responsesErrorResponse(
      refusal.status,
      responsesError(
        type,
        refusal.message,
        refusal.kind === 'budget' ? { code: 'budget_exceeded' } : {},
      ),
    );
  }
  if (path === '/v1/chat/completions') {
    return chatErrorResponse(refusal.status, chatError(type, refusal.message));
  }
  return json(refusal.status, anthropicError(type, refusal.message));
}

/** A copy of a response with one more header. */
function withHeader(
  response: GatewayResponse,
  name: string,
  value: string,
): GatewayResponse {
  return { ...response, headers: { ...response.headers, [name]: value } };
}

/**
 * Whether a hop repeats one that carried the client's own key, which then
 * carries it again (Task 141).
 */
function isClientRetry(hop: RoutingHop): boolean {
  return hop.clientCredential === true && (hop.retryCount ?? 0) > 0;
}

/**
 * OpenRouter's own routing fields (Task 142): with them the provider would
 * choose among models, or hosts, that no rule here has seen.
 */
function uncheckedChoice(
  raw: unknown,
): { param: string; message: string } | undefined {
  const body = raw as {
    model?: unknown;
    models?: unknown;
    preset?: unknown;
    provider?: unknown;
  };
  const preset =
    body.preset !== undefined && body.preset !== null
      ? 'preset'
      : String(body.model).includes('@preset/')
        ? 'model'
        : undefined;
  if (preset) {
    return {
      param: preset,
      message:
        `${preset}: an OpenRouter preset is not supported, as it can name ` +
        'models and hosts that aipp could not check',
    };
  }
  if (Array.isArray(body.models)) {
    return {
      param: 'models',
      message:
        'models: a list of fallback models is not supported, as aipp could ' +
        'not check them; name one model and configure fallbacks in aipp',
    };
  }
  const hosts = body.provider as
    { only?: unknown; order?: unknown } | null | undefined;
  for (const field of ['only', 'order'] as const) {
    if (hosts?.[field] !== undefined && hosts[field] !== null) {
      return {
        param: `provider.${field}`,
        message:
          `provider.${field}: choosing the host is not supported, as aipp ` +
          'could not check in which region it processes the data',
      };
    }
  }
  return undefined;
}

/** Whether a Messages body names strings the answer must stop at. */
function hasStopSequences(raw: unknown): boolean {
  const stop = (raw as { stop_sequences?: unknown } | null)?.stop_sequences;
  return Array.isArray(stop) && stop.length > 0;
}

/** Names the credential used when it is not the one the client sent. */
const CREDENTIAL_HEADER = 'x-aipp-credential';

/** Whether a hop goes to the model the response cache was asked about. */
function sameTarget(
  a: { provider: string; model: string },
  b: { provider: string; model: string },
): boolean {
  return a.provider === b.provider && a.model === b.model;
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
export interface HopRefusal {
  kind: 'blocked' | 'busy' | 'cancelled';
  outcome: 'budget_exceeded' | 'internal_error' | 'client_cancelled';
  message: string;
}

/** One planned upstream attempt: a resolved provider/model plus its linkage. */
export interface RoutingHop {
  provider: string;
  model: string;
  accountLabel?: string;
  /** The hop was sent with the client's own credential (Task 129). */
  clientCredential?: boolean;
  /** Model this hop falls back FROM (set for non-primary hops). */
  fallbackFrom?: string;
  /** Why this hop exists (downgrade/reliability/rotation); unset for the primary. */
  fallbackTrigger?: FallbackTrigger;
  /** Same-model pre-stream retries already spent on this candidate. */
  retryCount?: number;
}

/** One request's session context (Task 38). */
export interface RequestSession {
  /** The routing configuration it was planned under; its pin is valid there. */
  policyVersion: string;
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
  /**
   * The secret scan for this hop (Task 120): present when the hop leaves
   * the provider the client addressed, with what this request holds.
   */
  secretScan?: {
    action: 'log' | 'redact' | 'refuse';
    findings: SecretFinding[];
  };
  coolingDown: boolean;
}

/** The transform a redaction by the secret scan is declared as. */
export const SECRET_REDACTION_TRANSFORM = 'secret-redaction';

/** How a request would be routed (Task 41). */
export interface RouteExplanation {
  requestedModel: string;
  policy: string;
  reason: string;
  complexity?: string;
  /** The request overrides in force, as the response header names them. */
  overrides?: string;
  /** The routing preset in force (Task 119). */
  preset?: string;
  /**
   * The request's session class and what its class route would do (Task
   * 119). Messages surface, when session classes are not off.
   */
  sessionClass?: {
    class: SessionClass;
    why: string;
    outcome: ClassOutcome;
    route?: string;
  };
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
export interface ContinuationGuard {
  surface: ContinuationSurface;
  kinds: BoundStateKind[];
  origin?: ContinuationOrigin;
  policy: ContinuationPolicy;
  /** Presumed issuers when the origin is unknown. */
  issuers: Partial<Record<BoundStateKind, string>>;
}

/** Declares a Messages `thinking` request the routed provider has no control for. */
const THINKING_CONTROL_TRANSFORM = 'thinking_control(dropped)';

/** Whether a Messages `thinking` field asks the model to reason. */
function thinkingRequested(thinking: unknown): boolean {
  const type = (thinking as { type?: unknown } | null | undefined)?.type;
  return type === 'enabled' || type === 'adaptive';
}

/**
 * Whether the adapter writes its own protocol from the canonical request
 * (Gemini, Ollama) instead of taking a body the gateway translated.
 */
function writesFromCanonical(adapter: {
  upstreamProtocols: readonly string[];
}): boolean {
  return (
    adapter.upstreamProtocols.includes('gemini') ||
    adapter.upstreamProtocols.includes('ollama')
  );
}

/**
 * What the adapter of a provider that writes its own protocol (Gemini,
 * Ollama) leaves out of `canonical`, as `x-aipp-transform` entries (Tasks
 * 101, 110). The gateway asks the adapter's own writer, so the declaration
 * cannot drift from what is sent. Empty for every other adapter.
 */
function adapterDropsOf(
  adapter: { upstreamProtocols: readonly string[] },
  canonical: CanonRequest | undefined,
  model: string,
): string[] {
  if (!canonical) {
    return [];
  }
  if (adapter.upstreamProtocols.includes('gemini')) {
    return writeGemini(canonical, undefined, model).transforms;
  }
  if (adapter.upstreamProtocols.includes('ollama')) {
    return writeOllama(canonical, '').transforms;
  }
  return [];
}

export class Gateway {
  private readonly deps: GatewayDeps;
  private readonly transport: Transport;
  private readonly toolAuthorizer: ToolAuthorizer;
  private readonly cooldown: CooldownManager;
  /** Route planning, session pins and per-hop routing rules (Task 108). */
  private readonly routes: RoutePlanner;
  /** Usage events and hop settlement (Task 108). */
  private readonly telemetry: Telemetry;
  /** The dashboard, memory, estimate and council endpoints (Task 108). */
  private readonly management: ManagementApi;
  /** The gateway access token, resolved once from inline or a credentialRef. */
  private readonly accessToken: string | undefined;
  /** The HTTP server, its intake and its orderly stop (Task 108). */
  private readonly front: HttpFront;

  constructor(deps: GatewayDeps) {
    this.deps = deps;
    this.transport = deps.transport ?? httpTransport;
    this.toolAuthorizer =
      deps.toolAuthorizer ?? new ToolAuthorizer(deps.config.tools);
    this.routes = new RoutePlanner(deps);
    this.cooldown =
      deps.cooldown ??
      new CooldownManager(cooldownSettings(deps.config), { now: deps.now });
    this.accessToken = resolveSecret(deps.config.server.accessToken);
    this.telemetry = new Telemetry(deps, this.cooldown);
    this.management = new ManagementApi({
      deps,
      accessToken: this.accessToken,
      handle: (request) => this.handle(request),
      activeRequests: () => this.front.activeRequests(),
    });
    this.front = new HttpFront({
      config: deps.config,
      ...(deps.limits ? { limits: deps.limits } : {}),
      handle: (request) => this.handle(request),
      authorized: (headers) =>
        gatewayAuthorized(headers, deps.config, this.accessToken),
      codexPassthrough: (req, res, maxBytes) =>
        this.codexPassthrough(req, res, maxBytes),
    });
  }

  /**
   * Plan the route for a request: resolve the requested model to a provider and
   * an ordered candidate list under the active routing mode. Returns null when
   * the requested model cannot be resolved at all (the caller surfaces the same
   * unknown-model error it did before routing existed). The request body is read
   * defensively so this works across all three surfaces (`messages` for
   * Anthropic/Chat, `input` for Responses).
   */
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
    client?: LocalKeyRecord,
  ): Promise<HopRefusal | undefined> {
    if (credentialClass === 'subscription') {
      return undefined;
    }
    // Task 143: held before anything is awaited, so that two requests cannot
    // both take the last room under a provider's or a key's budget.
    const { attemptId } = attempt;
    if (client) {
      // Here and not only when the request came in (Task 145): a hop on the
      // client's plan costs nothing and is not asked.
      const refusal = this.deps.localKeys?.budgetRefusal(client);
      if (refusal) {
        return {
          kind: 'blocked',
          outcome: 'budget_exceeded',
          message: refusal.message,
        };
      }
    }
    const limits = this.deps.providerLimits?.budgeted(hop.provider)
      ? this.deps.providerLimits
      : undefined;
    if (limits || (client && isBudgeted(client))) {
      const usd = this.deps.estimateHop?.(hop);
      limits?.reserve(attemptId, hop.provider, usd);
      if (client) {
        this.deps.localKeys?.reserve(client, attemptId, usd);
      }
    }
    // Task 102: an overflow hop reserves against the monthly overflow cap
    // before it is sent, so requests in flight at once cannot pass it
    // together. Released again when the hop is not sent after all.
    const overflow =
      hop.fallbackTrigger === 'overflow' ? this.deps.overflowSpend : undefined;
    if (overflow) {
      const cap = this.deps.config.routing.dynamic.overflowMonthlyUsd;
      if (!overflow.tryReserve(attempt.attemptId, hop, cap)) {
        limits?.release(attemptId);
        this.deps.localKeys?.release(attemptId);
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
    let admitted = false;
    try {
      const refusal = await this.admitToBudget(
        attempt,
        logicalRequestId,
        hop,
        signal,
      );
      admitted = refusal === undefined;
      return refusal;
    } finally {
      // Not sent after all, also when the ledger failed (Task 145).
      if (!admitted) {
        overflow?.release(attemptId);
        limits?.release(attemptId);
        this.deps.localKeys?.release(attemptId);
      }
    }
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

  /** What the chat endpoint of a provider takes for a model (Task 125). */
  private chatTarget(provider: string, model: string): ChatFeatures {
    return chatFeatures(provider, (capability, otherwise) =>
      this.routes.modelCapable(provider, model, capability, otherwise),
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
    const message = this.subscriptionRefusalMessage(kind);
    return message === undefined
      ? undefined
      : errorResponse(anthropicError('permission_error', message));
  }

  /**
   * Why a request with this credential is refused by the subscription gate,
   * or undefined when it is not. The same rule on every surface (Task 108):
   * before, `/v1/responses` and `/v1/chat/completions` did not ask, removed
   * the token and served the request on the operator's API key, so a client
   * that believed it was using its plan was billed per token without a word.
   */
  private subscriptionRefusalMessage(
    kind: ClientCredentialKind,
  ): string | undefined {
    if (kind !== 'anthropic-subscription') {
      return undefined;
    }
    const enabled =
      this.deps.config.providers.anthropic?.subscriptionPassthrough ?? true;
    if (enabled) {
      return undefined;
    }
    return (
      'This request carries a Claude subscription (OAuth) credential, and ' +
      'aipp is configured not to forward subscription credentials ' +
      '(providers.anthropic.subscriptionPassthrough is false). Use an ' +
      'Anthropic API key, or set the flag after reading ' +
      'docs/subscription-credentials.md.'
    );
  }

  /**
   * The response-cache key of a request, or undefined when the cache is off
   * or the request bypasses it (Task 29; every surface since Task 108).
   */
  private cacheKeyFor(
    surface: 'anthropic_messages' | 'openai_responses' | 'openai_chat',
    body: Record<string, unknown>,
    headers: Record<string, string>,
    primaryHop: RoutingHop,
    toolsDenied: string | undefined,
  ): string | undefined {
    if (
      !this.deps.cache ||
      this.deps.cache.shouldBypass(body) ||
      // Task 119: the caller asked to leave the cache out.
      this.routes.overridesFor(headers)?.noCache
    ) {
      return undefined;
    }
    return computeCacheKey(body, {
      ...cacheScopeFor(headers, primaryHop),
      toolsDenied,
      ...(surface === 'anthropic_messages' ? {} : { surface }),
    });
  }

  /**
   * Put an answer in the response cache. A full disk or a busy database must
   * not turn an answer that was paid for into an error (Task 143).
   */
  private keepAnswer(key: string, model: string, answer: unknown): void {
    if (failedAnswerStatus(JSON.stringify(answer), false) !== undefined) {
      // A failure the client was given as it came (a Responses object that
      // says `failed`) is not the answer to the next request.
      return;
    }
    try {
      this.deps.cache?.set(key, model, answer);
    } catch (err) {
      this.cacheFailed(err);
    }
  }

  private cacheFailed(err: unknown): void {
    process.stderr.write(
      `[gateway] response cache: ${redactString(String(err))}; the request went on without it\n`,
    );
  }

  /**
   * A cached answer for the key, if there is one. Records the hit: it used
   * no provider tokens, so its event stays local and is not exported.
   */
  private cachedAnswer(
    key: string | undefined,
    ctx: RequestContext,
    route: RoutingDecision,
    primaryHop: RoutingHop,
    upstreamProtocol: Parameters<
      RequestContext['startAttempt']
    >[0]['upstreamProtocol'],
  ): { body: unknown; headers: Record<string, string> } | undefined {
    if (!this.deps.cache || !key) {
      return undefined;
    }
    let cached: unknown;
    try {
      cached = this.deps.cache.get(key);
    } catch (err) {
      this.cacheFailed(err);
    }
    if (cached === undefined) {
      return undefined;
    }
    const attempt = ctx.startAttempt({
      provider: primaryHop.provider,
      upstreamProtocol,
      routedModel: primaryHop.model,
      nativeModel: primaryHop.model,
      routing: this.routes.hopRouting(route, primaryHop),
    });
    attempt.complete('success');
    ctx.complete('success');
    this.telemetry.emit(ctx, attempt, {
      notDispatched: true,
      success: true,
      outcome: 'cache_hit',
      skipExport: true,
    });
    return {
      body: cached,
      headers: { 'content-type': 'application/json', 'x-aipp-cache': 'hit' },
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
    const requestedModel =
      typeof input.body.model === 'string' ? input.body.model : '';
    // Task 119: override headers apply to an explanation as to a request.
    const taken = this.routes.takeOverrides(
      input.headers ?? {},
      () => requestedModel,
    );
    if ('error' in taken) {
      throw new Error(taken.error);
    }
    const headers = taken.headers;
    const overrides = overridesNotice(this.routes.overridesFor(headers));
    const kind = classifyClientCredential(headers);
    const messages = input.surface === 'anthropic_messages';
    const planned = messages
      ? this.routes.planMessagesRoute(requestedModel, input.body, headers, kind)
      : (() => {
          const r = this.routes.planRouteFor(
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
    const sessionClass = messages
      ? this.routes.sessionClassOf(input.body, route.primary, planned.pinned)
      : undefined;
    // The budget downgrade applies on every surface, as on the live path
    // (Task 108).
    const downgrade = this.routes.budgetDowngrade(
      route,
      input.budget ?? this.routes.liveBudgetState(),
      headers,
    );
    const primary = downgrade.downgraded
      ? this.routes.downgradedPrimary(route.primary, downgrade)
      : route.primary;
    const clientProtocol =
      input.surface === 'anthropic_messages' ? 'anthropic' : input.surface;
    // Task 107: on the Messages surface the model decides too (Claude on
    // Bedrock is native, Ergo on Bedrock is not), as in the request path.
    const native = (provider: string, model: string): boolean =>
      input.surface === 'anthropic_messages'
        ? speaksAnthropicMessages(provider, model)
        : this.routes.speaks(provider, input.surface);
    const guard =
      input.surface === 'openai_responses'
        ? this.routes.responsesGuard(
            input.body,
            undefined,
            route.primary.provider,
          )
        : this.routes.continuationFor(input.surface, input.body, undefined);
    const candidates = [primary, ...route.fallbacks];
    let scanned: SecretFinding[] | undefined;
    const bodySecrets = (): SecretFinding[] =>
      (scanned ??= this.routes.scanSecrets(JSON.stringify(input.body)));
    const hops = candidates.map((c, i): ExplainedHop => {
      const hop: RoutingHop = { provider: c.provider, model: c.model };
      const accounts = this.routes.accountsFor(c.provider);
      if (accounts.length > 0) {
        hop.accountLabel = accounts[0];
      }
      const isNative = native(c.provider, c.model);
      const auth = this.routes.hopHeaders(headers, kind, {
        provider: c.provider,
        native: isNative,
        primary: i === 0,
        requestedProvider: this.routes.requestedProvider(route),
      });
      let eligibility = this.routes.hopEligibility(
        c.provider,
        hop.accountLabel,
        auth.credentialClass,
        c.model,
        headers,
      );
      const replaced = this.routes.planReplacement(
        kind,
        auth.credentialClass,
        hop,
      );
      if (replaced !== undefined) {
        eligibility = { status: 'disallowed', reason: replaced };
      }
      // Task 120: as the request path does it.
      const secretAct = this.routes.secretScanAction(
        route,
        c.provider,
        auth.credentialClass,
      );
      const secrets = secretAct === 'allow' ? [] : bodySecrets();
      if (
        secretAct === 'refuse' &&
        secrets.length > 0 &&
        isDispatchable(eligibility)
      ) {
        eligibility = {
          status: 'disallowed',
          reason: RoutePlanner.secretRefusal(c.provider, secrets),
        };
      }
      const continuation = this.routes.continuationCheck(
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
          ...(secretAct === 'redact' && secrets.length > 0
            ? [SECRET_REDACTION_TRANSFORM]
            : []),
        ],
        ...(secretAct !== 'allow'
          ? { secretScan: { action: secretAct, findings: secrets } }
          : {}),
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
      ...(this.deps.config.routing.preset !== undefined
        ? { preset: this.deps.config.routing.preset }
        : {}),
      ...(overrides ? { overrides } : {}),
      ...(sessionClass ? { sessionClass } : {}),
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
  /**
   * Say in a response header when the name the client sent stands for
   * another model (Task 109). On every answer of the three surfaces, errors
   * and cached answers included.
   */
  private declareAlias(
    request: GatewayRequest,
    response: GatewayResponse,
  ): GatewayResponse {
    const notice = this.routes.aliasNoticeFor(request.headers);
    if (notice) {
      response.headers[MODEL_ALIAS_HEADER] = notice;
    }
    // Task 119: which request overrides were applied or ignored.
    const overrides = overridesNotice(
      this.routes.overridesFor(request.headers),
    );
    if (overrides) {
      response.headers[OVERRIDES_RESPONSE_HEADER] = overrides;
    }
    return response;
  }

  /**
   * Take the override headers off an inference request (Task 119).
   * @returns The request to go on with, or the refusal.
   */
  private withOverrides(
    request: GatewayRequest,
    path: string,
  ): { request: GatewayRequest } | { refusal: GatewayResponse } {
    const caller = request.client;
    const taken = this.routes.takeOverrides(
      request.headers,
      () => {
        try {
          const model = (JSON.parse(request.body) as { model?: unknown } | null)
            ?.model;
          return typeof model === 'string' ? model : undefined;
        } catch {
          return undefined;
        }
      },
      caller && {
        label: caller.label,
        allows: (model) => keyAllowsModel(caller, model),
      },
    );
    if ('error' in taken) {
      return {
        refusal: {
          status: 400,
          headers: { 'content-type': 'application/json' },
          body: surfaceErrorBody(path, 'invalid_request_error', taken.error),
        },
      };
    }
    const { client } = request;
    if (
      client?.preset !== undefined &&
      !this.routes.usePreset(taken.headers, client.preset)
    ) {
      // Not routed by the general settings instead: the preset may be what
      // keeps this client on cheap models.
      return {
        refusal: keyRefusalResponse(path, {
          status: 403,
          kind: 'permission',
          message:
            `the key "${client.label}" is routed by the preset ` +
            `"${client.preset}", which the configuration no longer has`,
        }),
      };
    }
    return { request: { ...request, headers: taken.headers } };
  }

  /**
   * `GET /readyz` (Task 115): 200 when the gateway can do its work, 503
   * when a check failed. Anyone may ask for the one-word answer; what each
   * check found is given only under the management-auth rule, because it
   * names local stores and certificate dates.
   */
  private handleReadiness(request: GatewayRequest): GatewayResponse {
    const report: ReadinessReport = this.deps.readiness?.() ?? {
      status: 'ready',
      checks: [],
    };
    const detailed = gatewayAuthorized(
      request.headers,
      this.deps.config,
      this.accessToken,
    );
    const response = json(report.status === 'not_ready' ? 503 : 200, {
      status: report.status,
      ...(detailed ? { checks: report.checks } : {}),
    });
    // A probe polls; an old answer is worse than none.
    response.headers['cache-control'] = 'no-store';
    return response;
  }

  async handle(incoming: GatewayRequest): Promise<GatewayResponse> {
    const path = incoming.url.split('?')[0];
    if (
      incoming.method === 'GET' &&
      (path === '/health' || path === '/healthz')
    ) {
      return json(200, { status: 'ok', service: 'aiproviderproxy' });
    }
    if (incoming.method === 'GET' && path === '/readyz') {
      return this.handleReadiness(incoming);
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
        (incoming.method === 'POST' && path === '/api/council') ||
        // Stopping the gateway (Task 128): the access token here, before it
        // is taken off the headers, and the control token in the route.
        (incoming.method === 'POST' && path === '/api/shutdown') ||
        // A conformance run spends API money, like inference.
        (incoming.method === 'POST' && path === '/api/conformance/run') ||
        // The dashboard's one change (Task 123), for the same reason.
        (incoming.method === 'POST' && path === '/api/exporter/redrive')) &&
      !gatewayAuthorized(incoming.headers, this.deps.config, this.accessToken)
    ) {
      return inferenceUnauthorized(path);
    }
    // Task 122: whose request this is. A key is read on the routes that
    // spend provider credentials; a request the gateway makes for a caller
    // (a council stage) already carries the caller's.
    let client = incoming.client;
    const keyMode = this.deps.config.server.localKeys.mode;
    if (
      client === undefined &&
      this.deps.localKeys &&
      keyMode !== 'off' &&
      ((incoming.method === 'POST' && path.startsWith('/v1/')) ||
        (incoming.method === 'GET' && path === '/v1/models') ||
        (incoming.method === 'POST' && path === '/api/council') ||
        // Task 142: it spends API money too.
        (incoming.method === 'POST' && path === '/api/conformance/run'))
    ) {
      const reading = this.deps.localKeys.identify(
        header(incoming.headers, LOCAL_KEY_HEADER),
      );
      const refused = LocalKeyGate.admission(reading, keyMode);
      if (refused) {
        return keyRefusalResponse(path, refused);
      }
      if (reading.kind === 'ok') {
        client = reading.record;
      }
    }
    // From here on the gateway token can never reach an upstream provider. Only
    // POST routes dispatch upstream; GET management routes keep the original
    // headers so their own token check still sees x-aipp-token.
    // The local key (Task 122) goes no further than this either.
    const request: GatewayRequest = {
      ...incoming,
      ...(incoming.method === 'POST'
        ? {
            headers: stripLocalKey(
              stripGatewayToken(incoming.headers, this.accessToken),
            ),
          }
        : {}),
      client,
    };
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
    if (
      request.method === 'POST' &&
      (path === '/v1/messages' ||
        path === '/v1/responses' ||
        path === '/v1/chat/completions')
    ) {
      const taken = this.withOverrides(request, path);
      if ('refusal' in taken) {
        return taken.refusal;
      }
      return this.handleInference(taken.request, path);
    }
    if (request.method === 'POST' && path === '/v1/messages/count_tokens') {
      return this.handleCountTokens(request);
    }
    if (request.method === 'GET' && path === '/v1/models') {
      return json(200, listModels());
    }
    if (request.method === 'POST' && path === '/api/conformance/run') {
      // Task 142: a key's model list and budget hold for the probe's models.
      const refusal =
        request.client &&
        this.deps.localKeys?.refusal(
          request.client,
          this.deps.config.conformance.targets.map((t) => t.model),
        );
      if (refusal) {
        return keyRefusalResponse(path, refusal);
      }
    }
    return this.handleOther(request, path);
  }

  /** The three inference surfaces. */
  private async handleInference(
    request: GatewayRequest,
    path: string,
  ): Promise<GatewayResponse> {
    if (path === '/v1/messages') {
      return this.declareAlias(request, await this.handleMessages(request));
    }
    if (path === '/v1/responses') {
      return this.declareAlias(request, await this.handleResponses(request));
    }
    return this.declareAlias(request, await this.handleChat(request));
  }

  /**
   * The refusal for a request whose local key (Task 122) does not allow
   * the model it asks for, or has no budget left. A model override
   * (`x-aipp-model`) is held to the key's list too.
   */
  private localKeyRefusal(
    request: GatewayRequest,
    model: string,
    path: string,
  ): GatewayResponse | undefined {
    if (!request.client || !this.deps.localKeys) {
      return undefined;
    }
    // A request on the client's plan is not held to a budget here: it may cost
    // nothing. A paid hop of it is, when it is sent (Task 145). Counting tokens
    // is free as well.
    const kind = classifyClientCredential(request.headers);
    const free =
      kind === 'anthropic-subscription' ||
      kind === 'chatgpt' ||
      path === '/v1/messages/count_tokens';
    // The override in force, from the header or kept for the session.
    const override = this.routes.overridesFor(request.headers)?.model;
    const refusal =
      this.deps.localKeys.modelRefusal(
        request.client,
        override ? [model, override] : [model],
      ) ??
      (free ? undefined : this.deps.localKeys.budgetRefusal(request.client));
    return refusal ? keyRefusalResponse(path, refusal) : undefined;
  }

  /** Management routes, and the answer for a path nobody serves. */
  private handleOther(
    request: GatewayRequest,
    path: string,
  ): GatewayResponse | Promise<GatewayResponse> {
    const managed = this.management.route(request, path);
    if (managed) {
      return managed;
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
      // The retry must still be able to carry the request's bound state
      // (Task 56).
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
    if (hop.clientCredential) {
      return false;
    }
    const accounts = this.routes.accountsFor(hop.provider);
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

  /**
   * The attempt loop, shared by the three client surfaces (Task 108).
   *
   * Dispatches the route's hops in order. A hop that is not eligible or is
   * cooling is skipped without a call; a hop that fails transiently is
   * retried, rotated to the provider's next account, or followed by the next
   * candidate, with one attempt event per superseded hop. The hop that
   * answers, or the last failure, ends the request and emits its event.
   *
   * The surface's {@link SurfaceCodec} builds each hop's upstream body,
   * writes errors in the surface's envelope and renders the answer.
   */
  private async runAttempts(run: {
    request: GatewayRequest;
    ctx: RequestContext;
    route: RoutingDecision;
    /** The admissible hops, in order; consumed by the loop. */
    queue: RoutingHop[];
    session: RequestSession;
    credentialKind: ClientCredentialKind;
    /** Why hops were skipped so far; carried on every later attempt. */
    exclusions: string[];
    codec: SurfaceCodec;
  }): Promise<GatewayResponse> {
    const { request, ctx, route, queue, session, credentialKind, codec } = run;
    const { exclusions } = run;
    const { pinned, admissible } = codec;
    const accountCursor = new Map<string, number>();
    let firstHop = true;
    // The error the client would have got from the last upstream failure,
    // kept in case every remaining hop is then excluded (owner decision Q10).
    let lastFailure: GatewayResponse | undefined;
    // Task 120: the client's body is scanned for secrets at most once,
    // when the first hop that calls for it comes up; a provider's finding
    // is logged once however often the hop is retried.
    let secretFindings: SecretFinding[] | undefined;
    const secretsLogged = new Set<string>();
    while (queue.length > 0) {
      const hop = queue.shift() as RoutingHop;
      // Only the original hop may carry the client's credential: never a
      // rotation, downgrade or fallback (Task 33). A retry of that hop
      // carries it again: the operator's key would bill the operator for a
      // connection that dropped (Task 141).
      const hopAuth = this.routes.hopHeaders(request.headers, credentialKind, {
        provider: hop.provider,
        native: codec.nativeFor(hop),
        primary: (firstHop && !hop.fallbackFrom) || isClientRetry(hop),
        requestedProvider: this.routes.requestedProvider(route),
      });
      firstHop = false;
      // Task 129: the client's own credential is on no account of ours. Its
      // limits are its own, and it is never swapped for a key the operator
      // pays for (D-012).
      hop.clientCredential = hopAuth.credentialClass !== 'configured';
      if (hop.clientCredential) {
        hop.accountLabel = undefined;
      }
      const routingCtx = {
        ...this.routes.hopRouting(route, hop),
        credentialClass: hopAuth.credentialClass,
        ...(exclusions.length > 0
          ? { eligibilityExclusions: [...exclusions] }
          : {}),
      };

      // Eligibility (Task 34): a hard filter before every dispatch, retries
      // and fallbacks included. A skipped hop is not an attempt: the next
      // candidate becomes a fallback from it, and the reason rides along.
      let eligibility = this.routes.hopEligibility(
        hop.provider,
        hop.accountLabel,
        hopAuth.credentialClass,
        hop.model,
        request.headers,
      );
      // Task 141: a plan is not replaced by a paid key. When that is the
      // model the client asked for, the request ends here; a fallback the
      // operator configured is passed over like any other that may not serve
      // it, and those behind it get their turn (Task 145).
      const replaced = this.routes.planReplacement(
        credentialKind,
        hopAuth.credentialClass,
        hop,
      );
      if (replaced !== undefined) {
        eligibility = { status: 'disallowed', reason: replaced };
        if (hop.fallbackFrom === undefined) {
          queue.length = 0;
        }
      }
      // Task 120: a request that leaves for another provider is looked
      // over for key-shaped text first. `refuse` makes the hop
      // ineligible, like a data region that is not allowed.
      const secretAct = this.routes.secretScanAction(
        route,
        hop.provider,
        hopAuth.credentialClass,
      );
      if (
        isDispatchable(eligibility) &&
        (secretAct === 'log' || secretAct === 'refuse')
      ) {
        secretFindings ??= this.routes.scanSecrets(request.body);
        if (secretFindings.length > 0) {
          if (!secretsLogged.has(hop.provider)) {
            secretsLogged.add(hop.provider);
            this.routes.recordSecretScan(
              ctx.logicalRequestId,
              hop,
              secretAct,
              secretFindings,
              request.body.length,
            );
          }
          if (secretAct === 'refuse') {
            eligibility = {
              status: 'disallowed',
              reason: RoutePlanner.secretRefusal(hop.provider, secretFindings),
            };
          }
        }
      }
      if (!isDispatchable(eligibility)) {
        exclusions.push(eligibility.reason);
        // A skipped account moves on to the provider's next account first,
        // as an auth failure would. Not a pinned subscription request: on any
        // other account its token is stripped and the operator's key would
        // serve it (D-012; Task 59).
        if (
          hop.accountLabel !== undefined &&
          !pinned &&
          replaced === undefined
        ) {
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
        this.telemetry.emit(ctx, attempt, {
          notDispatched: true,
          success: false,
          outcome: 'policy_rejected',
        });
        if (lastFailure) {
          return Gateway.withExclusions(lastFailure, exclusions);
        }
        return codec.notEligible(Gateway.eligibilityMessage(exclusions));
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
        this.telemetry.emit(ctx, attempt, {
          notDispatched: true,
          success: false,
          outcome: refusal.category,
        });
        return withHeader(
          codec.failure(refusal.category, refusal.message),
          'retry-after',
          refusal.retryAfter,
        );
      }

      let adapter: ProviderAdapter;
      try {
        adapter = this.deps.registry.get(hop.provider, hop.accountLabel);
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
          this.telemetry.emit(ctx, attempt, {
            notDispatched: true,
            success: false,
            outcome: 'capability_unsupported',
          });
          return codec.unknownProvider(err.message);
        }
        throw err;
      }

      // The surface's part: what this hop sends, and how it is answered.
      const built = codec.build(hop, adapter, hopAuth);
      const attempt = ctx.startAttempt({
        provider: hop.provider,
        upstreamProtocol: built.upstreamProtocol as UpstreamProtocol,
        routedModel: hop.model,
        nativeModel: hop.model,
        routing: routingCtx,
      });
      if (isHopRejection(built)) {
        attempt.complete(built.reject.terminal);
        ctx.complete(built.reject.terminal);
        this.telemetry.emit(ctx, attempt, {
          notDispatched: true,
          success: false,
          outcome: built.reject.outcome,
        });
        return built.reject.response;
      }
      const { providerRequest, serialized, transforms } = built;
      // Task 120: `redact` changes what this hop sends, and says so in
      // the transform list like any other change to the body.
      let upstreamBody = built.body;
      if (secretAct === 'redact' && typeof upstreamBody === 'string') {
        const redacted = this.routes.redactSecrets(upstreamBody);
        if (redacted.findings.length > 0) {
          if (!secretsLogged.has(hop.provider)) {
            secretsLogged.add(hop.provider);
            this.routes.recordSecretScan(
              ctx.logicalRequestId,
              hop,
              'redact',
              redacted.findings,
              upstreamBody.length,
            );
          }
          upstreamBody = redacted.text;
          if (!transforms.includes(SECRET_REDACTION_TRANSFORM)) {
            transforms.push(SECRET_REDACTION_TRANSFORM);
          }
        }
      }

      // Task 36: soft admission, then the dispatch intent, right before send.
      // Without a budget (or the overflow cap, Task 102) nothing is awaited,
      // so dispatch timing is unchanged.
      const refusal =
        this.deps.budget ||
        this.deps.overflowSpend ||
        this.deps.providerLimits?.budgeted(hop.provider) ||
        (request.client && isBudgeted(request.client))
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
              request.client,
            )
          : undefined;
      if (refusal) {
        const terminal =
          refusal.kind === 'cancelled' ? 'client_cancelled' : 'policy_rejected';
        attempt.complete(terminal);
        ctx.complete(terminal);
        this.telemetry.emit(ctx, attempt, {
          notDispatched: true,
          success: false,
          outcome: refusal.outcome,
        });
        return codec.notAdmitted(refusal);
      }

      let transportResponse;
      try {
        transportResponse = await this.send(
          adapter,
          { ...serialized, body: upstreamBody },
          {
            signal: request.signal,
            stream: built.stream,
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
        const failure = codec.failure(category, 'Upstream request failed');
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
          this.telemetry.emitAttempt(ctx, attempt, {
            success: false,
            outcome: category,
            notDispatched: neverSent,
          });
          lastFailure = failure;
          continue;
        }
        ctx.complete(categoryToTerminalState(category));
        this.telemetry.emit(ctx, attempt, {
          success: false,
          outcome: category,
          notDispatched: neverSent,
        });
        return failure;
      }

      if (
        !transportResponse.stream &&
        !transportResponse.bytes &&
        transportResponse.status >= 200 &&
        transportResponse.status < 300
      ) {
        // Task 141: an error sent with a success status fails like any other.
        const status = failedAnswerStatus(
          transportResponse.body,
          built.relayErrors,
        );
        if (status !== undefined) {
          transportResponse = { ...transportResponse, status };
        }
      }
      if (transportResponse.stream) {
        transportResponse = {
          ...transportResponse,
          stream: redactStream(
            transportResponse.stream,
            credentialValues(serialized.headers),
          ),
        };
      }
      const parsedResponse = adapter.parseResponse(transportResponse);
      // Task 67: a refusal (429) carries the window readings too, and is the
      // reading that matters most, so this runs before the status check.
      // On every surface (Task 108); only a hop that carries the
      // subscription token has such readings.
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
        const sentSecrets = credentialValues(serialized.headers);
        const failure = built.relayErrors
          ? relayUpstreamError(transportResponse, transforms, sentSecrets)
          : this.withUpstreamRetryAfter(
              codec.failure(
                category,
                translatedUpstreamErrorMessage(transportResponse, sentSecrets),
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
          this.telemetry.emitAttempt(ctx, attempt, {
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
        this.telemetry.emit(ctx, attempt, {
          success: false,
          outcome: category,
          httpStatus: transportResponse.status,
          providerRequestId: parsedResponse.providerRequestId,
          ...errorUsage(parsedResponse.usage),
        });
        return failure;
      }

      // Success: this hop wins the request.
      const settle = this.telemetry.settleHop(
        ctx,
        attempt,
        coolTarget,
        transportResponse.status,
        () => this.routes.recordServed(session, hop, hopAuth.credentialClass),
      );
      if (!transportResponse.stream) {
        settle('complete');
      }
      // A streamed response has no body here; its content is reconstructed from
      // the deltas and recorded when the stream ends (Task 21).
      const captureResponse = (response: unknown): void => {
        this.telemetry.captureContent(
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
        this.telemetry.emit(ctx, attempt, {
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
      const answer = await built.render({
        transportResponse,
        parsedResponse,
        attempt,
        emitSuccess,
        captureResponse,
        settle,
      });
      // Task 141: the client sent a key and another one was used; it is told.
      return credentialKind !== 'none' &&
        hopAuth.credentialClass === 'configured'
        ? withHeader(answer, CREDENTIAL_HEADER, 'configured')
        : answer;
    }
    return codec.exhausted();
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
    const planned = this.routes.planMessagesRoute(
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
    const session = this.routes.applySession(
      route,
      request.headers,
      'anthropic_messages',
      parsed.request.model,
      Array.isArray(rawMessages) ? rawMessages.length : 0,
      !pinned,
    );
    const resolved = route.primary;
    // Task 68: shadow mode only observes; the route above is unchanged.
    this.routes.recordDynamicShadow(
      parsed.request.raw,
      request.headers,
      `${resolved.provider}/${resolved.model}`,
      pinned,
    );
    // Task 119: likewise for session classes; a record, never a move.
    this.routes.recordSessionClass(
      parsed.request.raw,
      request.headers,
      parsed.request.model,
      resolved,
      pinned,
    );

    const keyRefusal = this.localKeyRefusal(
      request,
      parsed.request.model,
      '/v1/messages',
    );
    if (keyRefusal) {
      return keyRefusal;
    }
    const ctx = new RequestContext(
      {
        clientProtocol: 'anthropic_messages',
        requestedModel: parsed.request.model,
        ...(request.client ? { clientKey: request.client.label } : {}),
        // The headers the session pin is keyed by (Task 99).
        sessionId: RoutePlanner.sessionIdOf(request.headers),
        streaming: parsed.request.stream,
      },
      { clock: this.deps.clock, genId: this.deps.genId },
    );
    // Task 118: a fingerprint of the tool list and system prompt, so a
    // missed prompt cache can be traced to the part that changed.
    if (this.deps.config.cacheHealth.enabled && ctx.sessionId) {
      const shape = promptShape(parsed.request.raw);
      if (shape) {
        ctx.promptShape = shape;
      }
    }

    const guard = this.routes.continuationFor(
      'anthropic_messages',
      parsed.request.raw,
      session.origin,
    );
    // Task 73: live overflow may move a new subscription session; only to a
    // model that can carry the conversation's bound state on aipp's key.
    const overflow = this.routes.liveOverflow(
      parsed.request.raw,
      request.headers,
      resolved,
      pinned,
      (h) =>
        this.routes.continuationCheck(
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
          ...this.routes.hopRouting(route, resolved),
          fallbackTrigger: 'overflow',
        },
      });
      attempt.complete('policy_rejected');
      ctx.complete('policy_rejected');
      this.telemetry.emit(ctx, attempt, {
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
      : this.routes.budgetDowngrade(
          route,
          this.routes.liveBudgetState(),
          request.headers,
        );
    // Ordered hop queue: the overflow or (possibly downgraded) primary, then
    // the capability-filtered cross-provider fallbacks from the routing
    // decision (none for a pinned subscription route).
    const primaryHop =
      overflow.hop ?? this.routes.downgradedPrimary(resolved, downgrade);
    const primaryAccounts = this.routes.accountsFor(primaryHop.provider);
    if (primaryAccounts.length > 0) {
      primaryHop.accountLabel = primaryAccounts[0];
    }
    this.routes.stickyAccount(primaryHop, session.origin);
    // Hops skipped by eligibility (Task 34) or the continuation guard
    // (Task 38), carried on every later attempt.
    const exclusions: string[] = [];
    // The credential class a hop would be sent with (Task 56): rotations and
    // fallbacks are never the primary.
    const credentialOf = (h: RoutingHop, primary: boolean): CredentialClass =>
      this.routes.hopHeaders(request.headers, credentialKind, {
        provider: h.provider,
        native: h.provider === 'anthropic',
        primary,
        requestedProvider: this.routes.requestedProvider(route),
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
      const d = this.routes.continuationCheck(
        guard,
        h,
        speaksAnthropicMessages(h.provider, h.model),
        credentialOf(h, isClientRetry(h)),
      );
      if (d.action === 'reject') {
        exclusions.push(d.reason);
      }
      return d.action === 'allow';
    };
    // Hops that cannot carry the request's bound state never enter the queue,
    // so no failure can fall back onto one.
    const queue = this.routes.admissibleQueue(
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
          ...this.routes.hopRouting(route, primaryHop),
          eligibilityExclusions: [...exclusions],
        },
      });
      attempt.complete('policy_rejected');
      ctx.complete('policy_rejected');
      this.telemetry.emit(ctx, attempt, {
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
    const requestedTools = requestedToolNames(parsed.request.raw);
    if (requestedTools.length > 0) {
      const decision = decideToolEnforcement(
        this.toolAuthorizer,
        request.headers,
        header(request.headers, 'x-claude-code-session-id') ?? '',
        requestedTools,
        'anthropic_messages',
        request.client?.label,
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
          routing: this.routes.hopRouting(route, primaryHop),
        });
        attempt.complete('policy_rejected');
        ctx.complete('policy_rejected');
        this.telemetry.emit(ctx, attempt, {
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
        const allowed = new Set(decision.result.allowed);
        stripDenied(parsed.request.raw, allowed);
        parsed.request.tools = parsed.request.tools?.filter((t) =>
          toolAllowed(t, allowed),
        );
        toolsDeniedHeader = decision.result.deniedHeader;
      }
    }

    // Response cache: on a deterministic request, replay an exact-match hit
    // without dispatching upstream. A hit consumed no provider tokens, so its
    // event is emitted locally but excluded from Tokemetry export. It runs
    // after tool authorization, and the tool decision is part of the key, so
    // a cached answer never reaches a request the policy refuses or strips
    // differently (Task 54.10).
    const cacheKey = this.cacheKeyFor(
      'anthropic_messages',
      parsed.request.raw as Record<string, unknown>,
      request.headers,
      primaryHop,
      toolsDeniedHeader,
    );
    const hit = this.cachedAnswer(
      cacheKey,
      ctx,
      route,
      primaryHop,
      speaksAnthropicMessages(primaryHop.provider, primaryHop.model)
        ? 'anthropic'
        : 'openai_chat',
    );
    if (hit) {
      // A streaming client gets the same wire format as on the miss path:
      // the cached message re-synthesized as an Anthropic SSE transcript.
      if (parsed.request.stream) {
        applySseHeaders(hit.headers);
        return {
          status: 200,
          headers: hit.headers,
          body: encodeAnthropicStream(
            streamEventsForAnthropicMessage(hit.body, primaryHop.model),
          ),
        };
      }
      return {
        status: 200,
        headers: hit.headers,
        body: JSON.stringify(hit.body),
      };
    }

    // The attempt loop is shared by the three surfaces (Task 108); this
    // surface supplies how a hop's body is built and its answer rendered.
    return this.runAttempts({
      request,
      ctx,
      route,
      queue,
      session,
      credentialKind,
      exclusions,
      codec: {
        pinned,
        nativeFor: (h) => h.provider === 'anthropic',
        admissible,
        failure: (category, message) =>
          errorResponse(
            anthropicError(categoryToAnthropicError(category), message),
          ),
        notEligible: (message) =>
          errorResponse(anthropicError('permission_error', message)),
        unknownProvider: (message) =>
          errorResponse(anthropicError('not_found_error', message)),
        notAdmitted: (refusal) =>
          errorResponse(
            anthropicError(
              refusal.kind === 'blocked'
                ? 'rate_limit_error'
                : 'overloaded_error',
              refusal.message,
            ),
          ),
        exhausted: () => {
          // Unreachable: the loop returns on the terminal (last) hop.
          throw new Error('routing exhausted without a terminal response');
        },
        build: (hop, adapter, hopAuth) => {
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
          const continuation = this.routes.continuationCheck(
            guard,
            hop,
            verbatim,
          );
          const strip =
            continuation.action === 'allow' ? continuation.strip : [];
          const declared =
            continuation.action === 'allow' ? continuation.transforms : [];

          const translated = verbatim
            ? undefined
            : anthropicToOpenAIRequest(
                parsed.request,
                hop.model,
                this.chatTarget(hop.provider, hop.model),
              );
          // Task 110: an adapter that writes its own protocol takes the
          // client's request itself, not the chat body made from it.
          const canonical =
            !verbatim && !viaResponses && writesFromCanonical(adapter)
              ? readMessages(parsed.request)
              : undefined;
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
                        (translated as TranslatedRequest)
                          .body as unknown as Record<string, unknown>,
                        adapter,
                      ),
                      stream: parsed.request.stream,
                    },
                    parsed.request.stream,
                  ),
                ),
                headers: hopAuth.headers,
                upstreamProtocol: viaResponses
                  ? 'openai_responses'
                  : 'openai_chat',
                ...(canonical ? { canonical } : {}),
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
                  // The adapter's writer declares everything it leaves out
                  // of the canonical request, the thinking setting included.
                  ...(canonical
                    ? adapterDropsOf(adapter, canonical, hop.model)
                    : [
                        ...(translated?.transforms ?? []),
                        // Task 144: the Responses API has no stop strings.
                        ...(viaResponses && hasStopSequences(parsed.request.raw)
                          ? ['stop_sequences(dropped)']
                          : []),
                        ...(thinkingDropped
                          ? [THINKING_CONTROL_TRANSFORM]
                          : []),
                      ]),
                ],
              };
          const transforms = [...outbound.transforms, ...declared];

          return {
            upstreamProtocol,
            providerRequest,
            serialized,
            body: outbound.body,
            transforms,
            // Both paths stream: a verbatim Anthropic upstream passes
            // through, a chat upstream is translated chunk by chunk
            // (subtasks 17.3/17.5).
            stream: parsed.request.stream,
            // Task 35: a native route relays the provider's own error; a
            // cloud platform's is rewritten into the Anthropic format.
            relayErrors: firstParty,
            render: ({
              transportResponse,
              parsedResponse,
              attempt,
              emitSuccess,
              captureResponse,
              settle,
            }) => {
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
                const onComplete = this.telemetry.emitOnStreamEnd(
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
              const outHeaders: Record<string, string> = {
                ...(firstParty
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
              applyTransformHeader(outHeaders, transforms);
              applyDowngradeHeaders(outHeaders, downgrade);
              applyOverflowHeaders(outHeaders, hop);
              // Populate the response cache for a deterministic request (miss path).
              if (this.deps.cache && cacheKey && sameTarget(hop, primaryHop)) {
                this.keepAnswer(cacheKey, hop.model, responseBody);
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
            },
          };
        },
      },
    });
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
    const model = (body as { model?: unknown } | null)?.model;
    if (typeof model !== 'string') {
      return errorResponse(
        anthropicError('invalid_request_error', 'Missing "model"'),
      );
    }
    // Task 142: counting sends the content to the provider like asking does.
    const keyRefusal = this.localKeyRefusal(
      request,
      model,
      '/v1/messages/count_tokens',
    );
    if (keyRefusal) {
      return keyRefusal;
    }

    const resolved = this.routes.resolve(model);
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
    const countAuth = this.routes.hopHeaders(request.headers, credentialKind, {
      provider: 'anthropic',
      native: true,
      primary: true,
    });
    // Task 141: the plan is not replaced here either.
    const replaced = this.routes.planReplacement(
      credentialKind,
      countAuth.credentialClass,
      { provider: 'anthropic' },
    );
    if (replaced !== undefined) {
      return errorResponse(anthropicError('permission_error', replaced));
    }
    const countEligibility = this.routes.hopEligibility(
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
      body: ok
        ? transportResponse.body
        : redactString(
            transportResponse.body,
            credentialValues(serialized.headers),
          ),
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
    // Task 108: the subscription gate of /v1/messages, here too.
    const gate = this.subscriptionRefusalMessage(
      classifyClientCredential(request.headers),
    );
    if (gate !== undefined) {
      return responsesErrorResponse(
        403,
        responsesError('permission_error', gate, {
          code: 'subscription_passthrough_off',
        }),
      );
    }

    const route = this.routes.planRouteFor(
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
    const session = this.routes.applySession(
      route,
      request.headers,
      'openai_responses',
      parsed.request.model,
      Array.isArray(inputItems) ? inputItems.length : 1,
      true,
    );

    const sessionId = RoutePlanner.sessionIdOf(request.headers);
    const keyRefusal = this.localKeyRefusal(
      request,
      parsed.request.model,
      '/v1/responses',
    );
    if (keyRefusal) {
      return keyRefusal;
    }
    const ctx = new RequestContext(
      {
        clientProtocol: 'openai_responses',
        requestedModel: parsed.request.model,
        ...(request.client ? { clientKey: request.client.label } : {}),
        sessionId,
        streaming: parsed.request.stream,
      },
      { clock: this.deps.clock, genId: this.deps.genId },
    );
    const credentialKind = classifyClientCredential(request.headers);

    // Tool-router authorization on the requested function tools (FR-TOOLS-008).
    let toolsDeniedHeader: string | undefined;
    const requestedTools = requestedToolNames(parsed.request.raw, true);
    if (requestedTools.length > 0) {
      const decision = decideToolEnforcement(
        this.toolAuthorizer,
        request.headers,
        sessionId ?? '',
        requestedTools,
        'openai_responses',
        request.client?.label,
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
        this.telemetry.emit(ctx, attempt, {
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
        const allowed = new Set(decision.result.allowed);
        stripDenied(parsed.request.raw, allowed, true);
        parsed.request.functionTools = parsed.request.functionTools.filter(
          (t) => allowed.has(t.name),
        );
        toolsDeniedHeader = decision.result.deniedHeader;
      }
    }

    // Ordered hop queue (Task 38): the primary, then the fallbacks, minus
    // the hops that cannot carry the request's bound state or its hosted
    // tools, so no failure can fall back onto one.
    const exclusions: string[] = [];
    const nativeFor = (provider: string): boolean =>
      this.routes.speaks(provider, 'openai_responses');
    const guard = this.routes.responsesGuard(
      parsed.request.raw,
      session.origin,
      route.primary.provider,
    );
    const credentialOf = (h: RoutingHop, primary: boolean): CredentialClass =>
      this.routes.hopHeaders(request.headers, credentialKind, {
        provider: h.provider,
        native: nativeFor(h.provider),
        primary,
        requestedProvider: this.routes.requestedProvider(route),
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
      // Before the native check: Bedrock speaks the Responses API, but not
      // for its Claude models (Task 144).
      const messagesOnly = speaksAnthropicMessages(h.provider, h.model);
      if (!messagesOnly && nativeFor(h.provider)) {
        return undefined;
      }
      if (messagesOnly || this.routes.speaks(h.provider, 'anthropic')) {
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
      const d = this.routes.continuationCheck(
        guard,
        h,
        nativeFor(h.provider),
        credentialOf(h, isClientRetry(h)),
      );
      if (d.action === 'reject') {
        exclusions.push(d.reason);
      }
      return d.action === 'allow';
    };
    // Task 108: the budget downgrade of /v1/messages applies here too. It
    // never turns a servable request into a failure: when the cheaper model
    // cannot carry this request (hosted tools, bound reasoning state, no
    // translation), the request keeps its model.
    let downgrade = this.routes.budgetDowngrade(
      route,
      this.routes.liveBudgetState(),
      request.headers,
    );
    let primaryHop = this.routes.downgradedPrimary(route.primary, downgrade);
    if (downgrade.downgraded) {
      const mark = exclusions.length;
      const flag = noMessagesTranslation;
      const servable =
        admissible(primaryHop) &&
        decideHostedTools(parsed.request.hostedTools, {
          upstreamProvider: primaryHop.provider,
          allowedHostedTools:
            this.deps.config.protocols.openaiResponses.allowedHostedTools,
        }).action !== 'reject';
      // The trial leaves no trace in the request's exclusion list.
      exclusions.length = mark;
      noMessagesTranslation = flag;
      if (!servable) {
        downgrade = {
          downgraded: false,
          originalModel: route.primary.model,
          newModel: route.primary.model,
          reason: '',
        };
        primaryHop = {
          provider: route.primary.provider,
          model: route.primary.model,
        };
      }
    }
    const primaryAccounts = this.routes.accountsFor(primaryHop.provider);
    if (primaryAccounts.length > 0) {
      primaryHop.accountLabel = primaryAccounts[0];
    }
    this.routes.stickyAccount(primaryHop, session.origin);
    const queue = this.routes
      .admissibleQueue(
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
      )
      .filter((h, i) => {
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
          ...this.routes.hopRouting(route, primaryHop),
          eligibilityExclusions: [...exclusions],
        },
      });
      attempt.complete('policy_rejected');
      ctx.complete('policy_rejected');
      this.telemetry.emit(ctx, attempt, {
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

    // Response cache (Task 108), as on /v1/messages, for a request that is
    // not streamed: a cached Responses object cannot be replayed as the
    // event stream the provider would have sent, and nothing is made up.
    const cacheKey = parsed.request.stream
      ? undefined
      : this.cacheKeyFor(
          'openai_responses',
          parsed.request.raw as Record<string, unknown>,
          request.headers,
          primaryHop,
          toolsDeniedHeader,
        );
    const hit = this.cachedAnswer(cacheKey, ctx, route, primaryHop, 'unknown');
    if (hit) {
      return {
        status: 200,
        headers: hit.headers,
        body: JSON.stringify(hit.body),
      };
    }

    // The attempt loop is shared by the three surfaces (Task 108): every
    // hop is a distinct attempt with its own eligibility check, continuation
    // check and budget admission.
    return this.runAttempts({
      request,
      ctx,
      route,
      queue,
      session,
      credentialKind,
      exclusions,
      codec: {
        pinned: false,
        nativeFor: (h) => nativeFor(h.provider),
        admissible,
        failure: (category, message) => {
          const mapped = categoryToResponsesError(category);
          return responsesErrorResponse(
            mapped.status,
            responsesError(mapped.type, message),
          );
        },
        notEligible: (message) =>
          responsesErrorResponse(
            403,
            responsesError('permission_error', message, {
              code: 'route_not_eligible',
            }),
          ),
        unknownProvider: (message) =>
          responsesErrorResponse(
            404,
            responsesError('not_found_error', message),
          ),
        notAdmitted: (refusal) =>
          refusal.kind === 'blocked'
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
                    refusal.kind === 'busy'
                      ? 'ledger_busy'
                      : 'client_cancelled',
                }),
              ),
        exhausted: () =>
          responsesErrorResponse(
            503,
            responsesError('server_error', 'No route could serve the request'),
          ),
        build: (resolved, adapter, hopAuth) => {
          // A Responses upstream receives the client's body as sent.
          const native = nativeFor(resolved.provider);
          const upstreamProtocol = native ? 'openai_responses' : 'openai_chat';
          // Task 38: what this hop must drop of the bound state, and declare.
          const continuation = this.routes.continuationCheck(
            guard,
            resolved,
            native,
          );
          const strip =
            continuation.action === 'allow' ? continuation.strip : [];
          const declared =
            continuation.action === 'allow' ? continuation.transforms : [];

          // Hosted tools: pass through only to a direct OpenAI upstream that runs them
          // and only when configured as allowed; otherwise a capability error.
          const hosted = decideHostedTools(parsed.request.hostedTools, {
            upstreamProvider: resolved.provider,
            allowedHostedTools:
              this.deps.config.protocols.openaiResponses.allowedHostedTools,
          });

          if (hosted.action === 'reject') {
            return {
              upstreamProtocol,
              reject: {
                terminal: 'validation_error',
                outcome: 'capability_unsupported',
                response: responsesErrorResponse(hosted.status, hosted.error),
              },
            };
          }

          // Task 110: see the Messages codec.
          const canonical =
            !native && writesFromCanonical(adapter)
              ? readResponses(parsed.request)
              : undefined;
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
                      target: this.chatTarget(
                        resolved.provider,
                        resolved.model,
                      ),
                      // Task 109: by the model's own record; the
                      // provider-level flag only when it says nothing.
                      reasoningCapable: this.routes.modelCapable(
                        resolved.provider,
                        resolved.model,
                        'reasoning',
                        adapter.capabilities.reasoning,
                      ),
                      toolsCapable: this.routes.modelCapable(
                        resolved.provider,
                        resolved.model,
                        'tools',
                        adapter.capabilities.tools,
                      ),
                    }) as unknown as Record<string, unknown>,
                    adapter,
                  ),
                  parsed.request.stream,
                ),
                headers: hopAuth.headers,
                upstreamProtocol: 'openai_chat',
                ...(canonical ? { canonical } : {}),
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
                  ...(canonical
                    ? adapterDropsOf(adapter, canonical, resolved.model)
                    : [
                        ...responsesToChatDrops(
                          parsed.request,
                          this.chatTarget(resolved.provider, resolved.model),
                        ),
                        // A reasoning effort the routed model has no
                        // control for.
                        ...(parsed.request.reasoningEffort !== undefined &&
                        !('reasoning_effort' in providerRequest.body)
                          ? ['reasoning.effort(dropped)']
                          : []),
                      ]),
                ],
              };

          outbound.transforms.push(...declared);

          return {
            upstreamProtocol,
            providerRequest,
            serialized,
            body: outbound.body,
            transforms: outbound.transforms,
            // Both upstream protocols stream: a native one passes through,
            // a chat one is translated chunk by chunk (subtask 17.4).
            stream: parsed.request.stream,
            // Task 35: a native route relays the provider's own error.
            relayErrors: native,
            render: ({
              transportResponse,
              parsedResponse,
              attempt,
              emitSuccess,
              captureResponse,
              settle,
            }) => {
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
              applyDowngradeHeaders(outHeaders, downgrade);
              // Populate the response cache from a complete answer.
              const remember = (answer: unknown): void => {
                if (
                  this.deps.cache &&
                  cacheKey &&
                  !transportResponse.stream &&
                  sameTarget(resolved, primaryHop)
                ) {
                  this.keepAnswer(cacheKey, resolved.model, answer);
                }
              };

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
                        onComplete: this.telemetry.emitOnStreamEnd(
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
                remember(parsedResponse.body);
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
                        onComplete: this.telemetry.emitOnStreamEnd(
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
                const sse = encodeResponsesStream(
                  streamEventsForResult(result),
                  {
                    genId: this.deps.genId,
                    now: this.deps.now,
                    echo,
                  },
                );
                return { status: 200, headers: outHeaders, body: sse };
              }
              const obj = buildResponsesObject(result, {
                genId: this.deps.genId,
                now: this.deps.now,
                echo,
              });
              remember(obj);
              return {
                status: 200,
                headers: outHeaders,
                body: JSON.stringify(obj),
              };
            },
          };
        },
      },
    });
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
    // Task 108: the subscription gate of /v1/messages, here too.
    const gate = this.subscriptionRefusalMessage(
      classifyClientCredential(request.headers),
    );
    if (gate !== undefined) {
      return chatErrorResponse(
        403,
        chatError('permission_error', gate, {
          code: 'subscription_passthrough_off',
        }),
      );
    }

    // Legacy rp:/relayplane: aliases still resolve, with a deprecation warning
    // surfaced to the client (FR-CHAT-005).
    const deprecations: string[] = [];
    const route = this.routes.planRouteFor(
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
    const unchecked = uncheckedChoice(parsed.request.raw);
    if (unchecked) {
      return chatErrorResponse(
        400,
        chatError('invalid_request_error', unchecked.message, {
          param: unchecked.param,
        }),
      );
    }
    // Task 38: a pinned session keeps its model. Chat Completions carries no
    // provider-bound state, so only the pin and the sticky account apply.
    const session = this.routes.applySession(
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
    const sessionId = RoutePlanner.sessionIdOf(request.headers);
    const keyRefusal = this.localKeyRefusal(
      request,
      parsed.request.model,
      '/v1/chat/completions',
    );
    if (keyRefusal) {
      return keyRefusal;
    }
    const ctx = new RequestContext(
      {
        clientProtocol: 'openai_chat',
        requestedModel: parsed.request.model,
        ...(request.client ? { clientKey: request.client.label } : {}),
        sessionId,
        streaming: parsed.request.stream,
      },
      { clock: this.deps.clock, genId: this.deps.genId },
    );
    const credentialKind = classifyClientCredential(request.headers);

    // Tool-router authorization on the requested function tools (FR-TOOLS-008).
    let toolsDeniedHeader: string | undefined;
    const requestedTools = requestedToolNames(parsed.request.raw);
    if (requestedTools.length > 0) {
      const decision = decideToolEnforcement(
        this.toolAuthorizer,
        request.headers,
        sessionId ?? '',
        requestedTools,
        'openai_chat',
        request.client?.label,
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
        this.telemetry.emit(ctx, attempt, {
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
        const allowed = new Set(decision.result.allowed);
        stripDenied(parsed.request.raw, allowed);
        parsed.request.tools = parsed.request.tools?.filter((t) =>
          toolAllowed(t, allowed),
        );
        toolsDeniedHeader = decision.result.deniedHeader;
      }
    }

    // Ordered hop queue: the primary, then the fallbacks.
    // Task 108: the budget downgrade of /v1/messages applies here too.
    const downgrade = this.routes.budgetDowngrade(
      route,
      this.routes.liveBudgetState(),
      request.headers,
    );
    const primaryHop = this.routes.downgradedPrimary(route.primary, downgrade);
    const primaryAccounts = this.routes.accountsFor(primaryHop.provider);
    if (primaryAccounts.length > 0) {
      primaryHop.accountLabel = primaryAccounts[0];
    }
    this.routes.stickyAccount(primaryHop, session.origin);
    const queue: RoutingHop[] = [
      primaryHop,
      ...route.fallbacks.map((f) => ({ provider: f.provider, model: f.model })),
    ];
    const exclusions: string[] = [];

    // Response cache (Task 108), as on /v1/messages: an exact-match hit is
    // replayed without an upstream call, after tool authorization.
    const cacheKey = this.cacheKeyFor(
      'openai_chat',
      parsed.request.raw as Record<string, unknown>,
      request.headers,
      primaryHop,
      toolsDeniedHeader,
    );
    const hit = this.cachedAnswer(cacheKey, ctx, route, primaryHop, 'unknown');
    if (hit) {
      if (deprecations.length > 0) {
        hit.headers['x-aipp-deprecation'] = deprecations.join('; ');
      }
      // A streaming client gets an event stream, as on the miss path: the
      // cached completion re-synthesized as chat chunks.
      if (parsed.request.stream) {
        applySseHeaders(hit.headers);
        return {
          status: 200,
          headers: hit.headers,
          body: encodeChatStream(
            streamEventsForChatResult(chatCompletionToCanonical(hit.body)),
            { genId: this.deps.genId, now: this.deps.now },
          ),
        };
      }
      return {
        status: 200,
        headers: hit.headers,
        body: JSON.stringify(hit.body),
      };
    }

    // The attempt loop is shared by the three surfaces (Task 108): every
    // hop is a distinct attempt with its own eligibility check and budget
    // admission.
    return this.runAttempts({
      request,
      ctx,
      route,
      queue,
      session,
      credentialKind,
      exclusions,
      codec: {
        pinned: false,
        // Only a hop forwarded verbatim may carry the client's credential.
        nativeFor: (h) => this.routes.speaks(h.provider, 'openai_chat'),
        failure: (category, message) => {
          const mapped = categoryToChatError(category);
          return chatErrorResponse(
            mapped.status,
            chatError(mapped.type, message),
          );
        },
        notEligible: (message) =>
          chatErrorResponse(
            403,
            chatError('permission_error', message, {
              code: 'route_not_eligible',
            }),
          ),
        unknownProvider: (message) =>
          chatErrorResponse(404, chatError('not_found_error', message)),
        notAdmitted: (refusal) =>
          refusal.kind === 'blocked'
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
                    refusal.kind === 'busy'
                      ? 'ledger_busy'
                      : 'client_cancelled',
                }),
              ),
        exhausted: () =>
          chatErrorResponse(
            503,
            chatError('server_error', 'No route could serve the request'),
          ),
        build: (resolved, adapter, hopAuth) => {
          // Routing mode by upstream protocol: a native chat upstream (OpenAI +
          // OpenAI-compatible) is forwarded verbatim; an Anthropic upstream is
          // translated in the protocol layer; every other adapter (Gemini, Ollama)
          // translates internally and presents a chat.completion via parseResponse.
          // The model decides too (Task 144): Bedrock speaks chat, but its
          // Claude models answer only to the Messages format.
          const chatMode: 'verbatim' | 'anthropic' | 'translating' =
            speaksAnthropicMessages(resolved.provider, resolved.model) ||
            (!adapter.upstreamProtocols.includes('openai_chat') &&
              adapter.upstreamProtocols.includes('anthropic'))
              ? 'anthropic'
              : adapter.upstreamProtocols.includes('openai_chat')
                ? 'verbatim'
                : 'translating';
          const upstreamProtocol =
            chatMode === 'anthropic'
              ? 'anthropic'
              : adapter.upstreamProtocols[0];

          // A verbatim upstream streams through unchanged. An Anthropic upstream is
          // translated chunk by chunk (subtask 17.4), so it streams too. Gemini and
          // Ollama have no incremental translator yet and stay non-streaming: their
          // transcript is reconstructed from the completed chat.completion.
          const streamAnthropic =
            chatMode === 'anthropic' && parsed.request.stream;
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
                  defaultMaxTokens:
                    this.deps.config.protocols.chatDefaultMaxTokens,
                  structuredOutput: this.routes.modelCapable(
                    resolved.provider,
                    resolved.model,
                    'structuredOutput',
                    false,
                  ),
                  documents: this.routes.modelCapable(
                    resolved.provider,
                    resolved.model,
                    'documents',
                    false,
                  ),
                })
              : { body: undefined, transforms: [] as string[] };
          // Task 101: what the Gemini and Ollama translators cannot carry. The
          // adapters translate the body themselves; the gateway asks the same
          // translator what it leaves out, so that the response declares it.
          const canonical =
            chatMode !== 'verbatim' &&
            chatMode !== 'anthropic' &&
            writesFromCanonical(adapter)
              ? readChat(parsed.request)
              : undefined;
          const adapterDrops = adapterDropsOf(
            adapter,
            canonical,
            resolved.model,
          );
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
                    ...(canonical ? { canonical } : {}),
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

          return {
            upstreamProtocol,
            providerRequest,
            serialized,
            body: outbound.body,
            transforms: outbound.transforms,
            // Verbatim streams through; an Anthropic upstream is translated
            // chunk by chunk. Everything else is reconstructed from a
            // completed body.
            stream:
              (chatMode === 'verbatim' && parsed.request.stream) ||
              streamAnthropic,
            // Task 35: a verbatim route relays the provider's own error.
            relayErrors: chatMode === 'verbatim',
            render: ({
              transportResponse,
              parsedResponse,
              attempt,
              emitSuccess,
              captureResponse,
              settle,
            }) => {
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
              applyDowngradeHeaders(outHeaders, downgrade);
              if (deprecations.length > 0) {
                outHeaders['x-aipp-deprecation'] = deprecations.join('; ');
              }
              // Populate the response cache from a complete chat.completion.
              const remember = (answer: unknown): void => {
                if (
                  this.deps.cache &&
                  cacheKey &&
                  sameTarget(resolved, primaryHop)
                ) {
                  this.keepAnswer(cacheKey, resolved.model, answer);
                }
              };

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
                        onComplete: this.telemetry.emitOnStreamEnd(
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
                } else {
                  remember(parsedResponse.body);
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
                        onComplete: this.telemetry.emitOnStreamEnd(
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
                  outHeaders['x-aipp-thinking-diagnostics'] =
                    translated.diagnostics
                      .map((d) => `${d.kind}=${d.count}`)
                      .join(', ');
                }
              } else {
                // Stamp the routed model onto the adapter-produced chat.completion.
                if (
                  parsedResponse.body &&
                  typeof parsedResponse.body === 'object'
                ) {
                  (parsedResponse.body as { model?: string }).model =
                    resolved.model;
                }
                result = chatCompletionToCanonical(parsedResponse.body);
                result.model = resolved.model;
              }

              if (parsed.request.stream) {
                // A complete answer is stored for the next identical request,
                // which is streamed too and gets it replayed as chunks.
                if (cacheKey) {
                  remember(
                    chatMode === 'anthropic'
                      ? buildChatCompletion(result, {
                          genId: this.deps.genId,
                          now: this.deps.now,
                        })
                      : parsedResponse.body,
                  );
                }
                // The transcript is complete, but it is still an event stream to
                // whatever sits between: no caching, no buffering (Task 98).
                applySseHeaders(outHeaders);
                const sse = encodeChatStream(
                  streamEventsForChatResult(result),
                  {
                    genId: this.deps.genId,
                    now: this.deps.now,
                  },
                );
                return { status: 200, headers: outHeaders, body: sse };
              }
              // Gemini/Ollama already produced a spec chat.completion; forward it. The
              // Anthropic path renders one from the canonical result.
              if (chatMode === 'anthropic') {
                const obj = buildChatCompletion(result, {
                  genId: this.deps.genId,
                  now: this.deps.now,
                });
                remember(obj);
                return {
                  status: 200,
                  headers: outHeaders,
                  body: JSON.stringify(obj),
                };
              }
              remember(parsedResponse.body);
              return {
                status: 200,
                headers: outHeaders,
                body: JSON.stringify(parsedResponse.body),
              };
            },
          };
        },
      },
    });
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

  /** Start a node:http server bound to the configured host/port. */
  listen(): Promise<{ host: string; port: number }> {
    return this.front.listen();
  }

  /**
   * Run with another configuration from now on (Task 115). The caller
   * decides what may change under a running gateway (see
   * `planReload`); this swaps the configuration every part of the gateway
   * reads per request, in one step, and gives the circuit breakers their
   * new settings. Open breakers stay open. A request that is in flight
   * reads the new values from its next step on.
   */
  applyConfig(config: Config): void {
    this.deps.config = config;
    this.cooldown.updateConfig(cooldownSettings(config));
    this.routes.configChanged();
  }

  /** The circuit breakers that are open now (Task 115). */
  openBreakers(): OpenBreaker[] {
    return this.cooldown.openBreakers();
  }

  /** How many requests are being handled right now (Task 105). */
  activeRequests(): number {
    return this.front.activeRequests();
  }

  /**
   * First step of an orderly stop (Task 105): accept no new connections,
   * refuse new requests on kept-alive ones, close idle connections. Requests
   * already running continue; wait for them with {@link whenIdle}.
   */
  beginShutdown(): void {
    this.front.beginShutdown();
  }

  /**
   * Resolves when no request is running. For a streamed request that is
   * after its usage event was handed to the sinks.
   */
  whenIdle(): Promise<void> {
    return this.front.whenIdle();
  }

  /**
   * Cut every open connection (Task 105). A running stream is recorded as
   * cancelled, with its usage estimated, exactly as when its client leaves.
   */
  closeConnections(): void {
    this.front.closeConnections();
  }

  close(): void {
    this.front.close();
  }
}

/** Construct a gateway. */
export function createGateway(deps: GatewayDeps): Gateway {
  return new Gateway(deps);
}
