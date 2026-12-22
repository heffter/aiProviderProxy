/**
 * Task 101: a function call output sent as a list of content parts. Codex
 * sends that form for a tool that returns an image. Before, the list was
 * turned into one JSON string, so a translated route handed the model the
 * image's base64 as text.
 */

import { describe, it, expect } from 'vitest';
import { parseResponsesRequest } from '../../../src/protocols/openai-responses/request.js';
import {
  responsesToChatBody,
  responsesToChatDrops,
} from '../../../src/protocols/openai-responses/translate.js';
import { TOOL_IMAGE_NOTE } from '../../../src/protocols/anthropic/translate.js';

const caps = { provider: 'zai', reasoningCapable: true, toolsCapable: true };
const IMAGE = 'data:image/png;base64,QUJD';

function parse(input: unknown[]) {
  const res = parseResponsesRequest({ model: 'm', input });
  if (!res.ok) {
    throw new Error(res.error.error.message);
  }
  return res.request;
}

const user = (text: string) => ({
  type: 'message',
  role: 'user',
  content: [{ type: 'input_text', text }],
});
const call = (id: string) => ({
  type: 'function_call',
  call_id: id,
  name: 'view',
  arguments: '{}',
});
const output = (id: string, value: unknown) => ({
  type: 'function_call_output',
  call_id: id,
  output: value,
});
const image = { type: 'input_image', image_url: IMAGE };
const imagePart = { type: 'image_url', image_url: { url: IMAGE } };

describe('function_call_output parsing', () => {
  const itemOf = (value: unknown) =>
    parse([call('c'), output('c', value)]).input[1];

  it('keeps a string as it is', () => {
    expect(itemOf('done')).toEqual({
      type: 'function_call_output',
      call_id: 'c',
      output: 'done',
    });
  });

  it('joins the text parts of a list and sets the images apart', () => {
    expect(
      itemOf([
        { type: 'input_text', text: 'a' },
        image,
        { type: 'input_text', text: 'b' },
        {
          type: 'input_image',
          image_url: { url: 'https://example.com/x.png' },
        },
      ]),
    ).toEqual({
      type: 'function_call_output',
      call_id: 'c',
      output: 'a\nb',
      images: [IMAGE, 'https://example.com/x.png'],
    });
  });

  it('keeps a part of another kind as JSON, so nothing disappears', () => {
    const odd = { type: 'input_file', file_id: 'f1' };
    expect(itemOf([{ type: 'input_text', text: 'a' }, odd])).toMatchObject({
      output: `a\n${JSON.stringify(odd)}`,
    });
    // An image part without an address is not an image to move.
    const broken = { type: 'input_image' };
    const item = itemOf([broken]);
    expect(item).toMatchObject({ output: JSON.stringify(broken) });
    expect(item).not.toHaveProperty('images');
  });

  it('serializes a value that is neither a string nor a list', () => {
    expect(itemOf({ ok: true })).toMatchObject({ output: '{"ok":true}' });
  });
});

describe('function_call_output images on a chat route', () => {
  it('moves the image into a user message after the tool messages', () => {
    const request = parse([
      user('look'),
      call('c1'),
      call('c2'),
      output('c1', [{ type: 'input_text', text: 'shot' }, image]),
      output('c2', 'plain'),
    ]);
    const { messages } = responsesToChatBody(request, 'm', caps);
    expect(messages.slice(2)).toEqual([
      {
        role: 'tool',
        tool_call_id: 'c1',
        content: `shot\n${TOOL_IMAGE_NOTE}`,
      },
      // Nothing may stand between the tool messages of one round.
      { role: 'tool', tool_call_id: 'c2', content: 'plain' },
      { role: 'user', content: [imagePart] },
    ]);
    expect(responsesToChatDrops(request)).toEqual([
      'tool_result_images(moved)',
    ]);
  });

  it('puts the image at the head of the user message that follows', () => {
    const request = parse([
      user('look'),
      call('c1'),
      output('c1', [image]),
      user('and now?'),
    ]);
    const { messages } = responsesToChatBody(request, 'm', caps);
    expect(messages.slice(2)).toEqual([
      { role: 'tool', tool_call_id: 'c1', content: TOOL_IMAGE_NOTE },
      {
        role: 'user',
        content: [imagePart, { type: 'text', text: 'and now?' }],
      },
    ]);
    // One user message, not two in a row.
    expect(messages.filter((m) => m.role === 'user')).toHaveLength(2);
  });

  it('releases the image before the assistant turn that follows', () => {
    const request = parse([
      user('look'),
      call('c1'),
      output('c1', [image]),
      call('c2'),
      output('c2', 'ok'),
    ]);
    const { messages } = responsesToChatBody(request, 'm', caps);
    expect(messages.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'user',
      'assistant',
      'tool',
    ]);
    expect(messages[3].content).toEqual([imagePart]);
  });

  it('declares nothing for outputs without images', () => {
    const request = parse([user('q'), call('c1'), output('c1', 'ok')]);
    expect(responsesToChatDrops(request)).toEqual([]);
    const { messages } = responsesToChatBody(request, 'm', caps);
    expect(messages[2]).toEqual({
      role: 'tool',
      tool_call_id: 'c1',
      content: 'ok',
    });
  });
});
