/**
 * Fake upstreams for the conformance suite (Task 101): a transport that
 * answers as the provider behind the URL would, in that provider's own
 * response format, with a text answer, two parallel tool calls or reasoning,
 * and streamed when the request asks for a stream.
 */

import type { Transport, TransportRequest } from '../../src/providers/types.js';
import type { Reply } from './scenarios.js';

/** The protocol a provider endpoint speaks, read off the request URL. */
export type UpstreamProtocol = 'anthropic' | 'chat' | 'gemini' | 'ollama';

export function protocolOf(url: string): UpstreamProtocol {
  if (url.includes('generativelanguage.googleapis.com')) {
    return 'gemini';
  }
  if (url.includes('/api/chat')) {
    return 'ollama';
  }
  if (url.includes('/chat/completions')) {
    return 'chat';
  }
  if (url.includes('/v1/messages')) {
    return 'anthropic';
  }
  throw new Error(`conformance: no fake upstream for ${url}`);
}

const sse = (data: unknown, event?: string): string =>
  `${event ? `event: ${event}\n` : ''}data: ${
    typeof data === 'string' ? data : JSON.stringify(data)
  }\n\n`;

const CITIES = ['Paris', 'Rome'];

function chatUnary(reply: Reply): unknown {
  const message: Record<string, unknown> =
    reply === 'tools'
      ? {
          role: 'assistant',
          content: null,
          tool_calls: CITIES.map((city, i) => ({
            id: `call_up_${i}`,
            type: 'function',
            function: {
              name: 'get_weather',
              arguments: JSON.stringify({ location: city }),
            },
          })),
        }
      : {
          role: 'assistant',
          content: 'ok',
          ...(reply === 'reasoning'
            ? { reasoning_content: 'weighing it' }
            : {}),
        };
  return {
    id: 'chatcmpl-up',
    object: 'chat.completion',
    created: 1,
    model: 'glm-5.2',
    choices: [
      {
        index: 0,
        finish_reason: reply === 'tools' ? 'tool_calls' : 'stop',
        message,
      },
    ],
    usage: { prompt_tokens: 20, completion_tokens: 9, total_tokens: 29 },
  };
}

function chatStream(reply: Reply): string[] {
  const chunk = (delta: unknown, finish: string | null = null) =>
    sse({
      id: 'chatcmpl-up',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'glm-5.2',
      choices: [{ index: 0, delta, finish_reason: finish }],
    });
  const out = [chunk({ role: 'assistant' })];
  if (reply === 'tools') {
    CITIES.forEach((city, index) => {
      const args = JSON.stringify({ location: city });
      out.push(
        chunk({
          tool_calls: [
            {
              index,
              id: `call_up_${index}`,
              type: 'function',
              function: { name: 'get_weather', arguments: '' },
            },
          ],
        }),
        // The arguments arrive split inside a string, as providers send them.
        chunk({
          tool_calls: [{ index, function: { arguments: args.slice(0, 7) } }],
        }),
        chunk({
          tool_calls: [{ index, function: { arguments: args.slice(7) } }],
        }),
      );
    });
  } else {
    if (reply === 'reasoning') {
      out.push(chunk({ reasoning_content: 'weighing it' }));
    }
    out.push(chunk({ content: 'o' }), chunk({ content: 'k' }));
  }
  out.push(chunk({}, reply === 'tools' ? 'tool_calls' : 'stop'));
  out.push(
    sse({
      id: 'chatcmpl-up',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'glm-5.2',
      choices: [],
      usage: { prompt_tokens: 20, completion_tokens: 9, total_tokens: 29 },
    }),
    sse('[DONE]'),
  );
  return out;
}

function anthropicUnary(reply: Reply): unknown {
  const content: unknown[] = [];
  if (reply === 'reasoning') {
    content.push({
      type: 'thinking',
      thinking: 'weighing it',
      signature: 'c2lnbmF0dXJl',
    });
  }
  if (reply === 'tools') {
    CITIES.forEach((city, i) =>
      content.push({
        type: 'tool_use',
        id: `toolu_up_${i}`,
        name: 'get_weather',
        input: { location: city },
      }),
    );
  } else {
    content.push({ type: 'text', text: 'ok' });
  }
  return {
    id: 'msg_up',
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-4-5',
    content,
    stop_reason: reply === 'tools' ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: 12,
      output_tokens: 9,
      cache_read_input_tokens: 5,
      cache_creation_input_tokens: 3,
    },
  };
}

function anthropicStream(reply: Reply): string[] {
  const ev = (type: string, rest: Record<string, unknown>) =>
    sse({ type, ...rest }, type);
  const out = [
    ev('message_start', {
      message: {
        id: 'msg_up',
        type: 'message',
        role: 'assistant',
        model: 'claude-haiku-4-5',
        content: [],
        stop_reason: null,
        usage: {
          input_tokens: 12,
          output_tokens: 0,
          cache_read_input_tokens: 5,
          cache_creation_input_tokens: 3,
        },
      },
    }),
  ];
  let index = 0;
  const block = (start: unknown, deltas: unknown[]) => {
    out.push(ev('content_block_start', { index, content_block: start }));
    for (const delta of deltas) {
      out.push(ev('content_block_delta', { index, delta }));
    }
    out.push(ev('content_block_stop', { index }));
    index += 1;
  };
  if (reply === 'reasoning') {
    block({ type: 'thinking', thinking: '' }, [
      { type: 'thinking_delta', thinking: 'weighing it' },
      { type: 'signature_delta', signature: 'c2lnbmF0dXJl' },
    ]);
  }
  if (reply === 'tools') {
    CITIES.forEach((city, i) => {
      const args = JSON.stringify({ location: city });
      block(
        {
          type: 'tool_use',
          id: `toolu_up_${i}`,
          name: 'get_weather',
          input: {},
        },
        [
          { type: 'input_json_delta', partial_json: args.slice(0, 7) },
          { type: 'input_json_delta', partial_json: args.slice(7) },
        ],
      );
    });
  } else {
    block({ type: 'text', text: '' }, [
      { type: 'text_delta', text: 'o' },
      { type: 'text_delta', text: 'k' },
    ]);
  }
  out.push(
    ev('message_delta', {
      delta: {
        stop_reason: reply === 'tools' ? 'tool_use' : 'end_turn',
        stop_sequence: null,
      },
      usage: { output_tokens: 9 },
    }),
    ev('message_stop', {}),
  );
  return out;
}

function geminiUnary(reply: Reply): unknown {
  const parts: unknown[] = [];
  if (reply === 'reasoning') {
    parts.push({ text: 'weighing it', thought: true });
  }
  if (reply === 'tools') {
    CITIES.forEach((city, i) =>
      parts.push({
        functionCall: { name: 'get_weather', args: { location: city } },
        ...(i === 0 ? { thoughtSignature: 'c2ln' } : {}),
      }),
    );
  } else {
    parts.push({ text: 'ok' });
  }
  return {
    candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
    usageMetadata: {
      promptTokenCount: 20,
      candidatesTokenCount: 9,
      totalTokenCount: 29,
      ...(reply === 'reasoning' ? { thoughtsTokenCount: 4 } : {}),
    },
    modelVersion: 'gemini-3-flash-preview',
  };
}

function ollamaUnary(reply: Reply): Record<string, unknown> {
  return {
    model: 'llama3.1',
    message:
      reply === 'tools'
        ? {
            role: 'assistant',
            content: '',
            tool_calls: CITIES.map((city) => ({
              function: { name: 'get_weather', arguments: { location: city } },
            })),
          }
        : {
            role: 'assistant',
            content: 'ok',
            ...(reply === 'reasoning' ? { thinking: 'weighing it' } : {}),
          },
    done: true,
    done_reason: 'stop',
    prompt_eval_count: 20,
    eval_count: 9,
  };
}

/** Whether the provider request asks for a streamed answer. */
function wantsStream(
  req: TransportRequest,
  protocol: UpstreamProtocol,
): boolean {
  if (protocol === 'gemini') {
    return req.url.includes('streamGenerateContent');
  }
  try {
    return (
      (JSON.parse(req.body ?? '{}') as { stream?: unknown }).stream === true
    );
  } catch {
    return false;
  }
}

/** One provider request the gateway made. */
export interface SentRequest {
  protocol: UpstreamProtocol;
  url: string;
  body: unknown;
}

/** A transport standing in for every provider, and what it was sent. */
export function fakeUpstream(reply: Reply): {
  transport: Transport;
  sent: SentRequest[];
} {
  const sent: SentRequest[] = [];
  const transport: Transport = async (req, options) => {
    const protocol = protocolOf(req.url);
    sent.push({
      protocol,
      url: req.url,
      body: JSON.parse(req.body ?? 'null') as unknown,
    });
    if (!wantsStream(req, protocol)) {
      const body =
        protocol === 'anthropic'
          ? anthropicUnary(reply)
          : protocol === 'chat'
            ? chatUnary(reply)
            : protocol === 'gemini'
              ? geminiUnary(reply)
              : ollamaUnary(reply);
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      };
    }
    const chunks =
      protocol === 'anthropic'
        ? anthropicStream(reply)
        : protocol === 'chat'
          ? chatStream(reply)
          : protocol === 'gemini'
            ? [sse(geminiUnary(reply))]
            : [`${JSON.stringify(ollamaUnary(reply))}\n`];
    const headers = {
      'content-type':
        protocol === 'ollama' ? 'application/x-ndjson' : 'text/event-stream',
    };
    if (!options?.stream) {
      return { status: 200, headers, body: chunks.join('') };
    }
    async function* body(): AsyncIterable<string> {
      for (const chunk of chunks) {
        yield chunk;
      }
    }
    return { status: 200, headers, body: '', stream: body() };
  };
  return { transport, sent };
}
