/**
 * Complexity classifier tests (epic AIPP-10, subtask 10.1; FR-ROUTE-002).
 *
 * A fixture corpus with expected complexity labels, plus the last-user-message
 * scoping and whole-conversation floor behaviours ported from the legacy proxy.
 */

import { describe, it, expect } from 'vitest';
import {
  classifyComplexity,
  messageText,
  normalizeMessages,
  requestMessages,
  type ClassifierMessage,
} from '../../src/routing/complexity.js';

function user(text: string): ClassifierMessage {
  return { role: 'user', text };
}

describe('classifyComplexity fixture corpus', () => {
  const cases: Array<{
    label: string;
    messages: ClassifierMessage[];
    want: string;
  }> = [
    { label: 'greeting', messages: [user('hi there')], want: 'simple' },
    {
      label: 'single keyword (analyze) is moderate',
      messages: [user('analyze this sentence')],
      want: 'moderate',
    },
    {
      label: 'architecture request is complex',
      messages: [user('design a distributed system architecture')],
      want: 'complex',
    },
    {
      label: 'code + implement stacks to complex',
      messages: [user('implement a function that sorts an array')],
      want: 'complex',
    },
    {
      label: 'short factual question is simple',
      messages: [user('what is the capital of France')],
      want: 'simple',
    },
    {
      label: 'multi-step plan is complex',
      messages: [
        user(
          'first design the schema then implement and optimize the migrate step',
        ),
      ],
      want: 'complex',
    },
  ];

  for (const c of cases) {
    it(c.label, () => {
      expect(classifyComplexity(c.messages).complexity).toBe(c.want);
    });
  }
});

describe('last-user-message scoping', () => {
  it('scores only the last user message for keyword signals', () => {
    const messages: ClassifierMessage[] = [
      {
        role: 'system',
        text: 'architect distributed microservice infrastructure',
      },
      user('hi'),
    ];
    // The huge system prompt must NOT drag a trivial user turn to complex.
    expect(classifyComplexity(messages).complexity).toBe('simple');
  });

  it('uses the LAST user message when several are present', () => {
    const messages: ClassifierMessage[] = [
      user('hello'),
      { role: 'assistant', text: 'hi' },
      user('implement and refactor the distributed system architecture'),
    ];
    // The trivial first turn is ignored; the last turn scores complex.
    expect(classifyComplexity([user('hello')]).complexity).toBe('simple');
    expect(classifyComplexity(messages).complexity).toBe('complex');
  });

  it('falls back to all messages when there is no user message', () => {
    const messages: ClassifierMessage[] = [
      { role: 'system', text: 'implement and refactor the module' },
    ];
    expect(classifyComplexity(messages).complexity).toBe('moderate');
  });
});

describe('whole-conversation floors', () => {
  it('escalates a tiny last message when total context is enormous', () => {
    const big = 'x'.repeat(120_000 * 4); // ~120K tokens
    const messages: ClassifierMessage[] = [
      { role: 'system', text: big },
      user('ok'),
    ];
    const result = classifyComplexity(messages);
    expect(result.totalTokens).toBeGreaterThan(100_000);
    expect(result.complexity).toBe('complex'); // +5 context floor
  });

  it('adds a message-count signal for long conversations', () => {
    const many: ClassifierMessage[] = [];
    for (let i = 0; i < 55; i++) many.push(user('ok'));
    // 55 messages -> +2 count signal alone is moderate.
    expect(classifyComplexity(many).complexity).toBe('moderate');
  });
});

describe('score and token reporting', () => {
  it('reports a monotonic score and token estimates', () => {
    const r = classifyComplexity([user('analyze and compare and audit')]);
    expect(r.score).toBeGreaterThanOrEqual(2);
    expect(r.lastUserTokens).toBeGreaterThan(0);
    expect(r.totalTokens).toBeGreaterThan(0);
  });
});

describe('messageText / normalizeMessages', () => {
  it('extracts a plain string', () => {
    expect(messageText('hello')).toBe('hello');
  });

  it('extracts text parts and drops non-text blocks', () => {
    const content = [
      { type: 'text', text: 'a' },
      { type: 'image', source: {} },
      { type: 'text', text: 'b' },
    ];
    expect(messageText(content)).toBe('a b');
  });

  it('returns empty string for unknown content', () => {
    expect(messageText(undefined)).toBe('');
    expect(messageText(42)).toBe('');
  });

  it('normalizes role/content pairs', () => {
    const norm = normalizeMessages([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'text', text: 'yo' }] },
    ]);
    expect(norm).toEqual([
      { role: 'user', text: 'hi' },
      { role: 'assistant', text: 'yo' },
    ]);
  });
});

describe('agent tool loops (Task 65)', () => {
  const task =
    'Refactor the payment microservice architecture and migrate its schema';

  it('scores the last user message with text, not a tool-result turn', () => {
    // Anthropic sends tool results in a user message with no text part.
    const toolTurn = normalizeMessages([
      { role: 'user', content: task },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 't1', name: 'read', input: {} }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
      },
    ]);
    const first = classifyComplexity([user(task)]);
    const loop = classifyComplexity(toolTurn);
    expect(first.complexity).toBe('complex');
    expect(loop.complexity).toBe(first.complexity);
    expect(loop.lastUserTokens).toBe(first.lastUserTokens);
  });

  it('still scores a fresh short instruction after a tool loop', () => {
    const turns = normalizeMessages([
      { role: 'user', content: task },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
      },
      { role: 'assistant', content: 'done' },
      { role: 'user', content: 'thanks' },
    ]);
    expect(classifyComplexity(turns).lastUserTokens).toBe(
      classifyComplexity([user('thanks')]).lastUserTokens,
    );
  });
});

describe('Responses surface text (Task 65)', () => {
  it('extracts input_text and output_text parts', () => {
    expect(
      messageText([
        { type: 'input_text', text: 'a' },
        { type: 'input_image', image_url: 'x' },
        { type: 'output_text', text: 'b' },
      ]),
    ).toBe('a b');
  });

  it('reads messages, Responses input items and a string input', () => {
    expect(
      requestMessages({ messages: [{ role: 'user', content: 'hi' }] }),
    ).toEqual([{ role: 'user', text: 'hi' }]);
    expect(
      requestMessages({
        input: [
          { role: 'user', content: [{ type: 'input_text', text: 'fix it' }] },
          { type: 'function_call_output', call_id: 'c', output: 'ok' },
        ],
      }),
    ).toEqual([
      { role: 'user', text: 'fix it' },
      { role: '', text: '' },
    ]);
    expect(requestMessages({ input: 'fix it' })).toEqual([
      { role: 'user', text: 'fix it' },
    ]);
    expect(requestMessages(undefined)).toEqual([]);
  });
});

describe('client-injected context (Task 68.5)', () => {
  // Claude Code puts CLAUDE.md, memory and reminders into the user message as
  // <system-reminder> blocks; observed live 2026-12-11. They are context the
  // client added, not the request, and must not be scored.
  const reminder = (n: number) =>
    `<system-reminder>\n${'Implement and refactor the architecture, then analyze. '.repeat(n)}\n</system-reminder>`;

  it('scores the prompt, not the reminder blocks around it', () => {
    const body = {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: reminder(300) },
            { type: 'text', text: reminder(20) },
            { type: 'text', text: 'Reply with exactly: ok' },
          ],
        },
      ],
    };
    const r = classifyComplexity(requestMessages(body));
    expect(r.complexity).toBe('simple');
    expect(r.lastUserTokens).toBeLessThan(10);
  });

  it('strips a reminder inside a single text part and keeps the rest', () => {
    expect(
      messageText(`${reminder(1)}\nplease refactor the parser`).trim(),
    ).toBe('please refactor the parser');
    expect(messageText('no reminder here')).toBe('no reminder here');
  });

  it('strips a reminder whose tag carries attributes (seen 2026-12-16)', () => {
    const tagged = `<system-reminder id="7bf20287">\n${'Implement and refactor the architecture. '.repeat(50)}\n</system-reminder>`;
    expect(messageText(`${tagged}\nReply with exactly: ok`).trim()).toBe(
      'Reply with exactly: ok',
    );
    const r = classifyComplexity(
      requestMessages({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: tagged },
              { type: 'text', text: 'Reply with exactly: ok' },
            ],
          },
        ],
      }),
    );
    expect(r.complexity).toBe('simple');
    // A similar tag is not a reminder and is kept.
    expect(messageText('<system-reminders>x</system-reminders>')).toBe(
      '<system-reminders>x</system-reminders>',
    );
  });

  it('treats a message that is only reminders as having no text', () => {
    const r = classifyComplexity(
      requestMessages({
        messages: [
          { role: 'user', content: 'Design a distributed system architecture' },
          { role: 'assistant', content: 'ok' },
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: '<system-reminder>Today is Thursday.</system-reminder>',
              },
            ],
          },
        ],
      }),
    );
    // The reminder-only turn is skipped like a tool-result turn; the real
    // instruction before it is scored.
    expect(r.complexity).toBe('complex');
  });
});
