/**
 * Incremental SSE frame framing (Task 17, subtask 17.1).
 *
 * An upstream SSE body arrives as arbitrary byte chunks whose boundaries have
 * nothing to do with event boundaries: one chunk may carry three events, half an
 * event, or a single byte in the middle of a `data:` line. Every adapter already
 * knows how to parse a *complete* SSE block into {@link StreamEvent}s
 * (`ProviderAdapter.parseStreamEvent`), so the only thing missing for
 * chunk-by-chunk translation is a splitter that re-assembles whole blocks from a
 * chunk stream.
 *
 * {@link SseFrameSplitter} is that splitter: feed it chunks, get back the blocks
 * that are provably complete (terminated by a blank line), and it retains the
 * trailing partial block until the rest of it arrives. It never splits inside a
 * frame, so a downstream `parseStreamEvent` call always sees a well-formed
 * block -- which is what makes real time-to-first-token possible without
 * buffering the whole transcript first.
 */

/** Blank-line separator between SSE blocks, tolerating CRLF line endings. */
const FRAME_SEPARATOR = /\r?\n\r?\n/g;

/** The longest separator is `\r\n\r\n`; one may straddle two chunks. */
const SEPARATOR_OVERLAP = 3;

/**
 * The most text a splitter holds while waiting for a frame to end
 * (Task 104): 32 MiB of characters. A real frame is far smaller, even one
 * carrying a base64 image; a stream that never sends a blank line would
 * otherwise grow the buffer until the process ran out of memory.
 */
export const DEFAULT_MAX_FRAME_CHARS = 32 * 1024 * 1024;

/** An SSE frame grew past the splitter's limit without ending. */
export class SseFrameTooLargeError extends Error {
  readonly code = 'AIPP_SSE_FRAME_TOO_LARGE';

  constructor(limit: number) {
    super(`upstream sent an SSE frame larger than ${limit} characters`);
    this.name = 'SseFrameTooLargeError';
  }
}

/**
 * A stateful splitter turning an SSE byte/text chunk stream into whole frames.
 *
 * One splitter handles one stream; it is not reusable across streams because it
 * carries the partial-frame remainder between calls.
 */
export class SseFrameSplitter {
  /**
   * The unfinished frame, in the pieces it arrived in, without its last
   * {@link SEPARATOR_OVERLAP} characters (those are in `tail`). Already
   * searched: no separator ends in here.
   */
  private parts: string[] = [];
  /** The end of the unfinished frame: it may be the start of a separator. */
  private tail = '';
  /** Characters held in `parts` and `tail`. */
  private held = 0;

  /**
   * @param maxFrameChars The most text held for one unfinished frame;
   *   {@link push} throws {@link SseFrameTooLargeError} past it.
   */
  constructor(private readonly maxFrameChars = DEFAULT_MAX_FRAME_CHARS) {}

  /**
   * Consume one chunk of the stream.
   *
   * Only the new chunk is searched, with the few characters before it in
   * case a separator straddles the boundary (Task 104). Searching the whole
   * unfinished frame on every chunk, as this did before, made a frame that
   * arrives in n chunks cost n*n/2 characters: the search itself, and the
   * copy the engine makes of a string built by concatenation before it can
   * search it.
   *
   * @param chunk Arbitrary text from the upstream body; may contain zero, one,
   *   or many frames, and may end mid-frame.
   * @returns The frames completed by this chunk, in order, each without its
   *   trailing blank-line separator. Empty when the chunk only extended a
   *   partial frame.
   */
  push(chunk: string): string[] {
    if (chunk.length === 0) {
      return [];
    }
    const text = this.tail + chunk;
    const frames: string[] = [];
    let consumed = 0;
    // The shared regex is /g, so lastIndex persists between calls.
    FRAME_SEPARATOR.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = FRAME_SEPARATOR.exec(text)) !== null) {
      const end = text.slice(consumed, match.index);
      const frame = this.parts.length > 0 ? this.parts.join('') + end : end;
      this.parts = [];
      consumed = match.index + match[0].length;
      if (frame.trim().length > 0) {
        frames.push(frame);
      }
    }
    // Keep the trailing partial frame; its last characters stay apart
    // because a lone "\n" or "\n\r" may yet turn out to be half a separator.
    const rest = consumed > 0 ? text.slice(consumed) : text;
    const keep = Math.max(0, rest.length - SEPARATOR_OVERLAP);
    if (keep > 0) {
      this.parts.push(rest.slice(0, keep));
    }
    this.tail = rest.slice(keep);
    this.held =
      (consumed > 0 ? 0 : this.held - (text.length - chunk.length)) +
      rest.length;
    if (this.held > this.maxFrameChars) {
      this.reset();
      throw new SseFrameTooLargeError(this.maxFrameChars);
    }
    return frames;
  }

  /**
   * Finish the stream, releasing any trailing frame that was never terminated
   * by a blank line. Well-behaved upstreams end with a separator, so this is
   * usually empty; a truncated stream surfaces its last partial block here
   * rather than dropping it silently.
   */
  flush(): string[] {
    const rest = this.parts.join('') + this.tail;
    this.reset();
    return rest.trim().length > 0 ? [rest] : [];
  }

  private reset(): void {
    this.parts = [];
    this.tail = '';
    this.held = 0;
  }
}

/**
 * Re-frame a chunk stream into whole SSE blocks.
 *
 * @param chunks The raw upstream body, chunk by chunk.
 * @returns Complete SSE blocks, yielded as soon as each one is terminated.
 */
export async function* sseFrames(
  chunks: AsyncIterable<string>,
): AsyncIterable<string> {
  const splitter = new SseFrameSplitter();
  for await (const chunk of chunks) {
    for (const frame of splitter.push(chunk)) {
      yield frame;
    }
  }
  for (const frame of splitter.flush()) {
    yield frame;
  }
}
