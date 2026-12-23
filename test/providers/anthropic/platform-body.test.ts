/**
 * The Messages body as Bedrock and Vertex take it (Task 107).
 */

import { describe, it, expect } from 'vitest';
import {
  BEDROCK_ANTHROPIC_VERSION,
  forwardedBetas,
  headerOf,
  platformMessagesBody,
  VERTEX_ANTHROPIC_VERSION,
} from '../../../src/providers/anthropic/platform-body.js';

const body = {
  model: 'claude-sonnet-5-5',
  stream: true,
  max_tokens: 64,
  messages: [{ role: 'user', content: 'hi' }],
};

describe('platformMessagesBody', () => {
  it('for Bedrock: no model, no stream, the version, betas in the body', () => {
    expect(
      platformMessagesBody(body, BEDROCK_ANTHROPIC_VERSION, {
        dropStream: true,
        betas: ['context-1m-2025-08-07'],
      }),
    ).toEqual({
      anthropic_version: 'bedrock-2023-05-31',
      max_tokens: 64,
      messages: body.messages,
      anthropic_beta: ['context-1m-2025-08-07'],
    });
  });

  it('for Vertex: no model, the version, stream kept', () => {
    expect(platformMessagesBody(body, VERTEX_ANTHROPIC_VERSION)).toEqual({
      anthropic_version: 'vertex-2023-10-16',
      max_tokens: 64,
      messages: body.messages,
      stream: true,
    });
  });

  it('keeps a version and betas the client put in the body', () => {
    const out = platformMessagesBody(
      { ...body, anthropic_version: '2026-10-21', anthropic_beta: ['a', 7] },
      BEDROCK_ANTHROPIC_VERSION,
      { dropStream: true, betas: ['a', 'b'] },
    );
    expect(out.anthropic_version).toBe('2026-10-21');
    expect(out.anthropic_beta).toEqual(['a', 'b']);
  });

  it('adds no beta field when there is none', () => {
    expect(
      'anthropic_beta' in platformMessagesBody(body, BEDROCK_ANTHROPIC_VERSION),
    ).toBe(false);
  });
});

describe('forwardedBetas', () => {
  it('drops the subscription marker and features the platforms lack', () => {
    expect(
      forwardedBetas(
        'oauth-2025-04-20, claude-code-20250219,interleaved-thinking-2025-05-14, files-api-2025-04-14 ,context-1m-2025-08-07',
      ),
    ).toEqual(['interleaved-thinking-2025-05-14', 'context-1m-2025-08-07']);
  });

  it('removes duplicates and empty entries', () => {
    expect(forwardedBetas('a,,a , b')).toEqual(['a', 'b']);
    expect(forwardedBetas(undefined)).toEqual([]);
    expect(forwardedBetas('')).toEqual([]);
  });

  it("uses the owner's list instead of the default", () => {
    expect(forwardedBetas('oauth-x,keep-1,drop-1', ['drop-'])).toEqual([
      'oauth-x',
      'keep-1',
    ]);
  });
});

describe('headerOf', () => {
  it('finds a header whatever its case', () => {
    expect(headerOf({ 'Anthropic-Beta': 'x' }, 'anthropic-beta')).toBe('x');
    expect(headerOf({}, 'anthropic-beta')).toBeUndefined();
    expect(headerOf(undefined, 'a')).toBeUndefined();
  });
});
