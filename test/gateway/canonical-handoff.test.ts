/**
 * Task 110: a provider that writes its own protocol (Gemini, Ollama) is
 * handed the client's request in the canonical model, not a chat body made
 * from it. Seen from outside: what a chat body cannot carry, and Gemini
 * can, now arrives.
 */

import { describe, it, expect } from 'vitest';
import {
  createGateway,
  type GatewayRequest,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig } from '../../src/config/index.js';
import type { Transport, TransportRequest } from '../../src/providers/types.js';
import { attestNoTraining } from '../helpers/content-use.js';

const env = { GOOGLE_API_KEY: 'google-envkey' } as NodeJS.ProcessEnv;

const geminiOk = {
  candidates: [
    { content: { parts: [{ text: 'Hi from Gemini.' }] }, finishReason: 'STOP' },
  ],
  usageMetadata: {
    promptTokenCount: 8,
    candidatesTokenCount: 3,
    totalTokenCount: 11,
  },
};

function harness() {
  const sent: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    sent.push(req);
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(geminiOk),
    };
  };
  const gateway = createGateway({
    config: attestNoTraining(defaultConfig()),
    registry: buildProviderRegistry({ env }),
    transport,
    sleep: async () => undefined,
  });
  return { gateway, sent };
}

function post(url: string, body: Record<string, unknown>): GatewayRequest {
  return {
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  };
}

const STOPS = ['a', 'b', 'c', 'd', 'e'];

describe('Messages to Gemini', () => {
  it('sends all five stop strings and declares nothing for them', async () => {
    const { gateway, sent } = harness();
    const res = await gateway.handle(
      post('/v1/messages', {
        model: 'gemini-2.5-pro',
        max_tokens: 16,
        system: 'be brief',
        messages: [{ role: 'user', content: 'hi' }],
        stop_sequences: STOPS,
      }),
    );
    expect(res.status, String(res.body)).toBe(200);
    expect(sent).toHaveLength(1);
    const body = JSON.parse(sent[0].body ?? '{}') as {
      contents: unknown;
      systemInstruction: unknown;
      generationConfig: { stopSequences: string[]; maxOutputTokens: number };
    };
    expect(body.contents).toEqual([{ role: 'user', parts: [{ text: 'hi' }] }]);
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'be brief' }] });
    // A chat body carries four at most; before, the fifth was cut on the
    // way through one.
    expect(body.generationConfig.stopSequences).toEqual(STOPS);
    expect(body.generationConfig.maxOutputTokens).toBe(16);
    expect(String(res.headers['x-aipp-transform'])).not.toContain('truncated');
  });

  it('declares what Gemini has no place for under the Messages names', async () => {
    const { gateway } = harness();
    const res = await gateway.handle(
      post('/v1/messages', {
        model: 'gemini-2.5-pro',
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }],
        stop_sequences: [...STOPS, 'f'],
        top_k: 4,
      }),
    );
    expect(res.status, String(res.body)).toBe(200);
    const declared = String(res.headers['x-aipp-transform']);
    expect(declared).toContain('stop_sequences(truncated)');
    expect(declared).toContain('top_k(dropped)');
  });
});

describe('Responses to Gemini', () => {
  it('writes the function calls of one turn from the Responses items', async () => {
    const { gateway, sent } = harness();
    const res = await gateway.handle(
      post('/v1/responses', {
        model: 'gemini-2.5-pro',
        input: [
          { role: 'user', content: 'compare' },
          { type: 'function_call', call_id: 'a', name: 'f', arguments: '{}' },
          { type: 'function_call', call_id: 'b', name: 'g', arguments: '{}' },
          { type: 'function_call_output', call_id: 'b', output: 'B' },
          { type: 'function_call_output', call_id: 'a', output: 'A' },
        ],
        reasoning: { effort: 'low' },
      }),
    );
    expect(res.status, String(res.body)).toBe(200);
    const body = JSON.parse(sent[0].body ?? '{}') as {
      contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    };
    expect(body.contents.map((c) => c.role)).toEqual(['user', 'model', 'user']);
    // The results stand in the order of the calls, as Gemini pairs them.
    expect(
      body.contents[2].parts.map(
        (p) => (p.functionResponse as { name: string }).name,
      ),
    ).toEqual(['f', 'g']);
    expect(String(res.headers['x-aipp-transform'])).toContain(
      'reasoning.effort(dropped)',
    );
  });
});
