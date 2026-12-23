/**
 * Task 110: the three readers. A reader keeps what the client said, in the
 * client's order and under the client's names; nothing of a target's rules.
 */

import { describe, it, expect } from 'vitest';
import {
  binaryFromUrl,
  binaryToUrl,
  partLabel,
  textOfParts,
  vendorToolTransforms,
  type CanonPart,
} from '../../../src/protocols/canonical/model.js';
import {
  readChat,
  readChatBody,
} from '../../../src/protocols/canonical/read-chat.js';
import { readMessages } from '../../../src/protocols/canonical/read-messages.js';
import { readResponses } from '../../../src/protocols/canonical/read-responses.js';
import { parseMessagesRequest } from '../../../src/protocols/anthropic/messages-request.js';
import { parseChatRequest } from '../../../src/protocols/openai-chat/request.js';
import { parseResponsesRequest } from '../../../src/protocols/openai-responses/request.js';

function messages(body: Record<string, unknown>) {
  const parsed = parseMessagesRequest(
    JSON.stringify({ model: 'm', max_tokens: 64, ...body }),
  );
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
  return readMessages(parsed.request);
}
function chat(body: Record<string, unknown>) {
  const parsed = parseChatRequest(JSON.stringify({ model: 'm', ...body }));
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
  return readChat(parsed.request);
}
function responses(body: Record<string, unknown>) {
  const parsed = parseResponsesRequest(JSON.stringify({ model: 'm', ...body }));
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
  return readResponses(parsed.request);
}

const PNG = 'iVBORw0KGgo=';

describe('model helpers', () => {
  it('reads a data URL as bytes and gives the same URL back', () => {
    const url = `data:image/jpeg;base64,${PNG}`;
    const binary = binaryFromUrl(url);
    expect(binary).toEqual({
      kind: 'base64',
      mediaType: 'image/jpeg',
      data: PNG,
    });
    expect(binaryToUrl(binary, 'image/png')).toBe(url);
  });

  it('keeps any other URL as an address', () => {
    const binary = binaryFromUrl('https://example.test/a.png');
    expect(binary).toEqual({ kind: 'url', url: 'https://example.test/a.png' });
    expect(binaryToUrl(binary, 'image/png')).toBe('https://example.test/a.png');
  });

  it('states the fallback type only when the client named none', () => {
    expect(binaryToUrl({ kind: 'base64', data: PNG }, 'image/png')).toBe(
      `data:image/png;base64,${PNG}`,
    );
  });

  it('joins text parts only', () => {
    const parts: CanonPart[] = [
      { type: 'text', text: 'a' },
      { type: 'other', name: 'audio', raw: {} },
      { type: 'text', text: 'b' },
    ];
    expect(textOfParts(parts)).toBe('ab');
    expect(textOfParts(parts, '\n')).toBe('a\nb');
  });

  it('labels a part by the client name where there is one', () => {
    expect(partLabel({ type: 'other', name: 'search_result', raw: {} })).toBe(
      'search_result',
    );
    expect(
      partLabel({ type: 'tool_call', id: 'c', name: 'f', input: {} }),
    ).toBe('tool_call');
  });

  it('declares vendor tools once per vendor', () => {
    expect(
      vendorToolTransforms([
        { kind: 'function', name: 'f' },
        { kind: 'vendor', vendor: 'anthropic_messages', type: 'a', raw: {} },
        { kind: 'vendor', vendor: 'anthropic_messages', type: 'b', raw: {} },
        { kind: 'vendor', vendor: 'openai_responses', type: 'c', raw: {} },
      ]),
    ).toEqual(['anthropic_tools(dropped)', 'hosted_tools(dropped)']);
    expect(vendorToolTransforms([{ kind: 'function', name: 'f' }])).toEqual([]);
  });
});

describe('readMessages', () => {
  it('keeps a turn with its blocks in the order sent', () => {
    const canon = messages({
      system: [
        {
          type: 'text',
          text: 'be brief',
          cache_control: { type: 'ephemeral' },
        },
      ],
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 't', signature: 's' },
            { type: 'text', text: 'calling' },
            { type: 'tool_use', id: 'tu_1', name: 'f', input: { a: 1 } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'before' },
            {
              type: 'tool_result',
              tool_use_id: 'tu_1',
              is_error: true,
              content: [
                { type: 'text', text: 'boom' },
                {
                  type: 'image',
                  source: {
                    type: 'base64',
                    media_type: 'image/png',
                    data: PNG,
                  },
                },
              ],
            },
          ],
        },
      ],
    });
    expect(canon.source).toBe('anthropic_messages');
    expect(canon.system).toEqual([
      { type: 'text', text: 'be brief', cache: true },
    ]);
    expect(canon.turns[0]).toEqual({
      role: 'user',
      parts: [{ type: 'text', text: 'hi' }],
      bare: true,
    });
    expect(canon.turns[1].parts.map((p) => p.type)).toEqual([
      'thinking',
      'text',
      'tool_call',
    ]);
    expect(canon.turns[1].parts[0]).toMatchObject({
      name: 'thinking',
      issuer: 'anthropic_messages',
    });
    // Not reordered: putting results first is a rule of some targets.
    expect(canon.turns[2].parts).toEqual([
      { type: 'text', text: 'before' },
      {
        type: 'tool_result',
        callId: 'tu_1',
        isError: true,
        parts: [
          { type: 'text', text: 'boom' },
          {
            type: 'image',
            source: { kind: 'base64', mediaType: 'image/png', data: PNG },
          },
        ],
      },
    ]);
  });

  it('keeps a block it has no type for under its own name', () => {
    const canon = messages({
      messages: [
        {
          role: 'user',
          content: [{ type: 'search_result', source: 'x' }],
        },
      ],
    });
    expect(canon.turns[0].parts[0]).toMatchObject({
      type: 'other',
      name: 'search_result',
    });
  });

  it('reads controls, and keeps the ones without a field by name', () => {
    const canon = messages({
      messages: [{ role: 'user', content: 'q' }],
      temperature: 0.2,
      top_p: 0.9,
      top_k: 40,
      stop_sequences: ['a', '', 'b'],
      thinking: { type: 'enabled', budget_tokens: 1024 },
      output_config: { effort: 'high' },
      container: 'c_1',
      tool_choice: { type: 'any', disable_parallel_tool_use: true },
      tools: [
        { name: 'f', description: 'd', input_schema: { type: 'object' } },
        { type: 'web_search_20250305', name: 'web_search' },
      ],
    });
    expect(canon).toMatchObject({
      maxOutputTokens: 64,
      temperature: 0.2,
      topP: 0.9,
      topK: 40,
      stop: ['a', 'b'],
      stopLabel: 'stop_sequences',
      toolChoice: { mode: 'required' },
      parallelToolCalls: false,
      reasoning: { label: 'thinking_control' },
    });
    expect(canon.extras.map((e) => e.label)).toEqual([
      'output_config',
      'container',
    ]);
    expect(canon.tools).toEqual([
      {
        kind: 'function',
        name: 'f',
        description: 'd',
        schema: { type: 'object' },
      },
      {
        kind: 'vendor',
        vendor: 'anthropic_messages',
        type: 'web_search_20250305',
        raw: { type: 'web_search_20250305', name: 'web_search' },
      },
    ]);
  });

  it('does not count thinking that is switched off as a request', () => {
    const canon = messages({
      messages: [{ role: 'user', content: 'q' }],
      thinking: { type: 'disabled' },
    });
    expect(canon.reasoning).toBeUndefined();
  });
});

describe('readChat', () => {
  it('makes every message a turn where it stood', () => {
    const canon = chat({
      messages: [
        { role: 'system', content: 'rules' },
        { role: 'user', content: 'q' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'f', arguments: '{"a": 1}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', name: 'f', content: 'done' },
        { role: 'developer', content: 'more rules' },
      ],
    });
    expect(canon.system).toEqual([]);
    expect(canon.turns.map((t) => t.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
      'system',
    ]);
    expect(canon.turns[2].parts).toEqual([
      {
        type: 'tool_call',
        id: 'call_1',
        name: 'f',
        input: { a: 1 },
        // The client's own text, spacing included.
        argumentsText: '{"a": 1}',
      },
    ]);
    expect(canon.turns[3].parts).toEqual([
      {
        type: 'tool_result',
        callId: 'call_1',
        name: 'f',
        parts: [{ type: 'text', text: 'done' }],
      },
    ]);
  });

  it('reads images, inline files and parts it has no type for', () => {
    const canon = chat({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'see' },
            { type: 'image_url', image_url: { url: 'https://x.test/i.png' } },
            {
              type: 'file',
              file: { file_data: 'data:application/pdf;base64,JVBERg==' },
            },
            { type: 'file', file: { file_id: 'file_1' } },
            { type: 'input_audio', input_audio: { data: 'x', format: 'wav' } },
          ],
        },
      ],
    });
    const parts = canon.turns[0].parts;
    expect(parts[1]).toEqual({
      type: 'image',
      source: { kind: 'url', url: 'https://x.test/i.png' },
    });
    expect(parts[2]).toMatchObject({
      type: 'document',
      name: 'file',
      source: {
        kind: 'base64',
        mediaType: 'application/pdf',
        data: 'JVBERg==',
      },
    });
    expect(parts[3]).toMatchObject({ type: 'document', name: 'file' });
    expect((parts[3] as { source?: unknown }).source).toBeUndefined();
    expect(parts[4]).toMatchObject({ type: 'other', name: 'input_audio' });
  });

  it('reads the output format and the effort under the client names', () => {
    const schema = { type: 'object' };
    const canon = chat({
      messages: [{ role: 'user', content: 'q' }],
      response_format: { type: 'json_schema', json_schema: { schema } },
      reasoning_effort: 'low',
      stop: 'END',
      seed: 3,
      n: 1,
      parallel_tool_calls: false,
    });
    expect(canon.output).toMatchObject({
      label: 'response_format',
      kind: 'json_schema',
      schema,
    });
    expect(canon.reasoning).toMatchObject({
      label: 'reasoning_effort',
      effort: 'low',
    });
    expect(canon.stop).toEqual(['END']);
    expect(canon.parallelToolCalls).toBe(false);
    // `n: 1` asks for nothing.
    expect(canon.extras).toEqual([{ label: 'seed', value: 3 }]);
  });

  it('does not count a plain text format as a request', () => {
    const canon = chat({
      messages: [{ role: 'user', content: 'q' }],
      response_format: { type: 'text' },
    });
    expect(canon.output).toBeUndefined();
  });

  it('reads a body no surface parsed', () => {
    const canon = readChatBody({
      model: 'x',
      messages: [{ role: 'user', content: 'q' }],
      max_tokens: 9,
      tool_choice: 'required',
      stream: true,
    });
    expect(canon).toMatchObject({
      maxOutputTokens: 9,
      toolChoice: { mode: 'required' },
      stream: true,
    });
    expect(readChatBody(undefined).turns).toEqual([]);
  });
});

describe('readResponses', () => {
  it('groups the calls of one model turn and their outputs', () => {
    const canon = responses({
      instructions: 'be brief',
      input: [
        { role: 'user', content: 'compare' },
        { type: 'function_call', call_id: 'a', name: 'f', arguments: '{}' },
        {
          type: 'function_call',
          call_id: 'b',
          name: 'g',
          arguments: '{"x":1}',
        },
        { type: 'function_call_output', call_id: 'a', output: 'A' },
        { type: 'function_call_output', call_id: 'b', output: 'B' },
        { role: 'user', content: 'thanks' },
      ],
    });
    expect(canon.system).toEqual([{ type: 'text', text: 'be brief' }]);
    expect(
      canon.turns.map((t) => [t.role, t.parts.map((p) => p.type)]),
    ).toEqual([
      ['user', ['text']],
      ['assistant', ['tool_call', 'tool_call']],
      ['user', ['tool_result', 'tool_result']],
      ['user', ['text']],
    ]);
    expect(canon.turns[1].parts[1]).toMatchObject({
      id: 'b',
      input: { x: 1 },
      argumentsText: '{"x":1}',
    });
  });

  it('reads controls under the names Responses gives them', () => {
    const canon = responses({
      input: 'q',
      reasoning: { effort: 'high' },
      max_output_tokens: 99,
      parallel_tool_calls: false,
      tool_choice: { type: 'function', name: 'f' },
      tools: [{ type: 'function', name: 'f', parameters: { type: 'object' } }],
      text: { format: { type: 'json_object' } },
    });
    expect(canon).toMatchObject({
      maxOutputTokens: 99,
      parallelToolCalls: false,
      toolChoice: { mode: 'tool', name: 'f' },
      reasoning: { label: 'reasoning.effort', effort: 'high' },
      output: { label: 'text.format', kind: 'json_object' },
    });
    expect(canon.extras).toEqual([]);
    expect(canon.tools).toEqual([
      { kind: 'function', name: 'f', schema: { type: 'object' } },
    ]);
  });

  it('keeps a content part it has no type for under its own name', () => {
    const canon = responses({
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'read' },
            { type: 'refusal', refusal: 'no' },
          ],
        },
      ],
    });
    expect(canon.turns[0].parts[1]).toMatchObject({
      type: 'other',
      name: 'refusal',
    });
  });
});
