/**
 * Continuation-state guard (Task 38): detection per surface and the per-hop
 * verdict for signed thinking, encrypted reasoning and cache_control.
 */

import { describe, it, expect } from 'vitest';
import {
  checkContinuation,
  continuationMessage,
  detectBoundState,
  stripBoundState,
} from '../../src/routing/continuation.js';

const signedThinking = {
  model: 'claude-sonnet-4-5',
  messages: [
    { role: 'user', content: 'q' },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'hmm', signature: 'sig-abc' },
        { type: 'text', text: 'a' },
      ],
    },
    { role: 'user', content: 'next' },
  ],
};

describe('detectBoundState', () => {
  it('finds signed and redacted thinking in assistant turns only', () => {
    expect(detectBoundState('anthropic_messages', signedThinking)).toEqual([
      'signed_thinking',
    ]);
    expect(
      detectBoundState('anthropic_messages', {
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'redacted_thinking', data: 'x' }],
          },
        ],
      }),
    ).toEqual(['signed_thinking']);
  });

  it('ignores unsigned thinking and thinking in a user turn', () => {
    expect(
      detectBoundState('anthropic_messages', {
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'thinking', thinking: 't', signature: '' }],
          },
          {
            role: 'user',
            content: [{ type: 'thinking', thinking: 't', signature: 's' }],
          },
        ],
      }),
    ).toEqual([]);
  });

  it('finds cache_control on system, tools and message blocks', () => {
    for (const body of [
      { system: [{ type: 'text', text: 's', cache_control: {} }] },
      { tools: [{ name: 't', cache_control: {} }] },
      {
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'x', cache_control: {} }],
          },
        ],
      },
    ]) {
      expect(detectBoundState('anthropic_messages', body)).toEqual([
        'cache_control',
      ]);
    }
  });

  it('finds encrypted reasoning items on Responses', () => {
    expect(
      detectBoundState('openai_responses', {
        input: [
          { type: 'reasoning', encrypted_content: 'gAAA', summary: [] },
          { type: 'message', role: 'user', content: 'hi' },
        ],
      }),
    ).toEqual(['encrypted_reasoning']);
    expect(
      detectBoundState('openai_responses', {
        input: [{ type: 'reasoning', summary: [] }],
      }),
    ).toEqual([]);
  });

  it('finds nothing on Chat or in malformed bodies', () => {
    expect(detectBoundState('openai_chat', signedThinking)).toEqual([]);
    expect(detectBoundState('anthropic_messages', 'nope')).toEqual([]);
    expect(
      detectBoundState('anthropic_messages', { messages: [null, 'x'] }),
    ).toEqual([]);
  });
});

describe('checkContinuation', () => {
  const thinking = ['signed_thinking'] as const;

  it('allows signed thinking on a native Anthropic hop', () => {
    expect(
      checkContinuation(
        thinking,
        { provider: 'anthropic', native: true },
        undefined,
        'reject',
      ),
    ).toEqual({ action: 'allow', transforms: [], strip: [] });
  });

  it('rejects signed thinking on a translated hop by default', () => {
    const d = checkContinuation(
      thinking,
      { provider: 'zai', native: false },
      undefined,
      'reject',
    );
    expect(d.action).toBe('reject');
    expect(d.action === 'reject' && d.reason).toContain(
      'signed thinking issued by anthropic cannot be replayed on zai (translated route)',
    );
  });

  it('rejects another account once the origin account is known', () => {
    const origin = { provider: 'anthropic', account: 'work' };
    expect(
      checkContinuation(
        thinking,
        { provider: 'anthropic', account: 'work', native: true },
        origin,
        'reject',
      ).action,
    ).toBe('allow');
    const d = checkContinuation(
      thinking,
      { provider: 'anthropic', account: 'home', native: true },
      origin,
      'reject',
    );
    expect(d.action === 'reject' && d.reason).toContain(
      'anthropic/work cannot be replayed on anthropic/home',
    );
  });

  it('treats an absent account as the default key on both sides', () => {
    expect(
      checkContinuation(
        thinking,
        { provider: 'anthropic', native: true },
        { provider: 'anthropic' },
        'reject',
      ).action,
    ).toBe('allow');
  });

  it('declares the drop under transform; strips only on a native hop', () => {
    expect(
      checkContinuation(
        thinking,
        { provider: 'zai', native: false },
        undefined,
        'transform',
      ),
    ).toEqual({
      action: 'allow',
      transforms: ['thinking(dropped)'],
      strip: [],
    });
    expect(
      checkContinuation(
        thinking,
        { provider: 'anthropic', account: 'home', native: true },
        { provider: 'anthropic', account: 'work' },
        'transform',
      ),
    ).toEqual({
      action: 'allow',
      transforms: ['thinking(dropped)'],
      strip: ['signed_thinking'],
    });
  });

  it('never rejects for cache_control; declares it on a translated hop', () => {
    expect(
      checkContinuation(
        ['cache_control'],
        { provider: 'zai', native: false },
        undefined,
        'reject',
      ),
    ).toEqual({
      action: 'allow',
      transforms: ['cache_control(dropped)'],
      strip: [],
    });
    expect(
      checkContinuation(
        ['cache_control'],
        { provider: 'anthropic', native: true },
        undefined,
        'reject',
      ).transforms,
    ).toEqual([]);
  });

  it('binds encrypted reasoning to OpenAI', () => {
    expect(
      checkContinuation(
        ['encrypted_reasoning'],
        { provider: 'openai', native: true },
        undefined,
        'reject',
      ).action,
    ).toBe('allow');
    expect(
      checkContinuation(
        ['encrypted_reasoning'],
        { provider: 'xai', native: true },
        undefined,
        'reject',
      ).action,
    ).toBe('reject');
  });
});

describe('stripBoundState', () => {
  it('removes thinking blocks from assistant turns only', () => {
    const out = stripBoundState('anthropic_messages', signedThinking, [
      'signed_thinking',
    ]) as typeof signedThinking;
    expect(out.messages[1].content).toEqual([{ type: 'text', text: 'a' }]);
    expect(out.messages[0]).toEqual(signedThinking.messages[0]);
    // The input body is not mutated.
    expect(signedThinking.messages[1].content).toHaveLength(2);
  });

  it('removes reasoning items from a Responses input', () => {
    const out = stripBoundState(
      'openai_responses',
      {
        input: [
          { type: 'reasoning', encrypted_content: 'x' },
          { type: 'message', role: 'user', content: 'hi' },
        ],
      },
      ['encrypted_reasoning'],
    );
    expect(out.input).toEqual([
      { type: 'message', role: 'user', content: 'hi' },
    ]);
  });

  it('returns the body unchanged when nothing is to be stripped', () => {
    expect(stripBoundState('anthropic_messages', signedThinking, [])).toBe(
      signedThinking,
    );
  });
});

describe('continuationMessage', () => {
  it('names the reasons and the ways out', () => {
    const m = continuationMessage(['a', 'b']);
    expect(m).toContain('a; b');
    expect(m).toContain('routing.continuation.onBoundState');
  });
});

describe('credential class (Task 56)', () => {
  const origin = { provider: 'openai', credential: 'client' };
  const target = (credential?: string) => ({
    provider: 'openai',
    native: true,
    ...(credential ? { credential } : {}),
  });

  it('rejects state issued under another credential class', () => {
    const d = checkContinuation(
      ['encrypted_reasoning'],
      target('configured'),
      origin,
      'reject',
    );
    expect(d).toMatchObject({ action: 'reject' });
    expect(d.action === 'reject' && d.reason).toContain('client key');
  });

  it('allows the same class, or an unknown one', () => {
    for (const t of [target('client'), target()]) {
      expect(
        checkContinuation(['encrypted_reasoning'], t, origin, 'reject').action,
      ).toBe('allow');
    }
    expect(
      checkContinuation(
        ['encrypted_reasoning'],
        target('configured'),
        { provider: 'openai' },
        'reject',
      ).action,
    ).toBe('allow');
  });
});
