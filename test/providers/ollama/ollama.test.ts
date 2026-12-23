/**
 * Unit tests for the Ollama adapter and translation (AIPP-8, 8.4).
 */

import { describe, it, expect } from 'vitest';
import { assertAdapterConformance } from '../conformance.js';
import {
  createOllamaAdapter,
  extractOllamaUsage,
  classifyOllamaError,
} from '../../../src/providers/ollama/adapter.js';
import { chatToAnthropicStream } from '../../../src/gateway/stream-pipeline.js';
import type { StreamCompletion } from '../../../src/gateway/stream-pipeline.js';
import {
  translateChatToOllama,
  ollamaResponseToChat,
  ollamaChunkToChat,
  ollamaFinishToChat,
} from '../../../src/providers/ollama/translate.js';

const seqIdGen = () => {
  let n = 0;
  return () => `id${(n += 1)}`;
};
const fixedNow = () => 1_700_000_000_000;

function adapter() {
  return createOllamaAdapter({ genId: seqIdGen(), now: fixedNow });
}

describe('adapter conformance', () => {
  it('satisfies the ProviderAdapter contract', () => {
    assertAdapterConformance(adapter());
    expect(adapter().id).toBe('ollama');
    expect(adapter().upstreamProtocols).toEqual(['ollama']);
    expect(adapter().resolveBaseUrl()).toBe('http://127.0.0.1:11434');
  });
});

describe('chatToOllamaRequest', () => {
  it('maps messages and moves sampling under options', () => {
    const body = translateChatToOllama({
      model: 'llama3.1',
      messages: [
        { role: 'system', content: 'be terse' },
        { role: 'user', content: 'hi' },
      ],
      max_tokens: 64,
      temperature: 0.5,
      top_p: 0.9,
    }).body;
    expect(body.messages).toEqual([
      { role: 'system', content: 'be terse' },
      { role: 'user', content: 'hi' },
    ]);
    expect(body.options).toEqual({
      num_predict: 64,
      temperature: 0.5,
      top_p: 0.9,
    });
  });

  it('parses assistant tool_call arguments into objects for Ollama', () => {
    const body = translateChatToOllama({
      model: 'llama3.1',
      messages: [
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'c1',
              type: 'function',
              function: { name: 'get_time', arguments: '{"tz":"UTC"}' },
            },
          ],
        },
      ],
    }).body;
    expect(body.messages[0].tool_calls).toEqual([
      { function: { name: 'get_time', arguments: { tz: 'UTC' } } },
    ]);
  });
});

describe('ollama response translation', () => {
  it('maps message + eval counts to a chat.completion', () => {
    const chat = ollamaResponseToChat(
      {
        model: 'llama3.1',
        message: { role: 'assistant', content: 'Hello.' },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 6,
        eval_count: 2,
      },
      'llama3.1',
      'chatcmpl-x',
      1_700_000_004,
    );
    expect(chat).toEqual({
      id: 'chatcmpl-x',
      object: 'chat.completion',
      created: 1_700_000_004,
      model: 'llama3.1',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'Hello.' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 6, completion_tokens: 2, total_tokens: 8 },
    });
  });

  it('maps tool_calls (object args -> JSON string) with a tool_calls finish', () => {
    const chat = ollamaResponseToChat(
      {
        model: 'llama3.1',
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            { function: { name: 'get_time', arguments: { tz: 'UTC' } } },
          ],
        },
        done: true,
      },
      'llama3.1',
      'id',
      1,
    );
    const choice = (chat.choices as Array<Record<string, unknown>>)[0];
    expect(choice.finish_reason).toBe('tool_calls');
    expect(
      (
        choice.message as {
          tool_calls: Array<{ function: { arguments: string } }>;
        }
      ).tool_calls[0].function.arguments,
    ).toBe('{"tz":"UTC"}');
  });

  it('maps done_reason length to finish length', () => {
    expect(ollamaFinishToChat('length')).toBe('length');
    expect(ollamaFinishToChat(undefined)).toBe('stop');
  });
});

describe('adapter serialize/parse/stream/classify', () => {
  it('serializes to /api/chat', () => {
    const req = adapter().serializeRequest({
      model: 'llama3.1',
      stream: false,
      body: { messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(req.url).toBe('http://127.0.0.1:11434/api/chat');
    const parsed = JSON.parse(req.body ?? '{}');
    expect(parsed.model).toBe('llama3.1');
    expect(parsed.stream).toBe(false);
  });

  it('parseResponse yields a chat.completion with usage', () => {
    const parsed = adapter().parseResponse({
      status: 200,
      headers: {},
      body: JSON.stringify({
        model: 'llama3.1',
        message: { role: 'assistant', content: 'hi' },
        done: true,
        prompt_eval_count: 3,
        eval_count: 1,
      }),
    });
    expect((parsed.body as { object: string }).object).toBe('chat.completion');
    expect(parsed.usage).toEqual({ inputTokens: 3, outputTokens: 1 });
    expect(parsed.stopReason).toBe('stop');
  });

  it('parseStreamEvent translates NDJSON lines to chat chunks', () => {
    const events = adapter().parseStreamEvent(
      '{"message":{"role":"assistant","content":"He"},"done":false}\n' +
        '{"message":{"role":"assistant","content":"llo"},"done":false}\n' +
        '{"message":{"role":"assistant","content":""},"done":true,"done_reason":"stop"}\n',
    );
    expect(events).toHaveLength(3);
    expect(
      (events[0].data as { choices: Array<{ delta: { content: string } }> })
        .choices[0].delta.content,
    ).toBe('He');
    expect(
      (events[2].data as { choices: Array<{ finish_reason: string }> })
        .choices[0].finish_reason,
    ).toBe('stop');
  });

  it('keeps a streamed tool call and the final token counts (Task 98)', () => {
    const events = adapter().parseStreamEvent(
      '{"message":{"role":"assistant","content":"","tool_calls":[' +
        '{"function":{"name":"Read","arguments":{"path":"a.ts"}}},' +
        '{"function":{"name":"Grep","arguments":{"q":"x"}}}]},"done":false}\n' +
        '{"message":{"role":"assistant","content":""},"done":true,' +
        '"done_reason":"stop","prompt_eval_count":40,"eval_count":12}\n',
    );
    const first = events[0].data as {
      choices: Array<{ delta: { tool_calls: unknown[] }; finish_reason: null }>;
      usage?: unknown;
    };
    expect(first.choices[0].delta.tool_calls).toEqual([
      {
        index: 0,
        id: 'call_id1',
        type: 'function',
        function: { name: 'Read', arguments: '{"path":"a.ts"}' },
      },
      {
        index: 1,
        id: 'call_id2',
        type: 'function',
        function: { name: 'Grep', arguments: '{"q":"x"}' },
      },
    ]);
    expect(first.usage).toBeUndefined();
    expect((events[1].data as { usage: unknown }).usage).toEqual({
      prompt_tokens: 40,
      completion_tokens: 12,
      total_tokens: 52,
    });
  });

  it('streams an Ollama tool call to Claude Code as tool_use, with usage', async () => {
    async function* lines(): AsyncIterable<string> {
      yield '{"message":{"role":"assistant","content":"","tool_calls":[' +
        '{"function":{"name":"Read","arguments":{"path":"a.ts"}}}]},"done":false}\n';
      yield '{"message":{"role":"assistant","content":""},"done":true,' +
        '"done_reason":"stop","prompt_eval_count":40,"eval_count":12}\n';
    }
    let done: StreamCompletion | undefined;
    const out: string[] = [];
    for await (const s of chatToAnthropicStream(lines(), {
      adapter: adapter(),
      model: 'qwen3',
      onComplete: (c) => {
        done = c;
      },
    })) {
      out.push(s);
    }
    const events = out
      .join('')
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => JSON.parse(l.slice(6)) as Record<string, unknown>);
    const start = events.find(
      (e) =>
        e.type === 'content_block_start' &&
        (e.content_block as { type: string }).type === 'tool_use',
    ) as { content_block: { name: string } } | undefined;
    expect(start?.content_block.name).toBe('Read');
    const stop = events.find((e) => e.type === 'message_delta') as {
      delta: { stop_reason: string };
    };
    expect(stop.delta.stop_reason).toBe('tool_use');
    expect(done?.usage).toMatchObject({ inputTokens: 40, outputTokens: 12 });
  });

  it('ollamaChunkToChat ignores blank/invalid lines', () => {
    expect(ollamaChunkToChat('')).toBeNull();
    expect(ollamaChunkToChat('not json')).toBeNull();
  });

  it('classifies errors and extracts usage', () => {
    expect(classifyOllamaError({ status: 503 })).toBe('provider_overloaded');
    expect(
      classifyOllamaError({
        cause: Object.assign(new Error(), { name: 'AbortError' }),
      }),
      // The gateway tells a client hang-up apart itself; an abort reaching
      // the adapter is the gateway's own request timeout (Task 98).
    ).toBe('provider_timeout');
    expect(classifyOllamaError({ status: 502 })).toBe('provider_overloaded');
    expect(classifyOllamaError({ status: 504 })).toBe('provider_timeout');
    expect(classifyOllamaError({ status: 408 })).toBe('provider_timeout');
    expect(classifyOllamaError({ cause: new Error('ECONNREFUSED') })).toBe(
      'provider_connection_error',
    );
    expect(extractOllamaUsage({ prompt_eval_count: 5, eval_count: 2 })).toEqual(
      { inputTokens: 5, outputTokens: 2 },
    );
  });
});
