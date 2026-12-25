/**
 * Usage events and what is recorded about a request's outcome (Task 108;
 * moved out of the Gateway class unchanged).
 *
 * One logical-request event per request and one attempt event per
 * superseded hop go to the local sinks and to the Tokemetry outbox. A
 * streamed answer is accounted when its stream ends, not when its headers
 * arrive (Task 104). Request and response content reaches only the local
 * content buffer, and only when content logging is on.
 */

import { CooldownManager, type CooldownTarget } from '../routing/index.js';
import { DEFAULT_LIABILITY_SETTINGS } from '../ops/budget/liability.js';
import { type GatewayDeps, type StreamFailure } from './server.js';
import { categoryToTerminalState } from './error-categories.js';
import { type ProviderUsage } from '../providers/types.js';
import { redactString } from '../config/redact.js';
import { RequestContext, buildUsageEvent } from '../lifecycle/index.js';
import { type StreamCompletion, type StreamEnd } from './stream-pipeline.js';
import { type UsageProvenance } from '../lifecycle/usage-event.js';

/** Emits a request's usage events and settles the hop that answered. */
export class Telemetry {
  private exportFailing = false;

  constructor(
    private readonly deps: GatewayDeps,
    private readonly cooldown: CooldownManager,
  ) {}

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
    const eventInput: Parameters<typeof buildUsageEvent>[0] = {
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
      // Task 118: the request's fingerprint, for cache-health causes.
      ...(ctx.promptShape ? { extra: { promptShape: ctx.promptShape } } : {}),
    };
    let event: ReturnType<typeof buildUsageEvent>;
    try {
      event = buildUsageEvent(eventInput);
    } catch {
      // A provider's impossible token count (negative, or no number) is
      // unknown usage (Task 143). It used to fail a request that was answered.
      event = buildUsageEvent({
        ...eventInput,
        tokens: { inputTokens: null, outputTokens: null },
        provenance: 'uncertain',
      });
    }
    try {
      if (kind === 'attempt') {
        this.deps.sinks?.emitAttemptFinal(event);
      } else {
        this.deps.sinks?.emitLogicalRequestFinal(event);
      }
    } catch {
      // telemetry is best-effort and must never affect the response
    }
    if (input.skipExport || !this.deps.outbox) {
      return;
    }
    try {
      this.deps.outbox.enqueue(event);
      this.exportFailing = false;
    } catch (err) {
      // Not the request's problem, but the event is lost to Tokemetry, so it
      // is said (Task 143): once, until an event is stored again.
      if (!this.exportFailing) {
        this.exportFailing = true;
        process.stderr.write(
          `[gateway] tokemetry: an event could not be stored for export: ${redactString(String(err))}\n`,
        );
      }
    }
  }

  /** Emit the terminal event for a logical request (winner or final error). */
  emit(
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

  /** Emit an event for a non-winning (superseded) fallback attempt. */
  emitAttempt(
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
  settleHop(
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
  emitOnStreamEnd(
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
  captureContent(
    logicalRequestId: string,
    request: unknown,
    response: unknown,
  ): void {
    if (!this.deps.config.contentLog.enabled) {
      return;
    }
    this.deps.contentBuffer?.record(logicalRequestId, request, response);
  }
}
