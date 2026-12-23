/**
 * Task 111: the classifier's settings, its `structural` mode, the signals
 * read from a request's structure, and the comparison of the two modes.
 */

import { describe, it, expect } from 'vitest';
import {
  DEFAULT_CLASSIFIER_SETTINGS,
  classifyComplexity,
  requestMessages,
  type ClassifierSettings,
  type RequestSignals,
} from '../../src/routing/complexity.js';
import { requestSignals } from '../../src/routing/request-signals.js';
import {
  compareClassifiers,
  comparisonLines,
} from '../../src/routing/classifier-eval.js';
import { estimateInputTokens } from '../../src/ops/budget/liability.js';
import { configSchema, defaultConfig } from '../../src/config/schema.js';
import {
  QUALITY_FLOOR,
  chooseDynamic,
  floorGaps,
  qualityTable,
  type Candidate,
  type DynamicRequest,
} from '../../src/routing/dynamic.js';

const structural: ClassifierSettings = {
  ...DEFAULT_CLASSIFIER_SETTINGS,
  mode: 'structural',
};
const quiet: RequestSignals = {
  conversationTokens: 10,
  toolCount: 0,
  toolResults: 0,
  reasoning: false,
  attachments: false,
  messageCount: 1,
};
const hi = [{ role: 'user', text: 'hi' }];

describe('classifier settings', () => {
  it('ships the built-in settings as the config default', () => {
    expect(defaultConfig().routing.classifier).toEqual(
      DEFAULT_CLASSIFIER_SETTINGS,
    );
    expect(DEFAULT_CLASSIFIER_SETTINGS.mode).toBe('keywords');
  });

  it('scores by the configured word groups, in any language', () => {
    const german: ClassifierSettings = {
      ...DEFAULT_CLASSIFIER_SETTINGS,
      keywords: [
        { name: 'analyse', pattern: 'analysiere|vergleiche', score: 4 },
      ],
    };
    const messages = [
      { role: 'user', text: 'Analysiere und vergleiche die Entwürfe' },
    ];
    expect(classifyComplexity(messages, { settings: german }).complexity).toBe(
      'complex',
    );
    // The built-in groups are English and find nothing in it.
    expect(classifyComplexity(messages).score).toBe(0);
    expect(
      classifyComplexity(messages, {
        settings: { ...DEFAULT_CLASSIFIER_SETTINGS, keywords: [] },
      }).score,
    ).toBe(0);
  });

  it('applies the configured thresholds', () => {
    const messages = [{ role: 'user', text: 'compare a with b' }];
    expect(classifyComplexity(messages).complexity).toBe('moderate');
    const strict: ClassifierSettings = {
      ...DEFAULT_CLASSIFIER_SETTINGS,
      thresholds: { moderate: 3, complex: 6 },
    };
    expect(classifyComplexity(messages, { settings: strict }).complexity).toBe(
      'simple',
    );
  });

  it('counts the highest context step passed, in whatever order they stand', () => {
    const settings: ClassifierSettings = {
      ...DEFAULT_CLASSIFIER_SETTINGS,
      contextTokenSteps: [
        { above: 50, score: 3 },
        { above: 10, score: 1 },
      ],
    };
    const text = (chars: number) => [
      { role: 'assistant', text: 'x'.repeat(chars) },
    ];
    // 100 characters are 25 tokens: the first step only.
    expect(classifyComplexity(text(100), { settings }).score).toBe(1);
    // 400 characters are 100 tokens: the higher step, not both.
    expect(classifyComplexity(text(400), { settings }).score).toBe(3);
  });

  it('adds every prompt length step passed', () => {
    const long = [{ role: 'user', text: 'x'.repeat(8004) }];
    // 2001 tokens pass the 500 and the 2000 step: 1 + 2.
    expect(classifyComplexity(long).score).toBe(3);
  });

  it('rejects a pattern that is not a regular expression', () => {
    const parse = (classifier: unknown) =>
      configSchema.safeParse({ routing: { classifier } });
    expect(
      parse({ keywords: [{ name: 'bad', pattern: '(', score: 1 }] }).success,
    ).toBe(false);
    expect(
      parse({ keywords: [{ name: 'ok', pattern: 'a|b', score: 1 }] }).success,
    ).toBe(true);
    expect(
      parse({
        keywords: [{ name: 'long', pattern: 'a'.repeat(401), score: 1 }],
      }).success,
    ).toBe(false);
  });

  it('rejects thresholds that are the wrong way round', () => {
    expect(
      configSchema.safeParse({
        routing: { classifier: { thresholds: { moderate: 5, complex: 4 } } },
      }).success,
    ).toBe(false);
  });
});

describe('structural mode', () => {
  it('scores like keywords mode when it is given no signals', () => {
    const messages = [
      { role: 'user', text: 'refactor this and that and those and these' },
    ];
    expect(classifyComplexity(messages, { settings: structural })).toEqual(
      classifyComplexity(messages),
    );
  });

  it('adds what the structure of the request shows', () => {
    const score = (signals: Partial<RequestSignals>) =>
      classifyComplexity(hi, {
        settings: structural,
        signals: { ...quiet, ...signals },
      }).score;
    expect(score({})).toBe(0);
    expect(score({ reasoning: true })).toBe(2);
    expect(score({ attachments: true })).toBe(1);
    expect(score({ toolCount: 1 })).toBe(1);
    expect(score({ toolResults: 2 })).toBe(0);
    expect(score({ toolResults: 3 })).toBe(1);
    expect(score({ toolResults: 10 })).toBe(2);
    expect(score({ messageCount: 21 })).toBe(1);
    expect(score({ conversationTokens: 50_001 })).toBe(3);
  });

  it('sees a conversation whose size is in its tool results', () => {
    const body = {
      model: 'm',
      tools: [{ name: 'Read', input_schema: { type: 'object' } }],
      messages: [
        { role: 'user', content: 'what does it do' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 't', name: 'Read', input: {} }],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 't',
              content: 'x'.repeat(90_000),
            },
          ],
        },
      ],
    };
    const messages = requestMessages(body);
    const signals = requestSignals(body, estimateInputTokens);
    const before = classifyComplexity(messages);
    // The text the old estimate sees is one short question.
    expect(before.totalTokens).toBeLessThan(10);
    expect(before.complexity).toBe('simple');
    const after = classifyComplexity(messages, {
      settings: structural,
      signals,
    });
    expect(after.totalTokens).toBeGreaterThan(20_000);
    // 2 for the conversation's size, 1 for the tool offered.
    expect(after.score).toBe(3);
    expect(after.complexity).toBe('moderate');
  });

  it('does not count the English word "and"', () => {
    const messages = [
      { role: 'user', text: 'a and b and c and d and e and f' },
    ];
    expect(classifyComplexity(messages).score).toBe(2);
    expect(
      classifyComplexity(messages, { settings: structural, signals: quiet })
        .score,
    ).toBe(0);
  });

  it('applies the configured structural weights', () => {
    const settings: ClassifierSettings = {
      ...structural,
      structural: { ...structural.structural, reasoning: 5 },
    };
    expect(
      classifyComplexity(hi, {
        settings,
        signals: { ...quiet, reasoning: true },
      }).complexity,
    ).toBe('complex');
  });
});

describe('requestSignals', () => {
  const count = (part: unknown) => JSON.stringify(part).length;

  it('reads a Messages request, leaving out the system prompt and the tools', () => {
    const conversation = [
      { role: 'user', content: 'go' },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'a', content: 'A' },
          { type: 'tool_result', tool_use_id: 'b', content: 'B' },
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
          },
        ],
      },
    ];
    const signals = requestSignals(
      {
        system: 'x'.repeat(50_000),
        tools: [{ name: 'a' }, { name: 'b' }, { name: 'c' }],
        thinking: { type: 'enabled', budget_tokens: 1024 },
        messages: conversation,
      },
      count,
    );
    expect(signals).toEqual({
      conversationTokens: count({ messages: conversation }),
      toolCount: 3,
      toolResults: 2,
      reasoning: true,
      attachments: true,
      messageCount: 2,
    });
  });

  it('reads a Chat request', () => {
    const signals = requestSignals(
      {
        messages: [
          { role: 'user', content: 'go' },
          { role: 'tool', tool_call_id: 'a', content: 'A' },
        ],
      },
      count,
    );
    expect(signals).toMatchObject({
      toolCount: 0,
      toolResults: 1,
      reasoning: false,
      attachments: false,
      messageCount: 2,
    });
  });

  it('reads a Responses request, with items or a bare string', () => {
    expect(
      requestSignals(
        {
          reasoning: { effort: 'high' },
          input: [
            { role: 'user', content: 'go' },
            { type: 'function_call', call_id: 'a', name: 'f', arguments: '{}' },
            { type: 'function_call_output', call_id: 'a', output: 'A' },
          ],
        },
        count,
      ),
    ).toMatchObject({ toolResults: 1, reasoning: true, messageCount: 3 });
    expect(requestSignals({ input: 'hello' }, count)).toMatchObject({
      messageCount: 1,
      conversationTokens: count({
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    expect(requestSignals(undefined, count).messageCount).toBe(0);
  });
});

describe('compareClassifiers', () => {
  const plain = (session: string, text: string) => ({
    sessionId: session,
    request: { messages: [{ role: 'user', content: text }] },
  });
  const withTools = (session: string) => ({
    sessionId: session,
    request: {
      tools: [{ name: 'Edit' }],
      thinking: { type: 'enabled', budget_tokens: 1024 },
      messages: [{ role: 'user', content: 'hi' }],
    },
  });

  it('counts where the two modes differ, and what those requests look like', async () => {
    const comparison = await compareClassifiers(
      [
        plain('s1', 'hi'),
        withTools('s2'),
        // A later request of a session already seen.
        withTools('s1'),
        // English filler the keywords mode scores and the other does not.
        plain('s3', 'a and b and c and d and e and f'),
        { request: { nothing: true } },
      ],
      DEFAULT_CLASSIFIER_SETTINGS,
      estimateInputTokens,
    );
    expect(comparison.all.total).toBe(4);
    expect(comparison.all.table.simple).toEqual({
      simple: 1,
      moderate: 2,
      complex: 0,
    });
    expect(comparison.all.table.moderate.simple).toBe(1);
    expect(comparison.all).toMatchObject({ changed: 3, raised: 2, lowered: 1 });
    expect(comparison.all.disagreements[0]).toMatchObject({
      keywords: 'simple',
      structural: 'moderate',
      count: 2,
      medianToolCount: 1,
      medianToolResults: 0,
    });
    // One per session: s1 by its first request, which the modes agree on.
    expect(comparison.sessionStarts.total).toBe(3);
    expect(comparison.sessionStarts.changed).toBe(2);
  });

  it('prints counts and sizes, and nothing of the requests', async () => {
    const comparison = await compareClassifiers(
      [plain('s1', 'a secret question'), withTools('s2')],
      DEFAULT_CLASSIFIER_SETTINGS,
      estimateInputTokens,
    );
    const text = comparisonLines(comparison).join('\n');
    expect(text).toContain('Session starts: 2');
    expect(text).toContain('rated differently: 1 (50%)');
    expect(text).toContain('simple -> moderate: 1 request(s)');
    expect(text).not.toContain('secret');
    const none = await compareClassifiers(
      [],
      DEFAULT_CLASSIFIER_SETTINGS,
      estimateInputTokens,
    );
    expect(comparisonLines(none)[0]).toBe('Session starts: none recorded');
  });
});

describe('dynamic routing (Task 111)', () => {
  const per = (inM: number, outM: number) => ({
    input: inM / 1e6,
    output: outM / 1e6,
  });
  const small: Candidate = {
    id: 'x/small',
    quality: { tier: 'fast', tools: true, vision: true, contextTokens: 10_000 },
    rates: per(0.1, 0.1),
  };
  const request = (over: Partial<DynamicRequest>): DynamicRequest => ({
    complexity: 'simple',
    requested: 'anthropic/claude-opus-5-5',
    subscription: false,
    needsTools: false,
    needsVision: false,
    inputTokens: 9_000,
    outputTokens: 500,
    cachedShare: 0,
    sessionTurns: 1,
    ...over,
  });
  const choose = (over: Partial<DynamicRequest>) =>
    chooseDynamic(request(over), per(4, 20), [small], { factor: 0 }).choice;

  it('keeps room in the context window for the answer', () => {
    // 9,000 in and 500 out fit a 10,000 token window.
    expect(choose({})).toBe('x/small');
    // The client allows 4,000 tokens of answer: it does not fit.
    expect(choose({ reservedOutputTokens: 4_000 })).toBe(
      'anthropic/claude-opus-5-5',
    );
    // Without a cap of the client's the expected answer size is reserved.
    expect(choose({ outputTokens: 1_001 })).toBe('anthropic/claude-opus-5-5');
  });

  it('reports that no shipped model is rated for moderate work', () => {
    expect(QUALITY_FLOOR.moderate).toBe('strong');
    expect(floorGaps(qualityTable())).toEqual([
      { complexity: 'moderate', floor: 'strong', servedBy: 'frontier' },
    ]);
    const rated = qualityTable({
      'x/strong': {
        tier: 'strong',
        tools: true,
        vision: false,
        contextTokens: 1000,
      },
    });
    expect(floorGaps(rated)).toEqual([]);
    expect(floorGaps({})).toEqual([
      { complexity: 'simple', floor: 'fast' },
      { complexity: 'moderate', floor: 'strong' },
      { complexity: 'complex', floor: 'frontier' },
    ]);
  });
});
