/**
 * Money held for requests in flight (Task 143).
 *
 * A cap that is compared with booked spend only does not hold: every request
 * under way sees the same room below it, and one whose usage the provider
 * never reported (the client left, the stream broke) is billed but adds
 * nothing. So a hop reserves its estimated cost when it is sent. The caps
 * count what is reserved, and an attempt that ends without usage is booked at
 * its reservation. In memory: a reservation ends with its process.
 */

/** Longer than any request lives; frees one whose end was never seen. */
export const DEFAULT_RESERVATION_TTL_MS = 30 * 60 * 1000;

/** Reservations per owner (a provider, a key's label) and attempt. */
export class Reservations {
  private readonly open = new Map<
    string,
    { owner: string; usd: number; at: number }
  >();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs: number = DEFAULT_RESERVATION_TTL_MS,
  ) {}

  /** Hold an attempt's estimated cost; an unknown cost holds nothing. */
  hold(attemptId: string, owner: string, usd: number | undefined): void {
    this.open.set(attemptId, {
      owner,
      usd: usd !== undefined && usd > 0 ? usd : 0,
      at: this.now(),
    });
  }

  /** End a reservation. Returns what it held, undefined when there was none. */
  release(attemptId: string | undefined): number | undefined {
    const held = attemptId === undefined ? undefined : this.open.get(attemptId);
    if (held) {
      this.open.delete(attemptId as string);
    }
    return held?.usd;
  }

  /** USD held for an owner. */
  held(owner: string): number {
    const cutoff = this.now() - this.ttlMs;
    let total = 0;
    for (const [id, r] of this.open) {
      if (r.at < cutoff) {
        this.open.delete(id);
      } else if (r.owner === owner) {
        total += r.usd;
      }
    }
    return total;
  }
}

/**
 * What an attempt cost: its price, or for one that ended without usage what
 * was reserved for it. Undefined when neither is known.
 */
export function costOrHeld(
  event: { provenance?: string },
  price: number | undefined,
  held: number | undefined,
): number | undefined {
  return price ?? (event.provenance === 'uncertain' ? held : undefined);
}
