/**
 * Task 110: the writers, fed canonical requests that no single client
 * protocol's translator used to hand them. The pairwise translators, which
 * are now a reader and a writer each, keep their own tests.
 */

import { describe, it, expect } from 'vitest';
import type {
  CanonPart,
  CanonRequest,
} from '../../../src/protocols/canonical/model.js';
import {
  TOOL_ERROR_PREFIX,
  TOOL_IMAGE_NOTE,
  TOOL_RESULT_IMAGES_TRANSFORM,
  flattenToolResults,
} from '../../../src/protocols/canonical/normalize.js';
import { writeAnthropic } from '../../../src/protocols/canonical/write-anthropic.js';
import { writeChat } from '../../../src/protocols/canonical/write-chat.js';
import { readMessages } from '../../../src/protocols/canonical/read-messages.js';
import { parseMessagesRequest } from '../../../src/protocols/anthropic/messages-request.js';
import {
  UNSIGNED_CALL_SIGNATURE,
  writeGemini,
} from '../../../src/providers/google/translate.js';
import { writeOllama } from '../../../src/providers/ollama/translate.js';

const PNG = 'iVBORw0KGgo=';
const image: CanonPart = {
  type: 'image',
  source: { kind: 'base64', mediaType: 'image/png', data: PNG },
};

function canon(over: Partial<CanonRequest>): CanonRequest {
  return {
    source: 'anthropic_messages',
    system: [],
    turns: [],
    tools: [],
    stop: [],
    stopLabel: 'stop_sequences',
    stream: false,
    extras: [],
    ...over,
  };
}

/** A conversation with one failed tool call whose result holds an image. */
const toolRound = canon({
  system: [{ type: 'text', text: 'be brief' }],
  maxOutputTokens: 32,
  turns: [
    { role: 'user', parts: [{ type: 'text', text: 'look' }], bare: true },
    {
      role: 'assistant',
      parts: [
        { type: 'text', text: 'looking' },
        { type: 'tool_call', id: 'c1', name: 'shot', input: { x: 1 } },
      ],
    },
    {
      role: 'user',
      parts: [
        { type: 'text', text: 'and then?' },
        {
          type: 'tool_result',
          callId: 'c1',
          isError: true,
          parts: [{ type: 'text', text: 'half done' }, image],
        },
      ],
    },
  ],
});

describe('flattenToolResults', () => {
  it('makes a result text, moves its images and puts results first', () => {
    const { request, moved } = flattenToolResults(toolRound);
    expect(moved).toEqual(['tool_result_images(moved)']);
    expect(request.turns[2].parts).toEqual([
      {
        type: 'tool_result',
        callId: 'c1',
        parts: [
          {
            type: 'text',
            text: `${TOOL_ERROR_PREFIX}half done\n${TOOL_IMAGE_NOTE}`,
          },
        ],
      },
      image,
      { type: 'text', text: 'and then?' },
    ]);
    // The source is not changed.
    expect(toolRound.turns[2].parts[0]).toEqual({
      type: 'text',
      text: 'and then?',
    });
  });

  it('holds the images for the next user turn, across more results', () => {
    const { request } = flattenToolResults(
      canon({
        turns: [
          {
            role: 'user',
            parts: [{ type: 'tool_result', callId: 'a', parts: [image] }],
          },
          {
            role: 'user',
            parts: [
              {
                type: 'tool_result',
                callId: 'b',
                parts: [{ type: 'text', text: 'B' }],
              },
            ],
          },
          {
            role: 'user',
            parts: [{ type: 'text', text: 'go on' }],
            bare: true,
          },
        ],
      }),
    );
    expect(request.turns.map((t) => t.parts.map((p) => p.type))).toEqual([
      ['tool_result'],
      ['tool_result'],
      ['image', 'text'],
    ]);
  });

  it('gives the images a user turn of their own before a model turn', () => {
    const { request } = flattenToolResults(
      canon({
        turns: [
          {
            role: 'user',
            parts: [{ type: 'tool_result', callId: 'a', parts: [image] }],
          },
          { role: 'assistant', parts: [{ type: 'text', text: 'ok' }] },
        ],
      }),
    );
    expect(request.turns.map((t) => [t.role, t.parts[0].type])).toEqual([
      ['user', 'tool_result'],
      ['user', 'image'],
      ['assistant', 'text'],
    ]);
  });

  it('reports no move when no result holds an image', () => {
    const { moved, request } = flattenToolResults(
      canon({
        turns: [
          {
            role: 'user',
            parts: [
              {
                type: 'tool_result',
                callId: 'a',
                parts: [
                  { type: 'text', text: 'A' },
                  { type: 'other', name: 'search_result', raw: { k: 1 } },
                ],
              },
            ],
          },
        ],
      }),
    );
    expect(moved).toEqual([]);
    // A part of another kind stays readable, as JSON.
    expect(request.turns[0].parts[0]).toMatchObject({
      parts: [{ type: 'text', text: 'A\n{"k":1}' }],
    });
  });
});

describe('writeChat', () => {
  it('writes results directly after the calls and declares the move', () => {
    const { body, transforms } = writeChat(toolRound, 'm');
    expect(body.messages).toEqual([
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'look' },
      {
        role: 'assistant',
        content: 'looking',
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'shot', arguments: '{"x":1}' },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'c1',
        content: `${TOOL_ERROR_PREFIX}half done\n${TOOL_IMAGE_NOTE}`,
      },
      {
        role: 'user',
        content: [
          {
            type: 'image_url',
            image_url: { url: `data:image/png;base64,${PNG}` },
          },
          { type: 'text', text: 'and then?' },
        ],
      },
    ]);
    expect(body.max_tokens).toBe(32);
    expect(transforms).toEqual([TOOL_RESULT_IMAGES_TRANSFORM]);
  });

  it('sends the arguments text the client sent, unchanged', () => {
    const { body } = writeChat(
      canon({
        turns: [
          {
            role: 'assistant',
            parts: [
              {
                type: 'tool_call',
                id: 'c',
                name: 'f',
                input: { a: 1 },
                argumentsText: '{ "a" : 1 }',
              },
            ],
          },
        ],
      }),
      'm',
      { nullContentWithCalls: true },
    );
    expect(body.messages[0]).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: 'c',
          type: 'function',
          function: { name: 'f', arguments: '{ "a" : 1 }' },
        },
      ],
    });
  });

  it('writes an instruction inside the conversation where it stood', () => {
    const { body } = writeChat(
      canon({
        turns: [
          { role: 'user', parts: [{ type: 'text', text: 'q' }], bare: true },
          {
            role: 'system',
            parts: [{ type: 'text', text: 'rule' }],
            bare: true,
          },
        ],
      }),
      'm',
    );
    expect(body.messages.map((m) => m.role)).toEqual(['user', 'system']);
  });

  it('leaves the tool settings out when every tool was a vendor tool', () => {
    const { body, transforms, notes } = writeChat(
      canon({
        tools: [
          {
            kind: 'vendor',
            vendor: 'anthropic_messages',
            type: 'bash',
            raw: {},
          },
        ],
        toolChoice: { mode: 'required' },
        parallelToolCalls: false,
      }),
      'm',
    );
    expect(body.tools).toBeUndefined();
    expect(body.tool_choice).toBeUndefined();
    expect(body.parallel_tool_calls).toBeUndefined();
    expect(transforms).toEqual(['anthropic_tools(dropped)']);
    expect(notes.droppedVendorTools).toEqual(['bash']);
  });

  it('declares every control and part it cannot write', () => {
    const { body, transforms, notes } = writeChat(
      canon({
        topK: 5,
        stop: ['a', 'b', 'c', 'd', 'e'],
        extras: [{ label: 'container', value: 'c' }],
        output: { label: 'output_config', kind: 'other', raw: {} },
        turns: [
          {
            role: 'user',
            parts: [
              { type: 'text', text: 'q', cache: true },
              { type: 'document', name: 'document', raw: {} },
              {
                type: 'thinking',
                name: 'thinking',
                issuer: 'anthropic_messages',
                raw: {},
              },
            ],
          },
        ],
      }),
      'm',
    );
    expect(body.stop).toEqual(['a', 'b', 'c', 'd']);
    expect(transforms).toEqual([
      'top_k(dropped)',
      'output_config(dropped)',
      'container(dropped)',
      'stop_sequences(truncated)',
      'document(dropped)',
    ]);
    // Declared by the continuation guard, so only noted here.
    expect(notes).toMatchObject({
      droppedThinking: true,
      droppedCacheControl: true,
    });
  });
});

describe('writeAnthropic', () => {
  const options = { defaultMaxTokens: 1000 };

  it('keeps what Messages can carry and Chat cannot', () => {
    const { body, transforms } = writeAnthropic(toolRound, 'claude', options);
    expect(body.system).toBe('be brief');
    expect(body.max_tokens).toBe(32);
    expect(body.messages[2]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'and then?' },
        {
          type: 'tool_result',
          tool_use_id: 'c1',
          is_error: true,
          content: [
            { type: 'text', text: 'half done' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: PNG },
            },
          ],
        },
      ],
    });
    expect(transforms).toEqual([]);
  });

  it('hoists instructions, merges turns of one role, skips empty text', () => {
    const { body } = writeAnthropic(
      canon({
        source: 'openai_chat',
        maxOutputTokens: 8,
        turns: [
          {
            role: 'system',
            parts: [{ type: 'text', text: 'one' }],
            bare: true,
          },
          { role: 'user', parts: [{ type: 'text', text: '' }], bare: true },
          { role: 'user', parts: [{ type: 'text', text: 'a' }], bare: true },
          { role: 'user', parts: [{ type: 'text', text: 'b' }], bare: true },
          {
            role: 'system',
            parts: [{ type: 'text', text: 'two' }],
            bare: true,
          },
        ],
      }),
      'claude',
      options,
    );
    expect(body.system).toBe('one\ntwo');
    expect(body.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'a' },
          { type: 'text', text: 'b' },
        ],
      },
    ]);
  });

  it('sends a default cap under the name the client would have used', () => {
    const chat = writeAnthropic(canon({ source: 'openai_chat' }), 'c', options);
    expect(chat.body.max_tokens).toBe(1000);
    expect(chat.transforms).toEqual(['max_tokens(default)']);
    const responses = writeAnthropic(
      canon({ source: 'openai_responses' }),
      'c',
      options,
    );
    expect(responses.transforms).toEqual(['max_output_tokens(default)']);
  });

  it('writes top_k, its own vendor tools and its own thinking', () => {
    const thinking = { type: 'thinking', thinking: 't', signature: 's' };
    const { body, transforms } = writeAnthropic(
      canon({
        maxOutputTokens: 8,
        topK: 7,
        tools: [
          {
            kind: 'vendor',
            vendor: 'anthropic_messages',
            type: 'bash_20250124',
            raw: { type: 'bash_20250124', name: 'bash' },
          },
          {
            kind: 'vendor',
            vendor: 'openai_responses',
            type: 'web_search',
            raw: {},
          },
        ],
        turns: [
          {
            role: 'assistant',
            parts: [
              {
                type: 'thinking',
                name: 'thinking',
                issuer: 'anthropic_messages',
                raw: thinking,
              },
              {
                type: 'thinking',
                name: 'reasoning',
                issuer: 'openai_responses',
                raw: { type: 'reasoning' },
              },
              { type: 'text', text: 'a' },
              { type: 'text', text: 'b' },
            ],
          },
        ],
      }),
      'claude',
      options,
    );
    expect(body.top_k).toBe(7);
    expect(body.tools).toEqual([{ type: 'bash_20250124', name: 'bash' }]);
    // A model's text sent in pieces is one text.
    expect(body.messages[0].content).toEqual([
      thinking,
      { type: 'text', text: 'ab' },
    ]);
    expect(transforms).toEqual(['web_search(dropped)']);
  });

  it('declares the output format, the extras and a foreign effort', () => {
    const { transforms } = writeAnthropic(
      canon({
        source: 'openai_chat',
        maxOutputTokens: 8,
        output: { label: 'response_format', kind: 'json_object', raw: {} },
        extras: [{ label: 'seed', value: 1 }],
        reasoning: { label: 'reasoning_effort', effort: 'low', raw: 'low' },
      }),
      'claude',
      options,
    );
    expect(transforms).toEqual([
      'response_format(dropped)',
      'seed(dropped)',
      'reasoning_effort(dropped)',
    ]);
  });

  it('forbids parallel calls on the tool choice, never without tools', () => {
    const tools = [{ kind: 'function' as const, name: 'f' }];
    const base = { maxOutputTokens: 8, parallelToolCalls: false };
    expect(
      writeAnthropic(canon({ ...base, tools }), 'c', options).body.tool_choice,
    ).toEqual({ type: 'auto', disable_parallel_tool_use: true });
    expect(
      writeAnthropic(
        canon({ ...base, tools, toolChoice: { mode: 'none' } }),
        'c',
        options,
      ).body.tool_choice,
    ).toEqual({ type: 'none' });
    expect(
      writeAnthropic(
        canon({ ...base, toolChoice: { mode: 'required' } }),
        'c',
        options,
      ).body.tool_choice,
    ).toBeUndefined();
  });
});

describe('writeGemini from a Messages request', () => {
  it('writes the tool round without a chat body in between', () => {
    const { body, transforms } = writeGemini(toolRound, (id) =>
      id === 'c1' ? 'sig-1' : undefined,
    );
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'be brief' }] });
    expect(body.contents).toEqual([
      { role: 'user', parts: [{ text: 'look' }] },
      {
        role: 'model',
        parts: [
          { text: 'looking' },
          {
            functionCall: { name: 'shot', args: { x: 1 } },
            thoughtSignature: 'sig-1',
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'shot',
              response: {
                content: `${TOOL_ERROR_PREFIX}half done\n${TOOL_IMAGE_NOTE}`,
              },
            },
          },
        ],
      },
      {
        role: 'user',
        parts: [
          { inlineData: { mimeType: 'image/png', data: PNG } },
          { text: 'and then?' },
        ],
      },
    ]);
    expect(body.generationConfig).toEqual({ maxOutputTokens: 32 });
    expect(transforms).toEqual([TOOL_RESULT_IMAGES_TRANSFORM]);
  });

  it('keeps five stop strings, one more than a chat body could carry', () => {
    const parsed = parseMessagesRequest(
      JSON.stringify({
        model: 'm',
        max_tokens: 8,
        messages: [{ role: 'user', content: 'q' }],
        stop_sequences: ['a', 'b', 'c', 'd', 'e', 'f'],
        thinking: { type: 'enabled', budget_tokens: 1024 },
        top_k: 3,
      }),
    );
    if (!parsed.ok) throw new Error('fixture');
    const { body, transforms } = writeGemini(readMessages(parsed.request));
    expect(body.generationConfig?.stopSequences).toEqual([
      'a',
      'b',
      'c',
      'd',
      'e',
    ]);
    expect(transforms).toEqual([
      'stop_sequences(truncated)',
      'top_k(dropped)',
      'thinking_control(dropped)',
    ]);
  });

  it('signs a call it holds no signature for with the marker', () => {
    const { body } = writeGemini(toolRound);
    expect(body.contents[1].parts[1]).toMatchObject({
      thoughtSignature: UNSIGNED_CALL_SIGNATURE,
    });
  });

  it('leaves out a model turn with nothing Gemini can take', () => {
    const { body } = writeGemini(
      canon({
        turns: [
          { role: 'user', parts: [{ type: 'text', text: 'q' }], bare: true },
          {
            role: 'assistant',
            parts: [
              {
                type: 'thinking',
                name: 'thinking',
                issuer: 'anthropic_messages',
                raw: {},
              },
            ],
          },
        ],
      }),
    );
    expect(body.contents).toEqual([{ role: 'user', parts: [{ text: 'q' }] }]);
  });
});

describe('writeOllama from a Messages request', () => {
  it('writes instructions, the tool round and the moved image', () => {
    const { body, transforms } = writeOllama(toolRound, 'llama');
    expect(body).toEqual({
      model: 'llama',
      stream: false,
      options: { num_predict: 32 },
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'look' },
        {
          role: 'assistant',
          content: 'looking',
          tool_calls: [{ function: { name: 'shot', arguments: { x: 1 } } }],
        },
        {
          role: 'tool',
          tool_call_id: 'c1',
          content: `${TOOL_ERROR_PREFIX}half done\n${TOOL_IMAGE_NOTE}`,
        },
        { role: 'user', content: 'and then?', images: [PNG] },
      ],
    });
    expect(transforms).toEqual([TOOL_RESULT_IMAGES_TRANSFORM]);
  });

  it('declares a tool choice it cannot carry, but not `auto`', () => {
    const tools = [{ kind: 'function' as const, name: 'f', schema: {} }];
    expect(
      writeOllama(canon({ tools, toolChoice: { mode: 'auto' } }), 'm')
        .transforms,
    ).toEqual([]);
    const forced = writeOllama(
      canon({ tools, toolChoice: { mode: 'tool', name: 'f' } }),
      'm',
    );
    expect(forced.transforms).toEqual(['tool_choice(dropped)']);
    expect(forced.body.tools).toEqual([
      { type: 'function', function: { name: 'f', parameters: {} } },
    ]);
  });
});
