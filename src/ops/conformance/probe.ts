/**
 * Live conformance probe (Task 124): a handful of minimal requests to one
 * model through the gateway's own request path, each judged for the shape
 * a client relies on. It catches a provider changing its API before a
 * working session does.
 *
 * The probe sends no credential of its own. The gateway therefore uses the
 * key configured for the provider, never a subscription login: those
 * travel only in a client's own headers.
 */

import { redactString } from '../../config/redact.js';

/** The checks of one target, in the order they run. */
export const CONFORMANCE_CHECKS = [
  'completion',
  'usage',
  'streaming',
  'tool_call',
  'error_shape',
] as const;

export type ConformanceCheck = (typeof CONFORMANCE_CHECKS)[number];

/** How one check ended. */
export interface CheckResult {
  check: ConformanceCheck;
  ok: boolean;
  /** What was seen, in a few words; never an answer's content. */
  detail: string;
  /** The HTTP status the gateway answered with, when it answered. */
  status?: number;
  latencyMs?: number;
}

/** The fixed question. No session content is ever part of a probe. */
export const PROBE_PROMPT = 'Reply with exactly: OK';

/** The tool the tool-call check asks for. */
export const PROBE_TOOL = 'report_status';

/**
 * A sampling temperature no provider accepts. The gateway passes it on as
 * it is, so the refusal is the provider's own; an empty message list would
 * be refused by the gateway and prove nothing about the provider.
 */
export const PROBE_BAD_TEMPERATURE = -1;

/** The most characters of a provider's error text kept in a detail. */
export const DETAIL_MAX_CHARS = 200;

/** A request as the gateway's handler takes it. */
export interface ProbeRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** An answer as the gateway's handler gives it. */
export interface ProbeResponse {
  status: number;
  body: string;
  stream?: AsyncIterable<string>;
}

/** What is known of a model that changes how it is asked. */
export interface ProbeTraits {
  /** The field its endpoint takes the output limit in. */
  limitField?: 'max_tokens' | 'max_completion_tokens';
  /** False when the model is known to take no tools: it is not asked. */
  tools?: boolean;
  /**
   * The surface the tool check uses. `messages` for a model that takes
   * tools through the Responses API only: the gateway sends a Messages
   * request there, which is the route its tool traffic really takes.
   */
  toolSurface?: 'chat' | 'messages';
}

/** The request bodies of one target. */
export interface ProbeBodies {
  completion: Record<string, unknown>;
  streaming: Record<string, unknown>;
  toolCall?: Record<string, unknown>;
  errorShape: Record<string, unknown>;
}

/** Build the Chat Completions bodies sent to one model. */
export function probeBodies(
  model: string,
  maxTokens: number,
  traits: ProbeTraits = {},
): ProbeBodies {
  const messages = [{ role: 'user', content: PROBE_PROMPT }];
  const base = { model, [traits.limitField ?? 'max_tokens']: maxTokens };
  const toolCall = {
    ...base,
    messages: [
      {
        role: 'user',
        content: `Call the ${PROBE_TOOL} tool with status "ok".`,
      },
    ],
    tools: [
      {
        type: 'function',
        function: {
          name: PROBE_TOOL,
          description: 'Report a status.',
          parameters: {
            type: 'object',
            properties: { status: { type: 'string' } },
            required: ['status'],
          },
        },
      },
    ],
    tool_choice: { type: 'function', function: { name: PROBE_TOOL } },
  };
  if (traits.toolSurface === 'messages') {
    const fn = toolCall.tools[0].function;
    Object.assign(toolCall, {
      tools: [
        {
          name: fn.name,
          description: fn.description,
          input_schema: fn.parameters,
        },
      ],
      tool_choice: { type: 'tool', name: PROBE_TOOL },
    });
    // The Messages name of the limit; the gateway renames it for OpenAI.
    delete (toolCall as Record<string, unknown>)[
      traits.limitField ?? 'max_tokens'
    ];
    Object.assign(toolCall, { max_tokens: maxTokens });
  }
  return {
    completion: { ...base, messages },
    streaming: { ...base, messages, stream: true },
    ...(traits.tools === false ? {} : { toolCall }),
    // A refusal is not billed. A provider that ignores the value answers,
    // and bills, like the first request: the estimate counts it in full.
    errorShape: {
      ...base,
      messages,
      temperature: PROBE_BAD_TEMPERATURE,
    },
  };
}

function parse(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** A string with something in it. */
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined;

/** The error text of an error body, cut short and with secrets masked. */
function errorText(body: string): string {
  const error = record(parse(body))?.error;
  const message = record(error)?.message ?? error;
  const said = typeof message === 'string' ? message : body;
  return redactString(said.replace(/\s+/g, ' ').trim()).slice(
    0,
    DETAIL_MAX_CHARS,
  );
}

function refused(status: number, body: string): string {
  const text = errorText(body);
  return text ? `HTTP ${status}: ${text}` : `HTTP ${status}`;
}

function firstChoice(body: string): Record<string, unknown> | undefined {
  const choices = record(parse(body))?.choices;
  return Array.isArray(choices) ? record(choices[0]) : undefined;
}

type Verdict = Pick<CheckResult, 'ok' | 'detail'>;

/** A plain completion: 200 with a text answer. */
export function judgeCompletion(status: number, body: string): Verdict {
  if (status !== 200) {
    return { ok: false, detail: refused(status, body) };
  }
  const choice = firstChoice(body);
  if (!choice) {
    return { ok: false, detail: 'the answer has no choices' };
  }
  const content = record(choice.message)?.content;
  if (typeof content !== 'string' || content.trim() === '') {
    return { ok: false, detail: 'the answer has no text' };
  }
  return { ok: true, detail: 'answered with text' };
}

/** The usage of a completion: token counts a cost can be computed from. */
export function judgeUsage(status: number, body: string): Verdict {
  if (status !== 200) {
    return { ok: false, detail: 'no completion to read usage from' };
  }
  const usage = record(record(parse(body))?.usage);
  if (!usage) {
    return { ok: false, detail: 'the answer has no usage' };
  }
  const counted = (v: unknown) =>
    typeof v === 'number' && Number.isInteger(v) && v > 0;
  if (!counted(usage.prompt_tokens) || !counted(usage.completion_tokens)) {
    return {
      ok: false,
      detail: 'prompt_tokens and completion_tokens are not both counted',
    };
  }
  return {
    ok: true,
    detail: `${String(usage.prompt_tokens)} in, ${String(usage.completion_tokens)} out`,
  };
}

/**
 * A stream: 200, text in at least one chunk, and a finish reason. The
 * closing `[DONE]` is reported when it is missing, not required: some
 * providers never send it, and clients also stop when the stream closes.
 */
export function judgeStreaming(status: number, text: string): Verdict {
  if (status !== 200) {
    return { ok: false, detail: refused(status, text) };
  }
  let chunks = 0;
  let withText = 0;
  let finished = false;
  let done = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) {
      continue;
    }
    const data = line.slice(5).trim();
    if (data === '[DONE]') {
      done = true;
      continue;
    }
    const chunk = record(parse(data));
    if (!chunk) {
      return { ok: false, detail: 'a chunk is not JSON' };
    }
    if (record(chunk.error)) {
      return { ok: false, detail: `error in the stream: ${errorText(data)}` };
    }
    chunks += 1;
    const choices = chunk.choices;
    const choice = Array.isArray(choices) ? record(choices[0]) : undefined;
    const content = record(choice?.delta)?.content;
    if (typeof content === 'string' && content !== '') {
      withText += 1;
    }
    if (typeof choice?.finish_reason === 'string') {
      finished = true;
    }
  }
  if (chunks === 0) {
    return { ok: false, detail: 'the stream has no chunks' };
  }
  if (withText === 0) {
    return { ok: false, detail: 'no chunk carries text' };
  }
  if (!finished) {
    return { ok: false, detail: 'no chunk carries a finish reason' };
  }
  return {
    ok: true,
    detail: `${chunks} chunk(s)${done ? '' : ', without a closing [DONE]'}`,
  };
}

/** A forced tool call: the named tool, with arguments that are an object. */
export function judgeToolCall(status: number, body: string): Verdict {
  if (status !== 200) {
    return { ok: false, detail: refused(status, body) };
  }
  const calls = record(firstChoice(body)?.message)?.tool_calls;
  const call = Array.isArray(calls) ? record(calls[0]) : undefined;
  const fn = record(call?.function);
  if (!fn) {
    return { ok: false, detail: 'the answer has no tool call' };
  }
  if (fn.name !== PROBE_TOOL) {
    return { ok: false, detail: 'the tool call names another tool' };
  }
  const args =
    typeof fn.arguments === 'string' ? record(parse(fn.arguments)) : undefined;
  if (!args) {
    return { ok: false, detail: 'the arguments are not a JSON object' };
  }
  return { ok: true, detail: 'called the tool with JSON arguments' };
}

/** The same on the Messages surface: a `tool_use` block with an object. */
export function judgeMessagesToolCall(status: number, body: string): Verdict {
  if (status !== 200) {
    return { ok: false, detail: refused(status, body) };
  }
  const content = record(parse(body))?.content;
  const call = (Array.isArray(content) ? content : [])
    .map(record)
    .find((block) => block?.type === 'tool_use');
  if (!call) {
    return { ok: false, detail: 'the answer has no tool call' };
  }
  if (call.name !== PROBE_TOOL) {
    return { ok: false, detail: 'the tool call names another tool' };
  }
  if (
    !record(call.input) ||
    Object.keys(record(call.input) ?? {}).length === 0
  ) {
    return { ok: false, detail: 'the tool call has no arguments' };
  }
  return { ok: true, detail: 'called the tool, on the Messages surface' };
}

/**
 * A refused request: a 4xx that says what was wrong, as an error object with
 * a message or as plain text. Providers differ in the other fields.
 */
export function judgeErrorShape(status: number, body: string): Verdict {
  if (status < 400 || status > 499) {
    return {
      ok: false,
      detail: `an invalid temperature was answered with HTTP ${status}, not a 4xx`,
    };
  }
  const error = record(parse(body))?.error;
  const type = record(error)?.type;
  if (text(error) !== undefined) {
    return { ok: true, detail: `HTTP ${status}, the error is plain text` };
  }
  if (text(record(error)?.message) === undefined) {
    return { ok: false, detail: `HTTP ${status} without an error message` };
  }
  return {
    ok: true,
    detail: `HTTP ${status}, ${typeof type === 'string' ? type : 'no error type'}`,
  };
}

/** What a probe of one target needs. */
export interface ProbeOptions {
  model: string;
  maxTokens: number;
  traits?: ProbeTraits;
  /** Longest one check may take. */
  timeoutMs: number;
  /** The gateway's own request handler. */
  handle: (request: ProbeRequest) => Promise<ProbeResponse>;
  /** Headers every request carries (gateway token, project). */
  headers?: Record<string, string>;
  now?: () => number;
}

class ProbeTimeout extends Error {}

/** Settle with `work`, or fail once `ms` have passed. */
async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ProbeTimeout()), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The whole body of an answer, streamed or not. */
async function drain(res: ProbeResponse): Promise<string> {
  let text = res.body;
  if (res.stream) {
    for await (const piece of res.stream) {
      text += piece;
    }
  }
  return text;
}

/**
 * Probe one model: up to three small requests and one that must be refused.
 * Never throws; a failure of any kind is a failed check.
 */
export async function probeTarget(
  options: ProbeOptions,
): Promise<CheckResult[]> {
  const now = options.now ?? Date.now;
  const bodies = probeBodies(options.model, options.maxTokens, options.traits);
  const headers = {
    'content-type': 'application/json',
    // The probe is about this model at this provider: an answer from the
    // response cache or from a fallback would hide the very change it
    // looks for.
    'x-aipp-cache': 'bypass',
    'x-aipp-fallback': 'off',
    ...options.headers,
  };
  const send = async (
    body: Record<string, unknown>,
    url = '/v1/chat/completions',
  ): Promise<
    | { status: number; text: string; latencyMs: number }
    | { failure: string; latencyMs: number }
  > => {
    const started = now();
    try {
      const { status, text } = await within(
        options
          .handle({
            method: 'POST',
            url,
            headers: { ...headers },
            body: JSON.stringify(body),
          })
          .then(async (res) => ({
            status: res.status,
            text: await drain(res),
          })),
        options.timeoutMs,
      );
      return { status, text, latencyMs: now() - started };
    } catch (err) {
      return {
        failure:
          err instanceof ProbeTimeout
            ? `no answer within ${Math.round(options.timeoutMs / 1000)} s`
            : `the request failed: ${redactString(String(err)).slice(0, DETAIL_MAX_CHARS)}`,
        latencyMs: now() - started,
      };
    }
  };
  const results: CheckResult[] = [];
  const judged = (
    check: ConformanceCheck,
    sent: Awaited<ReturnType<typeof send>>,
    judge: (status: number, text: string) => Verdict,
    timed = true,
  ) => {
    if ('failure' in sent) {
      results.push({
        check,
        ok: false,
        detail: sent.failure,
        ...(timed ? { latencyMs: sent.latencyMs } : {}),
      });
      return;
    }
    results.push({
      check,
      ...judge(sent.status, sent.text),
      status: sent.status,
      ...(timed ? { latencyMs: sent.latencyMs } : {}),
    });
  };
  const completion = await send(bodies.completion);
  judged('completion', completion, judgeCompletion);
  // The usage check reads the same answer: no second request is paid for.
  judged('usage', completion, judgeUsage, false);
  judged('streaming', await send(bodies.streaming), judgeStreaming);
  if (bodies.toolCall) {
    const viaMessages = options.traits?.toolSurface === 'messages';
    judged(
      'tool_call',
      await send(bodies.toolCall, viaMessages ? '/v1/messages' : undefined),
      viaMessages ? judgeMessagesToolCall : judgeToolCall,
    );
  }
  judged('error_shape', await send(bodies.errorShape), judgeErrorShape);
  return results;
}
