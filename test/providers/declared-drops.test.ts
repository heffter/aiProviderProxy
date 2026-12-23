/**
 * Task 101: what the Gemini and Ollama translators map, and what they
 * declare as dropped. Found by the conformance suite: before, both left
 * `response_format`, `stop`, `reasoning_effort` and file parts out without a
 * word, and Ollama left user images out too.
 */

import { describe, it, expect } from 'vitest';
import {
  chatToGeminiRequest,
  translateChatToGemini,
} from '../../src/providers/google/translate.js';
import {
  chatToOllamaRequest,
  translateChatToOllama,
} from '../../src/providers/ollama/translate.js';

const SCHEMA = {
  type: 'object',
  properties: { answer: { type: 'string' } },
  required: ['answer'],
};
const jsonSchema = {
  type: 'json_schema',
  json_schema: { name: 'a', schema: SCHEMA },
};
const user = (content: unknown) => ({ role: 'user', content });
const tool = {
  type: 'function',
  function: { name: 'f', parameters: { type: 'object', properties: {} } },
};

/** What the Ollama writer, which maps few controls, declares for a body. */
const declared = (controls: Record<string, unknown>): string[] =>
  translateChatToOllama({ messages: [user('q')], ...controls }).transforms;

describe('chat controls a writer has no place for', () => {
  it('declares what a request sets and the writer does not map', () => {
    expect(
      declared({
        seed: 7,
        reasoning_effort: 'low',
        stop: ['x'],
        temperature: 1,
      }),
    ).toEqual(['seed(dropped)', 'reasoning_effort(dropped)']);
  });

  it('says nothing about a value that asks for nothing', () => {
    expect(
      declared({
        n: 1,
        logprobs: false,
        frequency_penalty: 0,
        presence_penalty: 0,
        response_format: { type: 'text' },
        tool_choice: 'auto',
        parallel_tool_calls: true,
        seed: null,
      }),
    ).toEqual([]);
  });

  it('declares a control that does ask for something', () => {
    expect(
      declared({ n: 2, tool_choice: 'required', parallel_tool_calls: false }),
    ).toEqual([
      'n(dropped)',
      'tool_choice(dropped)',
      'parallel_tool_calls(dropped)',
    ]);
  });
});

describe('chat to Gemini: controls', () => {
  it('maps a JSON schema to responseJsonSchema', () => {
    const { body, transforms } = translateChatToGemini({
      messages: [user('q')],
      response_format: jsonSchema,
    });
    expect(body.generationConfig).toEqual({
      responseMimeType: 'application/json',
      responseJsonSchema: SCHEMA,
    });
    expect(transforms).toEqual([]);
  });

  it('maps json_object to the JSON mime type alone', () => {
    const { body } = translateChatToGemini({
      messages: [user('q')],
      response_format: { type: 'json_object' },
    });
    expect(body.generationConfig).toEqual({
      responseMimeType: 'application/json',
    });
  });

  it('leaves a text format out', () => {
    const { body, transforms } = translateChatToGemini({
      messages: [user('q')],
      response_format: { type: 'text' },
    });
    expect(body.generationConfig).toBeUndefined();
    expect(transforms).toEqual([]);
  });

  it('maps stop, one string or a list, and declares a cut list', () => {
    expect(
      translateChatToGemini({ messages: [user('q')], stop: 'END' }).body
        .generationConfig,
    ).toEqual({ stopSequences: ['END'] });
    const many = translateChatToGemini({
      messages: [user('q')],
      stop: ['a', 'b', 'c', 'd', 'e', 'f'],
    });
    expect(many.body.generationConfig?.stopSequences).toEqual([
      'a',
      'b',
      'c',
      'd',
      'e',
    ]);
    expect(many.transforms).toEqual(['stop(truncated)']);
  });

  it('maps tool_choice to the function calling mode', () => {
    const config = (tool_choice: unknown) =>
      translateChatToGemini({
        messages: [user('q')],
        tools: [tool],
        tool_choice,
      }).body.toolConfig;
    expect(config('none')).toEqual({ functionCallingConfig: { mode: 'NONE' } });
    expect(config('required')).toEqual({
      functionCallingConfig: { mode: 'ANY' },
    });
    expect(config({ type: 'function', function: { name: 'f' } })).toEqual({
      functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['f'] },
    });
    expect(config('auto')).toBeUndefined();
  });

  it('sends no tool config without tools', () => {
    const { body } = translateChatToGemini({
      messages: [user('q')],
      tool_choice: 'required',
    });
    expect(body.toolConfig).toBeUndefined();
  });

  it('declares the controls Gemini has no mapping for here', () => {
    const { body, transforms } = translateChatToGemini({
      messages: [user('q')],
      reasoning_effort: 'high',
      seed: 3,
    });
    expect(transforms).toEqual(['seed(dropped)', 'reasoning_effort(dropped)']);
    expect(JSON.stringify(body)).not.toContain('seed');
  });

  it('the plain wrapper returns the same body', () => {
    const request = { messages: [user('q')], stop: ['x'] };
    expect(chatToGeminiRequest(request)).toEqual(
      translateChatToGemini(request).body,
    );
  });
});

describe('chat to Gemini: files', () => {
  it('sends an inline file as inlineData', () => {
    const { body, transforms } = translateChatToGemini({
      messages: [
        user([
          {
            type: 'file',
            file: {
              filename: 'a.pdf',
              file_data: 'data:application/pdf;base64,QUJD',
            },
          },
          { type: 'text', text: 'summarize' },
        ]),
      ],
    });
    expect(body.contents[0].parts).toEqual([
      { inlineData: { mimeType: 'application/pdf', data: 'QUJD' } },
      { text: 'summarize' },
    ]);
    expect(transforms).toEqual([]);
  });

  it("declares a file id, which names another provider's store", () => {
    const { body, transforms } = translateChatToGemini({
      messages: [
        user([
          { type: 'file', file: { file_id: 'file-1' } },
          { type: 'text', text: 'summarize' },
        ]),
      ],
    });
    expect(body.contents[0].parts).toEqual([{ text: 'summarize' }]);
    expect(transforms).toEqual(['file(dropped)']);
  });

  it('declares a part of a kind it does not know, once', () => {
    const audio = { type: 'input_audio', input_audio: { data: 'QQ==' } };
    const { transforms } = translateChatToGemini({
      messages: [user([audio, audio, { type: 'text', text: 'q' }])],
    });
    expect(transforms).toEqual(['input_audio(dropped)']);
  });
});

describe('chat to Ollama', () => {
  it('sends a data URL image as base64 next to the text', () => {
    const { body, transforms } = translateChatToOllama({
      model: 'llava',
      messages: [
        user([
          {
            type: 'image_url',
            image_url: { url: 'data:image/png;base64,QUJD' },
          },
          { type: 'text', text: 'what is this?' },
        ]),
      ],
    });
    expect(body.messages).toEqual([
      { role: 'user', content: 'what is this?', images: ['QUJD'] },
    ]);
    expect(transforms).toEqual([]);
  });

  it('keeps a remote image as its address in the text', () => {
    const { body } = translateChatToOllama({
      model: 'llava',
      messages: [
        user([
          { type: 'text', text: 'what is this?' },
          { type: 'image_url', image_url: 'https://example.com/a.png' },
        ]),
      ],
    });
    expect(body.messages[0]).toEqual({
      role: 'user',
      content: 'what is this?\n[image: https://example.com/a.png]',
    });
  });

  it('adds no images field to a message without images', () => {
    const { body } = translateChatToOllama({
      model: 'm',
      messages: [user('q'), user([{ type: 'text', text: 'r' }])],
    });
    expect(body.messages.every((m) => !('images' in m))).toBe(true);
  });

  it('maps a JSON schema to format, and json_object to "json"', () => {
    expect(
      translateChatToOllama({
        model: 'm',
        messages: [user('q')],
        response_format: jsonSchema,
      }).body.format,
    ).toEqual(SCHEMA);
    expect(
      translateChatToOllama({
        model: 'm',
        messages: [user('q')],
        response_format: { type: 'json_object' },
      }).body.format,
    ).toBe('json');
    expect(
      translateChatToOllama({ model: 'm', messages: [user('q')] }).body,
    ).not.toHaveProperty('format');
  });

  it('maps stop into the options', () => {
    expect(
      translateChatToOllama({ model: 'm', messages: [user('q')], stop: 'END' })
        .body.options,
    ).toEqual({ stop: ['END'] });
  });

  it('declares what Ollama has no place for', () => {
    const { transforms } = translateChatToOllama({
      model: 'm',
      messages: [
        user([
          {
            type: 'file',
            file: { file_data: 'data:application/pdf;base64,QQ==' },
          },
          { type: 'text', text: 'q' },
        ]),
      ],
      tools: [tool],
      tool_choice: 'required',
      reasoning_effort: 'low',
    });
    expect(transforms).toEqual([
      'reasoning_effort(dropped)',
      'tool_choice(dropped)',
      'file(dropped)',
    ]);
  });

  it('the plain wrapper returns the same body', () => {
    const request = { model: 'm', messages: [user('q')], stop: ['x'] };
    expect(chatToOllamaRequest(request)).toEqual(
      translateChatToOllama(request).body,
    );
  });
});
