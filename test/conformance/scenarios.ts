/**
 * Conformance scenarios (Task 101).
 *
 * A scenario is one client request in the shape Claude Code (Messages), an
 * OpenAI SDK client (Chat Completions) or Codex (Responses) sends for one
 * feature. The suite sends it down every translated route and checks the
 * request the provider would have received, and the answer the client gets,
 * against `rules.ts`.
 *
 * The request bodies are written by hand in the clients' shapes: the
 * committed corpus (test/fixtures) holds no multi-turn tool sessions yet. The
 * corpus requests that exist are replayed as well (see the suite).
 */

/** The features the matrix has a row for, in row order. */
export const FEATURES = [
  'plain text',
  'tool calls in the answer',
  'tool result plus text',
  'parallel tool calls and results',
  'image in a tool result',
  'image in a user turn',
  'image at a web address',
  'reasoning requested',
  'signed thinking or encrypted reasoning replayed',
  'cache_control',
  'structured output',
  'document input',
  'streaming: text and usage',
  'streaming: tool-call argument deltas and usage',
] as const;

export type Feature = (typeof FEATURES)[number];

/** A client surface. */
export type Surface = 'messages' | 'chat' | 'responses';

/** What the fake upstream answers with. */
export type Reply = 'text' | 'tools' | 'reasoning';

export interface Scenario {
  feature: Feature;
  surface: Surface;
  /** The request body without `model`; the route supplies it. */
  body: Record<string, unknown>;
  reply: Reply;
}

// A 1x1 PNG, so image parts carry real base64.
export const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
/** An image the provider would have to fetch. */
export const REMOTE_PNG = 'https://example.com/a.png';
const PNG_URL = `data:image/png;base64,${PNG}`;
// The header and trailer of a PDF; the gateway never reads the content.
export const PDF = Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64');

const WEATHER_SCHEMA = {
  type: 'object',
  properties: { location: { type: 'string' } },
  required: ['location'],
};
const ANSWER_SCHEMA = {
  type: 'object',
  properties: { answer: { type: 'string' } },
  required: ['answer'],
  additionalProperties: false,
};

// ---------------------------------------------------------------------------
// Messages client (Claude Code)
// ---------------------------------------------------------------------------

const M_TOOLS = [
  {
    name: 'get_weather',
    description: 'Weather for a city.',
    input_schema: WEATHER_SCHEMA,
  },
  {
    name: 'read_file',
    description: 'Read a file.',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
  },
];

const m = (
  feature: Feature,
  body: Record<string, unknown>,
  reply: Reply = 'text',
): Scenario => ({
  feature,
  surface: 'messages',
  body: { max_tokens: 256, ...body },
  reply,
});

const MESSAGES: Scenario[] = [
  m('plain text', {
    system: 'You are terse.',
    messages: [{ role: 'user', content: 'hi' }],
  }),
  m(
    'tool calls in the answer',
    {
      tools: M_TOOLS,
      messages: [{ role: 'user', content: 'weather in Paris and Rome?' }],
    },
    'tools',
  ),
  m('tool result plus text', {
    tools: M_TOOLS,
    messages: [
      { role: 'user', content: 'weather in Paris?' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking.' },
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'get_weather',
            input: { location: 'Paris' },
          },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'sunny' },
          { type: 'text', text: 'and tomorrow?' },
        ],
      },
    ],
  }),
  m('parallel tool calls and results', {
    tools: M_TOOLS,
    messages: [
      { role: 'user', content: 'weather in Paris and Rome?' },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'get_weather',
            input: { location: 'Paris' },
          },
          {
            type: 'tool_use',
            id: 'toolu_2',
            name: 'get_weather',
            input: { location: 'Rome' },
          },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [{ type: 'text', text: 'sunny' }],
          },
          {
            type: 'tool_result',
            tool_use_id: 'toolu_2',
            content: 'rain',
            is_error: true,
          },
        ],
      },
    ],
  }),
  m('image in a tool result', {
    tools: M_TOOLS,
    messages: [
      { role: 'user', content: 'read shot.png' },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'read_file',
            input: { path: 'shot.png' },
          },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: [
              { type: 'text', text: 'shot.png' },
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: PNG },
              },
            ],
          },
        ],
      },
    ],
  }),
  m('image in a user turn', {
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: PNG },
          },
          { type: 'text', text: 'what is this?' },
        ],
      },
    ],
  }),
  m('image at a web address', {
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'url', url: REMOTE_PNG } },
          { type: 'text', text: 'what is this?' },
        ],
      },
    ],
  }),
  m(
    'reasoning requested',
    {
      max_tokens: 4096,
      thinking: { type: 'enabled', budget_tokens: 1024 },
      messages: [{ role: 'user', content: 'think, then answer' }],
    },
    'reasoning',
  ),
  m('signed thinking or encrypted reasoning replayed', {
    max_tokens: 4096,
    thinking: { type: 'enabled', budget_tokens: 1024 },
    messages: [
      { role: 'user', content: 'think, then answer' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hm', signature: 'c2lnbmF0dXJl' },
          { type: 'text', text: 'done' },
        ],
      },
      { role: 'user', content: 'again' },
    ],
  }),
  m('cache_control', {
    system: [
      {
        type: 'text',
        text: 'You are terse.',
        cache_control: { type: 'ephemeral' },
      },
    ],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } },
        ],
      },
    ],
  }),
  m('structured output', {
    output_config: { format: { type: 'json_schema', schema: ANSWER_SCHEMA } },
    messages: [{ role: 'user', content: 'answer as JSON' }],
  }),
  m('document input', {
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'document',
            source: {
              type: 'base64',
              media_type: 'application/pdf',
              data: PDF,
            },
          },
          { type: 'text', text: 'summarize' },
        ],
      },
    ],
  }),
  m('streaming: text and usage', {
    stream: true,
    messages: [{ role: 'user', content: 'hi' }],
  }),
  m(
    'streaming: tool-call argument deltas and usage',
    {
      stream: true,
      tools: M_TOOLS,
      messages: [{ role: 'user', content: 'weather in Paris and Rome?' }],
    },
    'tools',
  ),
];

// ---------------------------------------------------------------------------
// Chat Completions client (OpenAI SDK)
// ---------------------------------------------------------------------------

const C_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'get_weather',
      description: 'Weather for a city.',
      parameters: WEATHER_SCHEMA,
    },
  },
];

const call = (id: string, location: string) => ({
  id,
  type: 'function',
  function: { name: 'get_weather', arguments: JSON.stringify({ location }) },
});

const c = (
  feature: Feature,
  body: Record<string, unknown>,
  reply: Reply = 'text',
): Scenario => ({ feature, surface: 'chat', body, reply });

const CHAT: Scenario[] = [
  c('plain text', {
    messages: [
      { role: 'system', content: 'You are terse.' },
      { role: 'user', content: 'hi' },
    ],
  }),
  c(
    'tool calls in the answer',
    {
      tools: C_TOOLS,
      messages: [{ role: 'user', content: 'weather in Paris and Rome?' }],
    },
    'tools',
  ),
  c('tool result plus text', {
    tools: C_TOOLS,
    messages: [
      { role: 'user', content: 'weather in Paris?' },
      {
        role: 'assistant',
        content: 'Checking.',
        tool_calls: [call('call_1', 'Paris')],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'sunny' },
      { role: 'user', content: 'and tomorrow?' },
    ],
  }),
  c('parallel tool calls and results', {
    tools: C_TOOLS,
    messages: [
      { role: 'user', content: 'weather in Paris and Rome?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [call('call_1', 'Paris'), call('call_2', 'Rome')],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'sunny' },
      { role: 'tool', tool_call_id: 'call_2', content: 'rain' },
    ],
  }),
  c('image in a user turn', {
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: PNG_URL } },
          { type: 'text', text: 'what is this?' },
        ],
      },
    ],
  }),
  c('image at a web address', {
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: REMOTE_PNG } },
          { type: 'text', text: 'what is this?' },
        ],
      },
    ],
  }),
  c(
    'reasoning requested',
    {
      reasoning_effort: 'medium',
      messages: [{ role: 'user', content: 'think, then answer' }],
    },
    'reasoning',
  ),
  c('structured output', {
    response_format: {
      type: 'json_schema',
      json_schema: { name: 'answer', strict: true, schema: ANSWER_SCHEMA },
    },
    messages: [{ role: 'user', content: 'answer as JSON' }],
  }),
  c('document input', {
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'file',
            file: {
              filename: 'a.pdf',
              file_data: `data:application/pdf;base64,${PDF}`,
            },
          },
          { type: 'text', text: 'summarize' },
        ],
      },
    ],
  }),
  c('streaming: text and usage', {
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: 'user', content: 'hi' }],
  }),
  c(
    'streaming: tool-call argument deltas and usage',
    {
      stream: true,
      stream_options: { include_usage: true },
      tools: C_TOOLS,
      messages: [{ role: 'user', content: 'weather in Paris and Rome?' }],
    },
    'tools',
  ),
];

// ---------------------------------------------------------------------------
// Responses client (Codex)
// ---------------------------------------------------------------------------

const R_TOOLS = [
  {
    type: 'function',
    name: 'get_weather',
    description: 'Weather for a city.',
    parameters: WEATHER_SCHEMA,
    strict: false,
  },
];

const userItem = (text: string) => ({
  type: 'message',
  role: 'user',
  content: [{ type: 'input_text', text }],
});
const fnCall = (id: string, location: string) => ({
  type: 'function_call',
  call_id: id,
  name: 'get_weather',
  arguments: JSON.stringify({ location }),
});

const r = (
  feature: Feature,
  body: Record<string, unknown>,
  reply: Reply = 'text',
): Scenario => ({ feature, surface: 'responses', body, reply });

const RESPONSES: Scenario[] = [
  r('plain text', { instructions: 'You are terse.', input: 'hi' }),
  r(
    'tool calls in the answer',
    { tools: R_TOOLS, input: [userItem('weather in Paris and Rome?')] },
    'tools',
  ),
  r('tool result plus text', {
    tools: R_TOOLS,
    input: [
      userItem('weather in Paris?'),
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Checking.' }],
      },
      fnCall('call_1', 'Paris'),
      { type: 'function_call_output', call_id: 'call_1', output: 'sunny' },
      userItem('and tomorrow?'),
    ],
  }),
  r('parallel tool calls and results', {
    tools: R_TOOLS,
    input: [
      userItem('weather in Paris and Rome?'),
      fnCall('call_1', 'Paris'),
      fnCall('call_2', 'Rome'),
      { type: 'function_call_output', call_id: 'call_1', output: 'sunny' },
      { type: 'function_call_output', call_id: 'call_2', output: 'rain' },
    ],
  }),
  r('image in a tool result', {
    tools: R_TOOLS,
    input: [
      userItem('weather map of Paris and Rome?'),
      fnCall('call_1', 'Paris'),
      fnCall('call_2', 'Rome'),
      {
        type: 'function_call_output',
        call_id: 'call_1',
        output: [
          { type: 'input_text', text: 'map' },
          { type: 'input_image', image_url: PNG_URL },
        ],
      },
      { type: 'function_call_output', call_id: 'call_2', output: 'rain' },
    ],
  }),
  r('image in a user turn', {
    input: [
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_image', image_url: PNG_URL },
          { type: 'input_text', text: 'what is this?' },
        ],
      },
    ],
  }),
  r('image at a web address', {
    input: [
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_image', image_url: REMOTE_PNG },
          { type: 'input_text', text: 'what is this?' },
        ],
      },
    ],
  }),
  r(
    'reasoning requested',
    {
      reasoning: { effort: 'medium' },
      input: [userItem('think, then answer')],
    },
    'reasoning',
  ),
  r('signed thinking or encrypted reasoning replayed', {
    reasoning: { effort: 'medium' },
    include: ['reasoning.encrypted_content'],
    input: [
      userItem('think, then answer'),
      {
        type: 'reasoning',
        id: 'rs_1',
        summary: [],
        encrypted_content: 'ZW5jcnlwdGVk',
      },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'done' }],
      },
      userItem('again'),
    ],
  }),
  r('structured output', {
    text: {
      format: {
        type: 'json_schema',
        name: 'answer',
        strict: true,
        schema: ANSWER_SCHEMA,
      },
    },
    input: [userItem('answer as JSON')],
  }),
  r('document input', {
    input: [
      {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_file',
            filename: 'a.pdf',
            file_data: `data:application/pdf;base64,${PDF}`,
          },
          { type: 'input_text', text: 'summarize' },
        ],
      },
    ],
  }),
  r('streaming: text and usage', { stream: true, input: 'hi' }),
  r(
    'streaming: tool-call argument deltas and usage',
    {
      stream: true,
      tools: R_TOOLS,
      input: [userItem('weather in Paris and Rome?')],
    },
    'tools',
  ),
];

export const SCENARIOS: Scenario[] = [...MESSAGES, ...CHAT, ...RESPONSES];
