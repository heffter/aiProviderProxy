/**
 * Task 110: what a client can see changed when the pairwise translators
 * became a reader and a writer. Each case is a behaviour the changelog
 * states.
 */

import { describe, it, expect } from 'vitest';
import { parseChatRequest } from '../../../src/protocols/openai-chat/request.js';
import { translateChatRequest } from '../../../src/protocols/openai-chat/translate.js';
import { translateChatToGemini } from '../../../src/providers/google/translate.js';
import { translateChatToOllama } from '../../../src/providers/ollama/translate.js';

const PNG = 'iVBORw0KGgo=';

function toClaude(messages: unknown[]) {
  const parsed = parseChatRequest(
    JSON.stringify({ model: 'm', max_tokens: 8, messages }),
  );
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.error));
  return translateChatRequest(parsed.request, 'claude');
}

describe('Chat to a Claude model', () => {
  it('reports an assistant part Claude has no form for', () => {
    const { body, transforms } = toClaude([
      { role: 'user', content: 'q' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'a' },
          { type: 'refusal', refusal: 'no' },
          { type: 'text', text: 'b' },
        ],
      },
      { role: 'user', content: 'again' },
    ]);
    expect(body.messages[1].content).toEqual([{ type: 'text', text: 'ab' }]);
    expect(transforms).toEqual(['refusal(dropped)']);
  });

  it('reports a part without a type', () => {
    const { transforms } = toClaude([
      { role: 'user', content: [{ type: 'text', text: 'q' }, { text: 'x' }] },
    ]);
    expect(transforms).toEqual(['content_part(dropped)']);
  });

  it('sends an image in a tool message on inside the tool result', () => {
    const { body, transforms } = toClaude([
      { role: 'user', content: 'look' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'shot', arguments: '{}' },
          },
        ],
      },
      {
        role: 'tool',
        tool_call_id: 'c1',
        content: [
          { type: 'text', text: 'here' },
          {
            type: 'image_url',
            image_url: { url: `data:image/png;base64,${PNG}` },
          },
        ],
      },
    ]);
    expect(body.messages[2].content).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'c1',
        content: [
          { type: 'text', text: 'here' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: PNG },
          },
        ],
      },
    ]);
    expect(transforms).toEqual([]);
  });
});

describe('Chat to Gemini and Ollama', () => {
  it('does not send Gemini a model turn with nothing in it', () => {
    const { body } = translateChatToGemini({
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: '' },
        { role: 'user', content: 'again' },
      ],
    });
    expect(body.contents.map((c) => c.role)).toEqual(['user', 'user']);
  });

  it('gives Ollama `system` for a developer message', () => {
    const { body } = translateChatToOllama({
      model: 'llama',
      messages: [
        { role: 'developer', content: 'rules' },
        { role: 'user', content: 'q' },
      ],
    });
    expect(body.messages).toEqual([
      { role: 'system', content: 'rules' },
      { role: 'user', content: 'q' },
    ]);
  });

  it('declares an answer format of a kind it does not know', () => {
    const body = {
      messages: [{ role: 'user', content: 'q' }],
      response_format: { type: 'grammar' },
    };
    expect(translateChatToGemini(body).transforms).toEqual([
      'response_format(dropped)',
    ]);
    expect(translateChatToOllama(body).transforms).toEqual([
      'response_format(dropped)',
    ]);
  });
});
