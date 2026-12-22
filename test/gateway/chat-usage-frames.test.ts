/**
 * Taking the usage chunk the gateway asked for out of a relayed chat stream
 * (Task 102).
 */

import { describe, it, expect } from 'vitest';
import {
  isChatUsageOnlyFrame,
  observeVerbatimStream,
  withoutChatUsageFrames,
  type StreamCompletion,
} from '../../src/gateway/stream-pipeline.js';
import { buildProviderRegistry } from '../../src/gateway/providers.js';

const chunk = (o: unknown): string => `data: ${JSON.stringify(o)}`;
const DELTA = chunk({
  id: 'c1',
  choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }],
});
const STOP = chunk({
  id: 'c1',
  choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
});
const USAGE = chunk({
  id: 'c1',
  choices: [],
  usage: { prompt_tokens: 31, completion_tokens: 47 },
});
const DONE = 'data: [DONE]';
const STREAM = [DELTA, STOP, USAGE, DONE].map((f) => `${f}\n\n`).join('');

describe('isChatUsageOnlyFrame', () => {
  it('recognises the trailing usage chunk', () => {
    expect(isChatUsageOnlyFrame(USAGE)).toBe(true);
    expect(isChatUsageOnlyFrame(`event: message\r\n${USAGE}`)).toBe(true);
  });

  it('keeps everything else', () => {
    expect(isChatUsageOnlyFrame(DELTA)).toBe(false);
    expect(isChatUsageOnlyFrame(DONE)).toBe(false);
    expect(isChatUsageOnlyFrame(': keep-alive')).toBe(false);
    expect(isChatUsageOnlyFrame('data: {not json')).toBe(false);
    // Usage on a chunk that also carries a choice is content.
    expect(
      isChatUsageOnlyFrame(
        chunk({
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      ),
    ).toBe(false);
    // "usage": null is what every chunk carries once usage was asked for.
    expect(isChatUsageOnlyFrame(chunk({ choices: [], usage: null }))).toBe(
      false,
    );
    expect(isChatUsageOnlyFrame(chunk({ usage: { prompt_tokens: 1 } }))).toBe(
      false,
    );
  });
});

describe('withoutChatUsageFrames', () => {
  it('removes only the usage chunk from a transcript', () => {
    expect(withoutChatUsageFrames(STREAM)).toBe(
      [DELTA, STOP, DONE].map((f) => `${f}\n\n`).join(''),
    );
  });

  it('returns a transcript without usage as it is', () => {
    const plain = `${DELTA}\r\n\r\n${DONE}\r\n\r\n`;
    expect(withoutChatUsageFrames(plain)).toBe(plain);
  });
});

describe('observeVerbatimStream with dropUsageChunk', () => {
  const adapter = buildProviderRegistry({
    env: { OPENAI_API_KEY: 'k' } as NodeJS.ProcessEnv,
  }).get('openai');

  async function relay(
    pieces: string[],
    dropUsageChunk: boolean,
  ): Promise<{ out: string; done: StreamCompletion | undefined }> {
    let done: StreamCompletion | undefined;
    let out = '';
    const source = (async function* () {
      for (const piece of pieces) yield piece;
    })();
    for await (const part of observeVerbatimStream(source, {
      adapter: adapter!,
      protocol: 'openai_chat',
      dropUsageChunk,
      onComplete: (result) => {
        done = result;
      },
    })) {
      out += part;
    }
    return { out, done };
  }

  it('drops the chunk and still reads the usage in it', async () => {
    const { out, done } = await relay([STREAM], true);
    expect(out).toBe([DELTA, STOP, DONE].map((f) => `${f}\n\n`).join(''));
    expect(done?.usage).toMatchObject({ inputTokens: 31, outputTokens: 47 });
    expect(done?.end).toBe('complete');
  });

  it('drops it when the stream arrives in arbitrary pieces', async () => {
    // Cut every 7 characters: the usage frame spans many chunks.
    const pieces = STREAM.match(/[\s\S]{1,7}/g) ?? [];
    const { out, done } = await relay(pieces, true);
    expect(out).toBe([DELTA, STOP, DONE].map((f) => `${f}\n\n`).join(''));
    expect(done?.usage).toMatchObject({ inputTokens: 31, outputTokens: 47 });
  });

  it('relays a frame that never got its blank line', async () => {
    const { out } = await relay([`${DELTA}\n\n${DONE}`], true);
    expect(out).toBe(`${DELTA}\n\n${DONE}\n\n`);
  });

  it('relays the original bytes when nothing is to be dropped', async () => {
    const pieces = STREAM.match(/[\s\S]{1,7}/g) ?? [];
    const { out, done } = await relay(pieces, false);
    expect(out).toBe(STREAM);
    expect(done?.usage).toMatchObject({ inputTokens: 31, outputTokens: 47 });
  });
});
