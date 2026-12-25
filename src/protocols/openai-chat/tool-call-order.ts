/**
 * Puts the tool calls of a chat stream one after another (Task 144).
 *
 * A chat provider may open several calls and then send their arguments mixed,
 * told apart by `index`. The Messages and Responses streams have one open
 * block or item at a time, so arguments for any other call were lost, or ended
 * up in the call that was open. Here the first call passes through as it
 * arrives and what belongs to later ones waits until the calls before are
 * complete, which for calls that arrive in order is at once.
 */

import type { ChatUpstreamEvent } from './stream-decoder.js';

/** Arguments of a call that takes none. */
const NO_ARGUMENTS = '{}';

interface Call {
  /** The upstream's index, by which its argument fragments name it. */
  slot: number;
  id: string;
  name: string;
  args: string;
  /** Characters of `args` already passed on. */
  sent: number;
}

function isComplete(args: string): boolean {
  try {
    JSON.parse(args);
    return true;
  } catch {
    return false;
  }
}

/** One stream's tool calls, in order. */
export class ToolCallOrder {
  /** Calls not finished yet; the first one is open at the client. */
  private waiting: Call[] = [];
  /** Position of the first waiting call among all of the stream. */
  private position = 0;
  private opened = false;

  /** The events to pass on for one decoded event. */
  push(event: ChatUpstreamEvent): ChatUpstreamEvent[] {
    if (event.type === 'tool_call_start') {
      const out: ChatUpstreamEvent[] = [];
      if (this.waiting.some((c) => c.slot === event.index)) {
        // The index is used again, so the call that had it is complete.
        out.push(...this.drain());
      }
      this.waiting.push({
        slot: event.index,
        id: event.id,
        name: event.name,
        args: '',
        sent: 0,
      });
      return [...out, ...this.advance()];
    }
    if (event.type === 'tool_args_delta') {
      const call = this.waiting.find((c) => c.slot === event.index);
      if (!call) {
        return [];
      }
      call.args += event.delta;
      return this.advance();
    }
    // Usage may stand beside anything; the rest ends the calls before it.
    return event.type === 'usage' || event.type === 'start'
      ? [event]
      : [...this.drain(), event];
  }

  /** Pass on the open call, and those behind it whose turn has come. */
  private advance(): ChatUpstreamEvent[] {
    const out: ChatUpstreamEvent[] = [];
    for (;;) {
      const [call, next] = this.waiting;
      if (!call) {
        return out;
      }
      out.push(...this.show(call));
      if (!next || !isComplete(call.args)) {
        return out;
      }
      this.next();
    }
  }

  /** Everything that waits, as it is. */
  private drain(): ChatUpstreamEvent[] {
    const out: ChatUpstreamEvent[] = [];
    for (const call of [...this.waiting]) {
      if (call.args === '') {
        // Clients parse the arguments; nothing at all is no JSON.
        call.args = NO_ARGUMENTS;
      }
      out.push(...this.show(call));
      this.next();
    }
    return out;
  }

  private next(): void {
    this.waiting.shift();
    this.position += 1;
    this.opened = false;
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
    if (call.sent < call.args.length) {
      out.push({
        type: 'tool_args_delta',
        index: this.position,
        delta: call.args.slice(call.sent),
      });
      call.sent = call.args.length;
    }
    return out;
  }
}
