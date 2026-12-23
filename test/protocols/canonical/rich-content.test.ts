/**
 * Structured output, documents and images at a web address on translated
 * routes (Task 125): what each reader takes from the client and what each
 * writer sends, or declares it left out.
 */

import { describe, it, expect } from 'vitest';

import { anthropicSchema } from '../../../src/protocols/canonical/anthropic-schema.js';
import {
  fileSource,
  type CanonDocumentPart,
  type CanonOutput,
  type CanonPart,
  type CanonRequest,
} from '../../../src/protocols/canonical/model.js';
import {
  TOOL_DOCUMENT_NOTE,
  TOOL_IMAGE_NOTE,
} from '../../../src/protocols/canonical/normalize.js';
import { readChatBody } from '../../../src/protocols/canonical/read-chat.js';
import { readMessages } from '../../../src/protocols/canonical/read-messages.js';
import { readResponses } from '../../../src/protocols/canonical/read-responses.js';
import { writeAnthropic } from '../../../src/protocols/canonical/write-anthropic.js';
import { writeChat } from '../../../src/protocols/canonical/write-chat.js';
import { parseMessagesRequest } from '../../../src/protocols/anthropic/messages-request.js';
import { parseResponsesRequest } from '../../../src/protocols/openai-responses/request.js';
import { chatToResponsesRequest } from '../../../src/gateway/responses-bridge.js';
import { chatFeatures } from '../../../src/providers/chat-features.js';
import { writeGemini } from '../../../src/providers/google/translate.js';
import { writeOllama } from '../../../src/providers/ollama/translate.js';

const PDF = 'JVBERi0xLjQK';
const PDF_URL = `data:application/pdf;base64,${PDF}`;
const SCHEMA = {
  type: 'object',
  properties: { answer: { type: 'string' } },
  required: ['answer'],
};
const CLOSED = { ...SCHEMA, additionalProperties: false };

const canon = (over: Partial<CanonRequest> = {}): CanonRequest => ({
  source: 'openai_chat',
  system: [],
  turns: [{ role: 'user', parts: [{ type: 'text', text: 'q' }] }],
  tools: [],
  maxOutputTokens: 100,
  stop: [],
  stopLabel: 'stop',
  stream: false,
  extras: [],
  ...over,
});
const says = (...parts: CanonPart[]): CanonRequest =>
  canon({ turns: [{ role: 'user', parts }] });
const output = (over: Partial<CanonOutput> = {}): CanonOutput => ({
  label: 'response_format',
  kind: 'json_schema',
  schema: SCHEMA,
  raw: {},
  ...over,
});
const inlinePdf: CanonDocumentPart = {
  type: 'document',
  name: 'file',
  source: { kind: 'base64', mediaType: 'application/pdf', data: PDF },
  raw: {},
};
const remotePdf: CanonDocumentPart = {
  type: 'document',
  name: 'file',
  source: { kind: 'url', url: 'https://example.com/a.pdf?v=1' },
  raw: {},
};
const noBytes: CanonDocumentPart = { type: 'document', name: 'file', raw: {} };
const image = (url: string): CanonPart => ({
  type: 'image',
  source: { kind: 'url', url },
});

const messages = (body: Record<string, unknown>): CanonRequest => {
  const parsed = parseMessagesRequest(
    JSON.stringify({
      model: 'm',
      max_tokens: 10,
      messages: [{ role: 'user', content: 'q' }],
      ...body,
    }),
  );
  if (!parsed.ok) throw new Error('bad Messages body');
  return readMessages(parsed.request);
};
const responses = (body: Record<string, unknown>): CanonRequest => {
  const parsed = parseResponsesRequest(
    JSON.stringify({ model: 'm', input: 'q', ...body }),
  );
  if (!parsed.ok) throw new Error('bad Responses body');
  return readResponses(parsed.request);
};

describe('reading an output format', () => {
  it('Messages: output_config.format, apart from the effort beside it', () => {
    const format = { type: 'json_schema', schema: SCHEMA };
    const both = messages({ output_config: { format, effort: 'high' } });
    expect(both.output).toEqual({
      label: 'output_config',
      kind: 'json_schema',
      schema: SCHEMA,
      raw: format,
    });
    expect(both.extras).toEqual([
      { label: 'output_config.effort', value: 'high' },
    ]);
    const effort = messages({ output_config: { effort: 'high' } });
    expect(effort.output).toBeUndefined();
    expect(effort.extras.map((e) => e.label)).toEqual(['output_config']);
    const earlier = messages({ output_format: format });
    expect(earlier.output).toMatchObject({
      label: 'output_format',
      kind: 'json_schema',
    });
    expect(earlier.extras).toEqual([]);
    expect(
      messages({ output_config: { format: { type: 'grammar' } } }).output?.kind,
    ).toBe('other');
    expect(messages({ output_config: null }).extras).toEqual([]);
  });

  it('Chat and Responses: the schema with its name and strictness', () => {
    const fields = {
      name: 'a',
      description: 'd',
      schema: SCHEMA,
      strict: true,
    };
    expect(
      readChatBody({
        messages: [],
        response_format: { type: 'json_schema', json_schema: fields },
      }).output,
    ).toMatchObject({ label: 'response_format', ...fields });
    expect(
      responses({ text: { format: { type: 'json_schema', ...fields } } })
        .output,
    ).toMatchObject({ label: 'text.format', kind: 'json_schema', ...fields });
    expect(
      responses({ text: { format: { type: 'text' } } }).output,
    ).toBeUndefined();
    expect(responses({ text: { verbosity: 'low' } }).output).toBeUndefined();
  });
});

describe('reading a document', () => {
  it('Messages: inline, by address, and without bytes', () => {
    const read = (source: unknown, title?: string) =>
      messages({
        messages: [
          { role: 'user', content: [{ type: 'document', source, title }] },
        ],
      }).turns[0].parts[0];
    expect(
      read(
        { type: 'base64', media_type: 'application/pdf', data: PDF },
        'a.pdf',
      ),
    ).toMatchObject({
      type: 'document',
      name: 'document',
      filename: 'a.pdf',
      source: inlinePdf.source,
    });
    expect(read({ type: 'url', url: 'https://x.test/a.pdf' })).toMatchObject({
      source: { kind: 'url', url: 'https://x.test/a.pdf' },
    });
    // Its text is not base64 and must not be sent as if it were.
    for (const source of [
      { type: 'text', media_type: 'text/plain', data: 'hello' },
      { type: 'file', file_id: 'f' },
      undefined,
    ]) {
      expect(read(source)).not.toHaveProperty('source');
    }
  });

  it('Messages: a document inside a tool result', () => {
    const part = messages({
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't',
              content: [
                {
                  type: 'document',
                  source: {
                    type: 'base64',
                    media_type: 'application/pdf',
                    data: PDF,
                  },
                },
              ],
            },
          ],
        },
      ],
    }).turns[0].parts[0];
    expect(part).toMatchObject({
      type: 'tool_result',
      parts: [{ type: 'document', source: inlinePdf.source }],
    });
  });

  it('Responses: file_data, file_url and a bare file id', () => {
    const read = (file: Record<string, unknown>) =>
      responses({
        input: [{ role: 'user', content: [{ type: 'input_file', ...file }] }],
      }).turns[0].parts[0];
    expect(read({ file_data: PDF_URL, filename: 'a.pdf' })).toMatchObject({
      type: 'document',
      name: 'input_file',
      filename: 'a.pdf',
      source: inlinePdf.source,
    });
    expect(read({ file_url: 'https://x.test/a.pdf' })).toMatchObject({
      source: { kind: 'url', url: 'https://x.test/a.pdf' },
    });
    expect(read({ file_id: 'file_1' })).not.toHaveProperty('source');
  });

  it('takes only a data URL or a web address as a source', () => {
    expect(fileSource(PDF_URL)).toEqual(inlinePdf.source);
    expect(fileSource('http://x.test/a')).toEqual({
      kind: 'url',
      url: 'http://x.test/a',
    });
    for (const value of [
      PDF,
      'gs://bucket/a.pdf',
      'file:///etc/passwd',
      '',
      7,
    ]) {
      expect(fileSource(value)).toBeUndefined();
    }
  });
});

describe('writing Chat Completions', () => {
  it('sends a schema where the endpoint takes one, else declares the drop', () => {
    const request = canon({
      output: output({ name: 'my answer!', strict: true, description: 'd' }),
    });
    const sent = writeChat(request, 'm', { answerFormat: 'json_schema' });
    expect(sent.body.response_format).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'my_answer_',
        description: 'd',
        schema: SCHEMA,
        strict: true,
      },
    });
    expect(sent.transforms).toEqual([]);
    for (const answerFormat of ['json_object', undefined] as const) {
      const dropped = writeChat(request, 'm', { answerFormat });
      expect(dropped.body).not.toHaveProperty('response_format');
      expect(dropped.transforms).toEqual(['response_format(dropped)']);
    }
  });

  it('names an unnamed schema and cuts a long name', () => {
    const nameOf = (name?: string) =>
      (
        writeChat(canon({ output: output({ name }) }), 'm', {
          answerFormat: 'json_schema',
        }).body.response_format as { json_schema: { name: string } }
      ).json_schema.name;
    expect(nameOf()).toBe('response');
    expect(nameOf('')).toBe('response');
    expect(nameOf('x'.repeat(80))).toBe('x'.repeat(64));
  });

  it('sends plain JSON mode to either kind of endpoint, not to others', () => {
    const request = canon({
      output: output({ kind: 'json_object', schema: undefined }),
    });
    for (const answerFormat of ['json_schema', 'json_object'] as const) {
      expect(
        writeChat(request, 'm', { answerFormat }).body.response_format,
      ).toEqual({ type: 'json_object' });
    }
    expect(writeChat(request, 'm').transforms).toEqual([
      'response_format(dropped)',
    ]);
    expect(
      writeChat(canon({ output: output({ kind: 'other' }) }), 'm', {
        answerFormat: 'json_schema',
      }).transforms,
    ).toEqual(['response_format(dropped)']);
  });

  it('sends an inline PDF as a file part, and only that', () => {
    const sent = writeChat(
      says({ ...inlinePdf, filename: 'a.pdf' }, inlinePdf),
      'm',
      { documents: true },
    );
    expect(sent.body.messages[0].content).toEqual([
      { type: 'file', file: { filename: 'a.pdf', file_data: PDF_URL } },
      { type: 'file', file: { filename: 'document.pdf', file_data: PDF_URL } },
    ]);
    expect(sent.transforms).toEqual([]);
    const docx: CanonDocumentPart = {
      ...inlinePdf,
      source: { kind: 'base64', mediaType: 'application/msword', data: 'QQ==' },
    };
    for (const part of [remotePdf, noBytes, docx]) {
      expect(
        writeChat(says(part), 'm', { documents: true }).transforms,
      ).toEqual(['file(dropped)']);
    }
    expect(writeChat(says(inlinePdf), 'm').transforms).toEqual([
      'file(dropped)',
    ]);
  });

  it('moves a tool result document it can carry, and keeps one it cannot', () => {
    const request = canon({
      turns: [
        {
          role: 'assistant',
          parts: [{ type: 'tool_call', id: 't', name: 'read', input: {} }],
        },
        {
          role: 'user',
          parts: [
            {
              type: 'tool_result',
              callId: 't',
              parts: [{ type: 'text', text: 'read it' }, inlinePdf],
            },
          ],
        },
      ],
    });
    const sent = writeChat(request, 'm', { documents: true });
    expect(sent.body.messages.slice(1)).toEqual([
      {
        role: 'tool',
        tool_call_id: 't',
        content: `read it\n${TOOL_DOCUMENT_NOTE}`,
      },
      {
        role: 'user',
        content: [
          {
            type: 'file',
            file: { filename: 'document.pdf', file_data: PDF_URL },
          },
        ],
      },
    ]);
    expect(sent.transforms).toEqual(['tool_result_documents(moved)']);
    const kept = writeChat(request, 'm');
    expect(kept.transforms).toEqual([]);
    expect(JSON.stringify(kept.body)).not.toContain(TOOL_DOCUMENT_NOTE);
    expect(TOOL_DOCUMENT_NOTE).not.toBe(TOOL_IMAGE_NOTE);
  });
});

describe('the Responses form of a translated chat body', () => {
  it('carries the schema and the PDF', () => {
    const chat = writeChat(
      canon({
        turns: [{ role: 'user', parts: [inlinePdf] }],
        output: output({ name: 'a', strict: false }),
      }),
      'm',
      { answerFormat: 'json_schema', documents: true },
    ).body;
    const body = chatToResponsesRequest(
      chat as unknown as Record<string, unknown>,
    );
    expect(body.text).toEqual({
      format: { type: 'json_schema', name: 'a', schema: SCHEMA, strict: false },
    });
    expect(body.input).toEqual([
      {
        role: 'user',
        content: [
          { type: 'input_file', filename: 'document.pdf', file_data: PDF_URL },
        ],
      },
    ]);
    expect(
      chatToResponsesRequest({
        messages: [],
        response_format: { type: 'json_object' },
      }).text,
    ).toEqual({ format: { type: 'json_object' } });
    expect(chatToResponsesRequest({ messages: [] })).not.toHaveProperty('text');
  });
});

describe('a schema for Anthropic', () => {
  it('is closed, and otherwise unchanged', () => {
    expect(anthropicSchema(SCHEMA)).toEqual({ schema: CLOSED, relaxed: false });
    expect(anthropicSchema({ ...SCHEMA, additionalProperties: true })).toEqual({
      schema: CLOSED,
      relaxed: false,
    });
    const nested = {
      $schema: 'x',
      type: 'object',
      properties: {
        list: { type: 'array', items: SCHEMA },
        kind: { enum: ['a', null, 1] },
        fixed: { const: 'a' },
        either: { anyOf: [SCHEMA, { type: 'null' }] },
        point: { $ref: '#/$defs/Point' },
        empty: { type: 'object', additionalProperties: false },
      },
      $defs: { Point: SCHEMA },
    };
    expect(anthropicSchema(nested)).toEqual({
      relaxed: false,
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          list: { type: 'array', items: CLOSED },
          kind: { enum: ['a', null, 1] },
          fixed: { const: 'a' },
          either: { anyOf: [CLOSED, { type: 'null' }] },
          point: { $ref: '#/$defs/Point' },
          empty: { type: 'object', additionalProperties: false },
        },
        $defs: { Point: CLOSED },
      },
    });
  });

  it('loses value constraints, and says so', () => {
    expect(
      anthropicSchema({
        type: 'object',
        properties: {
          n: { type: 'number', minimum: 1, maximum: 5 },
          s: { type: 'string', pattern: '^a', format: 'email', maxLength: 4 },
          l: { type: 'array', items: { type: 'string' }, minItems: 2 },
        },
      }),
    ).toEqual({
      relaxed: true,
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          n: { type: 'number' },
          s: { type: 'string' },
          l: { type: 'array', items: { type: 'string' } },
        },
      },
    });
  });

  it('a property may be called what a keyword is called', () => {
    const schema = {
      type: 'object',
      properties: { minimum: { type: 'number' }, oneOf: { type: 'string' } },
    };
    expect(anthropicSchema(schema)).toEqual({
      relaxed: false,
      schema: { ...schema, additionalProperties: false },
    });
  });

  it('is refused when the shape cannot be expressed', () => {
    const inside = (value: unknown) => ({
      type: 'object',
      properties: { a: value },
    });
    const bad: Array<[string, unknown]> = [
      ['no object', 'text'],
      ['undefined', undefined],
      ['oneOf', inside({ oneOf: [SCHEMA] })],
      ['allOf', inside({ allOf: [SCHEMA] })],
      ['not', inside({ not: SCHEMA })],
      ['vendor keyword', inside({ type: 'string', nullable: true })],
      ['anyOf beside type', inside({ type: 'string', anyOf: [{}] })],
      ['anyOf of no schemas', inside({ anyOf: ['a'] })],
      ['complex enum', inside({ enum: [{ a: 1 }] })],
      ['complex const', inside({ const: { a: 1 } })],
      ['external ref', inside({ $ref: 'https://x.test/s.json' })],
      ['ref to the root', inside({ $ref: '#' })],
      ['tuple items', inside({ type: 'array', items: [SCHEMA] })],
      ['boolean property schema', inside(true)],
      ['open object', inside({ type: 'object' })],
      [
        'map',
        inside({ type: 'object', additionalProperties: { type: 'string' } }),
      ],
      [
        'named and mapped',
        { ...SCHEMA, additionalProperties: { type: 'string' } },
      ],
      [
        'recursion',
        {
          $ref: '#/$defs/A',
          $defs: {
            A: inside({ $ref: '#/$defs/B' }),
            B: inside({ $ref: '#/$defs/A' }),
          },
        },
      ],
    ];
    for (const [label, schema] of bad) {
      expect(anthropicSchema(schema), label).toBeUndefined();
    }
  });
});

describe('writing Anthropic Messages', () => {
  const options = {
    defaultMaxTokens: 10,
    structuredOutput: true,
    documents: true,
  };

  it('sends the schema, declaring what was relaxed or dropped', () => {
    const sent = writeAnthropic(canon({ output: output() }), 'm', options);
    expect(sent.body.output_config).toEqual({
      format: { type: 'json_schema', schema: CLOSED },
    });
    expect(sent.transforms).toEqual([]);
    const relaxed = writeAnthropic(
      canon({
        output: output({
          schema: { type: 'object', properties: { n: { minimum: 1 } } },
        }),
      }),
      'm',
      options,
    );
    expect(relaxed.body.output_config).toBeDefined();
    expect(relaxed.transforms).toEqual(['response_format(relaxed)']);
    const dropped: Array<[string, CanonRequest, typeof options]> = [
      [
        'shape',
        canon({ output: output({ schema: { oneOf: [SCHEMA] } }) }),
        options,
      ],
      [
        'no schema',
        canon({ output: output({ kind: 'json_object', schema: undefined }) }),
        options,
      ],
      [
        'model without it',
        canon({ output: output() }),
        { ...options, structuredOutput: false },
      ],
      [
        'answer already begun',
        canon({
          output: output(),
          turns: [
            { role: 'user', parts: [{ type: 'text', text: 'q' }] },
            { role: 'assistant', parts: [{ type: 'text', text: '{' }] },
          ],
        }),
        options,
      ],
    ];
    for (const [label, request, opts] of dropped) {
      const { body, transforms } = writeAnthropic(request, 'm', opts);
      expect(body, label).not.toHaveProperty('output_config');
      expect(transforms, label).toEqual(['response_format(dropped)']);
    }
  });

  it('sends a PDF inline or by https address', () => {
    const sent = writeAnthropic(says(inlinePdf, remotePdf), 'm', options);
    expect(sent.body.messages[0].content).toEqual([
      {
        type: 'document',
        source: { type: 'base64', media_type: 'application/pdf', data: PDF },
      },
      {
        type: 'document',
        source: { type: 'url', url: 'https://example.com/a.pdf?v=1' },
      },
    ]);
    expect(sent.transforms).toEqual([]);
    const plain: CanonDocumentPart = {
      ...remotePdf,
      source: { kind: 'url', url: 'http://example.com/a.pdf' },
    };
    for (const part of [noBytes, plain]) {
      expect(writeAnthropic(says(part), 'm', options).transforms).toEqual([
        'file(dropped)',
      ]);
    }
    expect(
      writeAnthropic(says(inlinePdf), 'm', { ...options, documents: false })
        .transforms,
    ).toEqual(['file(dropped)']);
  });
});

describe('writing Gemini', () => {
  const partsOf = (request: CanonRequest, model?: string) => {
    const { body, transforms } = writeGemini(request, undefined, model);
    return { parts: body.contents[0].parts, transforms };
  };

  it('has Gemini fetch an https image or document', () => {
    expect(
      partsOf(
        says(
          image('https://x.test/a.JPG?size=1'),
          image('https://x.test/picture'),
          image('https://x.test/a.svg'),
          remotePdf,
        ),
        'gemini-3-flash',
      ),
    ).toEqual({
      parts: [
        {
          fileData: {
            fileUri: 'https://x.test/a.JPG?size=1',
            mimeType: 'image/jpeg',
          },
        },
        // The type is optional: better none than a guess.
        { fileData: { fileUri: 'https://x.test/picture' } },
        { fileData: { fileUri: 'https://x.test/a.svg' } },
        {
          fileData: {
            fileUri: 'https://example.com/a.pdf?v=1',
            mimeType: 'application/pdf',
          },
        },
      ],
      transforms: [],
    });
  });

  it('writes the address as text, declared, where Gemini cannot fetch it', () => {
    expect(
      partsOf(says(image('http://x.test/a.png')), 'gemini-3-flash'),
    ).toEqual({
      parts: [{ text: '[image: http://x.test/a.png]' }],
      transforms: ['remote_image(as_text)'],
    });
    const old = partsOf(
      says(image('https://x.test/a.png'), remotePdf),
      'gemini-2.0-flash',
    );
    expect(old.parts).toEqual([{ text: '[image: https://x.test/a.png]' }]);
    expect(old.transforms).toEqual(['remote_image(as_text)', 'file(dropped)']);
  });

  it('sends a schema beside tools only from Gemini 3 on', () => {
    const request = canon({
      output: output(),
      tools: [{ kind: 'function', name: 'f', schema: {} }],
    });
    const now = writeGemini(request, undefined, 'gemini-3-flash');
    expect(now.body.generationConfig?.responseJsonSchema).toEqual(SCHEMA);
    expect(now.transforms).toEqual([]);
    const before = writeGemini(request, undefined, 'gemini-2.5-pro');
    expect(before.body.generationConfig).not.toHaveProperty('responseMimeType');
    expect(before.transforms).toEqual(['response_format(dropped)']);
    // Without tools the older model takes it.
    expect(
      writeGemini(canon({ output: output() }), undefined, 'gemini-2.5-pro').body
        .generationConfig?.responseJsonSchema,
    ).toEqual(SCHEMA);
  });
});

describe('writing Ollama', () => {
  it('declares an image it was only given the address of', () => {
    const remote = writeOllama(says(image('https://x.test/a.png')), 'm');
    expect(remote.transforms).toEqual(['remote_image(as_text)']);
    expect(remote.body.messages[0].content).toContain('https://x.test/a.png');
    expect(
      writeOllama(
        says({ type: 'image', source: { kind: 'base64', data: 'QQ==' } }),
        'm',
      ).transforms,
    ).toEqual([]);
  });
});

describe('what a chat endpoint takes', () => {
  const always = () => true;
  const never = () => false;
  const unknown = (_: string, otherwise: boolean) => otherwise;

  it('needs both the endpoint and the model', () => {
    expect(chatFeatures('openai', always)).toEqual({
      answerFormat: 'json_schema',
      documents: true,
    });
    expect(chatFeatures('openai', never)).toEqual({ documents: false });
    // A model the catalogue does not know is not sent a schema or a file.
    expect(chatFeatures('openai', unknown)).toEqual({ documents: false });
  });

  it('never sends a schema to an endpoint that takes only JSON mode', () => {
    for (const provider of ['zai', 'deepseek']) {
      expect(chatFeatures(provider, always)).toEqual({
        answerFormat: 'json_object',
        documents: false,
      });
      expect(chatFeatures(provider, unknown).answerFormat).toBe('json_object');
      expect(chatFeatures(provider, never).answerFormat).toBeUndefined();
    }
  });

  it('assumes nothing of a provider it does not list', () => {
    for (const provider of ['groq', 'xai', 'my-own']) {
      expect(chatFeatures(provider, always)).toEqual({ documents: false });
    }
  });
});
