/**
 * Unit tests for Anthropic <-> OpenAI translation (AIPP-6, subtask 6.4).
 */

import { describe, it, expect } from 'vitest';
import { parseMessagesRequest } from '../../../src/protocols/anthropic/messages-request.js';
import {
  ANTHROPIC_TOOLS_TRANSFORM,
  TOOL_ERROR_PREFIX,
  TOOL_IMAGE_NOTE,
  TOOL_RESULT_IMAGES_TRANSFORM,
  anthropicDefinedTools,
  anthropicToOpenAIRequest,
  openAIResponseToAnthropic,
} from '../../../src/protocols/anthropic/translate.js';
import { readChatFinish } from '../../../src/protocols/canonical/read-response.js';
import { writeMessagesStop } from '../../../src/protocols/canonical/write-response.js';

function parse(body: Record<string, unknown>) {
  const res = parseMessagesRequest({
    model: 'claude-sonnet-4',
    max_tokens: 1024,
    ...body,
  });
  if (!res.ok) {
    throw new Error(`fixture invalid: ${res.error.error.message}`);
  }
  return res.request;
}

describe('anthropicToOpenAIRequest', () => {
  it('maps system, text, and temperature', () => {
    const { body } = anthropicToOpenAIRequest(
      parse({
        system: 'be terse',
        temperature: 0.2,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }),
      'gpt-4o',
    );
    expect(body.model).toBe('gpt-4o');
    expect(body.messages[0]).toEqual({ role: 'system', content: 'be terse' });
    expect(body.messages[1]).toEqual({ role: 'user', content: 'hi' });
    expect(body.temperature).toBe(0.2);
    expect(body.max_tokens).toBe(1024);
  });

  it('maps tool_use to tool_calls and tool_result to a tool message', () => {
    const { body } = anthropicToOpenAIRequest(
      parse({
        messages: [
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'call_1',
                name: 'search',
                input: { q: 'x' },
              },
            ],
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'call_1', content: 'result' },
            ],
          },
        ],
      }),
      'gpt-4o',
    );
    expect(body.messages[0].tool_calls?.[0]).toEqual({
      id: 'call_1',
      type: 'function',
      function: { name: 'search', arguments: '{"q":"x"}' },
    });
    expect(body.messages[1]).toEqual({
      role: 'tool',
      tool_call_id: 'call_1',
      content: 'result',
    });
  });

  it('maps tools (input_schema -> parameters) and tool_choice', () => {
    const { body } = anthropicToOpenAIRequest(
      parse({
        messages: [{ role: 'user', content: 'x' }],
        tools: [
          {
            name: 'get_weather',
            description: 'w',
            input_schema: { type: 'object', properties: {} },
          },
        ],
        tool_choice: { type: 'tool', name: 'get_weather' },
      }),
      'gpt-4o',
    );
    expect(body.tools?.[0]).toEqual({
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'w',
        parameters: { type: 'object', properties: {} },
      },
    });
    expect(body.tool_choice).toEqual({
      type: 'function',
      function: { name: 'get_weather' },
    });
  });

  it('maps tool_choice auto/any', () => {
    // A choice needs tools: without any, a chat upstream answers 400, so the
    // translation leaves the choice out (Task 97).
    const tools = [{ name: 'f', input_schema: { type: 'object' } }];
    expect(
      anthropicToOpenAIRequest(
        parse({
          messages: [{ role: 'user', content: 'x' }],
          tools,
          tool_choice: { type: 'auto' },
        }),
        'm',
      ).body.tool_choice,
    ).toBe('auto');
    expect(
      anthropicToOpenAIRequest(
        parse({
          messages: [{ role: 'user', content: 'x' }],
          tools,
          tool_choice: { type: 'any' },
        }),
        'm',
      ).body.tool_choice,
    ).toBe('required');
    expect(
      'tool_choice' in
        anthropicToOpenAIRequest(
          parse({
            messages: [{ role: 'user', content: 'x' }],
            tool_choice: { type: 'auto' },
          }),
          'm',
        ).body,
    ).toBe(false);
  });

  it('drops thinking and cache_control with notes', () => {
    const result = anthropicToOpenAIRequest(
      parse({
        system: [
          { type: 'text', text: 'ctx', cache_control: { type: 'ephemeral' } },
        ],
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'secret reasoning' },
              { type: 'text', text: 'answer' },
            ],
          },
        ],
      }),
      'gpt-4o',
    );
    expect(result.droppedThinking).toBe(true);
    expect(result.droppedCacheControl).toBe(true);
    // thinking content is not forwarded
    expect(JSON.stringify(result.body)).not.toContain('secret reasoning');
  });
});

// Task 97. The shapes are what Claude Code sends: results of parallel tool
// calls and reminder text share one user turn; a screenshot or file read
// returns an image inside the tool result.
describe('tool results on a translated route (Task 97)', () => {
  const calls = {
    role: 'assistant',
    content: [
      { type: 'text', text: 'Reading both files.' },
      { type: 'tool_use', id: 'toolu_a', name: 'Read', input: { path: 'a' } },
      { type: 'tool_use', id: 'toolu_b', name: 'Read', input: { path: 'b' } },
    ],
  };

  it('puts every tool message before the user text of the same turn', () => {
    const { body, transforms } = anthropicToOpenAIRequest(
      parse({
        messages: [
          { role: 'user', content: 'compare a and b' },
          calls,
          {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'toolu_a', content: 'AAA' },
              { type: 'tool_result', tool_use_id: 'toolu_b', content: 'BBB' },
              {
                type: 'text',
                text: '<system-reminder>todo list is empty</system-reminder>',
              },
              { type: 'text', text: 'and summarize' },
            ],
          },
        ],
      }),
      'glm-5.2',
    );
    expect(body.messages).toEqual([
      { role: 'user', content: 'compare a and b' },
      {
        role: 'assistant',
        content: 'Reading both files.',
        tool_calls: [
          {
            id: 'toolu_a',
            type: 'function',
            function: { name: 'Read', arguments: '{"path":"a"}' },
          },
          {
            id: 'toolu_b',
            type: 'function',
            function: { name: 'Read', arguments: '{"path":"b"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'toolu_a', content: 'AAA' },
      { role: 'tool', tool_call_id: 'toolu_b', content: 'BBB' },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '<system-reminder>todo list is empty</system-reminder>',
          },
          { type: 'text', text: 'and summarize' },
        ],
      },
    ]);
    expect(transforms).toEqual([]);
  });

  it('joins the text blocks of an array result instead of sending JSON', () => {
    const { body } = anthropicToOpenAIRequest(
      parse({
        messages: [
          calls,
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_a',
                content: [
                  { type: 'text', text: 'line 1' },
                  { type: 'text', text: 'line 2' },
                ],
              },
            ],
          },
        ],
      }),
      'glm-5.2',
    );
    expect(body.messages[1]).toEqual({
      role: 'tool',
      tool_call_id: 'toolu_a',
      content: 'line 1\nline 2',
    });
  });

  it('moves an image result to the user message and declares it', () => {
    const { body, transforms } = anthropicToOpenAIRequest(
      parse({
        messages: [
          calls,
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_a',
                content: [
                  { type: 'text', text: 'screenshot taken' },
                  {
                    type: 'image',
                    source: {
                      type: 'base64',
                      media_type: 'image/jpeg',
                      data: 'QUJDREVGRw==',
                    },
                  },
                ],
              },
              { type: 'text', text: 'what is on it?' },
            ],
          },
        ],
      }),
      'gpt-4o',
    );
    expect(body.messages.slice(1)).toEqual([
      {
        role: 'tool',
        tool_call_id: 'toolu_a',
        content: `screenshot taken\n${TOOL_IMAGE_NOTE}`,
      },
      {
        role: 'user',
        content: [
          {
            type: 'image_url',
            image_url: { url: 'data:image/jpeg;base64,QUJDREVGRw==' },
          },
          { type: 'text', text: 'what is on it?' },
        ],
      },
    ]);
    // The base64 never lands in the text of a tool message.
    expect(JSON.stringify(body.messages[1])).not.toContain('QUJDREVGRw');
    expect(transforms).toEqual([TOOL_RESULT_IMAGES_TRANSFORM]);
  });

  it('adds a user message for an image result that came without text', () => {
    const { body } = anthropicToOpenAIRequest(
      parse({
        messages: [
          calls,
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_a',
                content: [
                  {
                    type: 'image',
                    source: { type: 'url', url: 'https://example.com/a.png' },
                  },
                ],
              },
            ],
          },
        ],
      }),
      'gpt-4o',
    );
    expect(body.messages.slice(1)).toEqual([
      { role: 'tool', tool_call_id: 'toolu_a', content: TOOL_IMAGE_NOTE },
      {
        role: 'user',
        content: [
          {
            type: 'image_url',
            image_url: { url: 'https://example.com/a.png' },
          },
        ],
      },
    ]);
  });

  it('tells the model a tool failed, with or without a message', () => {
    const { body } = anthropicToOpenAIRequest(
      parse({
        messages: [
          calls,
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_a',
                is_error: true,
                content: 'ENOENT: no such file',
              },
              { type: 'tool_result', tool_use_id: 'toolu_b', is_error: true },
            ],
          },
        ],
      }),
      'glm-5.2',
    );
    expect(body.messages[1].content).toBe(
      `${TOOL_ERROR_PREFIX}ENOENT: no such file`,
    );
    expect(body.messages[2].content).toBe(TOOL_ERROR_PREFIX.trimEnd());
  });

  it('keeps a result block of an unknown kind as JSON text', () => {
    const { body } = anthropicToOpenAIRequest(
      parse({
        messages: [
          calls,
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_a',
                content: [{ type: 'tool_reference', tool_name: 'Grep' }],
              },
            ],
          },
        ],
      }),
      'glm-5.2',
    );
    expect(body.messages[1].content).toBe(
      '{"type":"tool_reference","tool_name":"Grep"}',
    );
  });
});

describe('tools Anthropic defines itself (Task 97)', () => {
  const webSearch = { type: 'web_search_20250305', name: 'web_search' };
  const own = {
    name: 'Read',
    description: 'read a file',
    input_schema: { type: 'object', properties: {} },
  };

  it('tells them from the client own tools', () => {
    expect(
      anthropicDefinedTools([
        own,
        { ...own, type: 'custom' },
        webSearch,
        { type: 'bash_20250124', name: 'bash' },
      ]),
    ).toEqual(['web_search_20250305', 'bash_20250124']);
    expect(anthropicDefinedTools(undefined)).toEqual([]);
  });

  it('never offers one to a chat upstream as a function without a schema', () => {
    const { body, droppedAnthropicTools, transforms } =
      anthropicToOpenAIRequest(
        parse({
          messages: [{ role: 'user', content: 'hi' }],
          tools: [own, webSearch],
        }),
        'gpt-4o',
      );
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'Read',
          description: 'read a file',
          parameters: { type: 'object', properties: {} },
        },
      },
    ]);
    expect(droppedAnthropicTools).toEqual(['web_search_20250305']);
    expect(transforms).toEqual([ANTHROPIC_TOOLS_TRANSFORM]);
  });

  it('sends no tools and no tool_choice when none is left', () => {
    const { body } = anthropicToOpenAIRequest(
      parse({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [webSearch],
        tool_choice: { type: 'any' },
      }),
      'gpt-4o',
    );
    expect('tools' in body).toBe(false);
    expect('tool_choice' in body).toBe(false);
  });

  it('maps tool_choice none', () => {
    const { body } = anthropicToOpenAIRequest(
      parse({
        messages: [{ role: 'user', content: 'hi' }],
        tools: [own],
        tool_choice: { type: 'none' },
      }),
      'gpt-4o',
    );
    expect(body.tool_choice).toBe('none');
  });
});

describe('Messages controls on a chat route (Task 99)', () => {
  const own = { name: 'f', input_schema: { type: 'object' } };

  it('maps stop_sequences, top_p and disable_parallel_tool_use', () => {
    const { body, transforms } = anthropicToOpenAIRequest(
      parse({
        messages: [{ role: 'user', content: 'hi' }],
        stop_sequences: ['END', 'STOP'],
        top_p: 0.9,
        tools: [own],
        tool_choice: { type: 'auto', disable_parallel_tool_use: true },
      }),
      'gpt-4o',
    );
    expect(body.stop).toEqual(['END', 'STOP']);
    expect(body.top_p).toBe(0.9);
    expect(body.parallel_tool_calls).toBe(false);
    expect(transforms).toEqual([]);
  });

  it('keeps the four stop strings chat allows and says it cut the rest', () => {
    const { body, transforms } = anthropicToOpenAIRequest(
      parse({
        messages: [{ role: 'user', content: 'hi' }],
        stop_sequences: ['a', 'b', 'c', 'd', 'e'],
      }),
      'gpt-4o',
    );
    expect(body.stop).toEqual(['a', 'b', 'c', 'd']);
    expect(transforms).toEqual(['stop_sequences(truncated)']);
  });

  it('declares top_k and content blocks chat cannot carry', () => {
    const { body, transforms } = anthropicToOpenAIRequest(
      parse({
        top_k: 40,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'document',
                source: {
                  type: 'base64',
                  media_type: 'application/pdf',
                  data: 'QQ==',
                },
              },
              { type: 'text', text: 'summarize' },
            ],
          },
        ],
      }),
      'gpt-4o',
    );
    expect(body.messages).toEqual([{ role: 'user', content: 'summarize' }]);
    expect('top_k' in body).toBe(false);
    expect(transforms).toEqual(['top_k(dropped)', 'document(dropped)']);
  });
});

describe('openAIResponseToAnthropic', () => {
  it('reports cached prompt tokens as cache reads with uncached input (Task 53)', () => {
    // Chat prompt counts include cached tokens; Anthropic input_tokens do not.
    const msg = openAIResponseToAnthropic(
      {
        id: 'chatcmpl-c',
        choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 5,
          prompt_tokens_details: { cached_tokens: 900 },
        },
      },
      'us.amazon.ergo-1.0',
    );
    expect(msg.usage).toEqual({
      input_tokens: 100,
      output_tokens: 5,
      cache_read_input_tokens: 900,
    });
  });

  it('maps text and tool_calls into content blocks with usage and stop_reason', () => {
    const msg = openAIResponseToAnthropic(
      {
        id: 'chatcmpl-1',
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: 'here',
              tool_calls: [
                {
                  id: 'c1',
                  type: 'function',
                  function: { name: 'search', arguments: '{"q":"y"}' },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 25 },
      },
      'gpt-4o',
    );
    expect(msg).toMatchObject({
      id: 'chatcmpl-1',
      type: 'message',
      role: 'assistant',
      model: 'gpt-4o',
      stop_reason: 'tool_use',
      usage: { input_tokens: 100, output_tokens: 25 },
    });
    expect(msg.content[0]).toEqual({ type: 'text', text: 'here' });
    expect(msg.content[1]).toEqual({
      type: 'tool_use',
      id: 'c1',
      name: 'search',
      input: { q: 'y' },
    });
  });
});

describe('openAIFinishToAnthropicStop', () => {
  it('maps finish reasons', () => {
    expect(writeMessagesStop(readChatFinish('stop'))).toBe('end_turn');
    expect(writeMessagesStop(readChatFinish('length'))).toBe('max_tokens');
    expect(writeMessagesStop(readChatFinish('tool_calls'))).toBe('tool_use');
    expect(writeMessagesStop(readChatFinish(undefined))).toBe('end_turn');
    // A filtered answer is a refusal, as on the streaming path; it was
    // 'stop_sequence', which no client stop string caused (Task 98).
    expect(writeMessagesStop(readChatFinish('content_filter'))).toBe('refusal');
  });
});
