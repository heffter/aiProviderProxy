/**
 * Unit tests for Chat <-> Anthropic translation and the two legacy fixes
 * (cache tokens preserved; thinking diagnosed, not dropped) (AIPP-8, 8.2).
 */

import { describe, it, expect } from 'vitest';
import { parseChatRequest } from '../../../src/protocols/openai-chat/request.js';
import {
  translateChatRequest,
  anthropicResponseToChat,
  anthropicStopToChatFinish,
  collectThinkingDiagnostics,
} from '../../../src/protocols/openai-chat/translate.js';

function parse(body: Record<string, unknown>) {
  const res = parseChatRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    ...body,
  });
  if (!res.ok) {
    throw new Error(`unexpected parse failure: ${res.error.error.message}`);
  }
  return res.request;
}

describe('chatToAnthropicRequest', () => {
  it('hoists system/developer messages into the system field', () => {
    const body = translateChatRequest(
      parse({
        messages: [
          { role: 'system', content: 'be terse' },
          { role: 'developer', content: 'and precise' },
          { role: 'user', content: 'hello' },
        ],
      }),
      'claude-sonnet-4',
    ).body;
    expect(body.system).toBe('be terse\nand precise');
    expect(body.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    ]);
    expect(body.max_tokens).toBe(4096); // default when omitted
  });

  it('maps assistant tool_calls and tool results to Anthropic blocks', () => {
    const body = translateChatRequest(
      parse({
        messages: [
          { role: 'user', content: 'run it' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'get_time', arguments: '{"tz":"UTC"}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'call_1', content: '12:00' },
        ],
        max_tokens: 256,
      }),
      'claude-sonnet-4',
    ).body;
    expect(body.max_tokens).toBe(256);
    expect(body.messages[1]).toEqual({
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'call_1',
          name: 'get_time',
          input: { tz: 'UTC' },
        },
      ],
    });
    expect(body.messages[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'call_1', content: '12:00' },
      ],
    });
  });

  it('maps tools and tool_choice', () => {
    const body = translateChatRequest(
      parse({
        tools: [
          {
            type: 'function',
            function: {
              name: 'f',
              description: 'do f',
              parameters: { type: 'object' },
            },
          },
        ],
        tool_choice: { type: 'function', function: { name: 'f' } },
      }),
      'claude-sonnet-4',
    ).body;
    expect(body.tools).toEqual([
      { name: 'f', description: 'do f', input_schema: { type: 'object' } },
    ]);
    expect(body.tool_choice).toEqual({ type: 'tool', name: 'f' });
  });
});

describe('chat request controls on an Anthropic route (Task 99)', () => {
  const tool = {
    type: 'function',
    function: { name: 'f', parameters: { type: 'object' } },
  };

  it('honours max_completion_tokens, which wins over max_tokens', () => {
    expect(
      translateChatRequest(parse({ max_completion_tokens: 9000 }), 'c').body
        .max_tokens,
    ).toBe(9000);
    expect(
      translateChatRequest(
        parse({ max_completion_tokens: 9000, max_tokens: 100 }),
        'c',
      ).body.max_tokens,
    ).toBe(9000);
    const named = translateChatRequest(parse({ max_tokens: 100 }), 'c');
    expect(named.body.max_tokens).toBe(100);
    expect(named.transforms).toEqual([]);
  });

  it('applies the configured default cap and says so', () => {
    const t = translateChatRequest(parse({}), 'c', { defaultMaxTokens: 12000 });
    expect(t.body.max_tokens).toBe(12000);
    expect(t.transforms).toEqual(['max_tokens(default)']);
  });

  it('rejects a cap that is not a positive integer, under either name', () => {
    for (const field of ['max_tokens', 'max_completion_tokens']) {
      const res = parseChatRequest({
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
        [field]: 0,
      });
      expect(res.ok, field).toBe(false);
    }
  });

  it('keeps images: a data URL as base64, any other URL as a URL source', () => {
    const body = translateChatRequest(
      parse({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'what is this?' },
              {
                type: 'image_url',
                image_url: { url: 'data:image/png;base64,QUJD' },
              },
              {
                type: 'image_url',
                image_url: { url: 'https://example.com/a.jpg' },
              },
            ],
          },
        ],
      }),
      'c',
    ).body;
    expect(body.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what is this?' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'QUJD' },
          },
          {
            type: 'image',
            source: { type: 'url', url: 'https://example.com/a.jpg' },
          },
        ],
      },
    ]);
  });

  it('never sends an empty text block for an image-only message', () => {
    const body = translateChatRequest(
      parse({
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'image_url',
                image_url: { url: 'data:image/png;base64,QUJD' },
              },
            ],
          },
        ],
      }),
      'c',
    ).body;
    expect(body.messages[0].content).toEqual([
      {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'QUJD' },
      },
    ]);
    expect(JSON.stringify(body)).not.toContain('"text":""');
  });

  it('puts the results of parallel calls and the next user text in one turn', () => {
    const body = translateChatRequest(
      parse({
        messages: [
          { role: 'user', content: 'go' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: 'a',
                type: 'function',
                function: { name: 'f', arguments: '{}' },
              },
              {
                id: 'b',
                type: 'function',
                function: { name: 'f', arguments: '{}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'a', content: '1' },
          { role: 'tool', tool_call_id: 'b', content: '2' },
          { role: 'user', content: 'thanks' },
        ],
      }),
      'c',
    ).body;
    expect(body.messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'user',
    ]);
    expect(body.messages[2].content).toEqual([
      { type: 'tool_result', tool_use_id: 'a', content: '1' },
      { type: 'tool_result', tool_use_id: 'b', content: '2' },
      { type: 'text', text: 'thanks' },
    ]);
  });

  it('maps stop to stop_sequences', () => {
    expect(
      translateChatRequest(parse({ stop: 'END' }), 'c').body.stop_sequences,
    ).toEqual(['END']);
    expect(
      translateChatRequest(parse({ stop: ['A', 'B'] }), 'c').body
        .stop_sequences,
    ).toEqual(['A', 'B']);
    expect('stop_sequences' in translateChatRequest(parse({}), 'c').body).toBe(
      false,
    );
  });

  it('forbids tool calls when the client said tool_choice none', () => {
    // Before, the tools were sent with no choice, so the model could call one.
    const body = translateChatRequest(
      parse({ tools: [tool], tool_choice: 'none' }),
      'c',
    ).body;
    expect(body.tool_choice).toEqual({ type: 'none' });
  });

  it('carries parallel_tool_calls false', () => {
    expect(
      translateChatRequest(
        parse({ tools: [tool], parallel_tool_calls: false }),
        'c',
      ).body.tool_choice,
    ).toEqual({ type: 'auto', disable_parallel_tool_use: true });
    expect(
      translateChatRequest(
        parse({
          tools: [tool],
          tool_choice: 'required',
          parallel_tool_calls: false,
        }),
        'c',
      ).body.tool_choice,
    ).toEqual({ type: 'any', disable_parallel_tool_use: true });
  });

  it('sends no tool choice without tools', () => {
    expect(
      'tool_choice' in
        translateChatRequest(
          parse({ tool_choice: 'auto', parallel_tool_calls: false }),
          'c',
        ).body,
    ).toBe(false);
  });

  it('declares every control it cannot carry', () => {
    const { transforms } = translateChatRequest(
      parse({
        max_tokens: 10,
        response_format: { type: 'json_object' },
        n: 2,
        seed: 7,
        frequency_penalty: 0.5,
        reasoning_effort: 'high',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'listen' },
              {
                type: 'input_audio',
                input_audio: { data: 'QQ==', format: 'wav' },
              },
            ],
          },
        ],
      }),
      'c',
    );
    expect(transforms).toEqual([
      'response_format(dropped)',
      'n(dropped)',
      'seed(dropped)',
      'frequency_penalty(dropped)',
      'reasoning_effort(dropped)',
      'input_audio(dropped)',
    ]);
  });

  it('declares nothing for neutral values', () => {
    expect(
      translateChatRequest(
        parse({
          max_tokens: 10,
          response_format: { type: 'text' },
          n: 1,
          logprobs: false,
          frequency_penalty: 0,
          presence_penalty: 0,
          seed: null,
        }),
        'c',
      ).transforms,
    ).toEqual([]);
  });
});

describe('finish reason and usage mapping', () => {
  it('maps stop reasons', () => {
    expect(anthropicStopToChatFinish('max_tokens')).toBe('length');
    expect(anthropicStopToChatFinish('tool_use')).toBe('tool_calls');
    expect(anthropicStopToChatFinish('end_turn')).toBe('stop');
  });

  it('preserves cache-read tokens (fix 1)', () => {
    expect(
      anthropicResponseToChat(
        {
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            cache_read_input_tokens: 40,
          },
        },
        'm',
      ).result.usage,
      // The whole prompt, cached input included (Task 99): 100 + 40.
    ).toEqual({ promptTokens: 140, completionTokens: 20, cachedTokens: 40 });
  });

  it('counts cache writes in the prompt total too', () => {
    expect(
      anthropicResponseToChat(
        {
          usage: {
            input_tokens: 12,
            output_tokens: 4,
            cache_read_input_tokens: 9,
            cache_creation_input_tokens: 6,
          },
        },
        'm',
      ).result.usage,
    ).toEqual({ promptTokens: 27, completionTokens: 4, cachedTokens: 9 });
  });

  it('maps a refusal to content_filter', () => {
    expect(anthropicStopToChatFinish('refusal')).toBe('content_filter');
  });
});

describe('thinking diagnostics (fix 2)', () => {
  it('counts thinking and redacted_thinking blocks by kind', () => {
    expect(
      collectThinkingDiagnostics([
        { type: 'thinking', thinking: 'secret' },
        { type: 'thinking', thinking: 'more' },
        { type: 'redacted_thinking', data: 'x' },
        { type: 'text', text: 'visible' },
      ]),
    ).toEqual([
      { namespace: 'anthropic.thinking', kind: 'thinking', count: 2 },
      { namespace: 'anthropic.thinking', kind: 'redacted_thinking', count: 1 },
    ]);
  });

  it('returns no diagnostics when there is no thinking', () => {
    expect(collectThinkingDiagnostics([{ type: 'text', text: 'hi' }])).toEqual(
      [],
    );
  });
});

describe('anthropicResponseToChat', () => {
  it('reconstructs text + cache usage and diagnoses thinking, never leaking it', () => {
    const { result, diagnostics } = anthropicResponseToChat(
      {
        id: 'msg_1',
        content: [
          { type: 'thinking', thinking: 'do-not-export-this' },
          { type: 'text', text: 'Hello.' },
        ],
        stop_reason: 'end_turn',
        usage: {
          input_tokens: 10,
          output_tokens: 3,
          cache_read_input_tokens: 8,
        },
      },
      'claude-sonnet-4',
    );
    expect(result).toEqual({
      id: 'msg_1',
      model: 'claude-sonnet-4',
      finishReason: 'stop',
      text: 'Hello.',
      toolCalls: undefined,
      usage: { promptTokens: 18, completionTokens: 3, cachedTokens: 8 },
    });
    expect(diagnostics).toEqual([
      { namespace: 'anthropic.thinking', kind: 'thinking', count: 1 },
    ]);
    // The reasoning text never appears anywhere in the reconstructed output.
    expect(JSON.stringify({ result, diagnostics })).not.toContain(
      'do-not-export-this',
    );
  });

  it('reconstructs tool_use blocks into tool calls', () => {
    const { result } = anthropicResponseToChat(
      {
        id: 'msg_2',
        content: [
          {
            type: 'tool_use',
            id: 'tu_1',
            name: 'get_time',
            input: { tz: 'UTC' },
          },
        ],
        stop_reason: 'tool_use',
      },
      'claude-sonnet-4',
    );
    expect(result.finishReason).toBe('tool_calls');
    expect(result.toolCalls).toEqual([
      { id: 'tu_1', name: 'get_time', arguments: '{"tz":"UTC"}' },
    ]);
    expect(result.text).toBeUndefined();
  });
});
