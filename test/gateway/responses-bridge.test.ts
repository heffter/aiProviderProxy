/**
 * Messages requests to OpenAI models that take tools only through the
 * Responses API (Task 75.4). Found by the first replay run: gpt-6.2-sol
 * answered every tool-using turn with `400 Function tools with
 * reasoning_effort are not supported ... in /v1/chat/completions`.
 */

import { describe, it, expect } from 'vitest';
import { createGateway } from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig } from '../../src/config/index.js';
import type { Transport } from '../../src/providers/types.js';
import {
  chatToResponsesRequest,
  responsesSseToChatSse,
  responsesToChatCompletion,
  ResponsesStreamError,
  usesResponsesApi,
} from '../../src/gateway/responses-bridge.js';

const env = { OPENAI_API_KEY: 'sk-openai-envkey' } as NodeJS.ProcessEnv;

const RESPONSE = {
  id: 'resp_1',
  object: 'response',
  created_at: 1765000000,
  model: 'gpt-6.2-sol',
  status: 'completed',
  output: [
    { type: 'reasoning', id: 'rs_1', summary: [] },
    {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'Reading it.' }],
    },
    {
      type: 'function_call',
      call_id: 'call_9',
      name: 'Read',
      arguments: '{"file_path":"a.ts"}',
    },
  ],
  usage: {
    input_tokens: 120,
    output_tokens: 30,
    total_tokens: 150,
    input_tokens_details: { cached_tokens: 100 },
    output_tokens_details: { reasoning_tokens: 12 },
  },
};

function sse(events: Array<Record<string, unknown>>): string[] {
  return events.map(
    (e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`,
  );
}

async function* chunks(parts: string[]): AsyncIterable<string> {
  for (const p of parts) {
    // Split each frame to prove re-framing across chunk boundaries.
    yield p.slice(0, 7);
    yield p.slice(7);
  }
}

async function collect(stream: AsyncIterable<string>): Promise<string> {
  let out = '';
  for await (const s of stream) {
    out += s;
  }
  return out;
}

/** The parts of a chat chunk the stream test reads. */
interface ChatChunk {
  choices: Array<{
    delta: {
      tool_calls?: Array<{ function: { arguments: string } }>;
      [key: string]: unknown;
    };
    finish_reason: string | null;
  }>;
  usage?: Record<string, unknown>;
}

const STREAM_EVENTS = [
  {
    type: 'response.created',
    response: { id: 'resp_1', created_at: 1, model: 'gpt-6.2-sol' },
  },
  {
    type: 'response.output_item.added',
    output_index: 0,
    item: { type: 'reasoning' },
  },
  { type: 'response.output_text.delta', output_index: 1, delta: 'Reading' },
  {
    type: 'response.output_item.added',
    output_index: 2,
    item: {
      type: 'function_call',
      call_id: 'call_9',
      name: 'Read',
      arguments: '',
    },
  },
  {
    type: 'response.function_call_arguments.delta',
    output_index: 2,
    delta: '{"file_path":',
  },
  {
    type: 'response.function_call_arguments.delta',
    output_index: 2,
    delta: '"a.ts"}',
  },
  { type: 'response.completed', response: RESPONSE },
];

describe('responses bridge mapping', () => {
  it('matches models by exact name or trailing-star prefix', () => {
    expect(usesResponsesApi('gpt-6.2-sol', ['gpt-6*'])).toBe(true);
    expect(usesResponsesApi('GPT-6.1-sol', ['gpt-6*'])).toBe(true);
    expect(usesResponsesApi('gpt-5.4-mini', ['gpt-6*'])).toBe(false);
    expect(usesResponsesApi('o9', ['o9'])).toBe(true);
    expect(usesResponsesApi('o9-mini', ['o9'])).toBe(false);
    expect(usesResponsesApi('gpt-6.2-sol', [])).toBe(false);
  });

  it('maps a chat body to a Responses request', () => {
    const body = chatToResponsesRequest({
      model: 'gpt-6.2-sol',
      max_completion_tokens: 900,
      stream: true,
      stream_options: { include_usage: true },
      temperature: 1,
      tool_choice: { type: 'function', function: { name: 'Read' } },
      tools: [
        {
          type: 'function',
          function: {
            name: 'Read',
            description: 'read a file',
            parameters: { type: 'object', required: ['file_path'] },
          },
        },
      ],
      messages: [
        { role: 'system', content: 'be brief' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            {
              type: 'image_url',
              image_url: { url: 'data:image/png;base64,AA' },
            },
          ],
        },
        {
          role: 'assistant',
          content: 'Reading.',
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'Read', arguments: '{"file_path":"a"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'file body' },
      ],
    });
    expect(body).toEqual({
      model: 'gpt-6.2-sol',
      store: false,
      stream: true,
      max_output_tokens: 900,
      temperature: 1,
      tool_choice: { type: 'function', name: 'Read' },
      tools: [
        {
          type: 'function',
          name: 'Read',
          description: 'read a file',
          parameters: { type: 'object', required: ['file_path'] },
          strict: false,
        },
      ],
      input: [
        { role: 'system', content: 'be brief' },
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'look' },
            { type: 'input_image', image_url: 'data:image/png;base64,AA' },
          ],
        },
        { role: 'assistant', content: 'Reading.' },
        {
          type: 'function_call',
          call_id: 'call_1',
          name: 'Read',
          arguments: '{"file_path":"a"}',
        },
        {
          type: 'function_call_output',
          call_id: 'call_1',
          output: 'file body',
        },
      ],
    });
    expect(
      chatToResponsesRequest({
        model: 'm',
        max_tokens: 5,
        reasoning_effort: 'low',
        messages: [],
      }),
    ).toMatchObject({ max_output_tokens: 5, reasoning: { effort: 'low' } });
  });

  it('maps a Responses object to a chat completion', () => {
    expect(responsesToChatCompletion(RESPONSE)).toEqual({
      id: 'resp_1',
      object: 'chat.completion',
      created: 1765000000,
      model: 'gpt-6.2-sol',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: 'Reading it.',
            tool_calls: [
              {
                id: 'call_9',
                type: 'function',
                function: { name: 'Read', arguments: '{"file_path":"a.ts"}' },
              },
            ],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: {
        prompt_tokens: 120,
        completion_tokens: 30,
        total_tokens: 150,
        prompt_tokens_details: { cached_tokens: 100 },
        completion_tokens_details: { reasoning_tokens: 12 },
      },
    });
    const cut = responsesToChatCompletion({
      ...RESPONSE,
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [],
    });
    const choice = (cut.choices as Array<Record<string, unknown>>)[0];
    expect(choice.finish_reason).toBe('length');
    expect(choice.message).toEqual({ role: 'assistant', content: null });
  });

  it('re-encodes a Responses stream as chat chunks', async () => {
    const out = await collect(
      responsesSseToChatSse(chunks(sse(STREAM_EVENTS))),
    );
    const datas = out
      .split('\n\n')
      .filter(Boolean)
      .map((f) => f.slice('data: '.length));
    expect(datas.at(-1)).toBe('[DONE]');
    const parsed = datas.slice(0, -1).map((d) => JSON.parse(d) as ChatChunk);
    expect(parsed[0].choices[0].delta).toEqual({
      role: 'assistant',
      content: '',
    });
    expect(parsed[1].choices[0].delta).toEqual({ content: 'Reading' });
    expect(parsed[2].choices[0].delta.tool_calls?.[0]).toEqual({
      index: 2,
      id: 'call_9',
      type: 'function',
      function: { name: 'Read', arguments: '' },
    });
    expect(
      parsed
        .slice(3, 5)
        .map((p) => p.choices[0].delta.tool_calls?.[0]?.function.arguments)
        .join(''),
    ).toBe('{"file_path":"a.ts"}');
    expect(parsed[5].choices[0].finish_reason).toBe('tool_calls');
    expect(parsed[6].usage).toMatchObject({
      prompt_tokens: 120,
      completion_tokens: 30,
    });
  });

  it('fails the stream when the upstream reports a failure', async () => {
    const failed = sse([
      { type: 'response.created', response: { id: 'r' } },
      { type: 'response.failed', response: { error: { message: 'boom' } } },
    ]);
    await expect(
      collect(responsesSseToChatSse(chunks(failed))),
    ).rejects.toThrow(ResponsesStreamError);
    await expect(
      collect(
        responsesSseToChatSse(chunks(sse([{ type: 'error', message: 'bad' }]))),
      ),
    ).rejects.toThrow(/bad/);
  });
});

const TOOLS = [
  {
    name: 'Read',
    description: 'read',
    input_schema: {
      type: 'object',
      properties: { file_path: { type: 'string' } },
    },
  },
];

function gatewayWith(
  reply: (url: string) => { body?: string; stream?: string[] },
) {
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const transport: Transport = async (req) => {
    sent.push({
      url: req.url,
      body: JSON.parse(req.body ?? '{}') as Record<string, unknown>,
    });
    const r = reply(req.url);
    return r.stream
      ? {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
          body: '',
          stream: chunks(r.stream),
        }
      : {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: r.body ?? '',
        };
  };
  const gateway = createGateway({
    config: defaultConfig(),
    registry: buildProviderRegistry({ env }),
    transport,
  });
  return { gateway, sent };
}

const ask = (model: string, stream: boolean) => ({
  method: 'POST',
  url: '/v1/messages',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    model,
    max_tokens: 700,
    stream,
    tools: TOOLS,
    messages: [{ role: 'user', content: 'read a.ts' }],
  }),
});

describe('gateway: Messages to a Responses-only OpenAI model', () => {
  it('sends a Responses request and returns an Anthropic tool_use message', async () => {
    const { gateway, sent } = gatewayWith(() => ({
      body: JSON.stringify(RESPONSE),
    }));
    const res = await gateway.handle(ask('gpt-6.2-sol', false));
    expect(res.status).toBe(200);
    expect(sent[0].url).toMatch(/\/responses$/);
    expect(sent[0].body).toMatchObject({
      model: 'gpt-6.2-sol',
      store: false,
      max_output_tokens: 700,
    });
    expect(sent[0].body).not.toHaveProperty('messages');
    const msg = JSON.parse(res.body) as {
      content: Array<Record<string, unknown>>;
      stop_reason: string;
    };
    expect(msg.stop_reason).toBe('tool_use');
    expect(msg.content).toEqual([
      { type: 'text', text: 'Reading it.' },
      {
        type: 'tool_use',
        id: 'call_9',
        name: 'Read',
        input: { file_path: 'a.ts' },
      },
    ]);
  });

  it('streams Anthropic events from a Responses stream', async () => {
    const { gateway, sent } = gatewayWith(() => ({
      stream: sse(STREAM_EVENTS),
    }));
    const res = await gateway.handle(ask('gpt-6.2-sol', true));
    expect(res.status).toBe(200);
    expect(sent[0].body).toMatchObject({ stream: true, store: false });
    const text = await collect(res.stream!);
    expect(text).toContain('"type":"tool_use"');
    expect(text).toContain('"name":"Read"');
    expect(text).toContain('"stop_reason":"tool_use"');
    expect(text).toContain('message_stop');
  });

  it('keeps Chat Completions for other OpenAI models and honours the setting', async () => {
    const chat = JSON.stringify({
      id: 'c',
      object: 'chat.completion',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'ok' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    const { gateway, sent } = gatewayWith(() => ({ body: chat }));
    expect((await gateway.handle(ask('gpt-5.4-mini', false))).status).toBe(200);
    expect(sent[0].url).toMatch(/\/chat\/completions$/);

    const config = defaultConfig();
    config.providers.openai = {
      ...config.providers.openai,
      responsesModels: [],
    } as typeof config.providers.openai;
    const sent2: string[] = [];
    const gateway2 = createGateway({
      config,
      registry: buildProviderRegistry({ env }),
      transport: async (req) => {
        sent2.push(req.url);
        return { status: 200, headers: {}, body: chat };
      },
    });
    expect((await gateway2.handle(ask('gpt-6.2-sol', false))).status).toBe(200);
    expect(sent2[0]).toMatch(/\/chat\/completions$/);
  });
});
