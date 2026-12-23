/**
 * Incremental SSE framing (Task 17, subtask 17.1).
 *
 * The splitter must re-assemble whole SSE blocks from chunk boundaries that fall
 * anywhere -- mid-frame, mid-line, even between the two newlines of a separator
 * -- and must never hand a downstream parser a partial block.
 */

import { describe, it, expect, vi } from 'vitest';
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

// The engine's own search, kept so a spy can count and still call it.
const realExec = RegExp.prototype.exec;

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
    // One frame that arrives in 2000 chunks of 1000 characters. Resuming
    // the search looks at each character once, plus the few before each
    // chunk; searching from the start on every chunk, as the old code
    // did, looks at n * n / 2 chunks' worth. The characters handed to the
    // search are counted, so the result does not depend on how busy the
    // machine is: this was a timing test, and it failed twice in full
    // runs under load (Task 115).
    const chunks = 2000;
    const chunk = 'x'.repeat(1000);
    const splitter = new SseFrameSplitter();
    let searched = 0;
    const exec = vi
      .spyOn(RegExp.prototype, 'exec')
      .mockImplementation(function (this: RegExp, text: string) {
        searched += text.length;
        return Reflect.apply(realExec, this, [text]) as RegExpExecArray | null;
      });
    let early = 0;
    let frames: string[];
    try {
      splitter.push('data: ');
      for (let i = 0; i < chunks; i += 1) {
        early += splitter.push(chunk).length;
      }
      frames = splitter.push('\n\n');
    } finally {
      exec.mockRestore();
    }
    expect(early).toBe(0);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toHaveLength(6 + chunks * 1000);
    const received = 6 + chunks * 1000 + 2;
    // Each character once, and a little for the overlap between chunks.
    expect(searched).toBeGreaterThanOrEqual(received);
    expect(searched).toBeLessThan(received * 1.1);
  });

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
