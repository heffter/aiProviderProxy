/**
 * Writers: a canonical response as one client protocol's answer
 * (Task 131).
 *
 * Reasoning text is written to a Messages client only, as a thinking block
 * without a signature: the gateway never makes one up. Chat Completions has
 * no field for it, and a Responses reasoning item would claim to be
 * OpenAI's own; both leave it out.
 */

import {
  answerCalls,
  answerText,
  type CanonResponse,
  type CanonStop,
  type CanonUsage,
} from './response.js';

const CHAT_FINISH: Record<CanonStop, string> = {
  end: 'stop',
  length: 'length',
  tool_calls: 'tool_calls',
  filtered: 'content_filter',
};

const MESSAGES_STOP: Record<CanonStop, string> = {
  end: 'end_turn',
  length: 'max_tokens',
  tool_calls: 'tool_use',
  filtered: 'refusal',
};

/** A stop as a chat `finish_reason`. */
export const writeChatFinish = (stop: CanonStop): string => CHAT_FINISH[stop];

/** A stop as an Anthropic `stop_reason`. */
export const writeMessagesStop = (stop: CanonStop): string =>
  MESSAGES_STOP[stop];

function writeChatUsage(usage: CanonUsage): Record<string, unknown> {
  return {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.totalTokens ?? usage.inputTokens + usage.outputTokens,
    ...(usage.cachedInputTokens !== undefined
      ? { prompt_tokens_details: { cached_tokens: usage.cachedInputTokens } }
      : {}),
    ...(usage.reasoningTokens !== undefined
      ? {
          completion_tokens_details: {
            reasoning_tokens: usage.reasoningTokens,
          },
        }
      : {}),
  };
}

/**
 * Write a `chat.completion` object.
 * @param emptyText The content of an answer with neither text nor tool
 *   calls. OpenAI's own models are written with null, as OpenAI does.
 */
export function writeChatCompletion(
  response: CanonResponse,
  envelope: { id: unknown; created: unknown; model: unknown },
  emptyText: '' | null = '',
): Record<string, unknown> {
  const text = answerText(response);
  const calls = answerCalls(response).map((call) => ({
    id: call.id,
    type: 'function',
    function: { name: call.name, arguments: call.argumentsText },
  }));
  return {
    id: envelope.id,
    object: 'chat.completion',
    created: envelope.created,
    model: envelope.model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: text !== '' ? text : calls.length > 0 ? null : emptyText,
          ...(calls.length > 0 ? { tool_calls: calls } : {}),
        },
        finish_reason: writeChatFinish(response.stop),
      },
    ],
    ...(response.usage ? { usage: writeChatUsage(response.usage) } : {}),
  };
}

/** A block of an Anthropic answer. */
export type MessagesAnswerBlock =
  | { type: 'thinking'; thinking: string }
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown };

/** Write the content blocks of an Anthropic message. */
export function writeMessagesContent(
  response: CanonResponse,
): MessagesAnswerBlock[] {
  return response.parts.flatMap((part): MessagesAnswerBlock[] => {
    switch (part.type) {
      case 'thinking':
        return part.text ? [{ type: 'thinking', thinking: part.text }] : [];
      case 'text':
        return part.text ? [{ type: 'text', text: part.text }] : [];
      case 'tool_call': {
        let input: unknown = {};
        try {
          input = JSON.parse(part.argumentsText || '{}');
        } catch {
          // Arguments the model left unfinished: the call is still shown.
        }
        return [{ type: 'tool_use', id: part.id, name: part.name, input }];
      }
    }
  });
}
