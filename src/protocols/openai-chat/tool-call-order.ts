/**
 * Puts the tool calls of a chat stream one after another (Tasks 144, 145).
 *
 * A chat provider may open several calls and then send their arguments mixed,
 * told apart by `index`. The Messages and Responses streams have one open
 * block or item at a time, so arguments for any other call were lost, or ended
 * up in the call that was open. Here the first call passes through as it
 * arrives and what belongs to later ones waits until the calls before are
 * complete, which for calls that arrive in order is at once.
 *
 * Text in the middle of a call's arguments waits too, until the calls are
 * complete: passed on, it would close the call and cut its arguments off.
 */

import { JsonEnd } from './json-end.js';
import type { ChatUpstreamEvent } from './stream-decoder.js';

/** Arguments of a call that takes none. */
const NO_ARGUMENTS = '{}';

interface Call {
  /**
   * The upstream's index, by which its argument fragments name it; undefined
   * once another call has taken the index over.
   */
  slot: number | undefined;
  id: string;
  name: string;
  end: JsonEnd;
  /** Argument text not passed on yet. */
  pending: string[];
  /** Any argument text has come. */
  hasArguments: boolean;
}

/** One stream's tool calls, in order. */
export class ToolCallOrder {
  /** Calls not finished yet; the first one is open at the client. */
  private waiting: Call[] = [];
  /** What came in the middle of the waiting calls. */
  private held: ChatUpstreamEvent[] = [];
  /** Position of the first waiting call among all of the stream. */
  private position = 0;
  private opened = false;

  /** The events to pass on for one decoded event. */
  push(event: ChatUpstreamEvent): ChatUpstreamEvent[] {
    switch (event.type) {
      case 'tool_call_start': {
        const before = this.bySlot(event.index);
        if (before) {
          // The index is used again, so the call that had it is complete.
          before.slot = undefined;
        }
        this.waiting.push({
          slot: event.index,
          id: event.id,
          name: event.name,
          end: new JsonEnd(),
          pending: [],
          hasArguments: false,
        });
        return this.advance();
      }
      case 'tool_args_delta': {
        const call = this.bySlot(event.index);
        if (!call) {
          return [];
        }
        call.end.push(event.delta);
        call.pending.push(event.delta);
        call.hasArguments = true;
        const out = this.advance();
        // Text that waited goes on as soon as nothing is left half done.
        return this.held.length > 0 && this.waiting.every(isDone)
          ? [...out, ...this.drain()]
          : out;
      }
      // Neither stands at a place in the answer.
      case 'usage':
      case 'start':
        return [event];
      case 'text_delta':
      case 'reasoning_delta':
      case 'refusal_delta':
        if (!this.waiting.every(isDone)) {
          this.held.push(event);
          return [];
        }
        return [...this.drain(), event];
      default:
        return [...this.drain(), event];
    }
  }

  private bySlot(index: number): Call | undefined {
    return this.waiting.find((call) => call.slot === index);
  }

  /** Pass on the open call, and those behind it whose turn has come. */
  private advance(): ChatUpstreamEvent[] {
    const out: ChatUpstreamEvent[] = [];
    while (this.waiting.length > 0) {
      out.push(...this.show(this.waiting[0]));
      if (this.waiting.length === 1 || !isDone(this.waiting[0])) {
        break;
      }
      out.push(...this.close());
    }
    return out;
  }

  /** Everything that waits, as it is: the calls, then the text. */
  private drain(): ChatUpstreamEvent[] {
    const out: ChatUpstreamEvent[] = [];
    while (this.waiting.length > 0) {
      out.push(...this.show(this.waiting[0]), ...this.close());
    }
    out.push(...this.held);
    this.held = [];
    return out;
  }

  /** The open call's start, and the arguments not passed on yet. */
  private show(call: Call): ChatUpstreamEvent[] {
    const out: ChatUpstreamEvent[] = [];
    if (!this.opened) {
      this.opened = true;
      out.push({
        type: 'tool_call_start',
        index: this.position,
        id: call.id,
        name: call.name,
      });
    }
    if (call.pending.length > 0) {
      out.push({
        type: 'tool_args_delta',
        index: this.position,
        delta: call.pending.join(''),
      });
      call.pending = [];
    }
    return out;
  }

  /** End the open call; the next one takes its place. */
  private close(): ChatUpstreamEvent[] {
    const call = this.waiting.shift() as Call;
    const index = this.position;
    this.position += 1;
    this.opened = false;
    // Clients parse the arguments, and nothing at all is no JSON.
    return call.hasArguments
      ? []
      : [{ type: 'tool_args_delta', index, delta: NO_ARGUMENTS }];
  }
}

/** Whether no more arguments are to come for a call. */
function isDone(call: Call): boolean {
  return call.slot === undefined || call.end.reached;
}
