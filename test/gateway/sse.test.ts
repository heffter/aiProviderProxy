/**
 * Incremental SSE framing (Task 17, subtask 17.1).
 *
 * The splitter must re-assemble whole SSE blocks from chunk boundaries that fall
 * anywhere -- mid-frame, mid-line, even between the two newlines of a separator
 * -- and must never hand a downstream parser a partial block.
 */

import { describe, it, expect } from 'vitest';
import {
  DEFAULT_MAX_FRAME_CHARS,
  SseFrameSplitter,
  SseFrameTooLargeError,
  sseFrames,
} from '../../src/gateway/sse.js';

/** Feed a whole body one character at a time: the worst-case chunking. */
function splitByCharacter(body: string): string[] {
  const splitter = new SseFrameSplitter();
  const frames: string[] = [];
  for (const char of body) {
    frames.push(...splitter.push(char));
  }
  frames.push(...splitter.flush());
  return frames;
}

/** An async iterable over fixed chunks, standing in for a network body. */
async function* chunksOf(...chunks: string[]): AsyncIterable<string> {
  for (const chunk of chunks) {
    yield chunk;
  }
}

describe('SseFrameSplitter', () => {
  it('emits a frame only once its blank-line terminator arrives', () => {
    const splitter = new SseFrameSplitter();
    expect(splitter.push('event: message_start\n')).toEqual([]);
    expect(splitter.push('data: {"a":1}')).toEqual([]);
    expect(splitter.push('\n\n')).toEqual([
      'event: message_start\ndata: {"a":1}',
    ]);
  });

  it('emits several frames from a single chunk, in order', () => {
    const splitter = new SseFrameSplitter();
    expect(splitter.push('data: one\n\ndata: two\n\ndata: three\n\n')).toEqual([
      'data: one',
      'data: two',
      'data: three',
    ]);
  });

  it('handles a chunk boundary inside the separator', () => {
    const splitter = new SseFrameSplitter();
    expect(splitter.push('data: one\n')).toEqual([]);
    // The trailing "\n" is retained: it may yet be half of a separator.
    expect(splitter.push('\ndata: two\n\n')).toEqual([
      'data: one',
      'data: two',
    ]);
  });

  it('reassembles a body chunked one character at a time', () => {
    const body =
      'event: a\ndata: {"x":1}\n\nevent: b\ndata: {"y":2}\n\ndata: [DONE]\n\n';
    expect(splitByCharacter(body)).toEqual([
      'event: a\ndata: {"x":1}',
      'event: b\ndata: {"y":2}',
      'data: [DONE]',
    ]);
  });

  it('accepts CRLF line endings', () => {
    const splitter = new SseFrameSplitter();
    expect(splitter.push('data: one\r\n\r\ndata: two\r\n\r\n')).toEqual([
      'data: one',
      'data: two',
    ]);
  });

  it('skips blank padding between frames', () => {
    const splitter = new SseFrameSplitter();
    expect(splitter.push('data: one\n\n\n\ndata: two\n\n')).toEqual([
      'data: one',
      'data: two',
    ]);
  });

  it('ignores an empty chunk', () => {
    const splitter = new SseFrameSplitter();
    expect(splitter.push('')).toEqual([]);
    expect(splitter.push('data: one\n\n')).toEqual(['data: one']);
  });

  it('releases an unterminated trailing frame on flush', () => {
    const splitter = new SseFrameSplitter();
    expect(splitter.push('data: one\n\ndata: truncated')).toEqual([
      'data: one',
    ]);
    expect(splitter.flush()).toEqual(['data: truncated']);
    // Flushing is idempotent: the buffer is cleared.
    expect(splitter.flush()).toEqual([]);
  });

  it('flushes nothing when the body ended on a separator', () => {
    const splitter = new SseFrameSplitter();
    splitter.push('data: one\n\n');
    expect(splitter.flush()).toEqual([]);
  });

  it('does not carry state across separate streams', () => {
    const first = new SseFrameSplitter();
    first.push('data: partial');
    const second = new SseFrameSplitter();
    expect(second.push('data: clean\n\n')).toEqual(['data: clean']);
  });
});

describe('sseFrames', () => {
  it('yields frames as soon as each is terminated', async () => {
    const frames: string[] = [];
    for await (const frame of sseFrames(
      chunksOf('data: one\n\ndata: t', 'wo\n\n'),
    )) {
      frames.push(frame);
    }
    expect(frames).toEqual(['data: one', 'data: two']);
  });

  it('yields the trailing partial frame when the stream ends early', async () => {
    const frames: string[] = [];
    for await (const frame of sseFrames(chunksOf('data: one\n\ndata: cut'))) {
      frames.push(frame);
    }
    expect(frames).toEqual(['data: one', 'data: cut']);
  });
});

describe('SseFrameSplitter scanning and size cap (Task 104)', () => {
  it('finds a separator split across chunks at every position', () => {
    for (const separator of ['\n\n', '\r\n\r\n', '\n\r\n', '\r\n\n']) {
      const text = `data: one${separator}data: two${separator}`;
      for (let cut = 1; cut < text.length; cut += 1) {
        const splitter = new SseFrameSplitter();
        const frames = [
          ...splitter.push(text.slice(0, cut)),
          ...splitter.push(text.slice(cut)),
          ...splitter.flush(),
        ];
        expect(frames, `${JSON.stringify(separator)} cut at ${cut}`).toEqual([
          'data: one',
          'data: two',
        ]);
      }
    }
  });

  it('gives the same frames one character at a time as in one piece', () => {
    const text =
      'event: a\ndata: {"x":1}\n\n: comment\n\nevent: b\r\ndata: 2\r\n\r\ndata: tail';
    const whole = new SseFrameSplitter();
    const expected = [...whole.push(text), ...whole.flush()];
    const byChar = new SseFrameSplitter();
    const got: string[] = [];
    for (const ch of text) {
      got.push(...byChar.push(ch));
    }
    got.push(...byChar.flush());
    expect(got).toEqual(expected);
    expect(got).toHaveLength(4);
  });

  it('does not rescan a long frame for every chunk', () => {
    // One frame that arrives in n chunks of 1000 characters. Resuming the
    // search costs time in proportion to n; searching from the start on
    // every chunk, as the old code did, costs n * n. So four times the
    // chunks must take about four times as long, not sixteen. The test
    // compares the two instead of a time limit, which failed on a busy
    // machine (1064 ms against 1000 in a full run, Task 115).
    const chunk = 'x'.repeat(1000);
    const cost = (chunks: number): number => {
      const splitter = new SseFrameSplitter();
      let early = 0;
      const started = performance.now();
      splitter.push('data: ');
      for (let i = 0; i < chunks; i += 1) {
        early += splitter.push(chunk).length;
      }
      const frames = splitter.push('\n\n');
      const elapsed = performance.now() - started;
      expect(early).toBe(0);
      expect(frames).toHaveLength(1);
      expect(frames[0]).toHaveLength(6 + chunks * 1000);
      return elapsed;
    };
    cost(500); // warm-up, so the first measured run is not the slow one
    // The fastest of three is the least disturbed by other work.
    const small = Math.min(cost(1000), cost(1000), cost(1000));
    const large = Math.min(cost(4000), cost(4000), cost(4000));
    // Half a millisecond as a floor: below that the clock is the noise.
    expect(large / Math.max(small, 0.5)).toBeLessThan(10);
  }, 60_000);

  it('refuses a frame that grows past the cap', () => {
    const splitter = new SseFrameSplitter(100);
    expect(splitter.push('data: ' + 'x'.repeat(50))).toEqual([]);
    let thrown: unknown;
    try {
      splitter.push('x'.repeat(60));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SseFrameTooLargeError);
    expect((thrown as SseFrameTooLargeError).code).toBe(
      'AIPP_SSE_FRAME_TOO_LARGE',
    );
    // The oversized text is dropped, not kept in memory.
    expect(splitter.flush()).toEqual([]);
  });

  it('measures the cap per frame, not per stream', () => {
    const splitter = new SseFrameSplitter(100);
    const frame = 'data: ' + 'x'.repeat(80) + '\n\n';
    for (let i = 0; i < 10; i += 1) {
      expect(splitter.push(frame)).toHaveLength(1);
    }
  });

  it('caps at 32 MiB of text by default', () => {
    expect(DEFAULT_MAX_FRAME_CHARS).toBe(32 * 1024 * 1024);
  });
});
