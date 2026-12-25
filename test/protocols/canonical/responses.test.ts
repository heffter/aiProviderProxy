/**
 * The canonical response (Task 131): readers per upstream protocol and
 * writers per client protocol. The pairwise translators built from them
 * keep their own tests.
 */

import { describe, it, expect } from 'vitest';

import {
  readChatResponse,
  readMessagesResponse,
  readResponsesResponse,
} from '../../../src/protocols/canonical/read-response.js';
import type { CanonResponse } from '../../../src/protocols/canonical/response.js';
import {
  writeChatCompletion,
  writeChatFinish,
  writeMessagesContent,
  writeMessagesStop,
} from '../../../src/protocols/canonical/write-response.js';
import { readGeminiResponse } from '../../../src/providers/google/translate.js';
import { readOllamaResponse } from '../../../src/providers/ollama/translate.js';

/** One answer, as each upstream protocol says it. */
const EXPECTED: CanonResponse = {
  id: 'r1',
  parts: [
    { type: 'text', text: 'Checking.' },
    {
      type: 'tool_call',
      id: 't1',
      name: 'weather',
      argumentsText: '{"city":"Paris"}',
    },
  ],
  stop: 'tool_calls',
  usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 60 },
};

describe('readers', () => {
  it('read the same answer from Chat, Messages and Responses', () => {
    expect(
      readChatResponse({
        id: 'r1',
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: 'Checking.',
              tool_calls: [
                {
                  id: 't1',
                  function: {
                    name: 'weather',
                    arguments: '{"city":"Paris"}',
                  },
                },
              ],
            },
          },
        ],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 20,
          prompt_tokens_details: { cached_tokens: 60 },
        },
      }),
    ).toEqual(EXPECTED);
    expect(
      readMessagesResponse({
        id: 'r1',
        stop_reason: 'tool_use',
        content: [
          { type: 'text', text: 'Checking.' },
          {
            type: 'tool_use',
            id: 't1',
            name: 'weather',
            input: { city: 'Paris' },
          },
        ],
        // The parts of the prompt are counted apart here.
        usage: {
          input_tokens: 30,
          cache_read_input_tokens: 60,
          cache_creation_input_tokens: 10,
          output_tokens: 20,
        },
      }),
    ).toEqual(EXPECTED);
    expect(
      readResponsesResponse({
        id: 'r1',
        status: 'completed',
        output: [
          {
            type: 'message',
            content: [{ type: 'output_text', text: 'Checking.' }],
          },
          {
            type: 'function_call',
            call_id: 't1',
            name: 'weather',
            arguments: '{"city":"Paris"}',
          },
        ],
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          input_tokens_details: { cached_tokens: 60 },
        },
      }),
    ).toEqual(EXPECTED);
  });

  it('keep reasoning apart from the answer, with its issuer', () => {
    const chat = (message: unknown) =>
      readChatResponse({ choices: [{ message }] }).parts;
    expect(chat({ content: 'a', reasoning_content: 'x' })).toEqual([
      { type: 'thinking', issuer: 'openai_chat', text: 'x' },
      { type: 'text', text: 'a' },
    ]);
    expect(chat({ reasoning: 'y' })).toEqual([
      { type: 'thinking', issuer: 'openai_chat', text: 'y' },
    ]);
    expect(
      readMessagesResponse({
        content: [
          { type: 'thinking', thinking: 'z', signature: 's' },
          { type: 'redacted_thinking', data: 'q' },
        ],
      }).parts,
    ).toEqual([
      { type: 'thinking', issuer: 'anthropic_messages', text: 'z' },
      { type: 'thinking', issuer: 'anthropic_messages' },
    ]);
  });

  it('say why a Responses answer was cut', () => {
    const stop = (over: Record<string, unknown>) =>
      readResponsesResponse({ output: [], ...over }).stop;
    expect(stop({ status: 'completed' })).toBe('end');
    expect(stop({ status: 'incomplete' })).toBe('length');
    expect(
      stop({
        status: 'incomplete',
        incomplete_details: { reason: 'content_filter' },
      }),
    ).toBe('filtered');
  });

  it('read an odd body as a short answer, never as an error', () => {
    for (const read of [
      readChatResponse,
      readMessagesResponse,
      readResponsesResponse,
      (body: unknown) => readGeminiResponse(body, 'c'),
      (body: unknown) => readOllamaResponse(body, 'c'),
    ]) {
      for (const body of [undefined, null, 'text', 7, {}, { usage: null }]) {
        expect(read(body)).toEqual({ parts: [], stop: 'end' });
      }
    }
    expect(
      readChatResponse({ choices: [{ message: { tool_calls: [null] } }] })
        .parts,
    ).toEqual([
      {
        type: 'tool_call',
        id: expect.stringMatching(/^call_/) as string,
        name: '',
        argumentsText: '',
      },
    ]);
  });
});

describe('writers', () => {
  it('give each stop its name in either protocol', () => {
    expect(
      (['end', 'length', 'tool_calls', 'filtered'] as const).map((stop) => [
        writeChatFinish(stop),
        writeMessagesStop(stop),
      ]),
    ).toEqual([
      ['stop', 'end_turn'],
      ['length', 'max_tokens'],
      ['tool_calls', 'tool_use'],
      ['content_filter', 'refusal'],
    ]);
  });

  it('write what they read back as a chat completion', () => {
    const envelope = { id: 'r1', created: 1, model: 'm' };
    const written = writeChatCompletion(EXPECTED, envelope);
    expect(written).toMatchObject({ ...envelope, object: 'chat.completion' });
    expect(readChatResponse(written)).toEqual({
      ...EXPECTED,
      usage: { ...EXPECTED.usage, totalTokens: 120 },
    });
  });

  it('write Anthropic blocks, with thinking only where there is text', () => {
    expect(
      writeMessagesContent({
        stop: 'tool_calls',
        parts: [
          { type: 'thinking', issuer: 'openai_chat', text: 'hm' },
          { type: 'thinking', issuer: 'openai_chat' },
          { type: 'text', text: '' },
          { type: 'text', text: 'a' },
          { type: 'tool_call', id: 't', name: 'f', argumentsText: '{"a":' },
          { type: 'tool_call', id: 'u', name: 'g', argumentsText: '' },
        ],
      }),
    ).toEqual([
      { type: 'thinking', thinking: 'hm' },
      { type: 'text', text: 'a' },
      { type: 'tool_use', id: 't', name: 'f', input: {} },
      { type: 'tool_use', id: 'u', name: 'g', input: {} },
    ]);
  });
});
