/**
 * Task 144: what a translation used to lose, break or refuse without need.
 */

import { describe, it, expect } from 'vitest';
import {
  ToolCallOrder,
  anthropicStopToChatFinish,
  decodeChatStreamEvent,
  parseChatRequest,
  AnthropicToChatTranslator,
  type ChatUpstreamEvent,
} from '../../src/protocols/openai-chat/index.js';
import { translateChatRequest } from '../../src/protocols/openai-chat/translate.js';
import { parseResponsesRequest } from '../../src/protocols/openai-responses/index.js';
import { readResponses } from '../../src/protocols/canonical/read-responses.js';
import {
  readChatResponse,
  readMessagesResponse,
  readResponsesResponse,
} from '../../src/protocols/canonical/read-response.js';
import { parseMessagesRequest } from '../../src/protocols/anthropic/index.js';
import { anthropicToOpenAIRequest } from '../../src/protocols/anthropic/translate.js';
import { chatToResponsesRequest } from '../../src/gateway/responses-bridge.js';
import { geminiFailureNote } from '../../src/providers/google/translate.js';
import { requestFeatures } from '../../src/routing/request-features.js';
import { resolveModel } from '../../src/models/aliases.js';

const start = (index: number, id: string): ChatUpstreamEvent => ({
  type: 'tool_call_start',
  index,
  id,
  name: `tool-${id}`,
});
const args = (index: number, delta: string): ChatUpstreamEvent => ({
  type: 'tool_args_delta',
  index,
  delta,
});

/** Calls as a one-block-at-a-time client collects them. */
function collected(events: ChatUpstreamEvent[]): Record<string, string> {
  const order = new ToolCallOrder();
  const calls: Record<string, string> = {};
  let open: { id: string; index: number } | undefined;
  for (const event of events.flatMap((e) => order.push(e))) {
    if (event.type === 'tool_call_start') {
      open = { id: event.id, index: event.index };
      calls[event.id] = '';
    } else if (event.type === 'tool_args_delta') {
      if (event.index !== open?.index) {
        throw new Error('arguments for a call that is not open');
      }
      calls[open.id] += event.delta;
    }
  }
  return calls;
}

describe('parallel tool calls in a stream', () => {
  it('keep their own arguments when these arrive mixed', () => {
    expect(
      collected([
        start(0, 'a'),
        start(1, 'b'),
        args(1, '{"y":'),
        args(0, '{"x":'),
        args(0, '1}'),
        args(1, '2}'),
        { type: 'finish', reason: 'tool_calls' },
      ]),
    ).toEqual({ a: '{"x":1}', b: '{"y":2}' });
  });

  it('pass through as they come when they arrive in order', () => {
    const order = new ToolCallOrder();
    expect(order.push(start(0, 'a'))).toHaveLength(1);
    expect(order.push(args(0, '{"x":'))).toEqual([args(0, '{"x":')]);
    expect(order.push(args(0, '1}'))).toEqual([args(0, '1}')]);
    expect(order.push(start(1, 'b'))).toEqual([start(1, 'b')]);
    expect(order.push(args(1, '{'))).toEqual([args(1, '{')]);
  });

  it('are told apart when a provider uses index 0 for all', () => {
    expect(
      collected([
        start(0, 'a'),
        args(0, '{"x":1}'),
        start(0, 'b'),
        args(0, '{"y":2}'),
        { type: 'done' },
      ]),
    ).toEqual({ a: '{"x":1}', b: '{"y":2}' });
  });

  it('have an empty object when the tool takes no arguments', () => {
    expect(
      collected([start(0, 'a'), { type: 'finish', reason: 'tool_calls' }]),
    ).toEqual({ a: '{}' });
  });

  it('cost no more the longer they are (Task 145)', () => {
    const order = new ToolCallOrder();
    order.push(start(0, 'a'));
    order.push(start(1, 'b'));
    const began = performance.now();
    order.push(args(0, '{"x":"'));
    for (let i = 0; i < 40_000; i += 1) {
      order.push(args(0, 'abcde'));
    }
    order.push(args(0, '"}'));
    // 200k characters; parsing them again with each piece took 19 seconds.
    expect(performance.now() - began).toBeLessThan(1_000);
  });

  it('are not cut by text in the middle of their arguments (Task 145)', () => {
    const text = (t: string): ChatUpstreamEvent => ({
      type: 'text_delta',
      text: t,
    });
    const order = new ToolCallOrder();
    const out = [
      text('before'),
      start(0, 'a'),
      args(0, '{"x":'),
      text('aside'),
      args(0, '1}'),
      text('after'),
      { type: 'finish', reason: 'tool_calls' } as ChatUpstreamEvent,
    ].flatMap((e) => order.push(e));
    expect(out).toEqual([
      text('before'),
      start(0, 'a'),
      args(0, '{"x":'),
      args(0, '1}'),
      text('aside'),
      text('after'),
      { type: 'finish', reason: 'tool_calls' },
    ]);
  });

  it('keep every character, however the pieces are cut', () => {
    const a = JSON.stringify({
      code: 'if (x) { y["\\"}]"] }',
      n: [1, { z: '\\\\' }],
    });
    const b = JSON.stringify({ q: '}' });
    for (let size = 1; size < 9; size += 1) {
      const pieces = (index: number, s: string) =>
        (s.match(new RegExp(`[^]{1,${size}}`, 'g')) ?? []).map((p) =>
          args(index, p),
        );
      const pa = pieces(0, a);
      const pb = pieces(1, b);
      const mixed = pa.flatMap((p, i) => (pb[i] ? [pb[i], p] : [p]));
      expect(
        collected([start(0, 'a'), start(1, 'b'), ...mixed, { type: 'done' }]),
      ).toEqual({ a, b });
    }
  });

  it('are told apart without ids once the one before is complete (Task 145)', () => {
    const open = new Map();
    const chunk = (name: string | undefined, a: string) => ({
      event: 'chunk',
      data: {
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, function: { name, arguments: a } }],
            },
          },
        ],
      },
    });
    const starts = (...events: object[]) => {
      open.clear();
      return events
        .flatMap((e) => decodeChatStreamEvent(e as never, open))
        .filter((e) => e.type === 'tool_call_start').length;
    };
    expect(starts(chunk('f', '{"a":1}'), chunk('g', '{"b":2}'))).toBe(2);
    expect(starts(chunk('f', '{"a":1}'), chunk('f', '{"a":2}'))).toBe(2);
    // The same call going on, with its name repeated.
    expect(starts(chunk('f', '{"a":'), chunk('f', '1}'), chunk('f', ''))).toBe(
      1,
    );
    expect(starts(chunk('f', '{"a":'), chunk(undefined, '1}'))).toBe(1);
    // Another name is another call, also after one without arguments.
    expect(starts(chunk('f', ''), chunk('g', '{"b":2}'))).toBe(2);
  });

  it('each have an id and a name, however late these come (Task 145)', () => {
    const decode = (...calls: object[]) => {
      const open = new Map();
      const events = calls.map((call) => ({
        event: 'chunk',
        data: { choices: [{ delta: { tool_calls: [{ index: 0, ...call }] } }] },
      }));
      const end = {
        event: 'chunk',
        data: { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      };
      return [...events, end].flatMap((e) =>
        decodeChatStreamEvent(e as never, open),
      );
    };
    // None sent: two calls the client can tell apart.
    const ids = decode(
      { function: { name: 'f', arguments: '{}' } },
      { function: { name: 'g', arguments: '{}' } },
    ).flatMap((e) => (e.type === 'tool_call_start' ? [e.id] : []));
    expect(new Set(ids).size).toBe(2);
    expect(ids.every((id) => id.startsWith('call_'))).toBe(true);
    // The id after the name: one call.
    expect(
      decode(
        { function: { name: 'f', arguments: '' } },
        { id: 'c1', function: { arguments: '{"a":1}' } },
      ).filter((e) => e.type === 'tool_call_start'),
    ).toHaveLength(1);
    // The id alone, after the arguments are complete.
    expect(
      decode(
        { function: { name: 'f', arguments: '{"a":1}' } },
        { id: 'c1' },
      ).filter((e) => e.type === 'tool_call_start'),
    ).toHaveLength(1);
    // The name after the id and the first arguments.
    expect(
      decode(
        { id: 'c1', function: { arguments: '{"a":' } },
        { function: { name: 'f', arguments: '1}' } },
      ),
    ).toEqual([
      { type: 'tool_call_start', index: 0, id: 'c1', name: 'f' },
      { type: 'tool_args_delta', index: 0, delta: '{"a":' },
      { type: 'tool_args_delta', index: 0, delta: '1}' },
      { type: 'finish', reason: 'tool_calls' },
    ]);
    // A name that never comes does not lose the call.
    expect(decode({ id: 'c1', function: { arguments: '{}' } })).toHaveLength(3);
  });

  it('have one from Anthropic too', () => {
    const t = new AnthropicToChatTranslator('m');
    t.push({ type: 'message_start', usage: {} } as never);
    t.push({
      type: 'block_start',
      block: { kind: 'tool_use', id: 'a', name: 'f' },
    } as never);
    expect(t.push({ type: 'block_stop' } as never)).toEqual([
      { type: 'tool_args', index: 0, delta: '{}' },
    ]);
  });
});

describe('how an answer ended', () => {
  const chat = (message: object, finish_reason = 'stop') =>
    readChatResponse({ choices: [{ message, finish_reason }] });

  it('is a tool turn when it holds a call, whatever the provider says', () => {
    const call = { id: 'c', function: { name: 'f', arguments: '{}' } };
    expect(chat({ tool_calls: [call] }).stop).toBe('tool_calls');
    expect(chat({ tool_calls: [call] }, 'length').stop).toBe('length');
  });

  it('gives each call an id when the provider sent none (Task 145)', () => {
    const call = { function: { name: 'f', arguments: '{}' } };
    const ids = chat({ tool_calls: [call, { id: '', ...call }] }).parts.map(
      (part) => (part as { id: string }).id,
    );
    expect(new Set(ids).size).toBe(2);
    expect(ids.every((id) => id.startsWith('call_'))).toBe(true);
    expect(chat({ tool_calls: [{ id: 'c1', ...call }] }).parts).toMatchObject([
      { id: 'c1' },
    ]);
  });

  it('is a refusal, with its words', () => {
    const refused = {
      stop: 'filtered',
      parts: [{ type: 'text', text: 'No.' }],
    };
    expect(chat({ content: null, refusal: 'No.' })).toMatchObject(refused);
    expect(
      readResponsesResponse({
        status: 'completed',
        output: [
          { type: 'message', content: [{ type: 'refusal', refusal: 'No.' }] },
        ],
      }),
    ).toMatchObject(refused);
  });

  it('is cut off at the end of the context window', () => {
    const stop = 'model_context_window_exceeded';
    expect(anthropicStopToChatFinish(stop)).toBe('length');
    expect(readMessagesResponse({ content: [], stop_reason: stop }).stop).toBe(
      'length',
    );
  });

  it('is said to be cut short when Gemini gives no reason', () => {
    expect(
      geminiFailureNote({ candidates: [{ finishReason: 'OTHER' }] }),
    ).toContain('finishReason OTHER');
  });
});

describe('a chat request for Anthropic', () => {
  const written = (extra: object) => {
    const parsed = parseChatRequest({
      model: 'm',
      max_tokens: 5,
      messages: [{ role: 'user', content: 'hi' }],
      ...extra,
    });
    if (!parsed.ok) {
      throw new Error('refused');
    }
    return translateChatRequest(parsed.request, 'claude');
  };

  it('gives a tool without parameters a schema', () => {
    const { body } = written({
      tools: [{ type: 'function', function: { name: 'f' } }],
    });
    expect(body.tools?.[0]).toMatchObject({
      name: 'f',
      input_schema: { type: 'object', properties: {} },
    });
  });

  it('leaves a custom tool out and says so', () => {
    const { body, transforms } = written({
      tools: [{ type: 'custom', custom: { name: 'x' } }],
    });
    expect(body.tools).toBeUndefined();
    expect(transforms).toContain('custom(dropped)');
  });

  it('keeps the temperature within what Anthropic takes', () => {
    const { body, transforms } = written({ temperature: 1.6 });
    expect(body.temperature).toBe(1);
    expect(transforms).toContain('temperature(clamped)');
    expect(written({ temperature: 0.3 }).transforms).toEqual([]);
  });

  it('changes the id of a call and of its result alike', () => {
    const { body } = written({
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: ' ',
          tool_calls: [
            { id: 'functions.f:0', function: { name: 'f', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'functions.f:0', content: 'ok' },
      ],
    });
    // The assistant's blank text is gone: Anthropic refuses such a block.
    expect(body.messages[1].content).toEqual([
      { type: 'tool_use', id: 'functions_f_0', name: 'f', input: {} },
    ]);
    expect(body.messages[2].content[0]).toMatchObject({
      tool_use_id: 'functions_f_0',
    });
  });

  it('declares the controls it cannot carry', () => {
    const { transforms } = written({
      web_search_options: {},
      verbosity: 'low',
      functions: [{ name: 'f' }],
      tool_choice: { type: 'allowed_tools' },
    });
    for (const field of [
      'web_search_options',
      'verbosity',
      'functions',
      'tool_choice',
    ]) {
      expect(transforms).toContain(`${field}(dropped)`);
    }
  });
});

describe('a Responses request', () => {
  const parsed = (extra: object) => {
    const r = parseResponsesRequest({ model: 'm', input: 'hi', ...extra });
    if (!r.ok) {
      throw new Error(r.error.error.message);
    }
    return r.request;
  };

  it('takes null for a field that is not set', () => {
    const request = parsed({
      previous_response_id: null,
      instructions: null,
      reasoning: null,
      metadata: null,
      max_output_tokens: null,
      stream: null,
      tools: null,
      parallel_tool_calls: null,
    });
    expect(request.stream).toBe(false);
    // What a native route sends on is the client's body as it came.
    expect(request.raw).toHaveProperty('instructions', null);
  });

  it('is kept to OpenAI when it names state OpenAI holds', () => {
    expect(
      parsed({ conversation: 'conv_1', prompt: { id: 'p' } })
        .translationBlockers,
    ).toEqual(['conversation', 'prompt']);
  });

  it('declares what a translation leaves out', () => {
    const canonical = readResponses(
      parsed({
        input: [
          {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_image', file_id: 'file_1' }],
          },
        ],
        text: { verbosity: 'low' },
        truncation: 'auto',
      }),
    );
    expect(canonical.extras.map((e) => e.label)).toEqual([
      'text.verbosity',
      'truncation',
    ]);
    expect(canonical.turns[0].parts).toMatchObject([
      { type: 'other', name: 'input_image' },
    ]);
  });
});

describe('a chat request', () => {
  it('takes null for a field that is not set', () => {
    expect(
      parseChatRequest({
        model: 'm',
        messages: [{ role: 'user', content: 'hi' }],
        stream: null,
        tools: null,
        tool_choice: null,
      }).ok,
    ).toBe(true);
  });
});

describe('a Messages request for another vendor', () => {
  it('declares an image it knows only by a file id', () => {
    const parsed = parseMessagesRequest({
      model: 'm',
      max_tokens: 5,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'what is this' },
            { type: 'image', source: { type: 'file', file_id: 'f' } },
          ],
        },
      ],
    });
    if (!parsed.ok) {
      throw new Error('refused');
    }
    expect(anthropicToOpenAIRequest(parsed.request, 'm').transforms).toContain(
      'image(dropped)',
    );
  });

  it('keeps top_p on the way to the Responses API', () => {
    expect(chatToResponsesRequest({ model: 'm', top_p: 0.4 }).top_p).toBe(0.4);
  });
});

describe('what a request needs', () => {
  it('includes an image a tool returned on the Responses surface', () => {
    const { vision } = requestFeatures({
      input: [
        {
          type: 'function_call_output',
          output: [{ type: 'input_image', image_url: 'https://x/y.png' }],
        },
      ],
    });
    expect(vision).toBe(true);
  });

  it.each([
    [{ thinking: { type: 'disabled' } }, false],
    [{ reasoning_effort: 'none' }, false],
    [{ reasoning: { effort: 'none' } }, false],
    [{ thinking: { type: 'enabled', budget_tokens: 5 } }, true],
    [{ reasoning_effort: 'low' }, true],
  ])('%j: reasoning is %s', (body, expected) => {
    expect(requestFeatures(body).reasoning).toBe(expected);
  });
});

describe('a model named like a built-in property', () => {
  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    '%s is unknown',
    (name) => {
      expect(resolveModel(name)).toBeNull();
      expect(resolveModel(name, { overrides: {} })).toBeNull();
    },
  );
});
