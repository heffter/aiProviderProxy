/**
 * Unit tests for the Google Gemini adapter and translation (AIPP-8, 8.3).
 */

import { describe, it, expect } from 'vitest';
import { assertAdapterConformance } from '../conformance.js';
import {
  createGoogleAdapter,
  extractGeminiUsage,
  classifyGeminiError,
} from '../../../src/providers/google/adapter.js';
import { chatToAnthropicStream } from '../../../src/gateway/stream-pipeline.js';
import type { StreamCompletion } from '../../../src/gateway/stream-pipeline.js';
import {
  translateChatToGemini,
  geminiFailureNote,
  geminiResponseToChat,
  geminiUsage,
  geminiFinishToChat,
  SignatureStore,
  UNSIGNED_CALL_SIGNATURE,
} from '../../../src/providers/google/translate.js';

const seqIdGen = () => {
  let n = 0;
  return () => `id${(n += 1)}`;
};
const fixedNow = () => 1_700_000_000_000;

function adapter() {
  return createGoogleAdapter({
    env: { GOOGLE_API_KEY: 'k' } as NodeJS.ProcessEnv,
    genId: seqIdGen(),
    now: fixedNow,
  });
}

describe('adapter conformance', () => {
  it('satisfies the ProviderAdapter contract', () => {
    assertAdapterConformance(adapter());
    expect(adapter().id).toBe('google');
    expect(adapter().upstreamProtocols).toEqual(['gemini']);
  });
});

describe('chatToGeminiRequest', () => {
  it('maps system to systemInstruction and messages to contents', () => {
    const body = translateChatToGemini({
      messages: [
        { role: 'system', content: 'be terse' },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
      ],
      max_tokens: 128,
      temperature: 0.4,
    }).body;
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'be terse' }] });
    expect(body.contents).toEqual([
      { role: 'user', parts: [{ text: 'hi' }] },
      { role: 'model', parts: [{ text: 'hello' }] },
    ]);
    expect(body.generationConfig).toEqual({
      maxOutputTokens: 128,
      temperature: 0.4,
    });
  });

  it('maps tools to functionDeclarations and tool calls/results', () => {
    const body = translateChatToGemini({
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
        {
          role: 'tool',
          name: 'get_time',
          tool_call_id: 'c1',
          content: '12:00',
        },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'get_time',
            description: 'time',
            parameters: { type: 'object' },
          },
        },
      ],
    }).body;
    expect(body.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: 'get_time',
            description: 'time',
            parametersJsonSchema: { type: 'object' },
          },
        ],
      },
    ]);
    // A call with no known signature carries the accepted unsigned value
    // (Task 89); Gemini 3 answers 400 without one.
    expect(body.contents[0].parts[0]).toEqual({
      functionCall: { name: 'get_time', args: { tz: 'UTC' } },
      thoughtSignature: 'skip_thought_signature_validator',
    });
    expect(body.contents[1].parts[0]).toEqual({
      functionResponse: { name: 'get_time', response: { content: '12:00' } },
    });
  });
});

describe('Gemini function responses (Task 98)', () => {
  const call = (id: string, name: string) => ({
    id,
    type: 'function',
    function: { name, arguments: '{}' },
  });

  it('names a response after the function, found by tool call id', () => {
    // Clients send no name on a tool message; before, the id went out as
    // the name and Gemini could not pair the response with its call.
    const body = translateChatToGemini({
      messages: [
        {
          role: 'assistant',
          content: null,
          tool_calls: [call('toolu_9', 'Read')],
        },
        { role: 'tool', tool_call_id: 'toolu_9', content: 'file text' },
      ],
    }).body;
    expect(body.contents[1]).toEqual({
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'Read',
            response: { content: 'file text' },
          },
        },
      ],
    });
  });

  it('puts the responses to parallel calls in one turn, in call order', () => {
    const body = translateChatToGemini({
      messages: [
        { role: 'user', content: 'compare' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            call('c1', 'Read'),
            call('c2', 'Grep'),
            call('c3', 'Read'),
          ],
        },
        // Results arrive in completion order, not call order.
        { role: 'tool', tool_call_id: 'c3', content: 'third' },
        { role: 'tool', tool_call_id: 'c1', content: 'first' },
        { role: 'tool', tool_call_id: 'c2', content: 'second' },
        { role: 'user', content: 'and now?' },
      ],
    }).body;
    expect(body.contents.map((c) => c.role)).toEqual([
      'user',
      'model',
      'user',
      'user',
    ]);
    expect(body.contents[2].parts).toEqual([
      { functionResponse: { name: 'Read', response: { content: 'first' } } },
      { functionResponse: { name: 'Grep', response: { content: 'second' } } },
      { functionResponse: { name: 'Read', response: { content: 'third' } } },
    ]);
    expect(body.contents[3].parts).toEqual([{ text: 'and now?' }]);
  });

  it('starts a new response turn for the next round of calls', () => {
    const body = translateChatToGemini({
      messages: [
        { role: 'assistant', content: null, tool_calls: [call('a', 'Read')] },
        { role: 'tool', tool_call_id: 'a', content: '1' },
        { role: 'assistant', content: null, tool_calls: [call('b', 'Grep')] },
        { role: 'tool', tool_call_id: 'b', content: '2' },
      ],
    }).body;
    expect(body.contents.map((c) => c.parts.length)).toEqual([1, 1, 1, 1]);
    expect(body.contents[3].parts[0]).toEqual({
      functionResponse: { name: 'Grep', response: { content: '2' } },
    });
  });

  it('falls back to the message name, then the id, for an unknown call', () => {
    const body = translateChatToGemini({
      messages: [
        { role: 'tool', tool_call_id: 'x', name: 'Named', content: '1' },
        { role: 'tool', tool_call_id: 'y', content: '2' },
      ],
    }).body;
    expect(body.contents).toHaveLength(1);
    expect(
      body.contents[0].parts.map(
        (p) =>
          (p as { functionResponse: { name: string } }).functionResponse.name,
      ),
    ).toEqual(['Named', 'y']);
  });
});

describe('Gemini user images (Task 98)', () => {
  it('sends a data URL image as inlineData and a remote one as fileData', () => {
    const body = translateChatToGemini({
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image_url',
              image_url: { url: 'data:image/png;base64,QUJD' },
            },
            {
              type: 'image_url',
              image_url: { url: 'https://example.com/a.png' },
            },
            { type: 'text', text: 'what is this?' },
          ],
        },
      ],
    }).body;
    expect(body.contents[0].parts).toEqual([
      { inlineData: { mimeType: 'image/png', data: 'QUJD' } },
      {
        fileData: {
          fileUri: 'https://example.com/a.png',
          mimeType: 'image/png',
        },
      },
      { text: 'what is this?' },
    ]);
  });
});

describe('Gemini thinking tokens (Task 98)', () => {
  it('bills thoughts as output and reports them as reasoning', () => {
    const metadata = {
      promptTokenCount: 100,
      candidatesTokenCount: 20,
      thoughtsTokenCount: 300,
      totalTokenCount: 420,
    };
    expect(geminiUsage(metadata)).toEqual({
      prompt_tokens: 100,
      completion_tokens: 320,
      total_tokens: 420,
      completion_tokens_details: { reasoning_tokens: 300 },
    });
    expect(extractGeminiUsage({ usageMetadata: metadata })).toEqual({
      inputTokens: 100,
      outputTokens: 320,
      cacheReadTokens: undefined,
      reasoningTokens: 300,
    });
  });

  it('does not add thoughts twice when the candidates already hold them', () => {
    expect(
      geminiUsage({
        promptTokenCount: 100,
        candidatesTokenCount: 320,
        thoughtsTokenCount: 300,
        totalTokenCount: 420,
      })?.completion_tokens,
    ).toBe(320);
  });

  it('keeps a thought summary out of the answer text', () => {
    const chat = geminiResponseToChat(
      {
        candidates: [
          {
            content: {
              parts: [
                { text: 'let me think', thought: true },
                { text: 'Answer.' },
              ],
            },
            finishReason: 'STOP',
          },
        ],
      },
      'gemini-3.5-flash',
      'id',
      1,
    ) as { choices: Array<{ message: { content: string } }> };
    expect(chat.choices[0].message.content).toBe('Answer.');
  });
});

describe('Gemini answers with nothing usable (Task 98)', () => {
  type Chat = {
    choices: Array<{
      finish_reason: string;
      message: { content: string | null };
    }>;
  };
  const toChat = (body: unknown) =>
    geminiResponseToChat(body, 'gemini-3.5-flash', 'id', 1) as Chat;

  it('reports a blocked prompt as content_filter, with the reason', () => {
    const chat = toChat({
      promptFeedback: { blockReason: 'PROHIBITED_CONTENT' },
    });
    expect(chat.choices[0].finish_reason).toBe('content_filter');
    expect(chat.choices[0].message.content).toContain(
      'blockReason PROHIBITED_CONTENT',
    );
  });

  it('says so when the model produced a tool call it could not format', () => {
    const chat = toChat({
      candidates: [{ content: {}, finishReason: 'MALFORMED_FUNCTION_CALL' }],
    });
    expect(chat.choices[0].message.content).toContain(
      'finishReason MALFORMED_FUNCTION_CALL',
    );
  });

  it('maps every refusal reason to content_filter', () => {
    for (const reason of [
      'SAFETY',
      'RECITATION',
      'PROHIBITED_CONTENT',
      'BLOCKLIST',
      'SPII',
      'IMAGE_SAFETY',
    ]) {
      expect(geminiFinishToChat(reason), reason).toBe('content_filter');
    }
    expect(geminiFinishToChat('MALFORMED_FUNCTION_CALL')).toBe('stop');
  });

  it('adds nothing to an ordinary answer', () => {
    const body = {
      candidates: [
        { content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' },
      ],
    };
    expect(geminiFailureNote(body)).toBeUndefined();
    expect(toChat(body).choices[0].message.content).toBe('hi');
    // An answer cut at the token limit is not a failure either.
    expect(
      geminiFailureNote({ candidates: [{ finishReason: 'MAX_TOKENS' }] }),
    ).toBeUndefined();
  });

  it('streams a blocked prompt to Claude Code as a refusal with text', async () => {
    const { events } = await toAnthropic(
      geminiSse({ promptFeedback: { blockReason: 'SAFETY' } }),
    );
    const text = events
      .filter((e) => e.type === 'content_block_delta')
      .map((e) => (e.delta as { text?: string }).text ?? '')
      .join('');
    expect(text).toContain('blockReason SAFETY');
    const stop = events.find((e) => e.type === 'message_delta') as {
      delta: { stop_reason: string };
    };
    expect(stop.delta.stop_reason).toBe('refusal');
  });

  it('streams a malformed tool call as visible text, not an empty answer', async () => {
    const { events } = await toAnthropic(
      geminiSse({
        candidates: [{ content: {}, finishReason: 'MALFORMED_FUNCTION_CALL' }],
        usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 0 },
      }),
    );
    const text = events
      .filter((e) => e.type === 'content_block_delta')
      .map((e) => (e.delta as { text?: string }).text ?? '')
      .join('');
    expect(text).toContain('MALFORMED_FUNCTION_CALL');
  });
});

/** Gemini SSE frames, one `data:` line each. */
function geminiSse(...chunks: unknown[]): string[] {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\r\n\r\n`);
}

async function* asStream(frames: string[]): AsyncIterable<string> {
  for (const f of frames) {
    yield f;
  }
}

/** Run Gemini SSE through the Messages stream path Claude Code uses. */
async function toAnthropic(frames: string[]) {
  let done: StreamCompletion | undefined;
  const out: string[] = [];
  for await (const s of chatToAnthropicStream(asStream(frames), {
    adapter: adapter(),
    model: 'gemini-3.5-flash',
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
    .map(
      (l) => JSON.parse(l.slice('data: '.length)) as Record<string, unknown>,
    );
  return { events, done };
}

describe('Gemini streamed tool calls (Task 75.5)', () => {
  const readCall = {
    candidates: [
      {
        content: {
          parts: [
            { text: 'Reading it.' },
            { functionCall: { name: 'Read', args: { file_path: 'a.ts' } } },
          ],
        },
        finishReason: 'STOP',
      },
    ],
    usageMetadata: {
      promptTokenCount: 120,
      candidatesTokenCount: 30,
      totalTokenCount: 150,
    },
  };

  it('turns a functionCall part into a tool_calls delta', () => {
    const [event] = adapter().parseStreamEvent(geminiSse(readCall)[0]);
    const choice = (
      event.data as {
        choices: Array<{
          delta: {
            content?: string;
            tool_calls?: Array<Record<string, unknown>>;
          };
          finish_reason: string | null;
        }>;
        usage?: Record<string, unknown>;
      }
    ).choices[0];
    expect(choice.delta.content).toBe('Reading it.');
    expect(choice.delta.tool_calls).toEqual([
      {
        index: 0,
        id: 'call_id1',
        type: 'function',
        function: { name: 'Read', arguments: '{"file_path":"a.ts"}' },
      },
    ]);
    expect(choice.finish_reason).toBe('tool_calls');
    expect((event.data as { usage?: unknown }).usage).toEqual({
      prompt_tokens: 120,
      completion_tokens: 30,
      total_tokens: 150,
    });
  });

  it('streams a Gemini tool call to Claude Code as tool_use', async () => {
    const { events, done } = await toAnthropic(
      geminiSse(
        { candidates: [{ content: { parts: [{ text: 'Reading it.' }] } }] },
        {
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: { name: 'Read', args: { file_path: 'a.ts' } },
                  },
                ],
              },
            },
          ],
        },
        {
          candidates: [
            {
              content: {
                parts: [
                  { functionCall: { name: 'Grep', args: { pattern: 'x' } } },
                ],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: readCall.usageMetadata,
        },
      ),
    );
    const starts = events
      .filter((e) => e.type === 'content_block_start')
      .map((e) => e.content_block as Record<string, unknown>);
    expect(starts.map((b) => [b.type, b.name])).toEqual([
      ['text', undefined],
      ['tool_use', 'Read'],
      ['tool_use', 'Grep'],
    ]);
    // Calls in separate chunks keep separate ids.
    expect(new Set(starts.slice(1).map((b) => b.id)).size).toBe(2);
    const json = events
      .filter(
        (e) =>
          e.type === 'content_block_delta' &&
          (e.delta as { type: string }).type === 'input_json_delta',
      )
      .map((e) => (e.delta as { partial_json: string }).partial_json);
    expect(json).toEqual(['{"file_path":"a.ts"}', '{"pattern":"x"}']);
    const delta = events.find((e) => e.type === 'message_delta') as {
      delta: { stop_reason: string };
    };
    expect(delta.delta.stop_reason).toBe('tool_use');
    expect(done?.usage.inputTokens).toBe(120);
    expect(done?.usage.outputTokens).toBe(30);
  });
});

describe('Gemini stop after an earlier call (Task 75.5)', () => {
  it('reports tool_use when STOP arrives in a chunk without the call', async () => {
    const { events } = await toAnthropic(
      geminiSse(
        {
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: { name: 'Read', args: { file_path: 'a.ts' } },
                  },
                ],
              },
            },
          ],
        },
        {
          candidates: [
            { content: { parts: [{ text: '' }] }, finishReason: 'STOP' },
          ],
          usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4 },
        },
      ),
    );
    const delta = events.find((e) => e.type === 'message_delta') as {
      delta: { stop_reason: string };
    };
    expect(delta.delta.stop_reason).toBe('tool_use');
  });

  it('keeps end_turn for a plain text answer', async () => {
    const { events } = await toAnthropic(
      geminiSse({
        candidates: [
          { content: { parts: [{ text: 'Done.' }] }, finishReason: 'STOP' },
        ],
      }),
    );
    const delta = events.find((e) => e.type === 'message_delta') as {
      delta: { stop_reason: string };
    };
    expect(delta.delta.stop_reason).toBe('end_turn');
  });
});

describe('Gemini tool schemas (Task 75.3)', () => {
  it('sends a client JSON Schema as parametersJsonSchema, without $schema', () => {
    const schema = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { file_path: { type: 'string' } },
      required: ['file_path'],
      additionalProperties: false,
    };
    const body = translateChatToGemini({
      model: 'gemini-3.5-flash',
      messages: [{ role: 'user', content: 'read it' }],
      tools: [
        { type: 'function', function: { name: 'Read', parameters: schema } },
      ],
    }).body;
    const decl = body.tools?.[0]?.functionDeclarations[0] as unknown as Record<
      string,
      unknown
    >;
    expect(decl).not.toHaveProperty('parameters');
    expect(decl.parametersJsonSchema).toEqual({
      type: 'object',
      properties: { file_path: { type: 'string' } },
      required: ['file_path'],
      additionalProperties: false,
    });
    // The caller's schema object is not changed.
    expect(schema.$schema).toBeDefined();
  });

  it('omits parameters when the tool has none', () => {
    const body = translateChatToGemini({
      model: 'gemini-3.5-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'Ping' } }],
    }).body;
    expect(body.tools?.[0]?.functionDeclarations[0]).toEqual({ name: 'Ping' });
  });
});

describe('gemini response translation', () => {
  it('maps candidates + usageMetadata to a chat.completion', () => {
    const chat = geminiResponseToChat(
      {
        candidates: [
          { content: { parts: [{ text: 'Hello.' }] }, finishReason: 'STOP' },
        ],
        usageMetadata: {
          promptTokenCount: 8,
          candidatesTokenCount: 2,
          totalTokenCount: 10,
        },
      },
      'gemini-1.5-pro',
      'chatcmpl-x',
      1_700_000_003,
    );
    expect(chat).toEqual({
      id: 'chatcmpl-x',
      object: 'chat.completion',
      created: 1_700_000_003,
      model: 'gemini-1.5-pro',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'Hello.' },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
    });
  });

  it('maps a functionCall part to a tool_calls choice', () => {
    const chat = geminiResponseToChat(
      {
        candidates: [
          {
            content: {
              parts: [
                { functionCall: { name: 'get_time', args: { tz: 'UTC' } } },
              ],
            },
            finishReason: 'STOP',
          },
        ],
      },
      'gemini-1.5-pro',
      'id',
      1,
    );
    const choice = (chat.choices as Array<Record<string, unknown>>)[0];
    expect(choice.finish_reason).toBe('tool_calls');
    expect(
      (choice.message as { tool_calls: Array<{ function: { name: string } }> })
        .tool_calls[0].function.name,
    ).toBe('get_time');
  });

  it('maps finish reasons and cached usage', () => {
    expect(geminiFinishToChat('MAX_TOKENS')).toBe('length');
    expect(geminiFinishToChat('SAFETY')).toBe('content_filter');
    expect(
      geminiUsage({
        promptTokenCount: 10,
        candidatesTokenCount: 4,
        cachedContentTokenCount: 6,
      }),
    ).toMatchObject({ prompt_tokens_details: { cached_tokens: 6 } });
  });
});

describe('adapter serialize/parse/classify', () => {
  it('writes the body for the model it is sent to (Task 125)', () => {
    const bodyFor = (model: string) =>
      adapter().serializeRequest({
        model,
        stream: false,
        body: {
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'image_url',
                  image_url: { url: 'https://x.test/a.png' },
                },
              ],
            },
          ],
        },
      }).body;
    expect(bodyFor('gemini-3-flash')).toContain('"fileUri"');
    expect(bodyFor('gemini-2.0-flash')).toContain('[image: https://');
  });

  it('serializes to the generateContent endpoint with the api key header', () => {
    const req = adapter().serializeRequest({
      model: 'gemini-1.5-pro',
      stream: false,
      body: { messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(req.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-pro:generateContent',
    );
    expect(req.headers['x-goog-api-key']).toBe('k');
    expect(JSON.parse(req.body ?? '{}').contents).toBeDefined();
  });

  it('targets streamGenerateContent as SSE when streaming', () => {
    const req = adapter().serializeRequest({
      model: 'gemini-1.5-pro',
      stream: true,
      body: { messages: [] },
    });
    // Without alt=sse Gemini streams a JSON array, which the SSE parser
    // cannot read (Task 75.6).
    expect(req.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-pro:streamGenerateContent?alt=sse',
    );
  });

  it('parseResponse yields a chat.completion with usage', () => {
    const parsed = adapter().parseResponse({
      status: 200,
      headers: {},
      body: JSON.stringify({
        candidates: [
          { content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' },
        ],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 },
        modelVersion: 'gemini-1.5-pro',
      }),
    });
    expect((parsed.body as { object: string }).object).toBe('chat.completion');
    expect(parsed.usage).toEqual({
      inputTokens: 3,
      outputTokens: 1,
      cacheReadTokens: undefined,
    });
    expect(parsed.stopReason).toBe('stop');
  });

  it('parseStreamEvent translates gemini SSE chunks to chat chunks', () => {
    const events = adapter().parseStreamEvent(
      'data: {"candidates":[{"content":{"parts":[{"text":"He"}]}}]}\n\n' +
        'data: {"candidates":[{"content":{"parts":[{"text":"llo"}]},"finishReason":"STOP"}]}\n\n',
    );
    expect(events).toHaveLength(2);
    expect(
      (events[0].data as { choices: Array<{ delta: { content: string } }> })
        .choices[0].delta.content,
    ).toBe('He');
    expect(
      (events[1].data as { choices: Array<{ finish_reason: string }> })
        .choices[0].finish_reason,
    ).toBe('stop');
  });

  it('classifies errors and extracts usage', () => {
    expect(classifyGeminiError({ status: 429 })).toBe('provider_rate_limited');
    expect(classifyGeminiError({ status: 403 })).toBe('provider_auth_error');
    expect(
      classifyGeminiError({
        cause: Object.assign(new Error(), { name: 'AbortError' }),
      }),
      // The gateway itself tells a client hang-up apart, so an abort that
      // reaches the adapter is the gateway's own request timeout (Task 98).
    ).toBe('provider_timeout');
    // 502, 504 and 408 were 'internal_error': no retry, fallback or cooldown.
    expect(classifyGeminiError({ status: 502 })).toBe('provider_overloaded');
    expect(classifyGeminiError({ status: 504 })).toBe('provider_timeout');
    expect(classifyGeminiError({ status: 408 })).toBe('provider_timeout');
    expect(classifyGeminiError({ status: 400 })).toBe(
      'provider_validation_error',
    );
    expect(
      extractGeminiUsage({
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 },
      }),
    ).toEqual({ inputTokens: 5, outputTokens: 2, cacheReadTokens: undefined });
  });
});

describe('Gemini thought signatures (Task 89)', () => {
  /** The functionCall parts of a serialized request, in order. */
  function sentCalls(
    a: ReturnType<typeof adapter>,
    toolCallIds: string[],
  ): Array<Record<string, unknown>> {
    const req = a.serializeRequest({
      model: 'gemini-3.8-flash',
      stream: false,
      body: {
        messages: [
          { role: 'user', content: 'read both' },
          {
            role: 'assistant',
            content: null,
            tool_calls: toolCallIds.map((id) => ({
              id,
              type: 'function',
              function: { name: 'Read', arguments: '{"file_path":"a.ts"}' },
            })),
          },
          ...toolCallIds.map((id) => ({
            role: 'tool',
            tool_call_id: id,
            content: 'x',
          })),
        ],
      },
    });
    const body = JSON.parse(req.body ?? '{}') as {
      contents: Array<{ parts: Array<Record<string, unknown>> }>;
    };
    return body.contents.flatMap((c) =>
      c.parts.filter((p) => p.functionCall !== undefined),
    );
  }

  it('sends back the signature Gemini gave a non-streamed call', () => {
    const a = adapter();
    const parsed = a.parseResponse({
      status: 200,
      headers: {},
      body: JSON.stringify({
        candidates: [
          {
            content: {
              parts: [
                {
                  functionCall: { name: 'Read', args: { file_path: 'a.ts' } },
                  thoughtSignature: 'SIG_A',
                },
                // Gemini signs only the first call of a parallel batch.
                { functionCall: { name: 'Read', args: { file_path: 'b.ts' } } },
              ],
            },
            finishReason: 'STOP',
          },
        ],
      }),
    });
    const ids = (
      parsed.body as {
        choices: Array<{ message: { tool_calls: Array<{ id: string }> } }>;
      }
    ).choices[0].message.tool_calls.map((c) => c.id);
    expect(ids).toHaveLength(2);
    const calls = sentCalls(a, ids);
    expect(calls.map((c) => c.thoughtSignature)).toEqual([
      'SIG_A',
      UNSIGNED_CALL_SIGNATURE,
    ]);
  });

  it('sends back the signature Gemini gave a streamed call', () => {
    const a = adapter();
    const [event] = a.parseStreamEvent(
      geminiSse({
        candidates: [
          {
            content: {
              parts: [
                {
                  functionCall: { name: 'Read', args: { file_path: 'a.ts' } },
                  thoughtSignature: 'SIG_S',
                },
              ],
            },
            finishReason: 'STOP',
          },
        ],
      })[0],
    );
    const id = (
      event.data as {
        choices: Array<{ delta: { tool_calls: Array<{ id: string }> } }>;
      }
    ).choices[0].delta.tool_calls[0].id;
    expect(sentCalls(a, [id])[0].thoughtSignature).toBe('SIG_S');
  });

  it('marks a call Gemini never made (another model, or forgotten) as unsigned', () => {
    // A Claude Code session that overflows mid tool loop has Claude's calls
    // in its history; these 400ed before (replay set B, 5 of 40 turns).
    const calls = sentCalls(adapter(), ['toolu_01AbC', 'toolu_02DeF']);
    expect(calls.map((c) => c.thoughtSignature)).toEqual([
      UNSIGNED_CALL_SIGNATURE,
      UNSIGNED_CALL_SIGNATURE,
    ]);
  });

  it('keeps signatures per adapter instance', () => {
    const a = adapter();
    a.parseStreamEvent(
      geminiSse({
        candidates: [
          {
            content: {
              parts: [
                {
                  functionCall: { name: 'Read', args: {} },
                  thoughtSignature: 'S',
                },
              ],
            },
          },
        ],
      })[0],
    );
    // A fresh adapter (a gateway restart) has forgotten it.
    expect(sentCalls(adapter(), ['call_id1'])[0].thoughtSignature).toBe(
      UNSIGNED_CALL_SIGNATURE,
    );
    expect(sentCalls(a, ['call_id1'])[0].thoughtSignature).toBe('S');
  });
});

describe('SignatureStore (Task 89)', () => {
  it('evicts the least recently used signature past capacity', () => {
    const store = new SignatureStore(2);
    store.set('a', 'A');
    store.set('b', 'B');
    expect(store.get('a')).toBe('A'); // a is now the most recently used
    store.set('c', 'C');
    expect(store.size).toBe(2);
    expect(store.get('b')).toBeUndefined();
    expect(store.get('a')).toBe('A');
    expect(store.get('c')).toBe('C');
  });

  it('replaces a signature stored again under the same id', () => {
    const store = new SignatureStore(2);
    store.set('a', 'A1');
    store.set('a', 'A2');
    expect(store.size).toBe(1);
    expect(store.get('a')).toBe('A2');
  });
});
