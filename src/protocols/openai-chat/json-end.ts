/**
 * Finds where a JSON object or array that arrives in pieces ends (Task 145).
 *
 * Each character is looked at once. Parsing what has arrived so far with every
 * piece costs the square of the length, and stopped the gateway for seconds on
 * a long tool call. This does not check the JSON: brackets that close are the
 * end, whatever stands between them.
 */
export class JsonEnd {
  private depth = 0;
  private inString = false;
  private escaped = false;
  private closed = false;

  /** Whether the outermost bracket has closed. */
  get reached(): boolean {
    return this.closed;
  }

  /** Read the next piece. */
  push(text: string): void {
    for (let i = 0; i < text.length && !this.closed; i += 1) {
      const ch = text[i];
      if (this.inString) {
        if (this.escaped) {
          this.escaped = false;
        } else if (ch === '\\') {
          this.escaped = true;
        } else if (ch === '"') {
          this.inString = false;
        }
      } else if (ch === '"') {
        this.inString = true;
      } else if (ch === '{' || ch === '[') {
        this.depth += 1;
      } else if ((ch === '}' || ch === ']') && this.depth > 0) {
        this.depth -= 1;
        this.closed = this.depth === 0;
      }
    }
  }
}
