/**
 * Server-side sub-inferences (Task 32.4; PRD v2.3 section 9.1, errata E-02).
 *
 * With the beta advisor tool, Anthropic reports `usage.iterations[]`. The
 * top-level usage is the executor's tokens only (the sum of the `message`
 * iterations); each `advisor_message` iteration is billed at its own model's
 * rate. So the billed total is executor plus advisor iterations, never the top
 * level plus every iteration.
 */

import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { extractAnthropicUsage } from '../../src/providers/anthropic/adapter.js';
import {
  observeVerbatimStream,
  type StreamCompletion,
} from '../../src/gateway/stream-pipeline.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import {
  BudgetManager,
  estimateEventCost,
} from '../../src/ops/budget/budget.js';
import { fixedPricing, inOut, snapshotOf } from '../ops/pricing-fixture.js';

// Executor sonnet at $3/$15, advisor opus at $5/$25 per 1M tokens.
const PRICES = snapshotOf([
  ...inOut('anthropic', 'claude-sonnet-4-5', 3, 15),
  ...inOut('anthropic', 'claude-opus-4-6', 5, 25),
]);
import type { CanonicalUsageEvent } from '../../src/lifecycle/usage-event.js';

// The example response from the advisor-tool documentation.
const ADVISOR_USAGE = {
  input_tokens: 1760,
  cache_read_input_tokens: 412,
  cache_creation_input_tokens: 0,
  output_tokens: 531,
  iterations: [
    {
      type: 'message',
      input_tokens: 412,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 89,
    },
    {
      type: 'advisor_message',
      model: 'claude-opus-4-6',
      input_tokens: 823,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      output_tokens: 1612,
    },
    {
      type: 'message',
      input_tokens: 1348,
      cache_read_input_tokens: 412,
      cache_creation_input_tokens: 0,
      output_tokens: 442,
    },
  ],
};

const ADVISOR = {
  model: 'claude-opus-4-6',
  inputTokens: 823,
  outputTokens: 1612,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
};

describe('advisor iterations', () => {
  it('keeps executor counts top-level and lists advisor iterations apart', () => {
    const usage = extractAnthropicUsage({ usage: ADVISOR_USAGE });
    // Not 1760 + 412 + 823 + 1348: the message iterations ARE the top level.
    expect(usage?.inputTokens).toBe(1760);
    expect(usage?.outputTokens).toBe(531);
    expect(usage?.subInferences).toEqual([ADVISOR]);
  });

  it('sums several advisor iterations on the same model', () => {
    const usage = extractAnthropicUsage({
      usage: {
        ...ADVISOR_USAGE,
        iterations: [
          ...ADVISOR_USAGE.iterations,
          {
            type: 'advisor_message',
            model: 'claude-opus-4-6',
            input_tokens: 7,
            output_tokens: 3,
          },
        ],
      },
    });
    expect(usage?.subInferences).toEqual([
      { ...ADVISOR, inputTokens: 830, outputTokens: 1615 },
    ]);
  });

  it('reports no sub-inferences without iterations', () => {
    const usage = extractAnthropicUsage({
      usage: { input_tokens: 5, output_tokens: 6 },
    });
    expect(usage?.subInferences).toBeUndefined();
  });

  it('reads advisor iterations from the stream message_delta', async () => {
    const registry = buildProviderRegistry({
      env: { ANTHROPIC_API_KEY: 'k' } as NodeJS.ProcessEnv,
    });
    const body =
      `event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: { id: 'm', usage: { input_tokens: 412, output_tokens: 1 } },
      })}\n\n` +
      `event: message_delta\ndata: ${JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn' },
        usage: ADVISOR_USAGE,
      })}\n\n` +
      'event: message_stop\ndata: {"type":"message_stop"}\n\n';
    let done: StreamCompletion | undefined;
    for await (const _ of observeVerbatimStream(
      (async function* () {
        yield body;
      })(),
      {
        adapter: registry.get('anthropic'),
        protocol: 'anthropic',
        onComplete: (r) => {
          done = r;
        },
      },
    )) {
      // drain
    }
    expect(done?.usage.inputTokens).toBe(1760);
    expect(done?.usage.subInferences).toEqual([ADVISOR]);
  });
});

describe('advisor pricing', () => {
  const event = {
    provider: 'anthropic',
    nativeModel: 'claude-sonnet-4-5',
    inputTokens: 1_000_000,
    outputTokens: 0,
    costEstimateUsd: undefined,
    subInferences: [
      {
        model: 'claude-opus-4-6',
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
    ],
  } as unknown as CanonicalUsageEvent;

  it('prices each advisor iteration at the advisor model', () => {
    // $3 executor (sonnet input) + $5 advisor (opus input).
    expect(estimateEventCost(event, PRICES)).toBeCloseTo(8, 6);
  });

  it('is unpriced when the advisor model has no price (Task 25)', () => {
    const onlyExecutor = snapshotOf(
      inOut('anthropic', 'claude-sonnet-4-5', 3, 15),
    );
    expect(estimateEventCost(event, onlyExecutor)).toBeUndefined();
  });

  it('charges the budget for the advisor share', () => {
    const m = new BudgetManager(
      {
        enabled: true,
        dailyUsd: 100,
        hourlyUsd: 100,
        perRequestUsd: 100,
        onBreach: 'warn',
      } as never,
      {
        database: new Database(':memory:'),
        now: () => 0,
        pricing: fixedPricing(PRICES),
      },
    );
    m.recordEvent(event);
    expect(m.getStatus().dailySpend).toBeCloseTo(8, 6);
  });
});
