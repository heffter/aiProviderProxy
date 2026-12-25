/**
 * CanonicalUsageEvent builder (epic AIPP-3, subtask 3.2; PRD 11.14, FR-USAGE-001..014).
 *
 * The event is assembled by an allowlist serializer: every field is copied
 * explicitly and the request/attempt objects are NEVER spread, so prompt or
 * response content structurally cannot enter an event (FR-USAGE-009).
 *
 * eventId is the provider request id when available, else a deterministic hash
 * of (logicalRequestId, attemptId, provider, model, timestampStarted) so it is
 * stable for replay and dedup (FR-USAGE-003/004). Snapshots of one attempt reuse
 * the eventId with an increasing sequence; the last is flagged final.
 *
 * Usage honesty (Task 32, PRD v2.3 section 6.2): usage the provider did not
 * report is UNKNOWN, not zero. Such an event carries null token counts and
 * provenance `uncertain`, and nothing may price it as $0.
 */

import { createHash } from 'node:crypto';
import { speaksAnthropicMessages } from '../models/claude-platforms.js';
import type { Attempt } from './attempt.js';
import type { ClientProtocol, RequestContext } from './request-context.js';

/**
 * Where an event's token counts come from (Task 32).
 *
 * - `observed`: counts known exactly: reported by the provider in the
 *   response, or an exact zero for a local cache hit.
 * - `estimated`: computed locally (for example a token-count estimate).
 * - `abort-estimated`: the client disconnected before final usage; counts
 *   estimated from relayed output. An estimate, never a bound (errata E-01).
 * - `uncertain`: unknown; all counts are null.
 * - `provider-billed`: reconciled against provider billing data.
 */
export type UsageProvenance =
  | 'observed'
  | 'estimated'
  | 'abort-estimated'
  | 'uncertain'
  | 'provider-billed';

/** The canonical usage event, schema v1 (PRD section 11.14). */
export interface CanonicalUsageEvent {
  schemaVersion: 1;
  eventId: string;
  logicalRequestId: string;
  attemptId: string;
  eventKind: 'attempt' | 'logical_request';
  finality: 'snapshot' | 'final';
  sequence: number;

  timestampStarted: string;
  timestampFirstToken?: string;
  timestampCompleted: string;

  clientProtocol: ClientProtocol;
  upstreamProtocol: string;

  provider: string;
  requestedModel: string;
  routedModel: string;
  nativeModel: string;

  sessionId?: string;
  project?: string;
  machine?: string;
  agentId?: string;
  /**
   * Label of the local key the request presented (Task 122). Absent for a
   * request without a key.
   */
  clientKey?: string;

  /** Null exactly when {@link provenance} is `uncertain`. */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteShortTokens: number | null;
  cacheWriteLongTokens: number | null;
  reasoningTokens?: number;
  /**
   * Server-side sub-inferences billed on another model (Anthropic advisor
   * iterations, Task 32.4). Not included in the counters above, which are the
   * executor's.
   */
  subInferences?: SubInferenceUsage[];

  success: boolean;
  outcome: string;
  httpStatus?: number;
  providerRequestId?: string;
  providerResponseId?: string;
  stopReason?: string;
  serviceTier?: string;

  latencyMs: number;
  timeToFirstTokenMs?: number;
  streaming: boolean;
  toolCallCount: number;

  routing: {
    policy?: string;
    reason?: string;
    attemptIndex: number;
    fallbackFrom?: string;
    fallbackTrigger?: string;
    accountLabel?: string;
    credentialClass?: 'subscription' | 'client' | 'configured';
    /**
     * Hops of this logical request that eligibility filtering skipped before
     * this attempt (Task 34), as `eligibility:<status>:<provider>/<account>/<credential>`.
     */
    eligibilityExclusions?: string[];
  };

  provenance: UsageProvenance;
  costEstimateUsd?: number;
  extra: Record<string, unknown>;
}

/** Token counts; unknown categories go to {@link UsageTokens.extra} -> extra.usage. */
export interface UsageTokens {
  /** Null when unknown (provenance `uncertain`). */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens?: number;
  cacheWriteShortTokens?: number;
  cacheWriteLongTokens?: number;
  reasoningTokens?: number;
  subInferences?: SubInferenceUsage[];
  extra?: Record<string, number>;
}

/**
 * Tokens one server-side sub-inference billed on its own model, summed per
 * model (Task 32.4; errata E-02). Anthropic reports these as
 * `usage.iterations[]` entries of type `advisor_message`.
 */
export interface SubInferenceUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** Inputs to {@link buildUsageEvent}. */
export interface UsageEventInput {
  ctx: RequestContext;
  attempt: Attempt;
  eventKind: 'attempt' | 'logical_request';
  finality: 'snapshot' | 'final';
  sequence: number;
  success: boolean;
  outcome: string;
  httpStatus?: number;
  providerRequestId?: string;
  providerResponseId?: string;
  stopReason?: string;
  serviceTier?: string;
  streaming: boolean;
  toolCallCount?: number;
  tokens: UsageTokens;
  provenance: UsageProvenance;
  costEstimateUsd?: number;
  /** Namespaced diagnostics only (extra.anthropic, extra.zai, ...); never content. */
  extra?: Record<string, unknown>;
  /** Override the completion timestamp (e.g. for mid-stream snapshots). */
  timestampCompleted?: string;
}

/** Thrown for invalid usage inputs (e.g. negative token counts). */
export class UsageEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageEventError';
  }
}

/**
 * Derive the event id: the provider request id if present, else a deterministic
 * hash of the attempt identity (FR-USAGE-003/004).
 */
export function deriveEventId(
  providerRequestId: string | undefined,
  parts: {
    logicalRequestId: string;
    attemptId: string;
    provider: string;
    model: string;
    timestampStarted: string;
  },
): string {
  if (providerRequestId) {
    return providerRequestId;
  }
  const hash = createHash('sha256')
    .update(
      [
        parts.logicalRequestId,
        parts.attemptId,
        parts.provider,
        parts.model,
        parts.timestampStarted,
      ].join('\n'),
    )
    .digest('hex')
    .slice(0, 32);
  return `evt_${hash}`;
}

function assertNonNegative(
  name: string,
  value: number | null | undefined,
): void {
  if (value === undefined || value === null) {
    return;
  }
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0) {
    throw new UsageEventError(
      `${name} must be a non-negative number, got ${String(value)}`,
    );
  }
}

function buildExtra(input: UsageEventInput): Record<string, unknown> {
  const extra: Record<string, unknown> = {};
  if (input.extra) {
    for (const [k, v] of Object.entries(input.extra)) {
      extra[k] = v;
    }
  }
  if (input.tokens.extra && Object.keys(input.tokens.extra).length > 0) {
    extra.usage = { ...input.tokens.extra };
  }
  return extra;
}

/**
 * Build a {@link CanonicalUsageEvent} by explicit field copy. Throws
 * {@link UsageEventError} if any token count is negative.
 */
export function buildUsageEvent(input: UsageEventInput): CanonicalUsageEvent {
  const { ctx, attempt, tokens } = input;

  assertNonNegative('inputTokens', tokens.inputTokens);
  assertNonNegative('outputTokens', tokens.outputTokens);
  assertNonNegative('cacheReadTokens', tokens.cacheReadTokens);
  assertNonNegative('cacheWriteShortTokens', tokens.cacheWriteShortTokens);
  assertNonNegative('cacheWriteLongTokens', tokens.cacheWriteLongTokens);
  assertNonNegative('reasoningTokens', tokens.reasoningTokens);
  for (const sub of tokens.subInferences ?? []) {
    assertNonNegative('subInferences.inputTokens', sub.inputTokens);
    assertNonNegative('subInferences.outputTokens', sub.outputTokens);
    assertNonNegative('subInferences.cacheReadTokens', sub.cacheReadTokens);
    assertNonNegative('subInferences.cacheWriteTokens', sub.cacheWriteTokens);
  }
  for (const [name, value] of Object.entries(tokens.extra ?? {})) {
    assertNonNegative(`extra usage "${name}"`, value);
  }
  // Unknown usage and the `uncertain` provenance go together, so a consumer can
  // rely on either to know it must not price the event.
  const unknown = tokens.inputTokens === null || tokens.outputTokens === null;
  if (unknown !== (input.provenance === 'uncertain')) {
    throw new UsageEventError(
      unknown
        ? `null token counts require provenance "uncertain", got "${input.provenance}"`
        : 'provenance "uncertain" requires null input/output token counts',
    );
  }

  const timestampStarted = attempt.startedWall;
  const eventId = deriveEventId(input.providerRequestId, {
    logicalRequestId: ctx.logicalRequestId,
    attemptId: attempt.attemptId,
    provider: attempt.provider,
    model: attempt.nativeModel,
    timestampStarted,
  });

  return {
    schemaVersion: 1,
    eventId,
    logicalRequestId: ctx.logicalRequestId,
    attemptId: attempt.attemptId,
    eventKind: input.eventKind,
    finality: input.finality,
    sequence: input.sequence,

    timestampStarted,
    timestampFirstToken: attempt.firstTokenWall,
    timestampCompleted:
      input.timestampCompleted ??
      attempt.completedWall ??
      attempt.firstTokenWall ??
      timestampStarted,

    clientProtocol: ctx.clientProtocol,
    upstreamProtocol: attempt.upstreamProtocol,

    provider: attempt.provider,
    requestedModel: ctx.requestedModel,
    routedModel: attempt.routedModel,
    nativeModel: attempt.nativeModel,

    sessionId: ctx.sessionId,
    project: ctx.project,
    machine: ctx.machine,
    agentId: ctx.agentId,
    ...(ctx.clientKey ? { clientKey: ctx.clientKey } : {}),

    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    // Unreported cache categories are 0 when the usage is known, null when the
    // whole usage is unknown.
    cacheReadTokens: unknown ? null : (tokens.cacheReadTokens ?? 0),
    cacheWriteShortTokens: unknown ? null : (tokens.cacheWriteShortTokens ?? 0),
    cacheWriteLongTokens: unknown ? null : (tokens.cacheWriteLongTokens ?? 0),
    reasoningTokens: tokens.reasoningTokens,
    ...(tokens.subInferences && tokens.subInferences.length > 0
      ? { subInferences: tokens.subInferences.map((s) => ({ ...s })) }
      : {}),

    success: input.success,
    outcome: input.outcome,
    httpStatus: input.httpStatus,
    providerRequestId: input.providerRequestId,
    providerResponseId: input.providerResponseId,
    stopReason: input.stopReason,
    serviceTier: input.serviceTier,

    latencyMs: attempt.latencyMs,
    timeToFirstTokenMs: attempt.timeToFirstTokenMs,
    streaming: input.streaming,
    toolCallCount: input.toolCallCount ?? 0,

    routing: {
      policy: attempt.routing.policy,
      reason: attempt.routing.reason,
      attemptIndex: attempt.attemptIndex,
      fallbackFrom: attempt.routing.fallbackFrom,
      fallbackTrigger: attempt.routing.fallbackTrigger,
      accountLabel: attempt.routing.accountLabel,
      credentialClass: attempt.routing.credentialClass,
      eligibilityExclusions: attempt.routing.eligibilityExclusions,
    },

    provenance: input.provenance,
    costEstimateUsd: input.costEstimateUsd,
    extra: buildExtra(input),
  };
}

/**
 * Input tokens excluding cache reads.
 *
 * The canonical event keeps each provider's own counts. Anthropic's format
 * reports `input_tokens` without cache reads and writes, so its categories add
 * up; Claude on Vertex and Bedrock answers in that format too (Task 143).
 * Every other hop (OpenAI, Z.ai, Google, other Bedrock models and
 * OpenAI-compatible providers) reports cached tokens as part of the prompt
 * count.
 * Anything that prices the categories separately (local budgets, Tokemetry's
 * ingest) needs the uncached count, or cached tokens are billed twice (Q9).
 *
 * @param provider - The canonical provider id.
 * @param model - The model as the provider was asked for it.
 * @param inputTokens - The provider-reported input count.
 * @param cacheReadTokens - The provider-reported cache reads.
 * @returns The uncached input count, never below zero.
 */
export function uncachedInputTokens(
  provider: string,
  model: string,
  inputTokens: number,
  cacheReadTokens: number,
): number {
  return speaksAnthropicMessages(provider, model)
    ? inputTokens
    : Math.max(0, inputTokens - cacheReadTokens);
}
