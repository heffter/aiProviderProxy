/** Fake answers and helpers shared by the conformance probe tests. */

import {
  PROBE_BAD_TEMPERATURE,
  PROBE_TOOL,
  type CheckResult,
  type ConformanceCheck,
  type ConformanceRun,
  type ProbeRequest,
  type ProbeResponse,
} from '../../src/ops/conformance/index.js';

export const T0 = Date.parse('2026-12-23T10:00:00.000Z');
export const HOUR = 3_600_000;

/** A Chat Completions answer with text and usage. */
export const completion = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    id: 'c1',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: 'OK' },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 12, completion_tokens: 1 },
    ...over,
  });

/** Server-sent event frames; a string is sent as it is. */
export const sse = (...frames: unknown[]): string =>
  frames
    .map((f) => `data: ${typeof f === 'string' ? f : JSON.stringify(f)}\n\n`)
    .join('');

export const DELTA = { choices: [{ index: 0, delta: { content: 'OK' } }] };
export const STOP = {
  choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
};
export const STREAM = sse(DELTA, STOP, '[DONE]');

/** A Chat Completions answer that calls a tool. */
export const toolAnswer = (
  name: string = PROBE_TOOL,
  args: unknown = '{"status":"ok"}',
): string =>
  JSON.stringify({
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 't1', type: 'function', function: { name, arguments: args } },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 40, completion_tokens: 9 },
  });

/** An error body in the Chat Completions shape. */
export const refusal = (message = 'temperature is out of range'): string =>
  JSON.stringify({ error: { message, type: 'invalid_request_error' } });

/** A gateway handler that answers the four probe requests well. */
export function goodHandler(
  seen: ProbeRequest[] = [],
  over: Partial<
    Record<'completion' | 'stream' | 'tool' | 'error', ProbeResponse>
  > = {},
): (request: ProbeRequest) => Promise<ProbeResponse> {
  return (request) => {
    seen.push(request);
    const body = JSON.parse(request.body) as {
      stream?: boolean;
      tools?: unknown;
      temperature?: number;
    };
    if (body.temperature === PROBE_BAD_TEMPERATURE) {
      return Promise.resolve(over.error ?? { status: 400, body: refusal() });
    }
    if (body.tools) {
      return Promise.resolve(over.tool ?? { status: 200, body: toolAnswer() });
    }
    if (body.stream) {
      return Promise.resolve(
        over.stream ?? {
          status: 200,
          body: '',
          stream: (async function* () {
            yield sse(DELTA);
            yield sse(STOP, '[DONE]');
          })(),
        },
      );
    }
    return Promise.resolve(
      over.completion ?? { status: 200, body: completion() },
    );
  };
}

export const check = (
  name: ConformanceCheck,
  ok: boolean,
  detail = ok ? 'fine' : 'broken',
): CheckResult => ({ check: name, ok, detail });

export const runOf = (
  at: number,
  targets: ConformanceRun['targets'],
  trigger: ConformanceRun['trigger'] = 'schedule',
): ConformanceRun => ({
  startedAt: new Date(at).toISOString(),
  finishedAt: new Date(at + 1000).toISOString(),
  trigger,
  estimateUsd: 0.001,
  targets,
});
