/**
 * What a request needs from its model, read from the body of any surface
 * (Task 109).
 */

import { describe, it, expect } from 'vitest';
import { requestFeatures } from '../../src/routing/request-features.js';
import { requiredCapabilitiesFor } from '../../src/routing/engine.js';

const none = {
  tools: false,
  reasoning: false,
  vision: false,
  documents: false,
  structuredOutput: false,
};

describe('requestFeatures', () => {
  it('finds nothing in a plain text request', () => {
    expect(
      requestFeatures({ messages: [{ role: 'user', content: 'hi' }] }),
    ).toEqual(none);
    expect(requestFeatures({ input: 'hi' })).toEqual(none);
    expect(requestFeatures({})).toEqual(none);
    expect(requestFeatures({ tools: [] })).toEqual(none);
  });

  it('sees an image on each surface', () => {
    const cases: unknown[] = [
      // Anthropic Messages
      [{ role: 'user', content: [{ type: 'image', source: {} }] }],
      // Chat Completions
      [{ role: 'user', content: [{ type: 'image_url', image_url: {} }] }],
    ];
    for (const messages of cases) {
      expect(requestFeatures({ messages }).vision).toBe(true);
    }
    // Responses
    expect(
      requestFeatures({
        input: [{ role: 'user', content: [{ type: 'input_image' }] }],
      }).vision,
    ).toBe(true);
  });

  it('sees an image inside a tool result', () => {
    const features = requestFeatures({
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: [{ type: 'image', source: {} }],
            },
          ],
        },
      ],
    });
    expect(features).toEqual({ ...none, vision: true });
  });

  it('sees a document on each surface', () => {
    expect(
      requestFeatures({
        messages: [{ role: 'user', content: [{ type: 'document' }] }],
      }).documents,
    ).toBe(true);
    expect(
      requestFeatures({
        messages: [{ role: 'user', content: [{ type: 'file', file: {} }] }],
      }).documents,
    ).toBe(true);
    expect(
      requestFeatures({
        input: [{ role: 'user', content: [{ type: 'input_file' }] }],
      }).documents,
    ).toBe(true);
  });

  it('does not take the word "image" in a text for an image', () => {
    expect(
      requestFeatures({
        messages: [
          { role: 'user', content: 'what is {"type":"image"} in the API?' },
          { role: 'user', content: [{ type: 'text', text: '"type":"image"' }] },
        ],
      }),
    ).toEqual(none);
  });

  it('sees tools and each way of asking for reasoning', () => {
    expect(requestFeatures({ tools: [{ name: 't' }] }).tools).toBe(true);
    expect(requestFeatures({ thinking: { type: 'adaptive' } }).reasoning).toBe(
      true,
    );
    expect(requestFeatures({ reasoning: { effort: 'low' } }).reasoning).toBe(
      true,
    );
    expect(requestFeatures({ reasoning_effort: 'high' }).reasoning).toBe(true);
  });

  it('sees a JSON schema on each surface, and not the looser JSON mode', () => {
    const schema = { type: 'json_schema' };
    expect(requestFeatures({ response_format: schema }).structuredOutput).toBe(
      true,
    );
    expect(requestFeatures({ text: { format: schema } }).structuredOutput).toBe(
      true,
    );
    expect(
      requestFeatures({ output_config: { format: schema } }).structuredOutput,
    ).toBe(true);
    expect(requestFeatures({ output_format: schema }).structuredOutput).toBe(
      true,
    );
    expect(
      requestFeatures({ response_format: { type: 'json_object' } })
        .structuredOutput,
    ).toBe(false);
    expect(
      requestFeatures({ text: { format: { type: 'text' } } }).structuredOutput,
    ).toBe(false);
  });

  it('stops following content that nests too deep', () => {
    let nested: unknown = [{ type: 'image' }];
    for (let i = 0; i < 8; i += 1) {
      nested = [{ type: 'tool_result', content: nested }];
    }
    expect(requestFeatures({ messages: nested }).vision).toBe(false);
  });

  it('becomes the list of capabilities routing requires', () => {
    expect(
      requiredCapabilitiesFor(
        requestFeatures({
          tools: [{ name: 't' }],
          messages: [
            {
              role: 'user',
              content: [{ type: 'image' }, { type: 'document' }],
            },
          ],
          output_config: { format: { type: 'json_schema' } },
        }),
      ),
    ).toEqual(['tools', 'vision', 'documents', 'structuredOutput']);
  });
});
