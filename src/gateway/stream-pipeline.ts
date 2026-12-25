/**
 * Incremental stream pipelines (Task 17, subtasks 17.4-17.6).
 *
 * Composes the four pieces that turn an upstream byte stream into a client SSE
 * stream in a different protocol:
 *
 *   upstream chunks -> {@link sseFrames} -> adapter.parseStreamEvent
 *     -> decode -> translate -> client encoder -> client chunks
 *
 * Each stage is incremental, so a client event is written the moment the
 * upstream delta that implies it arrives. Nothing here buffers a transcript.
 *
 * A stream that ends without its terminator (a dropped connection, an upstream
 * error frame) is closed off rather than left dangling: the translators emit the
 * terminal event from `end()`, so the client always sees a well-formed stream.
 * Because bytes have already been written by then, an error cannot be turned
 * back into an error status -- post-stream retry is forbidden.
 *
 * Every pipeline reports usage through `onComplete` when the stream ends, which
 * is the only point at which a streaming request's token counts exist: they
 * arrive in the upstream's trailing frames, long after the response status was
 * committed. {@link observeVerbatimStream} does the same for pass-through
 * streams, which have no translator to accumulate them.
 */

import type {
  ProviderAdapter,
  StreamEvent,
  UpstreamProtocol,
} from '../providers/types.js';
import {
  AnthropicSseEncoder,
  ChatToAnthropicTranslator,
  decodeAnthropicStreamEvent,
  type AnthropicUpstreamEvent,
  type StreamEncoderDeps,
} from '../protocols/anthropic/index.js';
import {
  ChatChunkEncoder,
  AnthropicToChatTranslator,
  decodeChatStreamEvent,
  ToolCallOrder,
  type OpenToolCalls,
  type ChatStreamEncoderDeps,
  type ChatUpstreamEvent,
} from '../protocols/openai-chat/index.js';
import {
  ResponsesSseEncoder,
  ChatToResponsesTranslator,
  type ResponsesStreamEncoderDeps,
} from '../protocols/openai-responses/index.js';
import { sseFrames, SseFrameSplitter } from './sse.js';
import {
  UpstreamReportedError,
  UpstreamTruncatedError,
} from './stream-failure.js';
import { extractAnthropicUsage } from '../providers/anthropic/adapter.js';
import type { SubInferenceUsage } from '../lifecycle/usage-event.js';

/**
 * Token counts an upstream reported over the course of a stream. The fields
 * match the buffered {@link ProviderUsage}, so a streamed response reports the
 * same categories as a buffered one (Task 32.2). A field the upstream never
 * reported stays undefined.
 */
export interface StreamUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteShortTokens?: number;
  cacheWriteLongTokens?: number;
  reasoningTokens?: number;
  /** Advisor iterations (Task 32.4), from `message_delta`. */
  subInferences?: SubInferenceUsage[];
  extra?: Record<string, number>;
}

/** Options shared by every translated pipeline. */
export interface TranslatedStreamOptions {
  /** The adapter whose `parseStreamEvent` understands the upstream framing. */
  adapter: ProviderAdapter;
  /** The routed model to stamp on the client stream. */
  model: string;
  /**
   * Called exactly once when the stream ends -- normally, truncated, or
   * abandoned because the client disconnected. This is where a streaming
   * request's telemetry and history content come from: neither the token counts
   * nor the response body exist until the stream's frames arrive
   * (subtasks 17.6 and 21).
   */
  onComplete?: (result: StreamCompletion) => void;
}

/** How a stream ended (Task 32.3). */
export type StreamEnd = 'complete' | 'cancelled' | 'error';

/** What a finished stream reports back to the gateway. */
export interface StreamCompletion {
  usage: StreamUsage;
  /**
   * `complete` when the stream ran to its end, `cancelled` when the consumer
   * stopped early (client disconnect), `error` when the upstream failed.
   * Omitted by callers that predate Task 32.3, meaning `complete`.
   */
  end?: StreamEnd;
  /** Output characters relayed to the client (text and tool arguments). */
  relayedChars?: number;
  /**
   * The assistant response rebuilt from the deltas, for the local history log,
   * or undefined when the stream carried nothing worth recording.
   */
  response?: unknown;
}

/**
 * Decode an upstream byte stream into normalized Anthropic stream events.
 *
 * @param chunks The raw upstream body.
 * @param adapter The adapter that parses the upstream's SSE framing.
 */
async function* anthropicEvents(
  chunks: AsyncIterable<string>,
  adapter: ProviderAdapter,
) {
  for await (const frame of sseFrames(chunks)) {
    for (const raw of adapter.parseStreamEvent(frame)) {
      const decoded = decodeAnthropicStreamEvent(raw);
      if (decoded) {
        yield decoded;
      }
    }
  }
}

/**
 * Translate an Anthropic upstream stream into a Chat Completions SSE stream.
 *
 * @param chunks The raw upstream body, chunk by chunk.
 * @param options Adapter, routed model, and completion callback.
 * @param deps Encoder dependencies (id generator, clock).
 * @returns Client-ready SSE text, yielded as each upstream delta arrives.
 */
export async function* anthropicToChatStream(
  chunks: AsyncIterable<string>,
  options: TranslatedStreamOptions,
  deps: ChatStreamEncoderDeps = {},
): AsyncIterable<string> {
  const translator = new AnthropicToChatTranslator(options.model);
  const encoder = new ChatChunkEncoder(deps);
  const captured = new ResponseAccumulator();
  let cacheWrite: number | undefined;
  // How the stream ended, for the usage event (Task 32.3): a consumer that
  // stops early (client disconnect) leaves it 'cancelled'.
  let end: StreamEnd = 'cancelled';
  // The client took the final event: the response is complete even if it
  // hangs up before the upstream body ends (Task 54.14).
  let terminalDelivered = false;
  try {
    for await (const event of anthropicEvents(chunks, options.adapter)) {
      accumulateAnthropic(captured, event);
      if (
        (event.type === 'message_start' || event.type === 'message_delta') &&
        event.usage?.cacheWriteTokens !== undefined
      ) {
        cacheWrite = event.usage.cacheWriteTokens;
      }
      for (const chatEvent of translator.push(event)) {
        if (chatEvent.type === 'finish') {
          terminalDelivered = true;
        }
        yield encoder.encode(chatEvent);
      }
      if (translator.isFinished) {
        break;
      }
    }
    // Task 104: an upstream that stopped without a stop reason (a truncated
    // body, or its own error frame) did not finish. Closing the client's
    // stream with a normal finish here made a partial answer look complete.
    if (!translator.upstreamFinished) {
      throw new UpstreamTruncatedError();
    }
    // A stop reason without `message_stop`: complete; send the terminal chunk.
    for (const chatEvent of translator.end()) {
      if (chatEvent.type === 'finish') {
        terminalDelivered = true;
      }
      yield encoder.encode(chatEvent);
    }
    end = 'complete';
  } catch (err) {
    end = 'error';
    throw err;
  } finally {
    if (end !== 'complete' && terminalDelivered) {
      end = 'complete';
    }
    // In `finally` so a client that disconnects mid-stream still produces a
    // usage event carrying the tokens the upstream had already reported.
    // Anthropic's own counts, not the chat shape sent to the client: there
    // the prompt total includes cached input, which the ledger prices apart
    // (Task 99).
    const usage = translator.providerUsage;
    options.onComplete?.({
      usage: {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        // The decoded Anthropic stream carries only the aggregate cache write;
        // like the buffered path, an aggregate goes to the 5m bucket.
        ...(cacheWrite !== undefined
          ? { cacheWriteShortTokens: cacheWrite, cacheWriteLongTokens: 0 }
          : {}),
      },
      response: captured.result(),
      end,
      relayedChars: captured.relayedChars(),
    });
  }
}

/**
 * Decode an upstream byte stream into normalized chat stream events.
 *
 * @param chunks The raw upstream body.
 * @param adapter The adapter that parses the upstream's SSE framing.
 */
async function* chatEvents(
  chunks: AsyncIterable<string>,
  adapter: ProviderAdapter,
) {
  const open: OpenToolCalls = new Map();
  const order = new ToolCallOrder();
  // A refusal reaches the client as text, and the answer then ends as a
  // refusal, as it does unstreamed (Task 144).
  let refused = false;
  for await (const frame of sseFrames(chunks)) {
    for (const raw of adapter.parseStreamEvent(frame)) {
      for (const event of decodeChatStreamEvent(raw, open)) {
        if (event.type === 'error') {
          throw new UpstreamReportedError(event.message);
        }
        if (event.type === 'refusal_delta') {
          refused = true;
          yield* order.push({ type: 'text_delta', text: event.text });
        } else if (
          event.type === 'finish' &&
          refused &&
          event.reason === 'stop'
        ) {
          yield* order.push({ type: 'finish', reason: 'content_filter' });
        } else {
          yield* order.push(event);
        }
      }
    }
  }
}

/**
 * Translate a Chat Completions upstream stream into an Anthropic Messages SSE
 * stream (subtask 17.5).
 *
 * @param chunks The raw upstream body, chunk by chunk.
 * @param options Adapter, routed model, and completion callback.
 * @param deps Encoder dependencies (message-id generator).
 * @returns Client-ready SSE text, yielded as each upstream delta arrives.
 */
export async function* chatToAnthropicStream(
  chunks: AsyncIterable<string>,
  options: TranslatedStreamOptions,
  deps: StreamEncoderDeps = {},
): AsyncIterable<string> {
  const translator = new ChatToAnthropicTranslator(options.model);
  const encoder = new AnthropicSseEncoder(deps);
  const captured = new ResponseAccumulator();
  // How the stream ended, for the usage event (Task 32.3): a consumer that
  // stops early (client disconnect) leaves it 'cancelled'.
  let end: StreamEnd = 'cancelled';
  // The client took the final event: the response is complete even if it
  // hangs up before the upstream body ends (Task 54.14).
  let terminalDelivered = false;
  try {
    for await (const event of chatEvents(chunks, options.adapter)) {
      accumulateChat(captured, event);
      for (const anthropicEvent of translator.push(event)) {
        if (anthropicEvent.type === 'message_stop') {
          terminalDelivered = true;
        }
        yield encoder.encode(anthropicEvent);
      }
      if (translator.isFinished) {
        break;
      }
    }
    // Task 104: see anthropicToChatStream. No finish reason, no answer.
    if (!translator.upstreamFinished) {
      throw new UpstreamTruncatedError();
    }
    for (const anthropicEvent of translator.end()) {
      if (anthropicEvent.type === 'message_stop') {
        terminalDelivered = true;
      }
      yield encoder.encode(anthropicEvent);
    }
    end = 'complete';
  } catch (err) {
    end = 'error';
    throw err;
  } finally {
    if (end !== 'complete' && terminalDelivered) {
      end = 'complete';
    }
    // The usage event keeps the provider's own counts (the prompt includes
    // cached tokens); the client-facing split is the translator's (Task 53).
    const usage = translator.chatUsage;
    options.onComplete?.({
      usage: {
        inputTokens: usage?.promptTokens,
        outputTokens: usage?.completionTokens,
        cacheReadTokens: usage?.cachedTokens,
      },
      response: captured.result(),
      end,
      relayedChars: captured.relayedChars(),
    });
  }
}

/**
 * Translate a Chat Completions upstream stream into a Responses SSE stream.
 *
 * @param chunks The raw upstream body, chunk by chunk.
 * @param options Adapter, routed model, and completion callback.
 * @param deps Encoder dependencies (id generator, clock, echoed request fields).
 * @returns Client-ready SSE text, yielded as each upstream delta arrives.
 */
export async function* chatToResponsesStream(
  chunks: AsyncIterable<string>,
  options: TranslatedStreamOptions,
  deps: ResponsesStreamEncoderDeps = {},
): AsyncIterable<string> {
  const translator = new ChatToResponsesTranslator(options.model);
  const encoder = new ResponsesSseEncoder(deps);
  const captured = new ResponseAccumulator();
  // How the stream ended, for the usage event (Task 32.3): a consumer that
  // stops early (client disconnect) leaves it 'cancelled'.
  let end: StreamEnd = 'cancelled';
  // The client took the final event: the response is complete even if it
  // hangs up before the upstream body ends (Task 54.14).
  let terminalDelivered = false;
  try {
    for await (const event of chatEvents(chunks, options.adapter)) {
      accumulateChat(captured, event);
      for (const responsesEvent of translator.push(event)) {
        if (responsesEvent.type === 'response_done') {
          terminalDelivered = true;
        }
        yield encoder.encode(responsesEvent);
      }
      if (translator.isFinished) {
        break;
      }
    }
    // Task 104: see anthropicToChatStream. The client gets response.failed.
    if (!translator.upstreamFinished) {
      throw new UpstreamTruncatedError();
    }
    for (const responsesEvent of translator.end()) {
      if (responsesEvent.type === 'response_done') {
        terminalDelivered = true;
      }
      yield encoder.encode(responsesEvent);
    }
    end = 'complete';
  } catch (err) {
    end = 'error';
    throw err;
  } finally {
    if (end !== 'complete' && terminalDelivered) {
      end = 'complete';
    }
    const usage = translator.responsesUsage;
    options.onComplete?.({
      usage: {
        inputTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
        cacheReadTokens: usage?.cachedInputTokens,
      },
      response: captured.result(),
      end,
      relayedChars: captured.relayedChars(),
    });
  }
}

/**
 * Accumulates what a verbatim stream reports as its frames pass by: the usage
 * the upstream states, and the assistant response rebuilt for the history log.
 */
interface StreamObserver {
  observe(event: StreamEvent): void;
  usage(): StreamUsage;
  response(): unknown;
  /** Output characters seen so far (Task 32.3 abort estimate). */
  relayedChars(): number;
  /** True once the upstream sent an in-stream error frame (Task 32.6). */
  sawError(): boolean;
  /**
   * True once the protocol's final event was seen (Task 54.14): a client may
   * hang up right after it, before the upstream body ends, and that response
   * is still complete.
   */
  sawTerminal(): boolean;
}

/**
 * Cap on the assistant text reconstructed for the history log (subtask 21).
 *
 * The point of streaming is not to hold the whole response in memory, so the
 * reconstruction is bounded and marks itself truncated rather than growing with
 * the response. The content buffer applies its own size/depth limits on top.
 */
const MAX_CAPTURED_TEXT = 128 * 1024;

/**
 * Rebuilds the assistant response of a stream for the local history log.
 *
 * Streaming buffers nothing, so `parsedResponse.body` is empty for a streamed
 * request and the history log would otherwise record an empty response. This
 * collects the text (and tool-call shape) as the deltas pass by, which is both
 * far smaller than the raw SSE transcript and more useful to read back.
 */
class ResponseAccumulator {
  private text = '';
  private truncated = false;
  private relayed = 0;
  private readonly toolCalls: Array<{ name: string; arguments: string }> = [];

  /** Output characters seen, uncapped (Task 32.3 abort estimate). */
  relayedChars(): number {
    return this.relayed;
  }

  /** Append an assistant text delta, stopping at the cap. */
  addText(delta: string): void {
    this.relayed += delta.length;
    if (this.text.length >= MAX_CAPTURED_TEXT) {
      this.truncated = true;
      return;
    }
    const room = MAX_CAPTURED_TEXT - this.text.length;
    if (delta.length > room) {
      this.text += delta.slice(0, room);
      this.truncated = true;
      return;
    }
    this.text += delta;
  }

  /** Open a tool call; its arguments arrive as later fragments. */
  startToolCall(name: string): void {
    this.toolCalls.push({ name, arguments: '' });
  }

  /** Append an argument fragment to the most recently opened tool call. */
  addToolArgs(delta: string): void {
    this.relayed += delta.length;
    const current = this.toolCalls[this.toolCalls.length - 1];
    if (!current || current.arguments.length >= MAX_CAPTURED_TEXT) {
      return;
    }
    current.arguments += delta.slice(
      0,
      MAX_CAPTURED_TEXT - current.arguments.length,
    );
  }

  /**
   * The reconstructed response, or undefined when the stream carried nothing
   * worth recording (so the sink writes a metadata-only history entry, exactly
   * as it does for a failed request).
   */
  result(): unknown {
    if (this.text.length === 0 && this.toolCalls.length === 0) {
      return undefined;
    }
    return {
      streamed: true,
      ...(this.text.length > 0 ? { text: this.text } : {}),
      ...(this.toolCalls.length > 0 ? { tool_calls: this.toolCalls } : {}),
      ...(this.truncated ? { truncated: true } : {}),
    };
  }
}

/** Feed a decoded Anthropic upstream event into the response accumulator. */
function accumulateAnthropic(
  into: ResponseAccumulator,
  event: AnthropicUpstreamEvent,
): void {
  switch (event.type) {
    case 'text_delta':
      into.addText(event.text);
      break;
    case 'block_start':
      if (event.block.kind === 'tool_use') {
        into.startToolCall(event.block.name);
      }
      break;
    case 'json_delta':
      into.addToolArgs(event.partial);
      break;
    default:
      // Thinking and signature deltas are deliberately not recorded.
      break;
  }
}

/** Feed a decoded chat upstream event into the response accumulator. */
function accumulateChat(
  into: ResponseAccumulator,
  event: ChatUpstreamEvent,
): void {
  switch (event.type) {
    case 'text_delta':
    case 'refusal_delta':
      into.addText(event.text);
      break;
    case 'tool_call_start':
      into.startToolCall(event.name);
      break;
    case 'tool_args_delta':
      into.addToolArgs(event.delta);
      break;
    default:
      break;
  }
}

/** Read a nested property off an unknown value without throwing. */
function at(value: unknown, ...keys: string[]): unknown {
  let current = value;
  for (const key of keys) {
    if (typeof current !== 'object' || current === null) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** Read a numeric value, or undefined when absent or of the wrong type. */
function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

/**
 * Usage from an Anthropic stream: input and cache counts arrive on
 * `message_start`, the final output count on `message_delta`.
 */
function anthropicUsageAccumulator(): StreamObserver {
  // The raw usage objects are merged and then read with the same function as
  // a buffered response, so the 5m/1h cache-write split is identical on both
  // paths (Task 32.2).
  const raw: Record<string, unknown> = {};
  const captured = new ResponseAccumulator();
  // An overloaded or api error mid-stream arrives as `event: error`, after
  // which the upstream closes the stream normally.
  let failed = false;
  let terminal = false;
  return {
    observe(event) {
      if (event.event === 'error') {
        failed = true;
      }
      if (event.event === 'message_stop') {
        terminal = true;
      }
      const decoded = decodeAnthropicStreamEvent(event);
      if (decoded) {
        accumulateAnthropic(captured, decoded);
      }
      const usage =
        event.event === 'message_start'
          ? at(event.data, 'message', 'usage')
          : event.event === 'message_delta'
            ? at(event.data, 'usage')
            : undefined;
      if (typeof usage !== 'object' || usage === null) {
        return;
      }
      for (const [k, v] of Object.entries(usage)) {
        if (v === null) {
          // Not reported in this event (Task 144): what was reported stays.
          continue;
        }
        raw[k] =
          k === 'cache_creation' && typeof raw[k] === 'object'
            ? { ...(raw[k] as object), ...(v as object) }
            : v;
      }
    },
    usage: () => {
      if (Object.keys(raw).length === 0) {
        return {};
      }
      const mapped = extractAnthropicUsage({ usage: raw });
      return {
        // Unreported input/output stay undefined: unknown is not zero.
        inputTokens: numberOrUndefined(raw.input_tokens),
        outputTokens: numberOrUndefined(raw.output_tokens),
        cacheReadTokens: mapped?.cacheReadTokens,
        cacheWriteShortTokens: mapped?.cacheWriteShortTokens,
        cacheWriteLongTokens: mapped?.cacheWriteLongTokens,
        ...(mapped?.subInferences
          ? { subInferences: mapped.subInferences }
          : {}),
        ...(mapped?.extra ? { extra: mapped.extra } : {}),
      };
    },
    response: () => captured.result(),
    relayedChars: () => captured.relayedChars(),
    sawError: () => failed,
    sawTerminal: () => terminal,
  };
}

/** Usage from a chat stream: one trailing, choice-less usage chunk. */
function chatUsageAccumulator(): StreamObserver {
  const total: StreamUsage = {};
  const captured = new ResponseAccumulator();
  let terminal = false;
  let failed = false;
  const open: OpenToolCalls = new Map();
  return {
    observe(event) {
      for (const decoded of decodeChatStreamEvent(event, open)) {
        if (decoded.type === 'error') {
          failed = true;
          continue;
        }
        // `[DONE]`, or a finish reason: some OpenAI-compatible providers
        // end their stream without the `[DONE]` record.
        if (decoded.type === 'done' || decoded.type === 'finish') {
          terminal = true;
        }
        accumulateChat(captured, decoded);
        if (decoded.type === 'usage') {
          total.inputTokens = decoded.usage.promptTokens;
          total.outputTokens = decoded.usage.completionTokens;
          total.cacheReadTokens =
            decoded.usage.cachedTokens ?? total.cacheReadTokens;
        }
      }
      // Reasoning tokens are not part of the decoded usage; read them off the
      // raw usage chunk, as the buffered adapters do.
      const reasoning = numberOrUndefined(
        at(
          event.data,
          'usage',
          'completion_tokens_details',
          'reasoning_tokens',
        ),
      );
      if (reasoning !== undefined) {
        total.reasoningTokens = reasoning;
      }
    },
    usage: () => total,
    response: () => captured.result(),
    relayedChars: () => captured.relayedChars(),
    sawError: () => failed,
    sawTerminal: () => terminal,
  };
}

/**
 * Usage from a Responses stream: carried on the response snapshot of the
 * terminal event, so the last one seen wins.
 */
function responsesUsageAccumulator(): StreamObserver {
  const total: StreamUsage = {};
  const captured = new ResponseAccumulator();
  let failed = false;
  let terminal = false;
  return {
    observe(event) {
      if (event.event === 'response.failed' || event.event === 'error') {
        failed = true;
      }
      if (
        event.event === 'response.completed' ||
        event.event === 'response.incomplete' ||
        event.event === 'response.failed'
      ) {
        terminal = true;
      }
      // There is no Responses upstream decoder (the surface only ever forwards
      // this protocol verbatim), so the text is read straight off the frame.
      if (event.event === 'response.output_text.delta') {
        const delta = at(event.data, 'delta');
        if (typeof delta === 'string') {
          captured.addText(delta);
        }
      }
      const usage = at(event.data, 'response', 'usage');
      if (usage === undefined) {
        return;
      }
      total.inputTokens =
        numberOrUndefined(at(usage, 'input_tokens')) ?? total.inputTokens;
      total.outputTokens =
        numberOrUndefined(at(usage, 'output_tokens')) ?? total.outputTokens;
      total.cacheReadTokens =
        numberOrUndefined(at(usage, 'input_tokens_details', 'cached_tokens')) ??
        total.cacheReadTokens;
      total.reasoningTokens =
        numberOrUndefined(
          at(usage, 'output_tokens_details', 'reasoning_tokens'),
        ) ?? total.reasoningTokens;
    },
    usage: () => total,
    response: () => captured.result(),
    relayedChars: () => captured.relayedChars(),
    sawError: () => failed,
    sawTerminal: () => terminal,
  };
}

/** Pick the accumulator that understands a given upstream wire format. */
function accumulatorFor(protocol: UpstreamProtocol): StreamObserver {
  switch (protocol) {
    case 'anthropic':
      return anthropicUsageAccumulator();
    case 'openai_responses':
      return responsesUsageAccumulator();
    default:
      return chatUsageAccumulator();
  }
}

/**
 * Whether an SSE frame is the trailing usage chunk of a Chat Completions
 * stream: a chunk with no choices and a usage object, which OpenAI sends
 * only when `stream_options.include_usage` was set. A chunk that carries
 * usage together with a choice (some providers do that on the last delta)
 * is content and is not one.
 */
export function isChatUsageOnlyFrame(frame: string): boolean {
  const data = frame
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim())
    .join('\n');
  if (!data.startsWith('{')) {
    return false;
  }
  try {
    const chunk = JSON.parse(data) as { choices?: unknown; usage?: unknown };
    return (
      Array.isArray(chunk.choices) &&
      chunk.choices.length === 0 &&
      typeof chunk.usage === 'object' &&
      chunk.usage !== null
    );
  } catch {
    return false;
  }
}

/** A complete chat SSE transcript without its usage-only chunks. */
export function withoutChatUsageFrames(transcript: string): string {
  if (!transcript.includes('"usage"')) {
    return transcript;
  }
  const splitter = new SseFrameSplitter();
  return [...splitter.push(transcript), ...splitter.flush()]
    .filter((frame) => !isChatUsageOnlyFrame(frame))
    .map((frame) => `${frame}\n\n`)
    .join('');
}

/**
 * Forward a verbatim stream unchanged while reading the usage it reports
 * (subtask 17.6).
 *
 * A verbatim path has no translator to accumulate tokens, but a streaming
 * request's usage event still needs them. This observes the frames in passing
 * and yields the ORIGINAL chunks, so the bytes the client receives stay
 * byte-identical to the upstream's -- the reframing is for reading only.
 *
 * With `dropUsageChunk` (Task 102) the one frame the gateway asked for and
 * the client did not, the trailing chat usage chunk, is read and then left
 * out. The stream is then relayed frame by frame instead of chunk by chunk,
 * each frame followed by a blank line.
 *
 * @param chunks The raw upstream body, chunk by chunk.
 * @param options Adapter, upstream protocol, and completion callback.
 * @returns The same chunks, unaltered (see `dropUsageChunk` above).
 */
export async function* observeVerbatimStream(
  chunks: AsyncIterable<string>,
  options: {
    adapter: ProviderAdapter;
    protocol: UpstreamProtocol;
    onComplete?: (result: StreamCompletion) => void;
    dropUsageChunk?: boolean;
  },
): AsyncIterable<string> {
  const accumulator = accumulatorFor(options.protocol);
  const splitter = new SseFrameSplitter();
  const read = (frames: string[]): string => {
    let kept = '';
    for (const frame of frames) {
      for (const event of options.adapter.parseStreamEvent(frame)) {
        accumulator.observe(event);
      }
      if (!isChatUsageOnlyFrame(frame)) {
        kept += `${frame}\n\n`;
      }
    }
    return kept;
  };
  // How the stream ended, for the usage event (Task 32.3): a consumer that
  // stops early (client disconnect) leaves it 'cancelled'.
  let end: StreamEnd = 'cancelled';
  try {
    for await (const chunk of chunks) {
      const kept = read(splitter.push(chunk));
      if (!options.dropUsageChunk) {
        yield chunk;
      } else if (kept.length > 0) {
        yield kept;
      }
    }
    const rest = read(splitter.flush());
    if (options.dropUsageChunk && rest.length > 0) {
      yield rest;
    }
    // Task 104: the upstream closed without its terminal event and without
    // an error frame of its own. The relayed bytes end mid-answer, so the
    // client is told (the caller appends the surface's error frame).
    if (!accumulator.sawTerminal() && !accumulator.sawError()) {
      throw new UpstreamTruncatedError();
    }
    end = 'complete';
  } catch (err) {
    end = 'error';
    throw err;
  } finally {
    // In `finally` so a client disconnect still reports the tokens seen so far.
    // A client that left after the final event got the whole response
    // (Task 54.14): Codex hangs up on response.completed.
    if (end !== 'complete' && accumulator.sawTerminal()) {
      end = 'complete';
    }
    options.onComplete?.({
      usage: accumulator.usage(),
      response: accumulator.response(),
      // A stream that closed normally after an error frame still failed.
      end: end === 'complete' && accumulator.sawError() ? 'error' : end,
      relayedChars: accumulator.relayedChars(),
    });
  }
}
