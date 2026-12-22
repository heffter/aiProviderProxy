/**
 * Stream usage counters (Task 32.2; PRD v2.3 section 6.2).
 *
 * A streamed response must report the same usage categories as a buffered one:
 * cache writes split by TTL (5m / 1h) and reasoning tokens, not only input,
 * output and cache reads.
 */

import { describe, it, expect } from 'vitest';
import {
  observeVerbatimStream,
  type StreamCompletion,
} from '../../src/gateway/stream-pipeline.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import type { UpstreamProtocol } from '../../src/providers/types.js';

const registry = buildProviderRegistry({
  env: { ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k' } as NodeJS.ProcessEnv,
});

function sse(events: Array<[string | undefined, unknown]>): string {
  return events
    .map(([name, data]) =>
      name
        ? `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
        : `data: ${JSON.stringify(data)}\n\n`,
    )
    .join('');
}

async function observe(
  provider: string,
  protocol: UpstreamProtocol,
  body: string,
): Promise<StreamCompletion> {
  let done: StreamCompletion | undefined;
  async function* chunks(): AsyncIterable<string> {
    // Split mid-frame to make sure reassembly does not matter.
    const mid = Math.floor(body.length / 2);
    yield body.slice(0, mid);
    yield body.slice(mid);
  }
  for await (const _ of observeVerbatimStream(chunks(), {
    adapter: registry.get(provider),
    protocol,
    onComplete: (r) => {
      done = r;
    },
  })) {
    // drain
  }
  if (!done) throw new Error('no completion');
  return done;
}

describe('stream usage counters', () => {
  it('keeps Anthropic cache writes split by TTL', async () => {
    const body = sse([
      [
        'message_start',
        {
          type: 'message_start',
          message: {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            content: [],
            usage: {
              input_tokens: 10,
              output_tokens: 1,
              cache_read_input_tokens: 100,
              cache_creation_input_tokens: 70,
              cache_creation: {
                ephemeral_5m_input_tokens: 50,
                ephemeral_1h_input_tokens: 20,
              },
            },
          },
        },
      ],
      [
        'message_delta',
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 42 },
        },
      ],
      ['message_stop', { type: 'message_stop' }],
    ]);
    const { usage } = await observe('anthropic', 'anthropic', body);
    expect(usage.inputTokens).toBe(10);
    expect(usage.outputTokens).toBe(42);
    expect(usage.cacheReadTokens).toBe(100);
    expect(usage.cacheWriteShortTokens).toBe(50);
    expect(usage.cacheWriteLongTokens).toBe(20);
  });

  it('attributes an aggregate-only Anthropic cache write to the 5m bucket', async () => {
    const body = sse([
      [
        'message_start',
        {
          type: 'message_start',
          message: {
            id: 'msg_2',
            usage: {
              input_tokens: 5,
              output_tokens: 1,
              cache_creation_input_tokens: 30,
            },
          },
        },
      ],
      [
        'message_delta',
        { type: 'message_delta', delta: {}, usage: { output_tokens: 7 } },
      ],
      ['message_stop', { type: 'message_stop' }],
    ]);
    const { usage } = await observe('anthropic', 'anthropic', body);
    expect(usage.cacheWriteShortTokens).toBe(30);
    expect(usage.cacheWriteLongTokens).toBe(0);
  });

  it('keeps reasoning tokens from a Chat Completions stream', async () => {
    const body =
      sse([
        [
          undefined,
          {
            id: 'c1',
            object: 'chat.completion.chunk',
            choices: [],
            usage: {
              prompt_tokens: 9,
              completion_tokens: 30,
              prompt_tokens_details: { cached_tokens: 4 },
              completion_tokens_details: { reasoning_tokens: 21 },
            },
          },
        ],
      ]) + 'data: [DONE]\n\n';
    const { usage } = await observe('openai', 'openai_chat', body);
    expect(usage.inputTokens).toBe(9);
    expect(usage.outputTokens).toBe(30);
    expect(usage.cacheReadTokens).toBe(4);
    expect(usage.reasoningTokens).toBe(21);
  });

  it('keeps reasoning tokens from a Responses stream', async () => {
    const body = sse([
      [
        'response.completed',
        {
          type: 'response.completed',
          response: {
            id: 'resp_1',
            usage: {
              input_tokens: 11,
              output_tokens: 40,
              input_tokens_details: { cached_tokens: 3 },
              output_tokens_details: { reasoning_tokens: 25 },
            },
          },
        },
      ],
    ]);
    const { usage } = await observe('openai', 'openai_responses', body);
    expect(usage.inputTokens).toBe(11);
    expect(usage.outputTokens).toBe(40);
    expect(usage.cacheReadTokens).toBe(3);
    expect(usage.reasoningTokens).toBe(25);
  });
});
