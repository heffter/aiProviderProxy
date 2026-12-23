/**
 * Translation conformance suite (Task 101).
 *
 * Every scenario of `scenarios.ts` is sent through the gateway down every
 * translated route. For each one the suite checks
 *   - the request the provider would have received, against that provider's
 *     request rules, and
 *   - the answer the client gets, against what its SDK needs,
 * and records the outcome: ok, lossy (with the transforms the response
 * declares) or refused. The outcomes make up the matrix in
 * `docs/translation-matrix.md`, which this suite generates and then compares
 * with the committed file, so the document cannot go stale. After a change
 * that is meant to alter an outcome, regenerate it:
 *
 *   AIPP_UPDATE_MATRIX=1 npx vitest run --config vitest.gates.config.mts \
 *     test/conformance --coverage.enabled=false
 */

import { describe, it, expect, afterAll } from 'vitest';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createGateway,
  type GatewayResponse,
} from '../../src/gateway/server.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';
import { defaultConfig } from '../../src/config/index.js';
import { TRANSFORM_HEADER } from '../../src/gateway/native-fidelity.js';
import { allowChinaHosted } from '../helpers/data-region.js';
import { attestNoTraining } from '../helpers/content-use.js';
import {
  FEATURES,
  SCENARIOS,
  type Feature,
  type Scenario,
} from './scenarios.js';
import { PDF, REMOTE_PNG, PNG } from './scenarios.js';
import { fakeUpstream, type SentRequest } from './upstreams.js';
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

const env = {
  ANTHROPIC_API_KEY: 'sk-ant-api03-envkey',
  OPENAI_API_KEY: 'sk-openai-envkey',
  ZAI_API_KEY: 'zk',
  GOOGLE_API_KEY: 'gk',
} as NodeJS.ProcessEnv;

/** One translated route: a client surface served by another protocol. */
interface Route {
  /** Column title in the matrix. */
  title: string;
  surface: Scenario['surface'];
  model: string;
  upstream: SentRequest['protocol'];
}

const ROUTES: Route[] = [
  {
    title: 'Messages to chat',
    surface: 'messages',
    model: 'glm-5.2',
    upstream: 'chat',
  },
  {
    title: 'Messages to OpenAI chat',
    surface: 'messages',
    model: 'gpt-5.5',
    upstream: 'chat',
  },
  {
    title: 'Messages to Gemini',
    surface: 'messages',
    model: 'gemini-3-flash',
    upstream: 'gemini',
  },
  {
    title: 'Messages to Ollama',
    surface: 'messages',
    model: 'ollama/llama3.1',
    upstream: 'ollama',
  },
  {
    title: 'Chat to Anthropic',
    surface: 'chat',
    model: 'claude-haiku-4-5',
    upstream: 'anthropic',
  },
  {
    title: 'Chat to Gemini',
    surface: 'chat',
    model: 'gemini-3-flash',
    upstream: 'gemini',
  },
  {
    title: 'Chat to Ollama',
    surface: 'chat',
    model: 'ollama/llama3.1',
    upstream: 'ollama',
  },
  {
    title: 'Responses to chat',
    surface: 'responses',
    model: 'glm-5.2',
    upstream: 'chat',
  },
  {
    title: 'Responses to Gemini',
    surface: 'responses',
    model: 'gemini-3-flash',
    upstream: 'gemini',
  },
  {
    title: 'Responses to Anthropic',
    surface: 'responses',
    model: 'claude-haiku-4-5',
    upstream: 'anthropic',
  },
];

const URLS: Record<Scenario['surface'], string> = {
  messages: '/v1/messages',
  chat: '/v1/chat/completions',
  responses: '/v1/responses',
};

const REQUEST_RULES: Record<
  SentRequest['protocol'],
  (body: unknown) => string[]
> = {
  anthropic: anthropicRequestViolations,
  chat: chatRequestViolations,
  gemini: geminiRequestViolations,
  ollama: ollamaRequestViolations,
};

const UNARY_RULES: Record<Scenario['surface'], (body: unknown) => string[]> = {
  messages: anthropicMessageViolations,
  chat: chatCompletionViolations,
  responses: responsesObjectViolations,
};

const STREAM_RULES: Record<
  Scenario['surface'],
  (records: SseRecord[]) => string[]
> = {
  messages: anthropicStreamViolations,
  chat: chatStreamViolations,
  responses: responsesStreamViolations,
};

async function bodyOf(res: GatewayResponse): Promise<string> {
  if (!res.stream) {
    return res.body;
  }
  let out = '';
  for await (const chunk of res.stream) {
    out += chunk;
  }
  return out;
}

interface Outcome {
  status: number;
  /** Declared transforms other than the protocol change itself. */
  transforms: string[];
  requestViolations: string[];
  responseViolations: string[];
  sent: SentRequest[];
  body: string;
}

async function run(
  route: Route,
  surface: Scenario['surface'],
  body: Record<string, unknown>,
  reply: Scenario['reply'],
): Promise<Outcome> {
  const { transport, sent } = fakeUpstream(reply);
  const gateway = createGateway({
    config: attestNoTraining(allowChinaHosted(defaultConfig())),
    registry: buildProviderRegistry({ env }),
    transport,
  });
  const res = await gateway.handle({
    method: 'POST',
    url: URLS[surface],
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: route.model, ...body }),
  });
  const text = await bodyOf(res);
  const transforms = (res.headers[TRANSFORM_HEADER] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.startsWith('protocol('));
  const requestViolations = sent.flatMap((s) =>
    REQUEST_RULES[s.protocol](s.body).map((v) => `${s.protocol}: ${v}`),
  );
  let responseViolations: string[] = [];
  if (res.status === 200) {
    responseViolations =
      body.stream === true
        ? STREAM_RULES[surface](parseSse(text))
        : UNARY_RULES[surface](JSON.parse(text) as unknown);
  }
  return {
    status: res.status,
    transforms,
    requestViolations,
    responseViolations,
    sent,
    body: text,
  };
}

/**
 * What of each feature must be found in the provider request for the
 * feature to count as carried: a string of the serialized request, or a
 * pattern. A valid request that left the feature out is not "ok"; the
 * response then has to declare the loss.
 */
const EVIDENCE: Partial<Record<Feature, Array<string | RegExp>>> = {
  'plain text': ['You are terse.'],
  'tool calls in the answer': ['get_weather'],
  'tool result plus text': ['Checking.', 'sunny', 'and tomorrow?'],
  'parallel tool calls and results': ['Paris', 'Rome', 'sunny', 'rain'],
  'image in a tool result': [PNG],
  'image in a user turn': [PNG],
  'image at a web address': [REMOTE_PNG],
  // A request field that asks for reasoning, whatever the provider calls it.
  'reasoning requested': [/"[A-Za-z_]*(reason|think)[A-Za-z_]*":/i],
  cache_control: ['cache_control'],
  'structured output': ['"required":["answer"]'],
  'document input': [PDF],
};

/** The evidence of `feature` missing from what was sent. */
function missingEvidence(feature: Feature, sent: SentRequest[]): string[] {
  const json = JSON.stringify(sent.map((s) => s.body));
  return (EVIDENCE[feature] ?? [])
    .filter((e) => (typeof e === 'string' ? !json.includes(e) : !e.test(json)))
    .map((e) => (typeof e === 'string' ? e.slice(0, 40) : String(e)));
}

/** The matrix cell for an outcome. */
function cell(outcome: Outcome): string {
  if (outcome.status !== 200) {
    return `refused (${outcome.status})`;
  }
  return outcome.transforms.length > 0
    ? `lossy: ${outcome.transforms.map((t) => `\`${t}\``).join(', ')}`
    : 'ok';
}

const cells = new Map<string, string>();
const key = (feature: Feature, route: Route) => `${feature}|${route.title}`;

describe('translated routes conform to the provider and the client', () => {
  for (const route of ROUTES) {
    describe(route.title, () => {
      for (const scenario of SCENARIOS.filter(
        (s) => s.surface === route.surface,
      )) {
        it(scenario.feature, async () => {
          const outcome = await run(
            route,
            scenario.surface,
            scenario.body,
            scenario.reply,
          );
          cells.set(key(scenario.feature, route), cell(outcome));
          // A refusal must be the gateway's own, made before any provider
          // call, and say why.
          if (outcome.status !== 200) {
            expect(outcome.status, outcome.body).toBe(400);
            expect(
              outcome.sent,
              'a refused request reached a provider',
            ).toEqual([]);
            const message = (
              JSON.parse(outcome.body) as { error: { message: string } }
            ).error.message;
            expect(message.length).toBeGreaterThan(20);
            return;
          }
          expect(outcome.sent.map((s) => s.protocol)).toEqual([route.upstream]);
          // Carried, or declared: nothing is lost in silence. A defaulted
          // token cap is not a declaration of anything else.
          const missing = missingEvidence(scenario.feature, outcome.sent);
          if (missing.length > 0) {
            expect(
              outcome.transforms.filter((t) => t !== 'max_tokens(default)'),
              `not sent and not declared: ${missing.join(' | ')}`,
            ).not.toEqual([]);
          }
          expect(outcome.requestViolations).toEqual([]);
          expect(outcome.responseViolations).toEqual([]);
        });
      }
    });
  }
});

// ---------------------------------------------------------------------------
// What the answer must carry, beyond having a valid shape
// ---------------------------------------------------------------------------

describe('the client gets what the provider answered', () => {
  const find = (surface: Scenario['surface'], feature: Feature): Scenario => {
    const s = SCENARIOS.find(
      (x) => x.surface === surface && x.feature === feature,
    );
    if (!s) {
      throw new Error(`no scenario ${surface}/${feature}`);
    }
    return s;
  };
  const served = ROUTES.filter((r) => r.title !== 'Responses to Anthropic');

  it.each(served.map((r) => [r.title, r] as const))(
    '%s: both parallel tool calls arrive, unary and streamed, with whole arguments',
    async (_title, route) => {
      for (const feature of [
        'tool calls in the answer',
        'streaming: tool-call argument deltas and usage',
      ] as const) {
        const s = find(route.surface, feature);
        const outcome = await run(route, s.surface, s.body, s.reply);
        expect(outcome.status).toBe(200);
        // Both cities come back as arguments, however the surface spells
        // a tool call.
        const flat = outcome.body.replace(/\\/g, '');
        for (const city of ['Paris', 'Rome']) {
          expect(
            s.body.stream === true
              ? streamedArguments(route.surface, outcome.body)
              : flat,
            `${feature}: ${city}`,
          ).toContain(city);
        }
        expect(flat).toContain('get_weather');
      }
    },
  );

  it.each(served.map((r) => [r.title, r] as const))(
    '%s: streamed text arrives whole',
    async (_title, route) => {
      const s = find(route.surface, 'streaming: text and usage');
      const outcome = await run(route, s.surface, s.body, s.reply);
      expect(streamedText(route.surface, outcome.body)).toBe('ok');
    },
  );
});

describe("the provider's reasoning text", () => {
  // Where it goes is a design decision per surface, written under the
  // matrix; this pins it. The fake providers reason with "weighing it".
  const reaches: Record<string, boolean> = {};
  const routes = ROUTES.filter((r) => r.title !== 'Responses to Anthropic');

  it.each(routes.map((r) => [r.title, r] as const))(
    '%s',
    async (title, route) => {
      const s = SCENARIOS.find(
        (x) =>
          x.surface === route.surface && x.feature === 'reasoning requested',
      );
      const outcome = await run(
        route,
        route.surface,
        s?.body ?? {},
        'reasoning',
      );
      expect(outcome.status).toBe(200);
      reaches[title] = outcome.body.includes('weighing it');
    },
  );

  it('reaches a Messages client from GLM, and nobody else', () => {
    expect(reaches).toEqual({
      'Messages to chat': true,
      'Messages to OpenAI chat': false,
      'Messages to Gemini': false,
      'Messages to Ollama': false,
      'Chat to Anthropic': false,
      'Chat to Gemini': false,
      'Chat to Ollama': false,
      'Responses to chat': false,
      'Responses to Gemini': false,
    });
  });
});

/** The text a client assembles from a stream on its surface. */
function streamedText(
  surface: Scenario['surface'],
  transcript: string,
): string {
  let out = '';
  for (const { data } of parseSse(transcript)) {
    const d = data as Record<string, unknown>;
    if (typeof d !== 'object' || d === null) {
      continue;
    }
    if (surface === 'messages') {
      const delta = d.delta as { type?: string; text?: string } | undefined;
      if (d.type === 'content_block_delta' && delta?.type === 'text_delta') {
        out += delta.text ?? '';
      }
    } else if (surface === 'chat') {
      const choice = (
        d.choices as Array<{ delta?: { content?: unknown } }>
      )?.[0];
      if (typeof choice?.delta?.content === 'string') {
        out += choice.delta.content;
      }
    } else if (d.type === 'response.output_text.delta') {
      out += String(d.delta ?? '');
    }
  }
  return out;
}

/** Every tool-call argument fragment of a stream, joined. */
function streamedArguments(
  surface: Scenario['surface'],
  transcript: string,
): string {
  let out = '';
  for (const { data } of parseSse(transcript)) {
    const d = data as Record<string, unknown>;
    if (typeof d !== 'object' || d === null) {
      continue;
    }
    if (surface === 'messages') {
      const delta = d.delta as
        { type?: string; partial_json?: string } | undefined;
      if (delta?.type === 'input_json_delta') {
        out += delta.partial_json ?? '';
      }
    } else if (surface === 'chat') {
      const choice = (
        d.choices as Array<{
          delta?: {
            tool_calls?: Array<{ function?: { arguments?: string } }>;
          };
        }>
      )?.[0];
      for (const call of choice?.delta?.tool_calls ?? []) {
        out += call.function?.arguments ?? '';
      }
    } else if (d.type === 'response.function_call_arguments.delta') {
      out += String(d.delta ?? '');
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The committed corpus, replayed down the translated routes
// ---------------------------------------------------------------------------

const CORPUS = join(__dirname, '..', 'fixtures');
const CORPUS_DIRS: Record<string, Scenario['surface']> = {
  anthropic: 'messages',
  'openai-chat': 'chat',
  'openai-responses': 'responses',
};

interface CorpusRequest {
  name: string;
  surface: Scenario['surface'];
  body: Record<string, unknown>;
}

function corpusRequests(): CorpusRequest[] {
  const out: CorpusRequest[] = [];
  for (const [dir, surface] of Object.entries(CORPUS_DIRS)) {
    for (const name of readdirSync(join(CORPUS, dir))) {
      const file = join(CORPUS, dir, name, 'request.json');
      if (!existsSync(file)) {
        continue;
      }
      const request = JSON.parse(readFileSync(file, 'utf8')) as {
        url: string;
        body: unknown;
      };
      // Only the three generation endpoints are translated.
      if (
        request.url.split('?')[0] !== URLS[surface] ||
        typeof request.body !== 'object' ||
        request.body === null
      ) {
        continue;
      }
      out.push({
        name: `${dir}/${name}`,
        surface,
        body: request.body as Record<string, unknown>,
      });
    }
  }
  return out;
}

describe('recorded requests of the fixture corpus, on translated routes', () => {
  const requests = corpusRequests();

  it('finds the corpus', () => {
    expect(requests.length).toBeGreaterThan(15);
  });

  for (const request of requests) {
    for (const route of ROUTES.filter(
      (r) =>
        r.surface === request.surface && r.title !== 'Responses to Anthropic',
    )) {
      it(`${request.name}: ${route.title}`, async () => {
        const { model: _recorded, ...rest } = request.body;
        const outcome = await run(route, request.surface, rest, 'text');
        // A recorded error case may be a request the gateway refuses.
        expect([200, 400], outcome.body).toContain(outcome.status);
        expect(outcome.requestViolations).toEqual([]);
        expect(outcome.responseViolations).toEqual([]);
      });
    }
  }
});

// ---------------------------------------------------------------------------
// The matrix document
// ---------------------------------------------------------------------------

const MATRIX_FILE = join(
  __dirname,
  '..',
  '..',
  'docs',
  'translation-matrix.md',
);

function matrixMarkdown(): string {
  const header = ['Feature', ...ROUTES.map((r) => r.title)];
  const rows = FEATURES.map((feature) => [
    feature,
    ...ROUTES.map((route) => cells.get(key(feature, route)) ?? 'n/a'),
  ]);
  const line = (columns: string[]) => `| ${columns.join(' | ')} |`;
  return [
    '# Translation coverage matrix',
    '',
    '<!-- Generated by test/conformance/conformance.test.ts. Do not edit by hand. -->',
    '',
    'What each translated route does with each feature. The table is written by',
    'the conformance suite from its own results, and the suite fails when this',
    'file differs from them, so the table is what the code does today.',
    '',
    '- **ok**: the provider receives a request its rules accept and the client',
    '  gets an answer in its own format, with nothing left out.',
    '- **lossy**: the same, but something was dropped, moved or defaulted. The',
    '  entries are what the response declares in `x-aipp-transform`.',
    '- **refused (400)**: the gateway declines the request before any provider',
    '  is called, and says why.',
    '- **n/a**: the client surface has no such feature.',
    '',
    'A native route (the client and the provider speak the same protocol) is not',
    'in the table: the body is relayed as it was sent. "chat" stands for any',
    'OpenAI-compatible Chat Completions provider (the suite uses GLM). A',
    'Messages or Responses request routed to Gemini or Ollama is translated',
    "twice, to Chat Completions and then by that provider's adapter.",
    '',
    line(header),
    line(header.map(() => '---')),
    ...rows.map(line),
    '',
    'The reasoning row is about the request control. The reasoning text in an',
    'answer is passed on in one case only: a Messages client gets it as a',
    'thinking block without a signature when an OpenAI-compatible provider',
    'reports it as `reasoning_content`; in an answer that is not streamed, from',
    'Z.ai (GLM) only. Reasoning text from Gemini or Ollama, and any reasoning',
    'text on the Chat Completions and Responses surfaces, is not passed on.',
    '',
    'Structured output and documents reach a chat provider only where its own',
    'documentation says the endpoint takes them and the model catalogue says the',
    'model can (`src/providers/chat-features.ts`). GLM takes no JSON schema and',
    'no files, so its column stays lossy.',
    '',
    "The suite uses fake providers that answer in each provider's documented",
    'format. It proves the gateway keeps the rules written in',
    '`test/conformance/rules.ts`; it does not prove a live provider accepts the',
    'request. The defaults apply: `routing.continuation.onBoundState` is',
    '`reject`, which is why replayed signed thinking is refused on a route to',
    'another provider.',
    '',
    'To regenerate after a change that is meant to alter a cell:',
    '',
    '```',
    'AIPP_UPDATE_MATRIX=1 npx vitest run --config vitest.gates.config.mts test/conformance --coverage.enabled=false',
    '```',
    '',
  ].join('\n');
}

afterAll(() => {
  if (process.env.AIPP_UPDATE_MATRIX === '1') {
    writeFileSync(MATRIX_FILE, matrixMarkdown());
  }
});

describe('docs/translation-matrix.md', () => {
  // Runs last in this file, after every cell is filled.
  it('is what the suite just measured', () => {
    expect(cells.size).toBe(
      SCENARIOS.reduce(
        (n, s) => n + ROUTES.filter((r) => r.surface === s.surface).length,
        0,
      ),
    );
    if (process.env.AIPP_UPDATE_MATRIX === '1') {
      return;
    }
    const committed = readFileSync(MATRIX_FILE, 'utf8').replace(/\r\n/g, '\n');
    expect(committed).toBe(matrixMarkdown());
  });
});
