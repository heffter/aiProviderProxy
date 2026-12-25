/**
 * Live conformance probe (Task 124): the probe itself, its store and its
 * service. No test here reaches a provider: the gateway's handler is a
 * fake. The runtime, CLI and dashboard side is in
 * conformance-wiring.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { isRestrictedToUser } from '../../src/config/security.js';
import {
  CONFORMANCE_CHECKS,
  CONFORMANCE_FILE,
  CONFORMANCE_KEEP_RUNS,
  ConformanceService,
  DETAIL_MAX_CHARS,
  PROBE_BAD_TEMPERATURE,
  PROBE_PROMPT,
  PROBE_TOOL,
  appendRun,
  compareRuns,
  conformanceLines,
  failingChecks,
  judgeCompletion,
  judgeErrorShape,
  judgeStreaming,
  judgeToolCall,
  judgeUsage,
  planLines,
  probeBodies,
  probeTarget,
  readConformance,
  statusFromFile,
  usd,
  type ConformanceSettings,
  type ProbeRequest,
} from '../../src/ops/conformance/index.js';
import {
  DELTA,
  HOUR,
  STOP,
  STREAM,
  T0,
  check,
  completion,
  goodHandler,
  refusal,
  runOf,
  sse,
  toolAnswer,
} from './conformance-fakes.js';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aipp-conformance-'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('the probe bodies', () => {
  it('are four small Chat Completions requests to the model', () => {
    const b = probeBodies('some-model', 32);
    expect(b.completion).toEqual({
      model: 'some-model',
      max_tokens: 32,
      messages: [{ role: 'user', content: PROBE_PROMPT }],
    });
    expect(b.streaming).toEqual({ ...b.completion, stream: true });
    expect(b.toolCall).toMatchObject({
      model: 'some-model',
      max_tokens: 32,
      tool_choice: { type: 'function', function: { name: PROBE_TOOL } },
    });
    const tools = b.toolCall?.tools as Array<{
      function: { name: string; parameters: { required: string[] } };
    }>;
    expect(tools).toHaveLength(1);
    expect(tools[0].function.name).toBe(PROBE_TOOL);
    expect(tools[0].function.parameters.required).toEqual(['status']);
    expect(b.errorShape).toEqual({
      ...b.completion,
      temperature: PROBE_BAD_TEMPERATURE,
    });
  });
});

describe('what is known of a model', () => {
  it('names the output limit as its endpoint does, and asks for no tool it lacks', () => {
    const b = probeBodies('m', 32, {
      limitField: 'max_completion_tokens',
      tools: false,
    });
    expect(b).not.toHaveProperty('toolCall');
    for (const body of Object.values(b) as Array<Record<string, unknown>>) {
      expect(body.max_completion_tokens).toBe(32);
      expect(body).not.toHaveProperty('max_tokens');
    }
  });

  it('sends the tool check of a Responses-only model as a Messages request', async () => {
    const seen: ProbeRequest[] = [];
    const chat = goodHandler(seen);
    const answer = (body: unknown) =>
      probeTarget({
        model: 'm',
        maxTokens: 16,
        timeoutMs: 1000,
        traits: {
          limitField: 'max_completion_tokens',
          toolSurface: 'messages',
        },
        handle: (r) => {
          if (r.url !== '/v1/messages') return chat(r);
          seen.push(r);
          return Promise.resolve({ status: 200, body: JSON.stringify(body) });
        },
      }).then((checks) => checks.find((c) => c.check === 'tool_call'));
    const use = (over: object) => ({
      content: [
        { type: 'text', text: 'ok' },
        {
          type: 'tool_use',
          name: PROBE_TOOL,
          input: { status: 'ok' },
          ...over,
        },
      ],
    });
    expect(await answer(use({}))).toMatchObject({ ok: true });
    const sent = seen.find((r) => r.url === '/v1/messages');
    const body = JSON.parse(sent?.body ?? '{}') as Record<string, unknown>;
    expect(body).toMatchObject({
      max_tokens: 16,
      tools: [{ name: PROBE_TOOL, input_schema: { type: 'object' } }],
      tool_choice: { type: 'tool', name: PROBE_TOOL },
    });
    expect(body).not.toHaveProperty('max_completion_tokens');
    for (const bad of [
      {},
      { content: [] },
      use({ name: 'other' }),
      use({ input: {} }),
      use({ input: 'x' }),
    ]) {
      expect(await answer(bad)).toMatchObject({ ok: false });
    }
  });

  it('is asked for when a run is planned and when it is made', async () => {
    const priced: unknown[] = [];
    const { svc, seen } = service({
      settings: settings({ targets: [{ model: 'm1' }] }),
      traits: () => ({ tools: false }),
      estimateUsd: (body) => {
        priced.push(body);
        return 0.001;
      },
    });
    const outcome = await svc.run('manual', 1);
    if (!outcome.ran) throw new Error(outcome.reason);
    expect(priced).toHaveLength(3);
    expect(seen).toHaveLength(3);
    expect(outcome.run.targets[0].checks.map((c) => c.check)).toEqual([
      'completion',
      'usage',
      'streaming',
      'error_shape',
    ]);
  });
});

describe('judging an answer', () => {
  it('a completion needs a 200 with text', () => {
    expect(judgeCompletion(200, completion())).toEqual({
      ok: true,
      detail: 'answered with text',
    });
    expect(judgeCompletion(200, '{}')).toEqual({
      ok: false,
      detail: 'the answer has no choices',
    });
    expect(judgeCompletion(200, 'not json').ok).toBe(false);
    expect(judgeCompletion(200, '{"choices":[]}').detail).toBe(
      'the answer has no choices',
    );
    for (const content of [null, '', '   ', 7]) {
      expect(
        judgeCompletion(
          200,
          JSON.stringify({ choices: [{ message: { content } }] }),
        ),
      ).toEqual({ ok: false, detail: 'the answer has no text' });
    }
    expect(judgeCompletion(200, '{"choices":[{}]}').detail).toBe(
      'the answer has no text',
    );
    expect(judgeCompletion(201, completion()).ok).toBe(false);
  });

  it('a refusal is reported with its status and its own words, cut short', () => {
    expect(judgeCompletion(429, refusal('slow  down\nplease'))).toEqual({
      ok: false,
      detail: 'HTTP 429: slow down please',
    });
    // An error that is only a string, a body that is not JSON, no body.
    expect(judgeCompletion(500, '{"error":"boom"}').detail).toBe(
      'HTTP 500: boom',
    );
    expect(judgeCompletion(502, 'Bad Gateway').detail).toBe(
      'HTTP 502: Bad Gateway',
    );
    expect(judgeCompletion(503, '').detail).toBe('HTTP 503');
    const long = judgeCompletion(400, refusal('x'.repeat(1000))).detail;
    expect(long).toBe(`HTTP 400: ${'x'.repeat(DETAIL_MAX_CHARS)}`);
  });

  it('a key in an error text is masked', () => {
    const secret = `sk-${'a1B2'.repeat(12)}`;
    const detail = judgeCompletion(
      401,
      refusal(`Incorrect API key provided: ${secret}`),
    ).detail;
    expect(detail).not.toContain(secret);
    expect(detail).toContain('HTTP 401: Incorrect API key provided');
  });

  it('usage needs both counts, whole and above zero', () => {
    expect(judgeUsage(200, completion())).toEqual({
      ok: true,
      detail: '12 in, 1 out',
    });
    expect(judgeUsage(500, completion())).toEqual({
      ok: false,
      detail: 'no completion to read usage from',
    });
    expect(judgeUsage(200, completion({ usage: undefined })).detail).toBe(
      'the answer has no usage',
    );
    expect(judgeUsage(200, completion({ usage: [] })).detail).toBe(
      'the answer has no usage',
    );
    for (const usage of [
      { prompt_tokens: 12 },
      { completion_tokens: 1 },
      { prompt_tokens: 0, completion_tokens: 1 },
      { prompt_tokens: 12, completion_tokens: 0 },
      { prompt_tokens: '12', completion_tokens: 1 },
      { prompt_tokens: 1.5, completion_tokens: 1 },
    ]) {
      expect(judgeUsage(200, completion({ usage }))).toEqual({
        ok: false,
        detail: 'prompt_tokens and completion_tokens are not both counted',
      });
    }
  });

  it('a stream needs text and a finish reason', () => {
    expect(judgeStreaming(200, STREAM)).toEqual({
      ok: true,
      detail: '2 chunk(s)',
    });
    // CRLF framing, comments and event lines are fine.
    expect(
      judgeStreaming(
        200,
        `: ping\r\n\r\nevent: message\r\ndata:${JSON.stringify(DELTA)}\r\n\r\ndata: ${JSON.stringify(STOP)}\r\n\r\ndata: [DONE]\r\n\r\n`,
      ).ok,
    ).toBe(true);
    expect(judgeStreaming(200, '').detail).toBe('the stream has no chunks');
    expect(judgeStreaming(200, sse('[DONE]')).detail).toBe(
      'the stream has no chunks',
    );
    expect(judgeStreaming(200, sse(STOP, '[DONE]')).detail).toBe(
      'no chunk carries text',
    );
    expect(
      judgeStreaming(
        200,
        sse({ choices: [{ delta: { content: '' } }] }, STOP, '[DONE]'),
      ).detail,
    ).toBe('no chunk carries text');
    expect(judgeStreaming(200, sse(DELTA, '[DONE]')).detail).toBe(
      'no chunk carries a finish reason',
    );
    expect(
      judgeStreaming(
        200,
        sse(DELTA, { choices: [{ delta: {}, finish_reason: null }] }, '[DONE]'),
      ).detail,
    ).toBe('no chunk carries a finish reason');
    // Some providers never send the closing line (seen live, 2026-12-23).
    expect(judgeStreaming(200, sse(DELTA, STOP))).toEqual({
      ok: true,
      detail: '2 chunk(s), without a closing [DONE]',
    });
    expect(judgeStreaming(200, sse(DELTA, '{torn', '[DONE]')).detail).toBe(
      'a chunk is not JSON',
    );
    // A usage chunk without choices is a chunk like any other.
    expect(
      judgeStreaming(200, sse(DELTA, STOP, { choices: [] }, '[DONE]')),
    ).toEqual({ ok: true, detail: '3 chunk(s)' });
    expect(
      judgeStreaming(
        200,
        sse(DELTA, { error: { message: 'overloaded', type: 'x' } }),
      ).detail,
    ).toBe('error in the stream: overloaded');
    expect(judgeStreaming(529, refusal('overloaded')).detail).toBe(
      'HTTP 529: overloaded',
    );
  });

  it('a tool call needs the named tool and JSON object arguments', () => {
    expect(judgeToolCall(200, toolAnswer())).toEqual({
      ok: true,
      detail: 'called the tool with JSON arguments',
    });
    expect(judgeToolCall(200, completion()).detail).toBe(
      'the answer has no tool call',
    );
    expect(
      judgeToolCall(
        200,
        JSON.stringify({ choices: [{ message: { tool_calls: [] } }] }),
      ).detail,
    ).toBe('the answer has no tool call');
    expect(judgeToolCall(200, toolAnswer('another')).detail).toBe(
      'the tool call names another tool',
    );
    for (const args of ['{"status":', '[1]', '"text"', { status: 'ok' }, 7]) {
      expect(judgeToolCall(200, toolAnswer(PROBE_TOOL, args)).detail).toBe(
        'the arguments are not a JSON object',
      );
    }
    expect(judgeToolCall(400, refusal('tools are not supported')).detail).toBe(
      'HTTP 400: tools are not supported',
    );
  });

  it('a refused request needs a 4xx that says what was wrong', () => {
    expect(judgeErrorShape(400, refusal())).toEqual({
      ok: true,
      detail: 'HTTP 400, invalid_request_error',
    });
    expect(judgeErrorShape(499, refusal()).ok).toBe(true);
    for (const status of [200, 399, 500]) {
      expect(judgeErrorShape(status, refusal())).toEqual({
        ok: false,
        detail: `an invalid temperature was answered with HTTP ${status}, not a 4xx`,
      });
    }
    for (const body of [
      '',
      '{}',
      '{"error":""}',
      '{"error":{"type":"t"}}',
      '{"error":{"message":1,"type":"t"}}',
    ]) {
      expect(judgeErrorShape(422, body)).toEqual({
        ok: false,
        detail: 'HTTP 422 without an error message',
      });
    }
    // Forms xAI and Z.ai answer with (seen live, 2026-12-23).
    expect(judgeErrorShape(400, '{"code":"c","error":"text"}')).toEqual({
      ok: true,
      detail: 'HTTP 400, the error is plain text',
    });
    expect(
      judgeErrorShape(400, '{"error":{"code":"1210","message":"m"}}'),
    ).toEqual({ ok: true, detail: 'HTTP 400, no error type' });
  });
});

describe('probeTarget', () => {
  it('sends four requests and judges five checks', async () => {
    const seen: ProbeRequest[] = [];
    let clock = T0;
    const handle = goodHandler(seen);
    const results = await probeTarget({
      model: 'm1',
      maxTokens: 16,
      timeoutMs: 1000,
      handle: (r) => {
        clock += 250;
        return handle(r);
      },
      headers: { 'x-aipp-project': 'p1' },
      now: () => clock,
    });
    expect(results.map((r) => r.check)).toEqual([...CONFORMANCE_CHECKS]);
    expect(results).toEqual([
      {
        check: 'completion',
        ok: true,
        detail: 'answered with text',
        status: 200,
        latencyMs: 250,
      },
      // Read from the completion: no request, so no time of its own.
      { check: 'usage', ok: true, detail: '12 in, 1 out', status: 200 },
      {
        check: 'streaming',
        ok: true,
        detail: '2 chunk(s)',
        status: 200,
        latencyMs: 250,
      },
      {
        check: 'tool_call',
        ok: true,
        detail: 'called the tool with JSON arguments',
        status: 200,
        latencyMs: 250,
      },
      {
        check: 'error_shape',
        ok: true,
        detail: 'HTTP 400, invalid_request_error',
        status: 400,
        latencyMs: 250,
      },
    ]);
    expect(seen).toHaveLength(4);
    const bodies = probeBodies('m1', 16);
    expect(seen.map((r) => JSON.parse(r.body) as unknown)).toEqual([
      bodies.completion,
      bodies.streaming,
      bodies.toolCall,
      bodies.errorShape,
    ]);
    for (const request of seen) {
      expect(request.method).toBe('POST');
      expect(request.url).toBe('/v1/chat/completions');
      // No credential of any kind: the gateway's configured key is used.
      expect(request.headers).toEqual({
        'content-type': 'application/json',
        'x-aipp-cache': 'bypass',
        'x-aipp-fallback': 'off',
        'x-aipp-project': 'p1',
      });
    }
    // Each request has its own header object.
    expect(seen[0].headers).not.toBe(seen[1].headers);
  });

  it('a buffered stream answer is read from the body', async () => {
    const results = await probeTarget({
      model: 'm1',
      maxTokens: 16,
      timeoutMs: 1000,
      handle: goodHandler([], { stream: { status: 200, body: STREAM } }),
    });
    expect(results.find((r) => r.check === 'streaming')).toMatchObject({
      ok: true,
    });
  });

  it('a failure of one check leaves the others their own verdict', async () => {
    const results = await probeTarget({
      model: 'm1',
      maxTokens: 16,
      timeoutMs: 1000,
      handle: goodHandler([], {
        completion: { status: 503, body: refusal('down') },
        tool: { status: 200, body: completion() },
      }),
    });
    expect(results.map((r) => [r.check, r.ok, r.detail])).toEqual([
      ['completion', false, 'HTTP 503: down'],
      ['usage', false, 'no completion to read usage from'],
      ['streaming', true, '2 chunk(s)'],
      ['tool_call', false, 'the answer has no tool call'],
      ['error_shape', true, 'HTTP 400, invalid_request_error'],
    ]);
  });

  it('a handler that throws or never answers is a failed check, not an error', async () => {
    const secret = `sk-${'z9Y8'.repeat(12)}`;
    const thrown = await probeTarget({
      model: 'm1',
      maxTokens: 16,
      timeoutMs: 1000,
      handle: () => Promise.reject(new Error(`socket closed ${secret}`)),
    });
    expect(thrown.every((r) => !r.ok)).toBe(true);
    expect(thrown[0].detail).toContain(
      'the request failed: Error: socket closed',
    );
    expect(thrown[0].detail).not.toContain(secret);
    expect(thrown[0].status).toBeUndefined();
    expect(thrown[1]).toEqual({
      check: 'usage',
      ok: false,
      detail: thrown[0].detail,
    });

    const silent = await probeTarget({
      model: 'm1',
      maxTokens: 16,
      timeoutMs: 1400,
      handle: (r) =>
        (JSON.parse(r.body) as { tools?: unknown }).tools
          ? new Promise(() => undefined)
          : goodHandler()(r),
    });
    expect(silent.map((r) => [r.check, r.detail])).toContainEqual([
      'tool_call',
      'no answer within 1 s',
    ]);
    expect(silent.filter((r) => !r.ok)).toHaveLength(1);
  });

  it('a stream that stalls is cut off by the same limit', async () => {
    const results = await probeTarget({
      model: 'm1',
      maxTokens: 16,
      timeoutMs: 40,
      handle: goodHandler([], {
        stream: {
          status: 200,
          body: '',
          stream: (async function* () {
            yield sse(DELTA);
            await new Promise(() => undefined);
          })(),
        },
      }),
    });
    expect(results.find((r) => r.check === 'streaming')).toMatchObject({
      ok: false,
      detail: 'no answer within 0 s',
    });
    expect(results.find((r) => r.check === 'tool_call')?.ok).toBe(true);
  });
});

describe('the store', () => {
  it('keeps runs in a private file, the newest ones only', () => {
    const file = join(home, 'deep', CONFORMANCE_FILE);
    expect(readConformance(file)).toEqual([]);
    for (let i = 0; i < CONFORMANCE_KEEP_RUNS + 3; i++) {
      appendRun(
        file,
        runOf(T0 + i * HOUR, [
          { model: 'm', checks: [check('completion', true)] },
        ]),
      );
    }
    const runs = readConformance(file);
    expect(runs).toHaveLength(CONFORMANCE_KEEP_RUNS);
    expect(runs[0].startedAt).toBe(new Date(T0 + 3 * HOUR).toISOString());
    expect(runs.at(-1)?.startedAt).toBe(
      new Date(T0 + (CONFORMANCE_KEEP_RUNS + 2) * HOUR).toISOString(),
    );
    expect(isRestrictedToUser(file)).not.toBe(false);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      schemaVersion: 1,
    });
    // No temporary file is left behind.
    expect(existsSync(`${file}.${process.pid}.tmp`)).toBe(false);
    // Each write restricts its file, which takes about 0.1 s on Windows.
  }, 30_000);

  it('reads a damaged file as no runs and skips what is not a run', () => {
    const file = join(home, CONFORMANCE_FILE);
    writeFileSync(file, '{ torn');
    expect(readConformance(file)).toEqual([]);
    writeFileSync(file, '{"runs":"none"}');
    expect(readConformance(file)).toEqual([]);
    const good = runOf(T0, [{ model: 'm', checks: [] }]);
    writeFileSync(
      file,
      JSON.stringify({
        runs: [
          null,
          7,
          { startedAt: 1, targets: [] },
          { startedAt: 'x' },
          { startedAt: 'x', targets: [null] },
          { startedAt: 'x', targets: [{ model: 1, checks: [] }] },
          { startedAt: 'x', targets: [{ model: 'm' }] },
          good,
        ],
      }),
    );
    expect(readConformance(file)).toEqual([good]);
    // A damaged file is replaced by the next run, not added to.
    writeFileSync(file, '{ torn');
    appendRun(file, good);
    expect(readConformance(file)).toEqual([good]);
  });

  it('compares each check with the last time it ran', () => {
    const first = runOf(T0, [
      {
        model: 'a',
        checks: [check('completion', true), check('tool_call', false)],
      },
      { model: 'b', checks: [check('completion', true)] },
    ]);
    // The first run: only what fails is a change.
    expect(compareRuns([], first)).toEqual([
      { model: 'a', check: 'tool_call', kind: 'failing', detail: 'broken' },
    ]);
    const second = runOf(T0 + HOUR, [
      {
        model: 'a',
        checks: [
          check('completion', false, 'HTTP 500'),
          check('tool_call', false),
        ],
      },
      { model: 'b', skipped: 'no price', checks: [] },
    ]);
    expect(compareRuns([first], second)).toEqual([
      {
        model: 'a',
        check: 'completion',
        kind: 'regressed',
        detail: 'HTTP 500',
      },
    ]);
    const third = runOf(T0 + 2 * HOUR, [
      {
        model: 'a',
        checks: [check('completion', true), check('tool_call', true)],
      },
      // b was skipped last time: compared with the run before that.
      { model: 'b', checks: [check('completion', false)] },
      { model: 'c', checks: [check('completion', true)] },
    ]);
    expect(compareRuns([first, second], third)).toEqual([
      { model: 'a', check: 'completion', kind: 'recovered', detail: 'fine' },
      { model: 'a', check: 'tool_call', kind: 'recovered', detail: 'fine' },
      { model: 'b', check: 'completion', kind: 'regressed', detail: 'broken' },
    ]);
    // The newest earlier result counts, not an older one: with the runs
    // the other way round, a's completion passed last and b never failed.
    expect(
      compareRuns([second, first], third).map((c) => [c.check, c.kind]),
    ).toEqual([
      ['tool_call', 'recovered'],
      ['completion', 'regressed'],
    ]);
    expect(failingChecks(second)).toEqual([
      { model: 'a', check: 'completion', detail: 'HTTP 500' },
      { model: 'a', check: 'tool_call', detail: 'broken' },
    ]);
  });
});

const settings = (
  over: Partial<ConformanceSettings> = {},
): ConformanceSettings => ({
  enabled: true,
  intervalHours: 24,
  targets: [{ model: 'm1' }, { model: 'm2', project: 'p2' }],
  maxUsdPerRun: 0.05,
  maxTokens: 16,
  timeoutSeconds: 5,
  ...over,
});

function service(
  over: Partial<ConstructorParameters<typeof ConformanceService>[0]> = {},
) {
  const seen: ProbeRequest[] = [];
  const warnings: string[] = [];
  const changes: unknown[] = [];
  const clock = { now: T0 };
  const file = join(home, CONFORMANCE_FILE);
  const svc = new ConformanceService({
    settings: settings(),
    file,
    handle: goodHandler(seen),
    estimateUsd: () => 0.001,
    onChanges: (c) => changes.push(c),
    warn: (m) => warnings.push(m),
    now: () => clock.now,
    ...over,
  });
  return { svc, seen, warnings, changes, clock, file };
}

describe('the service: a gateway that stops (Task 143)', () => {
  it('finishes the target being probed and starts no other', async () => {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((r) => (open = r));
    const models = new Set<string>();
    const good = goodHandler([]);
    const { svc } = service({
      settings: settings({ targets: [{ model: 'm1' }, { model: 'm2' }] }),
      handle: async (r) => {
        models.add((JSON.parse(r.body) as { model: string }).model);
        await gate;
        return good(r);
      },
    });
    const run = svc.run('manual', 1);
    let closed = false;
    const closing = svc.close().then(() => (closed = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(closed).toBe(false);
    open();
    await closing;
    expect(await run).toMatchObject({ ran: false });
    expect([...models]).toEqual(['m1']);
  });
});

describe('the service: planning a run', () => {
  it('sums the estimate of every request of every target', () => {
    const asked: Array<Record<string, unknown>> = [];
    const { svc, seen } = service({
      estimateUsd: (body) => {
        asked.push(body);
        return body.model === 'm1' ? 0.001 : 0.002;
      },
    });
    const plan = svc.plan();
    expect(plan.targets).toEqual([
      { model: 'm1', estimateUsd: 0.004 },
      { model: 'm2', estimateUsd: 0.008 },
    ]);
    expect(plan.estimateUsd).toBeCloseTo(0.012, 10);
    // The bodies priced are the bodies sent.
    expect(asked.slice(0, 4)).toEqual(Object.values(probeBodies('m1', 16)));
    expect(seen).toEqual([]);
  });

  it('leaves out a model without a price or unknown to the gateway', () => {
    const { svc } = service({
      settings: settings({
        targets: [{ model: 'free' }, { model: 'nope' }, { model: 'm1' }],
      }),
      estimateUsd: (body) =>
        body.model === 'free'
          ? null
          : body.model === 'nope'
            ? undefined
            : 0.001,
    });
    expect(svc.plan()).toEqual({
      estimateUsd: 0.004,
      targets: [
        {
          model: 'free',
          skipped:
            'no price for this model, so the cost of a probe cannot be bounded',
        },
        { model: 'nope', skipped: 'the gateway does not know this model' },
        { model: 'm1', estimateUsd: 0.004 },
      ],
    });
  });

  it('a model priced for only some of its requests is left out whole', () => {
    let n = 0;
    const { svc } = service({
      settings: settings({ targets: [{ model: 'm1' }] }),
      estimateUsd: () => ((n += 1) % 4 === 3 ? null : 0.001),
    });
    expect(svc.plan().estimateUsd).toBe(0);
    expect(svc.plan().targets[0].skipped).toContain('no price');
  });
});

describe('the service: running', () => {
  it('does not start without a target, a probe-able target, or approval', async () => {
    const none = service({ settings: settings({ targets: [] }) });
    expect(await none.svc.run('manual', 1)).toMatchObject({
      ran: false,
      reason: 'no target is configured (conformance.targets)',
    });
    const unpriced = service({ estimateUsd: () => null });
    expect(await unpriced.svc.run('manual', 1)).toMatchObject({
      ran: false,
      reason: 'no target can be probed',
    });
    const dear = service();
    const outcome = await dear.svc.run('manual', 0.007999);
    expect(outcome).toMatchObject({
      ran: false,
      reason: 'the estimate, $0.008000, is more than the approved $0.007999',
    });
    expect(outcome.plan.estimateUsd).toBeCloseTo(0.008, 10);
    for (const s of [none, unpriced, dear]) {
      expect(s.seen).toEqual([]);
      expect(existsSync(s.file)).toBe(false);
      expect(s.changes).toEqual([]);
    }
    // Not a number is not an approval.
    expect((await dear.svc.run('manual', Number.NaN)).ran).toBe(false);
    // Exactly the estimate is enough.
    const exact = service({ estimateUsd: () => 0.25 });
    expect((await exact.svc.run('manual', 2)).ran).toBe(true);
  });

  it('probes each target, saves the run and reports the changes', async () => {
    const s = service();
    const good = goodHandler(s.seen);
    const svc = new ConformanceService({
      settings: settings({
        targets: [
          { model: 'm1' },
          { model: 'free' },
          { model: 'm2', project: 'p2' },
        ],
      }),
      file: s.file,
      estimateUsd: (body) => (body.model === 'free' ? null : 0.001),
      headers: { 'x-aipp-token': 'gw' },
      onChanges: (c, run) => s.changes.push([c, run.trigger]),
      now: () => (s.clock.now += 500),
      // m2's tool calls are broken.
      handle: (r) => {
        const body = JSON.parse(r.body) as { model: string; tools?: unknown };
        if (body.model === 'm2' && body.tools) {
          s.seen.push(r);
          return Promise.resolve({ status: 200, body: completion() });
        }
        return good(r);
      },
    });
    const outcome = await svc.run('manual', 1);
    if (!outcome.ran) throw new Error(outcome.reason);
    expect(outcome.run.trigger).toBe('manual');
    expect(outcome.run.estimateUsd).toBeCloseTo(0.008, 10);
    expect(Date.parse(outcome.run.finishedAt)).toBeGreaterThan(
      Date.parse(outcome.run.startedAt),
    );
    expect(
      outcome.run.targets.map((t) => [
        t.model,
        t.skipped,
        t.checks.length,
        t.estimateUsd,
      ]),
    ).toEqual([
      ['m1', undefined, 5, 0.004],
      [
        'free',
        'no price for this model, so the cost of a probe cannot be bounded',
        0,
        undefined,
      ],
      ['m2', undefined, 5, 0.004],
    ]);
    expect(outcome.changes).toEqual([
      {
        model: 'm2',
        check: 'tool_call',
        kind: 'failing',
        detail: 'the answer has no tool call',
      },
    ]);
    expect(s.changes).toEqual([[outcome.changes, 'manual']]);
    expect(readConformance(s.file)).toEqual([outcome.run]);
    // Eight requests, none for the skipped model; the project goes with
    // its own target only, the gateway token with all.
    expect(
      s.seen.map((r) => (JSON.parse(r.body) as { model: string }).model),
    ).toEqual(['m1', 'm1', 'm1', 'm1', 'm2', 'm2', 'm2', 'm2']);
    expect(s.seen[0].headers['x-aipp-project']).toBeUndefined();
    expect(s.seen[4].headers['x-aipp-project']).toBe('p2');
    expect(s.seen.every((r) => r.headers['x-aipp-token'] === 'gw')).toBe(true);
    expect(s.seen.every((r) => r.headers['x-aipp-fallback'] === 'off')).toBe(
      true,
    );

    // The same result again: nothing changed, and the hook still hears.
    const again = await svc.run('schedule', 1);
    if (!again.ran) throw new Error(again.reason);
    expect(again.changes).toEqual([]);
    expect(s.changes).toHaveLength(2);
    expect(readConformance(s.file)).toHaveLength(2);
  });

  it('gives each request the limit and the output cap that are configured', async () => {
    const seen: ProbeRequest[] = [];
    const good = goodHandler(seen);
    const svc = new ConformanceService({
      settings: settings({
        targets: [{ model: 'm1' }],
        maxTokens: 7,
        timeoutSeconds: 1,
      }),
      file: join(home, CONFORMANCE_FILE),
      estimateUsd: () => 0.001,
      handle: (r) =>
        (JSON.parse(r.body) as { stream?: boolean }).stream
          ? new Promise(() => undefined)
          : good(r),
    });
    const outcome = await svc.run('manual', 1);
    if (!outcome.ran) throw new Error(outcome.reason);
    expect(
      outcome.run.targets[0].checks.find((c) => c.check === 'streaming')
        ?.detail,
    ).toBe('no answer within 1 s');
    expect(
      seen.every(
        (r) => (JSON.parse(r.body) as { max_tokens: number }).max_tokens === 7,
      ),
    ).toBe(true);
  });

  it('runs one at a time', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const good = goodHandler();
    const svc = new ConformanceService({
      settings: settings(),
      file: join(home, CONFORMANCE_FILE),
      estimateUsd: () => 0.001,
      handle: async (r) => {
        await held;
        return good(r);
      },
    });
    const first = svc.run('manual', 1);
    expect(svc.status().running).toBe(true);
    expect(await svc.run('manual', 1)).toMatchObject({
      ran: false,
      reason: 'a run is in progress',
    });
    expect(await svc.runIfDue()).toBeUndefined();
    release();
    expect((await first).ran).toBe(true);
    expect(svc.status().running).toBe(false);
    expect((await svc.run('manual', 1)).ran).toBe(true);
  });

  it('a run that cannot be saved is still reported', async () => {
    const warnings: string[] = [];
    const changes: unknown[] = [];
    // The folder the file belongs in is a plain file.
    writeFileSync(join(home, 'plain'), '');
    const svc = new ConformanceService({
      settings: settings(),
      file: join(home, 'plain', CONFORMANCE_FILE),
      estimateUsd: () => 0.001,
      handle: goodHandler(),
      warn: (m) => warnings.push(m),
      onChanges: (c) => changes.push(c),
    });
    const outcome = await svc.run('manual', 1);
    expect(outcome.ran).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('conformance: the run could not be saved');
    expect(changes).toHaveLength(1);
    expect(svc.status().running).toBe(false);
  });

  it('a run that throws leaves the service free for the next', async () => {
    let fail = true;
    const svc = new ConformanceService({
      settings: settings(),
      file: join(home, CONFORMANCE_FILE),
      estimateUsd: () => 0.001,
      handle: goodHandler(),
      onChanges: () => {
        if (fail) throw new Error('listener broke');
      },
    });
    await expect(svc.run('manual', 1)).rejects.toThrow('listener broke');
    expect(svc.status().running).toBe(false);
    fail = false;
    expect((await svc.run('manual', 1)).ran).toBe(true);
  });
});

describe('the service: the schedule', () => {
  it('is off unless enabled and given a target', async () => {
    const off = service({ settings: settings({ enabled: false }) });
    expect(await off.svc.runIfDue()).toBeUndefined();
    expect(off.svc.status().nextDueAt).toBeUndefined();
    const empty = service({ settings: settings({ targets: [] }) });
    expect(await empty.svc.runIfDue()).toBeUndefined();
    expect(off.seen.length + empty.seen.length).toBe(0);
    // start() sets no timer while off, and one timer however often called.
    const timers: unknown[] = [];
    const real = globalThis.setInterval;
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      timers.push(args[1]);
      return real(...args);
    }) as typeof setInterval;
    try {
      off.svc.start();
      expect(timers).toEqual([]);
      const on = service({ tickMs: 3_600_000 });
      on.svc.start();
      on.svc.start();
      expect(timers).toEqual([3_600_000]);
      on.svc.close();
      on.svc.close();
      // Closed, it can be started again.
      on.svc.start();
      expect(timers).toHaveLength(2);
      on.svc.close();
    } finally {
      globalThis.setInterval = real;
    }
  });

  it('runs when never run, then once per interval', async () => {
    const s = service();
    const first = await s.svc.runIfDue();
    expect(first?.ran).toBe(true);
    if (first?.ran) expect(first.run.trigger).toBe('schedule');
    expect(s.seen).toHaveLength(8);
    expect(s.svc.status().nextDueAt).toBe(
      new Date(T0 + 24 * HOUR).toISOString(),
    );
    s.clock.now = T0 + 24 * HOUR - 1;
    expect(await s.svc.runIfDue()).toBeUndefined();
    s.clock.now = T0 + 24 * HOUR;
    expect((await s.svc.runIfDue())?.ran).toBe(true);
    expect(s.seen).toHaveLength(16);
  });

  it('counts from the last run in the file, whoever started it', async () => {
    const s = service();
    appendRun(
      s.file,
      runOf(T0 - 23 * HOUR, [{ model: 'm1', checks: [] }], 'manual'),
    );
    expect(await s.svc.runIfDue()).toBeUndefined();
    s.clock.now = T0 + HOUR;
    expect((await s.svc.runIfDue())?.ran).toBe(true);
  });

  it('a last run with an unreadable time does not stop the schedule', async () => {
    const s = service();
    writeFileSync(
      s.file,
      JSON.stringify({ runs: [{ startedAt: 'when?', targets: [] }] }),
    );
    expect((await s.svc.runIfDue())?.ran).toBe(true);
  });

  it('a refused scheduled run is tried again after an interval, not at the next tick', async () => {
    const s = service({ settings: settings({ maxUsdPerRun: 0.001 }) });
    const refused = await s.svc.runIfDue();
    expect(refused).toMatchObject({ ran: false });
    expect(s.warnings).toEqual([
      'conformance: the scheduled run did not start: the estimate, $0.008000, is more than the approved $0.001000',
    ]);
    s.clock.now = T0 + 24 * HOUR - 1;
    expect(await s.svc.runIfDue()).toBeUndefined();
    expect(s.warnings).toHaveLength(1);
    s.clock.now = T0 + 24 * HOUR;
    expect(await s.svc.runIfDue()).toMatchObject({ ran: false });
    expect(s.warnings).toHaveLength(2);
    expect(s.seen).toEqual([]);
  });

  it('a scheduled run is held to maxUsdPerRun, a run on request to its own amount', async () => {
    const s = service({ settings: settings({ maxUsdPerRun: 0.008 }) });
    expect((await s.svc.runIfDue())?.ran).toBe(true);
    expect((await s.svc.run('manual', 0.001)).ran).toBe(false);
  });

  it('a scheduled run that throws is a warning', async () => {
    const s = service({
      estimateUsd: () => {
        throw new Error('prices unreadable');
      },
    });
    expect(await s.svc.runIfDue()).toBeUndefined();
    expect(s.warnings).toEqual([
      'conformance: the scheduled run failed: Error: prices unreadable',
    ]);
  });

  it('the timer calls the due check', async () => {
    const s = service({ tickMs: 10 });
    s.svc.start();
    try {
      for (let i = 0; i < 200 && !existsSync(s.file); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(readConformance(s.file)).toHaveLength(1);
    } finally {
      s.svc.close();
    }
  });
});

describe('status and its lines', () => {
  it('says what is configured and what the last run found', () => {
    const file = join(home, CONFORMANCE_FILE);
    const cfg = settings({ targets: [{ model: 'a' }, { model: 'b' }] });
    expect(statusFromFile(cfg, file)).toEqual({
      enabled: true,
      intervalHours: 24,
      maxUsdPerRun: 0.05,
      targets: ['a', 'b'],
      running: false,
      changes: [],
    });
    expect(conformanceLines(statusFromFile(cfg, file))).toEqual([
      '  targets: a, b',
      '  schedule: every 24 h, up to $0.05 a run',
      '  last run: never',
    ]);
    appendRun(
      file,
      runOf(T0, [
        {
          model: 'a',
          checks: [check('completion', true), check('usage', false)],
        },
      ]),
    );
    appendRun(
      file,
      runOf(
        T0 + 24 * HOUR,
        [
          {
            model: 'a',
            checks: [
              check('completion', false, 'HTTP 500'),
              check('usage', false, 'no usage'),
            ],
          },
          { model: 'b', skipped: 'no price', checks: [] },
        ],
        'manual',
      ),
    );
    const status = statusFromFile(cfg, file, true);
    expect(status.running).toBe(true);
    expect(status.lastRun?.trigger).toBe('manual');
    expect(status.changes).toEqual([
      {
        model: 'a',
        check: 'completion',
        kind: 'regressed',
        detail: 'HTTP 500',
      },
    ]);
    expect(status.nextDueAt).toBe(new Date(T0 + 48 * HOUR).toISOString());
    const problems: string[] = [];
    expect(
      conformanceLines(status, T0 + 27 * HOUR, (p) => problems.push(p)),
    ).toEqual([
      '  targets: a, b',
      '  schedule: every 24 h, up to $0.05 a run',
      `  last run: ${new Date(T0 + 24 * HOUR).toISOString()}, 3 h ago (manual), 0 of 2 check(s) passed`,
      '    FAIL a fails the completion check: HTTP 500 (passed the time before)',
      '    FAIL a fails the usage check: no usage',
      '    skipped b: no price',
      `  next run: from ${new Date(T0 + 48 * HOUR).toISOString()}`,
    ]);
    expect(problems).toEqual([
      'conformance: a fails the completion check: HTTP 500 (passed the time before)',
      'conformance: a fails the usage check: no usage',
    ]);
    // Days once it is old; hours up to two days; no age without a clock.
    expect(conformanceLines(status, T0 + 24 * HOUR + 72 * HOUR)[2]).toContain(
      ', 3 days ago (manual)',
    );
    expect(
      conformanceLines(status, T0 + 24 * HOUR + 48 * HOUR - 1)[2],
    ).toContain(', 47 h ago (manual)');
    expect(conformanceLines(status, T0)[2]).toContain(', 0 h ago (manual)');
    expect(conformanceLines(status)[2]).toContain('Z (manual)');
  });

  it('says so when the schedule is off or nothing is configured', () => {
    const file = join(home, CONFORMANCE_FILE);
    appendRun(
      file,
      runOf(T0, [{ model: 'a', checks: [check('completion', true)] }]),
    );
    const off = statusFromFile(
      settings({ enabled: false, targets: [{ model: 'a' }] }),
      file,
    );
    expect(off.nextDueAt).toBeUndefined();
    expect(conformanceLines(off)).toEqual([
      '  targets: a',
      '  schedule: off (conformance.enabled is false)',
      `  last run: ${new Date(T0).toISOString()} (schedule), 1 of 1 check(s) passed`,
    ]);
    const none = statusFromFile(
      settings({ targets: [] }),
      join(home, 'missing.json'),
    );
    expect(none.nextDueAt).toBeUndefined();
    expect(conformanceLines(none)[0]).toBe(
      '  targets: none configured (conformance.targets)',
    );
    // A schedule without a target has no next run even after a run.
    expect(
      statusFromFile(settings({ targets: [] }), file).nextDueAt,
    ).toBeUndefined();
  });

  it('shows small amounts in full and a plan line per target', () => {
    expect(usd(0.000123)).toBe('$0.000123');
    expect(usd(0.0099)).toBe('$0.009900');
    expect(usd(0.01)).toBe('$0.01');
    expect(usd(2)).toBe('$2.00');
    expect(
      planLines({
        estimateUsd: 0.004,
        targets: [
          { model: 'a', estimateUsd: 0.004 },
          { model: 'b', skipped: 'no price' },
        ],
      }),
    ).toEqual([
      '  a: at most $0.004000',
      '  b: skipped, no price',
      '  estimate for the run: at most $0.004000',
    ]);
  });
});
