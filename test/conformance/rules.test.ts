/**
 * The conformance rules can fire (Task 101). A suite that reports no
 * violations proves something only if its rules reject what the providers
 * reject. Each case below takes a conforming body, breaks one thing the way
 * a faulty translation would, and expects the rule that names it.
 */

import { describe, it, expect } from 'vitest';
import {
  anthropicMessageViolations,
  anthropicRequestViolations,
  anthropicStreamViolations,
  chatCompletionViolations,
  chatRequestViolations,
  chatStreamViolations,
  geminiRequestViolations,
  ollamaRequestViolations,
  parseSse,
  responsesObjectViolations,
  responsesStreamViolations,
  type SseRecord,
} from './rules.js';

type Json = Record<string, unknown>;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** Run `cases`: each breaks a fresh copy of `good` and names the violation. */
function fires<T>(
  rule: (body: unknown) => string[],
  good: T,
  cases: Array<[string, (body: T) => void, RegExp]>,
): void {
  it('accepts the conforming body', () => {
    expect(rule(good)).toEqual([]);
  });
  it.each(cases)('rejects %s', (_name, breakIt, expected) => {
    const body = clone(good);
    breakIt(body);
    const violations = rule(body);
    expect(violations.join('\n')).toMatch(expected);
  });
}

// ---------------------------------------------------------------------------

describe('chatRequestViolations', () => {
  const call = (id: string) => ({
    id,
    type: 'function',
    function: { name: 'f', arguments: '{"a":1}' },
  });
  const good = {
    model: 'm',
    max_tokens: 10,
    stop: ['x'],
    tools: [{ type: 'function', function: { name: 'f', parameters: {} } }],
    tool_choice: 'auto',
    messages: [
      { role: 'system', content: 's' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'q' },
          {
            type: 'image_url',
            image_url: { url: 'data:image/png;base64,QQ==' },
          },
        ],
      },
      {
        role: 'assistant',
        content: null,
        tool_calls: [call('c1'), call('c2')],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'r1' },
      { role: 'tool', tool_call_id: 'c2', content: 'r2' },
      { role: 'user', content: 'next' },
    ] as Json[],
  };
  fires(chatRequestViolations, good, [
    [
      'a missing model',
      (b) => void ((b as Json).model = ''),
      /model is missing/,
    ],
    ['no messages', (b) => void (b.messages = []), /messages is empty/],
    [
      'an unknown role',
      (b) => void (b.messages[0].role = 'bot'),
      /no valid role/,
    ],
    [
      'user text between the calls and their results',
      (b) => void b.messages.splice(3, 0, { role: 'user', content: 'x' }),
      /stands between an assistant's tool_calls/,
    ],
    [
      'a result for a call that was not made',
      (b) => void (b.messages[3].tool_call_id = 'other'),
      /did not call/,
    ],
    [
      'the same call answered twice',
      (b) => void (b.messages[4].tool_call_id = 'c1'),
      /answered already/,
    ],
    [
      'a call left unanswered',
      (b) => void b.messages.splice(4, 1),
      /unanswered: c2/,
    ],
    [
      'calls open at the end',
      (b) => void b.messages.splice(3),
      /never answered: c1, c2/,
    ],
    [
      'a tool message without an id',
      (b) => void delete b.messages[3].tool_call_id,
      /no tool_call_id/,
    ],
    [
      'an image in a tool message',
      (b) =>
        void (b.messages[3].content = [
          { type: 'image_url', image_url: { url: 'u' } },
        ]),
      /tool message content is not text/,
    ],
    [
      'two assistant messages in a row',
      (b) =>
        void b.messages.splice(
          2,
          1,
          { role: 'assistant', content: 'thinking' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [call('c1'), call('c2')],
          },
        ),
      /second assistant message in a row/,
    ],
    [
      'an empty assistant message',
      (b) => void b.messages.push({ role: 'assistant', content: '' }),
      /neither content nor tool_calls/,
    ],
    [
      'an empty tool_calls list',
      (b) =>
        void b.messages.push({
          role: 'assistant',
          content: 'x',
          tool_calls: [],
        }),
      /empty tool_calls list/,
    ],
    [
      'a call without an id',
      (b) => void delete (b.messages[2].tool_calls as Json[])[0].id,
      /tool_calls\[0\] has no id/,
    ],
    [
      'a repeated call id',
      (b) => void ((b.messages[2].tool_calls as Json[])[1].id = 'c1'),
      /repeats id "c1"/,
    ],
    [
      'arguments that are not JSON',
      (b) =>
        void ((
          (b.messages[2].tool_calls as Json[])[0].function as Json
        ).arguments = '{"a":'),
      /arguments is not a JSON object/,
    ],
    [
      'arguments given as an object',
      (b) =>
        void ((
          (b.messages[2].tool_calls as Json[])[0].function as Json
        ).arguments = { a: 1 }),
      /arguments is not a JSON object/,
    ],
    [
      'an empty text part',
      (b) => void ((b.messages[1].content as Json[])[0].text = ''),
      /empty text part/,
    ],
    [
      'an image without an address',
      (b) => void ((b.messages[1].content as Json[])[1].image_url = {}),
      /image_url has no url/,
    ],
    [
      'an Anthropic block left in the content',
      (b) =>
        void ((b.messages[1].content as Json[])[1] = {
          type: 'image',
          source: {},
        }),
      /unknown type "image"/,
    ],
    [
      'an empty user message',
      (b) => void (b.messages[5].content = ''),
      /user message is empty/,
    ],
    [
      'an empty tools list',
      (b) => void ((b as Json).tools = []),
      /tools is present but empty/,
    ],
    [
      'an Anthropic tool definition',
      (b) => void ((b as Json).tools = [{ name: 'f', input_schema: {} }]),
      /tools\[0\] is not a function tool/,
    ],
    [
      'tool_choice without tools',
      (b) => void delete (b as Json).tools,
      /tool_choice is set without tools/,
    ],
    [
      'parallel_tool_calls without tools',
      (b) => {
        delete (b as Json).tools;
        delete (b as Json).tool_choice;
        (b as Json).parallel_tool_calls = false;
      },
      /parallel_tool_calls is set without tools/,
    ],
    [
      'five stop strings',
      (b) => void (b.stop = ['1', '2', '3', '4', '5']),
      /more than 4 stop/,
    ],
    [
      'a token cap of zero',
      (b) => void (b.max_tokens = 0),
      /max_tokens is not a positive integer/,
    ],
  ]);
});

describe('anthropicRequestViolations', () => {
  const good = {
    model: 'claude',
    max_tokens: 10,
    stop_sequences: ['x'],
    tools: [{ name: 'f', input_schema: { type: 'object' } }],
    tool_choice: { type: 'auto' },
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'q' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'QQ==' },
          },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 't', signature: 'sig' },
          { type: 'tool_use', id: 't1', name: 'f', input: {} },
          { type: 'tool_use', id: 't2', name: 'f', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: 'r1' },
          { type: 'tool_result', tool_use_id: 't2', content: 'r2' },
          { type: 'text', text: 'next' },
        ],
      },
    ] as Array<{ role: string; content: Json[] | string }>,
  };
  const blocks = (b: typeof good, i: number) => b.messages[i].content as Json[];
  fires(anthropicRequestViolations, good, [
    [
      'a missing max_tokens',
      (b) => void delete (b as Json).max_tokens,
      /max_tokens is not a positive integer/,
    ],
    [
      'a missing model',
      (b) => void delete (b as Json).model,
      /model is missing/,
    ],
    ['no messages', (b) => void (b.messages = []), /messages is empty/],
    [
      'an assistant message first',
      (b) => void b.messages.shift(),
      /first message is not a user message/,
    ],
    ['a chat role', (b) => void (b.messages[2].role = 'tool'), /no valid role/],
    [
      'two user messages in a row',
      (b) => void b.messages.push({ role: 'user', content: 'again' }),
      /repeats the role/,
    ],
    [
      'an empty content list',
      (b) => void (b.messages[0].content = []),
      /has no content/,
    ],
    [
      'an empty text block',
      (b) => void (blocks(b, 0)[0].text = ''),
      /empty text block/,
    ],
    [
      'an image without a source',
      (b) => void (blocks(b, 0)[1].source = { type: 'base64' }),
      /image has no valid source/,
    ],
    [
      'a chat image part',
      (b) => void (blocks(b, 0)[1] = { image_url: { url: 'u' } }),
      /has no type/,
    ],
    [
      'a tool_use with string input',
      (b) => void (blocks(b, 1)[1].input = '{}'),
      /tool_use input is not an object/,
    ],
    [
      'a tool_use without an id',
      (b) => void delete blocks(b, 1)[1].id,
      /tool_use has no id or name/,
    ],
    [
      'a tool_use in a user message',
      (b) =>
        void blocks(b, 0).push({
          type: 'tool_use',
          id: 'x',
          name: 'f',
          input: {},
        }),
      /tool_use in a user message/,
    ],
    [
      'an unsigned thinking block',
      (b) => void delete blocks(b, 1)[0].signature,
      /thinking block has no signature/,
    ],
    [
      'a tool_use left unanswered',
      (b) => void blocks(b, 2).splice(1, 1),
      /does not answer tool_use t2/,
    ],
    [
      'a result for a call that was not made',
      (b) => void (blocks(b, 2)[0].tool_use_id = 'zz'),
      /did not call/,
    ],
    [
      'a result after text',
      (b) => void blocks(b, 2).reverse(),
      /tool_result comes after other content/,
    ],
    [
      'a result without an id',
      (b) => void delete blocks(b, 2)[0].tool_use_id,
      /tool_result has no tool_use_id/,
    ],
    [
      'a result in an assistant message',
      (b) => void blocks(b, 1).push({ type: 'tool_result', tool_use_id: 't1' }),
      /tool_result in an assistant message/,
    ],
    [
      'an empty tools list',
      (b) => void ((b as Json).tools = []),
      /tools is present but empty/,
    ],
    [
      'a chat tool definition',
      (b) =>
        void ((b as Json).tools = [
          { type: 'function', function: { name: 'f' } },
        ]),
      /tools\[0\] has no name/,
    ],
    [
      'a tool without a schema',
      (b) => void ((b as Json).tools = [{ name: 'f' }]),
      /has no input_schema/,
    ],
    [
      'tool_choice without tools',
      (b) => void delete (b as Json).tools,
      /tool_choice is set without tools/,
    ],
    [
      'an empty stop sequence',
      (b) => void (b.stop_sequences = ['']),
      /empty string/,
    ],
  ]);

  it('accepts a string content and an Anthropic-defined tool', () => {
    expect(
      anthropicRequestViolations({
        model: 'm',
        max_tokens: 1,
        tools: [{ type: 'bash_20250124', name: 'bash' }],
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).toEqual([]);
  });
});

describe('geminiRequestViolations', () => {
  const good = {
    tools: [{ functionDeclarations: [{ name: 'f' }] }],
    contents: [
      {
        role: 'user',
        parts: [
          { text: 'q' },
          { inlineData: { mimeType: 'image/png', data: 'QQ==' } },
        ],
      },
      {
        role: 'model',
        parts: [
          { functionCall: { name: 'f', args: {} }, thoughtSignature: 's' },
          { functionCall: { name: 'g', args: {} } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { name: 'f', response: { result: 1 } } },
          { functionResponse: { name: 'g', response: { result: 2 } } },
        ],
      },
    ] as Array<{ role: string; parts: Json[] }>,
  };
  fires(geminiRequestViolations, good, [
    ['no contents', (b) => void (b.contents = []), /contents is empty/],
    [
      'a chat role',
      (b) => void (b.contents[1].role = 'assistant'),
      /no valid role/,
    ],
    [
      'a turn without parts',
      (b) => void (b.contents[0].parts = []),
      /has no parts/,
    ],
    [
      'an unsigned first call',
      (b) => void delete b.contents[1].parts[0].thoughtSignature,
      /first functionCall of the turn has no thoughtSignature/,
    ],
    [
      'string arguments',
      (b) => void ((b.contents[1].parts[0].functionCall as Json).args = '{}'),
      /args is not an object/,
    ],
    [
      'a call in a user turn',
      (b) =>
        void b.contents[0].parts.push({
          functionCall: { name: 'f', args: {} },
        }),
      /functionCall in a user turn/,
    ],
    [
      'responses split over two turns',
      (b) => {
        const second = b.contents[2].parts.pop() as Json;
        b.contents.push({ role: 'user', parts: [second] });
      },
      /must answer the calls \[f, g\]/,
    ],
    [
      'responses in the wrong order',
      (b) => void b.contents[2].parts.reverse(),
      /in that order; it has \[g, f\]/,
    ],
    [
      'a response named by the tool call id',
      (b) =>
        void ((b.contents[2].parts[0].functionResponse as Json).name =
          'call_1'),
      /must answer the calls/,
    ],
    [
      'a response with a string payload',
      (b) =>
        void ((b.contents[2].parts[0].functionResponse as Json).response = 'r'),
      /response is not an object/,
    ],
    [
      'a response in a model turn',
      (b) => void (b.contents[2].role = 'model'),
      /functionResponse in a model turn/,
    ],
    [
      'a response with no call before it',
      (b) => void b.contents.splice(1, 1),
      /without a preceding functionCall/,
    ],
    [
      'calls never answered',
      (b) => void b.contents.pop(),
      /never answered: f, g/,
    ],
    [
      'inline data without a type',
      (b) => void (b.contents[0].parts[1].inlineData = { data: 'QQ==' }),
      /inlineData has no mimeType/,
    ],
    [
      'a chat content part',
      (b) => void (b.contents[0].parts[0] = { type: 'text' }),
      /of no known kind/,
    ],
    [
      'a tool without declarations',
      (b) => void ((b as Json).tools = [{ type: 'function' }]),
      /no functionDeclarations/,
    ],
    [
      'an unnamed declaration',
      (b) => void ((b as Json).tools = [{ functionDeclarations: [{}] }]),
      /has no name/,
    ],
  ]);
});

describe('ollamaRequestViolations', () => {
  const good = {
    model: 'llama',
    messages: [
      { role: 'user', content: 'q' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ function: { name: 'f', arguments: { a: 1 } } }],
      },
      { role: 'tool', content: 'r' },
    ] as Json[],
  };
  fires(ollamaRequestViolations, good, [
    ['a missing model', (b) => void (b.model = ''), /model is missing/],
    ['no messages', (b) => void (b.messages = []), /messages is empty/],
    [
      'an unknown role',
      (b) => void (b.messages[0].role = 'model'),
      /no valid role/,
    ],
    [
      'content parts instead of a string',
      (b) => void (b.messages[0].content = [{ type: 'text', text: 'q' }]),
      /content is not a string/,
    ],
    [
      'arguments as a JSON string',
      (b) =>
        void ((
          (b.messages[1].tool_calls as Json[])[0].function as Json
        ).arguments = '{"a":1}'),
      /arguments is not an object/,
    ],
    [
      'a call without a name',
      (b) =>
        void delete ((b.messages[1].tool_calls as Json[])[0].function as Json)
          .name,
      /has no function name/,
    ],
    [
      'a tool message with no call before it',
      (b) => void b.messages.splice(1, 1),
      /does not follow an assistant tool call/,
    ],
  ]);
});

// ---------------------------------------------------------------------------

describe('anthropicMessageViolations', () => {
  const good = {
    type: 'message',
    role: 'assistant',
    model: 'm',
    stop_reason: 'tool_use',
    content: [
      { type: 'thinking', thinking: 't' },
      { type: 'text', text: 'a' },
      { type: 'tool_use', id: 't1', name: 'f', input: {} },
    ] as Json[],
    usage: { input_tokens: 1, output_tokens: 2 },
  };
  fires(anthropicMessageViolations, good, [
    [
      'a chat completion',
      (b) => void ((b as Json).type = 'chat.completion'),
      /not an assistant message/,
    ],
    [
      'a missing model',
      (b) => void delete (b as Json).model,
      /model is missing/,
    ],
    [
      'a chat finish reason',
      (b) => void (b.stop_reason = 'tool_calls'),
      /not one Anthropic sends/,
    ],
    [
      'tool input as a string',
      (b) => void (b.content[2].input = '{}'),
      /tool_use lacks id, name or an input object/,
    ],
    [
      'a text block without text',
      (b) => void delete b.content[1].text,
      /text block has no text/,
    ],
    [
      'an unknown block',
      (b) => void (b.content[1].type = 'function_call'),
      /unknown type/,
    ],
    [
      'end_turn with a tool call',
      (b) => void (b.stop_reason = 'end_turn'),
      /stop_reason and tool_use blocks disagree/,
    ],
    [
      'chat usage names',
      (b) =>
        void ((b as Json).usage = { prompt_tokens: 1, completion_tokens: 2 }),
      /usage lacks input_tokens/,
    ],
  ]);
});

describe('chatCompletionViolations', () => {
  const good = {
    object: 'chat.completion',
    choices: [
      {
        index: 0,
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'c1',
              type: 'function',
              function: { name: 'f', arguments: '{}' },
            },
          ] as Json[],
        } as Json,
      },
    ],
    usage: {
      prompt_tokens: 5,
      completion_tokens: 2,
      total_tokens: 7,
      prompt_tokens_details: { cached_tokens: 3 },
    } as Json,
  };
  fires(chatCompletionViolations, good, [
    [
      'an Anthropic message',
      (b) => void ((b as Json).object = 'message'),
      /object is not/,
    ],
    [
      'no choices',
      (b) => void (b.choices = []),
      /choices\[0\]\.message is missing/,
    ],
    [
      'an Anthropic stop reason',
      (b) => void (b.choices[0].finish_reason = 'end_turn'),
      /not one OpenAI sends/,
    ],
    [
      'a wrong role',
      (b) => void (b.choices[0].message.role = 'model'),
      /role is not assistant/,
    ],
    [
      'a call without an id',
      (b) => void delete (b.choices[0].message.tool_calls as Json[])[0].id,
      /lacks an id/,
    ],
    [
      'arguments as an object',
      (b) =>
        void ((
          (b.choices[0].message.tool_calls as Json[])[0].function as Json
        ).arguments = {}),
      /lacks a name or JSON arguments/,
    ],
    [
      'stop with tool calls',
      (b) => void (b.choices[0].finish_reason = 'stop'),
      /finish_reason and tool_calls disagree/,
    ],
    [
      'neither content nor calls',
      (b) => {
        delete b.choices[0].message.tool_calls;
        b.choices[0].finish_reason = 'stop';
      },
      /neither content nor tool_calls/,
    ],
    ['missing usage', (b) => void (b.usage = {}), /usage lacks prompt_tokens/],
    [
      'a wrong total',
      (b) => void (b.usage.total_tokens = 2),
      /total_tokens is not the sum/,
    ],
    [
      'more cached than prompt tokens',
      (b) => void (b.usage.prompt_tokens_details = { cached_tokens: 9 }),
      /cached_tokens exceeds prompt_tokens/,
    ],
  ]);
});

describe('responsesObjectViolations', () => {
  const good = {
    object: 'response',
    status: 'completed',
    output: [
      { type: 'reasoning', summary: [] },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'a' }],
      },
      { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' },
    ] as Json[],
    usage: { input_tokens: 1, output_tokens: 2 },
  };
  fires(responsesObjectViolations, good, [
    [
      'a chat completion',
      (b) => void ((b as Json).object = 'chat.completion'),
      /object is not/,
    ],
    [
      'an open status',
      (b) => void (b.status = 'in_progress'),
      /not a final status/,
    ],
    [
      'a call without call_id',
      (b) => void delete b.output[2].call_id,
      /function_call lacks call_id/,
    ],
    [
      'a message without content',
      (b) => void (b.output[1].content = []),
      /message has no assistant content/,
    ],
    [
      'a chat tool call',
      (b) => void (b.output[2].type = 'tool_calls'),
      /unknown type/,
    ],
    [
      'chat usage names',
      (b) => void ((b as Json).usage = { prompt_tokens: 1 }),
      /usage lacks input_tokens/,
    ],
  ]);
});

// ---------------------------------------------------------------------------

describe('parseSse', () => {
  it('reads event names, JSON data and the [DONE] marker', () => {
    expect(
      parseSse(
        'event: a\ndata: {"type":"a"}\n\n: comment\n\ndata: {"x":1}\r\n\r\ndata: [DONE]\n\n',
      ),
    ).toEqual([
      { event: 'a', data: { type: 'a' } },
      { data: { x: 1 } },
      { data: '[DONE]' },
    ]);
  });
});

/** Stream cases: break a copy of the record list, expect the violation. */
function streamFires(
  rule: (records: SseRecord[]) => string[],
  good: SseRecord[],
  cases: Array<[string, (records: SseRecord[]) => void, RegExp]>,
): void {
  fires(rule as (body: unknown) => string[], good, cases);
}

describe('anthropicStreamViolations', () => {
  const ev = (type: string, rest: Json = {}): SseRecord => ({
    event: type,
    data: { type, ...rest },
  });
  const good = [
    ev('message_start', { message: {} }),
    ev('content_block_start', {
      index: 0,
      content_block: { type: 'text', text: '' },
    }),
    ev('content_block_delta', {
      index: 0,
      delta: { type: 'text_delta', text: 'a' },
    }),
    ev('content_block_stop', { index: 0 }),
    ev('content_block_start', {
      index: 1,
      content_block: { type: 'tool_use', id: 't1', name: 'f', input: {} },
    }),
    ev('content_block_delta', {
      index: 1,
      delta: { type: 'input_json_delta', partial_json: '{}' },
    }),
    ev('content_block_stop', { index: 1 }),
    ev('message_delta', {
      delta: { stop_reason: 'tool_use' },
      usage: { output_tokens: 3 },
    }),
    ev('message_stop'),
  ];
  const data = (r: SseRecord[], i: number) => r[i].data as Json;
  streamFires(anthropicStreamViolations, good, [
    [
      'a stream without message_start',
      (r) => void r.shift(),
      /does not start with message_start/,
    ],
    [
      'a stream cut before message_stop',
      (r) => void r.pop(),
      /does not end with message_stop/,
    ],
    [
      'an event name that differs from its type',
      (r) => void (r[2].event = 'ping'),
      /differs from data\.type/,
    ],
    [
      'a block opened inside another',
      (r) => void r.splice(3, 1),
      /starts while block 0 is open/,
    ],
    [
      'a skipped index',
      (r) => void (data(r, 4).index = 2),
      /is not the next index 1/,
    ],
    [
      'a tool_use block without an id',
      (r) => void delete (data(r, 4).content_block as Json).id,
      /starts without id or name/,
    ],
    [
      'a delta for a closed block',
      (r) => void (data(r, 5).index = 0),
      /which is not open/,
    ],
    [
      'a text delta in a tool_use block',
      (r) => void (data(r, 5).delta = { type: 'text_delta', text: 'x' }),
      /text_delta arrives in a tool_use block/,
    ],
    [
      'a stop for a block that is not open',
      (r) => void (data(r, 6).index = 5),
      /stops without being open/,
    ],
    [
      'message_delta while a block is open',
      (r) => void r.splice(6, 1),
      /message_delta arrives while a block is open/,
    ],
    ['no message_delta', (r) => void r.splice(7, 1), /no message_delta/],
    [
      'a chat finish reason',
      (r) => void (data(r, 7).delta = { stop_reason: 'stop' }),
      /not one Anthropic sends/,
    ],
    [
      'end_turn after a tool call',
      (r) => void (data(r, 7).delta = { stop_reason: 'end_turn' }),
      /disagree/,
    ],
    [
      'no output tokens at the end',
      (r) => void delete data(r, 7).usage,
      /no output_tokens/,
    ],
  ]);
});

describe('chatStreamViolations', () => {
  const chunk = (delta: Json, finish: string | null = null): SseRecord => ({
    data: {
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason: finish }],
    },
  });
  const good: SseRecord[] = [
    chunk({ role: 'assistant' }),
    chunk({
      tool_calls: [
        {
          index: 0,
          id: 'c1',
          type: 'function',
          function: { name: 'f', arguments: '{"a"' },
        },
      ],
    }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: ':1}' } }] }),
    chunk({}, 'tool_calls'),
    {
      data: {
        object: 'chat.completion.chunk',
        choices: [],
        usage: { prompt_tokens: 1, completion_tokens: 2 },
      },
    },
    { data: '[DONE]' },
  ];
  const choice = (r: SseRecord[], i: number) =>
    ((r[i].data as Json).choices as Json[])[0];
  streamFires(chatStreamViolations, good, [
    [
      'a stream without [DONE]',
      (r) => void r.pop(),
      /does not end with \[DONE\]/,
    ],
    [
      'an Anthropic event in the stream',
      (r) => void ((r[0].data as Json).object = 'message_start'),
      /not a chat\.completion\.chunk/,
    ],
    [
      'content after the finish reason',
      (r) => void r.splice(4, 0, chunk({ content: 'late' })),
      /arrives after the finish_reason/,
    ],
    [
      'a call delta without an index',
      (r) =>
        void delete ((choice(r, 1).delta as Json).tool_calls as Json[])[0]
          .index,
      /has no index/,
    ],
    [
      'a call that starts without a name',
      (r) =>
        void delete (
          ((choice(r, 1).delta as Json).tool_calls as Json[])[0]
            .function as Json
        ).name,
      /starts without id or name/,
    ],
    [
      'a lost argument fragment',
      (r) => void r.splice(2, 1),
      /do not add up to a JSON object/,
    ],
    [
      'no finish reason',
      (r) => void r.splice(3, 1),
      /no chunk carries a finish_reason/,
    ],
    [
      'an Anthropic stop reason',
      (r) => void (choice(r, 3).finish_reason = 'tool_use'),
      /not one OpenAI sends/,
    ],
    [
      'stop after tool calls',
      (r) => void (choice(r, 3).finish_reason = 'stop'),
      /disagree/,
    ],
    ['no usage chunk', (r) => void r.splice(4, 1), /no chunk carries usage/],
  ]);
});

describe('responsesStreamViolations', () => {
  const ev = (type: string, rest: Json = {}): SseRecord => ({
    event: type,
    data: { type, ...rest },
  });
  const good = [
    ev('response.created', { response: { id: 'r' } }),
    ev('response.function_call_arguments.delta', {
      item_id: 'i1',
      delta: '{"a"',
    }),
    ev('response.function_call_arguments.delta', {
      item_id: 'i1',
      delta: ':1}',
    }),
    ev('response.function_call_arguments.done', {
      item_id: 'i1',
      arguments: '{"a":1}',
    }),
    ev('response.completed', {
      response: {
        id: 'r',
        output: [
          {
            type: 'function_call',
            call_id: 'c1',
            name: 'f',
            arguments: '{"a":1}',
          },
        ],
        usage: { input_tokens: 1, output_tokens: 2 },
      },
    }),
  ];
  const data = (r: SseRecord[], i: number) => r[i].data as Json;
  streamFires(responsesStreamViolations, good, [
    [
      'a stream without response.created',
      (r) => void r.shift(),
      /does not start with response\.created/,
    ],
    [
      'a stream cut before the end',
      (r) => void r.pop(),
      /does not end with response\.completed/,
    ],
    [
      'no usage on the final event',
      (r) => void delete (data(r, 4).response as Json).usage,
      /final event carries no usage/,
    ],
    [
      'an event name that differs from its type',
      (r) => void (r[1].event = 'delta'),
      /differs from data\.type/,
    ],
    [
      'a call done without JSON arguments',
      (r) => void (data(r, 3).arguments = '{"a"'),
      /done without JSON arguments/,
    ],
    [
      'a lost argument fragment',
      (r) => void r.splice(2, 1),
      /differ from its final arguments/,
    ],
    [
      'a final call without call_id',
      (r) =>
        void delete ((data(r, 4).response as Json).output as Json[])[0].call_id,
      /lacks call_id or JSON arguments/,
    ],
  ]);
});
