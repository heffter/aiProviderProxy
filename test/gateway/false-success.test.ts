/**
 * Task 141: an answer that failed must not look like one that ended well.
 * A local HTTP server plays the provider and the real transport reads it, as
 * the framing of a stream is part of what broke.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createGateway } from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { createHttpTransport } from '../../src/gateway/transport.js';
import { redactStream } from '../../src/config/redact.js';
import { defaultConfig } from '../../src/config/index.js';
import Database from 'better-sqlite3';
import { ResponseCache } from '../../src/ops/cache/index.js';
import { attestNoTraining } from '../helpers/content-use.js';

let server: Server;
let base: string;
let answer: (res: ServerResponse) => void;
let calls = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    calls += 1;
    req.resume().on('end', () => answer(res));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

const memoryCache = () =>
  new ResponseCache(
    {
      enabled: true,
      maxSizeMb: 1,
      defaultTtlSeconds: 60,
      onlyWhenDeterministic: true,
    },
    { database: new Database(':memory:') },
  );

const sse =
  (...events: unknown[]) =>
  (res: ServerResponse) => {
    res.setHeader('content-type', 'text/event-stream');
    res.end(
      events
        .map(
          (e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`,
        )
        .join(''),
    );
  };
const json = (body: unknown) => (res: ServerResponse) => {
  res.setHeader('content-type', 'application/json');
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};

/** One request; the stream is read to its end or to its failure. */
async function ask(
  path: string,
  body: Record<string, unknown>,
  cache?: ResponseCache,
  headers: Record<string, string> = {},
) {
  const config = attestNoTraining(defaultConfig());
  config.routing.retry.maxRetries = 0;
  const providers = config.providers as Record<string, unknown>;
  for (const id of ['openai', 'openrouter', 'ollama']) {
    providers[id] = {
      ...(providers[id] as object | undefined),
      enabled: true,
      baseUrl: id === 'openai' ? `${base}/v1` : base,
      allowPrivateNetwork: true,
    };
  }
  const gateway = createGateway({
    config,
    registry: buildProviderRegistry({
      env: { OPENAI_API_KEY: 'key-openai', OPENROUTER_API_KEY: 'key-router' },
      providers: config.providers as Record<string, never>,
    }),
    transport: createHttpTransport((url, init) =>
      fetch(url, init as RequestInit),
    ),
    cache,
  });
  const res = await gateway.handle({
    method: 'POST',
    url: path,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  let text = String(res.body ?? '');
  let broke = false;
  try {
    for await (const chunk of res.stream ?? []) {
      text += chunk;
    }
  } catch {
    broke = true;
  }
  return { status: res.status, text, broke };
}

const messages = (model: string, extra: object = {}) => ({
  model,
  max_tokens: 50,
  messages: [{ role: 'user', content: 'hi' }],
  ...extra,
});
const TOOLS = [{ name: 'Write', input_schema: { type: 'object' } }];
const ROUTER = 'openrouter/meta-llama/llama-3';

describe('a streamed answer from Ollama', () => {
  const lines = (res: ServerResponse) => {
    res.setHeader('content-type', 'application/x-ndjson');
    res.write('{"message":{"content":"Hel');
    res.write(
      'lo"},"done":false}\n{"message":{"content":" world"},"done":false}\n',
    );
    res.end(
      '{"done":true,"done_reason":"stop","eval_count":2,"prompt_eval_count":3}\n',
    );
  };

  it.each([
    ['/v1/messages', messages('ollama/llama3', { stream: true })],
    ['/v1/responses', { model: 'ollama/llama3', input: 'hi', stream: true }],
  ])('reaches the client on %s', async (path, body) => {
    answer = lines;
    const r = await ask(path, body);
    expect(r.broke).toBe(false);
    expect(r.text).toContain('Hello');
    expect(r.text).toContain(' world');
  });
});

describe('a provider that fails with a success status', () => {
  it('ends a translated stream with an error, not with end_turn', async () => {
    answer = sse(
      { choices: [{ delta: { role: 'assistant', content: 'Partial' } }] },
      {
        error: { message: 'died', code: 502 },
        choices: [{ delta: { content: '' }, finish_reason: 'error' }],
      },
      '[DONE]',
    );
    const r = await ask('/v1/messages', messages(ROUTER, { stream: true }));
    expect(r.broke).toBe(true);
    expect(r.text).toContain('event: error');
    expect(r.text).not.toContain('end_turn');
  });

  it.each([
    [{ error: { message: 'died', code: 429 } }, 429],
    // 502 from a provider is Anthropic's 529 (overloaded) on this surface.
    [{ error: { message: 'died' } }, 529],
    ['not json at all', 529],
  ])('answers %j with an error', async (body, status) => {
    answer = json(body);
    const r = await ask('/v1/messages', messages(ROUTER));
    expect(r.status).toBe(status);
    expect(r.text).toContain('"type":"error"');
  });

  it('is not kept by the response cache', async () => {
    const cache = memoryCache();
    const body = {
      model: ROUTER,
      temperature: 0,
      messages: [{ role: 'user', content: 'hi' }],
    };
    answer = json({ error: { message: 'died' } });
    calls = 0;
    expect((await ask('/v1/chat/completions', body, cache)).status).toBe(502);
    await ask('/v1/chat/completions', body, cache);
    expect(calls).toBe(2);
  });

  it('still relays a warning beside a complete answer', async () => {
    answer = json({
      error: null,
      choices: [
        {
          message: { role: 'assistant', content: 'fine' },
          finish_reason: 'stop',
        },
      ],
    });
    const r = await ask('/v1/messages', messages(ROUTER));
    expect(r.status).toBe(200);
    expect(r.text).toContain('fine');
  });
});

describe('a gpt-6 answer cut off inside a tool call', () => {
  const call = {
    type: 'function_call',
    call_id: 'c',
    name: 'Write',
    arguments: '{"file_path":"a","content":"hel',
  };
  const response = {
    id: 'r',
    object: 'response',
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
    output: [call],
    usage: { input_tokens: 1, output_tokens: 1 },
  };

  it('is reported as cut off, unstreamed and streamed', async () => {
    answer = json(response);
    const whole = await ask(
      '/v1/messages',
      messages('gpt-6.2-sol', { tools: TOOLS }),
    );
    expect(whole.text).toContain('"stop_reason":"max_tokens"');
    answer = sse(
      { type: 'response.created', response: { id: 'r' } },
      {
        type: 'response.output_item.added',
        output_index: 0,
        item: { ...call, arguments: '' },
      },
      {
        type: 'response.function_call_arguments.delta',
        output_index: 0,
        delta: call.arguments,
      },
      { type: 'response.incomplete', response },
    );
    const streamed = await ask(
      '/v1/messages',
      messages('gpt-6.2-sol', { tools: TOOLS, stream: true }),
    );
    expect(streamed.text).toContain('"stop_reason":"max_tokens"');
  });

  it('is an error when the whole response failed', async () => {
    answer = json({
      id: 'r',
      object: 'response',
      status: 'failed',
      error: { message: 'x' },
      output: [],
    });
    const r = await ask('/v1/messages', messages('gpt-6.2-sol'));
    expect(r.status).toBe(529);
  });
});

describe('tool calls whose later chunks repeat or empty their id', () => {
  const chunk = (tool: object) => ({
    choices: [{ delta: { tool_calls: [{ index: 0, ...tool }] } }],
  });

  it.each([
    ['empty', { id: '', name: '' }],
    ['repeated', { id: 'c1', name: 'Write' }],
  ])('stay one call when the id is %s', async (_, again) => {
    answer = sse(
      chunk({ id: 'c1', function: { name: 'Write', arguments: '' } }),
      chunk({
        id: again.id,
        function: { name: again.name, arguments: '{"a":' },
      }),
      chunk({ id: again.id, function: { name: again.name, arguments: '1}' } }),
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      '[DONE]',
    );
    const r = await ask(
      '/v1/messages',
      messages(ROUTER, { tools: TOOLS, stream: true }),
    );
    expect(r.text.match(/"type":"tool_use"/g)).toHaveLength(1);
  });

  it('are two calls when a new id reuses the index', async () => {
    answer = sse(
      chunk({ id: 'c1', function: { name: 'Write', arguments: '{}' } }),
      chunk({ id: 'c2', function: { name: 'Write', arguments: '{}' } }),
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      '[DONE]',
    );
    const r = await ask(
      '/v1/messages',
      messages(ROUTER, { tools: TOOLS, stream: true }),
    );
    expect(r.text.match(/"type":"tool_use"/g)).toHaveLength(2);
  });
});

describe('answers and errors that belong to one model or key', () => {
  const body = {
    model: ROUTER,
    temperature: 0,
    messages: [{ role: 'user', content: 'hi' }],
  };
  const said = (content: string) =>
    json({
      choices: [
        { message: { role: 'assistant', content }, finish_reason: 'stop' },
      ],
    });

  it('does not give one model the cached answer of another', async () => {
    const cache = memoryCache();
    const other = { 'x-aipp-model': 'openrouter/meta-llama/llama-4' };
    answer = said('from the other model');
    await ask('/v1/chat/completions', body, cache, other);
    answer = said('from the model asked for');
    const r = await ask('/v1/chat/completions', body, cache);
    expect(r.text).toContain('from the model asked for');
  });

  it('never shows the key a provider repeats in its error', async () => {
    answer = (res) => {
      res.statusCode = 401;
      json({ error: { message: 'bad key key-router' } })(res);
    };
    for (const [path, b] of [
      ['/v1/chat/completions', body],
      ['/v1/messages', messages(ROUTER)],
    ] as const) {
      const r = await ask(path, b);
      expect(r.status).toBe(401);
      expect(r.text).toContain('bad key');
      expect(r.text).not.toContain('key-router');
    }
  });
});

describe('what a second look found', () => {
  const refused = sse(
    { choices: [{ delta: { role: 'assistant', content: '' } }] },
    { choices: [{ delta: { refusal: 'I cannot.' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
    '[DONE]',
  );

  it('streams a refusal as text that ends as a refusal', async () => {
    answer = refused;
    const m = await ask('/v1/messages', messages(ROUTER, { stream: true }));
    expect(m.text).toContain('I cannot.');
    expect(m.text).toContain('"stop_reason":"refusal"');
    const r = await ask('/v1/responses', {
      model: ROUTER,
      input: 'x',
      stream: true,
    });
    expect(r.text).toContain('I cannot.');
    expect(r.text).toContain('content_filter');
  });

  it('does so for a gpt-6 model too', async () => {
    answer = sse(
      { type: 'response.created', response: { id: 'r' } },
      { type: 'response.refusal.delta', delta: 'I cannot.' },
      {
        type: 'response.completed',
        response: { status: 'completed', output: [] },
      },
    );
    const r = await ask(
      '/v1/messages',
      messages('gpt-6.2-sol', { stream: true }),
    );
    expect(r.text).toContain('I cannot.');
    expect(r.text).toContain('"stop_reason":"refusal"');
  });

  it('takes a repeated key out of a relayed stream, also when it is split', async () => {
    answer = (res) => {
      res.setHeader('content-type', 'text/event-stream');
      res.write('data: {"error":{"message":"bad key key-ro');
      setTimeout(() => res.end('uter!"}}\n\ndata: [DONE]\n\n'), 30);
    };
    const r = await ask('/v1/chat/completions', {
      model: ROUTER,
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(r.text).toContain('bad key <redacted:secret>!');
    expect(r.text).not.toContain('key-router');
  });

  it('does not cache a Responses object that failed', async () => {
    const cache = memoryCache();
    const body = { model: 'gpt-5.5', input: 'x', temperature: 0 };
    answer = json({
      object: 'response',
      status: 'failed',
      error: { message: 'x' },
    });
    calls = 0;
    await ask('/v1/responses', body, cache);
    await ask('/v1/responses', body, cache);
    expect(calls).toBe(2);
    answer = json({ object: 'response', status: 'completed', output: [] });
    await ask('/v1/responses', body, cache);
    await ask('/v1/responses', body, cache);
    expect(calls).toBe(3);
  });
});

describe('redactStream', () => {
  const run = async (chunks: string[]) => {
    const out: string[] = [];
    const source = (async function* () {
      yield* chunks;
    })();
    for await (const c of redactStream(source, ['secret-value'])) {
      out.push(c);
    }
    return out;
  };

  it('passes ordinary text on at once, chunk by chunk', async () => {
    expect(await run(['one ', 'two ', 'three'])).toEqual([
      'one ',
      'two ',
      'three',
    ]);
  });

  it('gives back what only looked like the start of a secret', async () => {
    expect((await run(['a secret-', 'ary'])).join('')).toBe('a secret-ary');
    expect((await run(['a secr'])).join('')).toBe('a secr');
  });
});
