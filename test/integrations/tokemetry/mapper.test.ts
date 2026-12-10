/**
 * Unit tests for the canonical-to-ingest mapper (epic AIPP-5, subtask 5.2).
 */

import { describe, it, expect } from 'vitest';
import {
  dedupeByEventId,
  mapToIngest,
} from '../../../src/integrations/tokemetry/mapper.js';
import type { IngestEvent } from '../../../src/integrations/tokemetry/mapper.js';
import type { CanonicalUsageEvent } from '../../../src/lifecycle/usage-event.js';

function canonical(
  overrides: Partial<CanonicalUsageEvent> = {},
): CanonicalUsageEvent {
  return {
    schemaVersion: 1,
    eventId: 'req_provider_1',
    logicalRequestId: 'l',
    attemptId: 'a',
    eventKind: 'attempt',
    finality: 'final',
    sequence: 0,
    timestampStarted: '2026-01-01T00:00:00.000Z',
    timestampCompleted: '2026-01-01T00:00:01.000Z',
    clientProtocol: 'anthropic_messages',
    upstreamProtocol: 'anthropic',
    provider: 'anthropic',
    requestedModel: 'claude-sonnet-4',
    routedModel: 'claude-sonnet-4',
    nativeModel: 'claude-sonnet-4-20250514',
    sessionId: 'sess-1',
    project: 'my-secret-project',
    inputTokens: 100,
    outputTokens: 25,
    cacheReadTokens: 7,
    cacheWriteShortTokens: 1024,
    cacheWriteLongTokens: 2048,
    reasoningTokens: 5,
    success: true,
    outcome: 'success',
    httpStatus: 200,
    serviceTier: 'standard',
    latencyMs: 1200,
    timeToFirstTokenMs: 300,
    streaming: true,
    toolCallCount: 2,
    routing: { attemptIndex: 0 },
    provenance: 'observed',
    costEstimateUsd: 0.0031,
    extra: {},
    ...overrides,
  } as CanonicalUsageEvent;
}

describe('mapToIngest', () => {
  const ingest = mapToIngest(canonical(), {
    machine: 'workstation',
    proxyVersion: '2.0.0',
    project: { mode: 'raw' },
  });

  it('maps the v2 usage-event fields (event_id = provider request id)', () => {
    expect(ingest).toMatchObject({
      schema_version: 2,
      event_id: 'req_provider_1',
      event_kind: 'attempt',
      finality: 'final',
      sequence: 0,
      provider: 'anthropic',
      native_model: 'claude-sonnet-4-20250514',
      requested_model: 'claude-sonnet-4',
      routed_model: 'claude-sonnet-4',
      machine: 'workstation',
      session_id: 'sess-1',
      ts_started: '2026-01-01T00:00:00.000Z',
      ts_completed: '2026-01-01T00:00:01.000Z',
      input_tokens: 100,
      output_tokens: 25,
      cache_read_tokens: 7,
      cache_write_short_tokens: 1024,
      cache_write_long_tokens: 2048,
      reasoning_tokens: 5,
      success: true,
      outcome: 'success',
      http_status: 200,
      service_tier: 'standard',
      streaming: true,
      latency_ms: 1200,
      time_to_first_token_ms: 300,
      tool_call_count: 2,
      provenance: 'local_estimate',
      source: { type: 'gateway', name: 'aiproviderproxy', version: '2.0.0' },
      routing: { attempt_index: 0 },
    });
  });

  it('keeps the wire numeric for uncertain usage and flags it (Task 32)', () => {
    // Tokemetry counters are non-negative ints with no null and no
    // "unknown" provenance, so the wire stays as before; the honest
    // provenance travels under the gateway namespace (OQ-003).
    const wire = mapToIngest(
      canonical({
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteShortTokens: null,
        cacheWriteLongTokens: null,
        provenance: 'uncertain',
        costEstimateUsd: undefined,
      }),
    );
    expect(wire.input_tokens).toBe(0);
    expect(wire.output_tokens).toBe(0);
    expect(wire.cache_read_tokens).toBe(0);
    expect(wire.provenance).toBe('local_estimate');
    expect(wire.extra.gateway.usage_provenance).toBe('uncertain');
    expect(wire.extra.gateway.usage_uncertain).toBe(true);
  });

  it('marks known usage as not uncertain on the wire (Task 32)', () => {
    expect(ingest.extra.gateway.usage_provenance).toBe('observed');
    expect(ingest.extra.gateway.usage_uncertain).toBe(false);
  });

  it('exports the credential class under the gateway namespace (Task 33)', () => {
    const wire = mapToIngest(
      canonical({
        routing: { attemptIndex: 0, credentialClass: 'subscription' },
      }),
    );
    expect(wire.extra.gateway.credential_class).toBe('subscription');
  });

  it('exports advisor sub-inferences under the gateway namespace (Task 32.4)', () => {
    const wire = mapToIngest(
      canonical({
        inputTokens: 100,
        outputTokens: 20,
        subInferences: [
          {
            model: 'claude-opus-4-6',
            inputTokens: 823,
            outputTokens: 1612,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        ],
      }),
    );
    // The top-level counters stay the executor's; Tokemetry has no per-model
    // split inside one event, so the advisor share travels as diagnostics.
    expect(wire.input_tokens).toBe(100);
    expect(wire.output_tokens).toBe(20);
    expect(wire.extra.gateway.sub_inferences).toEqual([
      {
        model: 'claude-opus-4-6',
        input_tokens: 823,
        output_tokens: 1612,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
      },
    ]);
    expect(ingest.extra.gateway).not.toHaveProperty('sub_inferences');
  });

  it('never sends cost_usd; puts the estimate under the gateway namespace', () => {
    expect(ingest).not.toHaveProperty('cost_usd');
    expect(ingest).not.toHaveProperty('observed_cost');
    expect(ingest.extra.gateway).toMatchObject({
      cost_estimate_usd: 0.0031,
      client_protocol: 'anthropic_messages',
      upstream_protocol: 'anthropic',
    });
  });

  it('is content-free and does not leak the raw project under the default mode', () => {
    // Default project mode is hash, so the raw name never leaves the machine.
    const clean = mapToIngest(canonical(), { machine: 'workstation' });
    expect(JSON.stringify(clean)).not.toContain('my-secret-project');
    const contentKeys = [
      'messages',
      'content',
      'prompt',
      'system',
      'tools',
      'choices',
      'input',
    ];
    for (const key of contentKeys) {
      expect(clean, key).not.toHaveProperty(key);
      expect(clean.extra.gateway, `extra.gateway.${key}`).not.toHaveProperty(
        key,
      );
    }
  });
});

describe('uncached input on the wire (Q9)', () => {
  // Tokemetry prices input_tokens and cache_read_tokens separately, so
  // input_tokens must exclude cache reads. Anthropic already reports it that
  // way; OpenAI-format providers report cached tokens inside the prompt count.
  const cfg = { proxyVersion: '2.0.0', project: { mode: 'omit' as const } };

  it.each(['openai', 'zai', 'bedrock', 'google'])(
    'subtracts cache reads from %s input',
    (provider) => {
      const e = mapToIngest(
        canonical({ provider, inputTokens: 1000, cacheReadTokens: 900 }),
        cfg,
      );
      expect(e.input_tokens).toBe(100);
      expect(e.cache_read_tokens).toBe(900);
    },
  );

  it('keeps Anthropic input as reported (already uncached)', () => {
    const e = mapToIngest(
      canonical({ inputTokens: 1000, cacheReadTokens: 900 }),
      cfg,
    );
    expect(e.input_tokens).toBe(1000);
  });

  it('never goes below zero and keeps unknown usage at 0', () => {
    expect(
      mapToIngest(
        canonical({ provider: 'openai', inputTokens: 5, cacheReadTokens: 9 }),
        cfg,
      ).input_tokens,
    ).toBe(0);
    expect(
      mapToIngest(
        canonical({
          provider: 'openai',
          inputTokens: null,
          cacheReadTokens: null,
          provenance: 'uncertain',
        }),
        cfg,
      ).input_tokens,
    ).toBe(0);
  });
});

describe('project modes', () => {
  it('omit -> no project; hash -> hashed; alias -> configured value', () => {
    expect(
      mapToIngest(canonical(), { project: { mode: 'omit' } }).project,
    ).toBeUndefined();
    expect(
      mapToIngest(canonical(), { project: { mode: 'hash' } }).project,
    ).toMatch(/^sha256:[0-9a-f]{16}$/);
    expect(
      mapToIngest(canonical(), { project: { mode: 'alias', value: 'team-x' } })
        .project,
    ).toBe('team-x');
    expect(mapToIngest(canonical(), { project: { mode: 'raw' } }).project).toBe(
      'my-secret-project',
    );
  });

  it('defaults to hashing the project so raw names do not leak', () => {
    expect(mapToIngest(canonical()).project).toMatch(/^sha256:/);
  });
});

describe('dedupeByEventId (cross-source keep-max)', () => {
  it('keeps the highest sequence / final event per event_id', () => {
    const mk = (seq: number, finality: IngestEvent['finality']): IngestEvent =>
      mapToIngest(canonical({ sequence: seq, finality }), {
        project: { mode: 'omit' },
      });
    const deduped = dedupeByEventId([
      mk(0, 'snapshot'),
      mk(1, 'snapshot'),
      mk(1, 'final'),
    ]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]).toMatchObject({ sequence: 1, finality: 'final' });
  });
});
