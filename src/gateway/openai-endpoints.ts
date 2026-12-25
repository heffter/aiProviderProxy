/**
 * OpenAI-compatible auxiliary endpoints (epic AIPP-8, subtask 8.5;
 * FR-CHAT-005..010): `GET /v1/models` and `POST /v1/estimate`.
 *
 *  - `/v1/models` lists the models a client can request: every registry alias
 *    plus its resolved native id, each tagged with the owning provider.
 *  - `/v1/estimate` returns a pre-flight token and cost estimate without
 *    forwarding to any provider, rate-limited per client to the legacy 60
 *    requests/minute. The price comes from the Tokemetry snapshot only; a model
 *    it does not price is reported as unpriced with no cost, never a guess
 *    (owner decision Q7: the built-in advisory table was removed).
 *
 * Token counts use the typical 4 characters per token, because this is an
 * expected-cost estimate. Admission and cut-off stream estimates deliberately
 * use a lower ratio (budget.admission.charsPerToken, default 3) to lean high.
 */

import {
  DEFAULT_SMART_ALIASES,
  MODEL_MAPPING,
  resolveModel,
} from '../models/index.js';

/** One entry in an OpenAI `/v1/models` listing. */
export interface ModelListEntry {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
}

/** Build the `/v1/models` listing from the registry alias map. */
export function listModels(created = 1_700_000_000): {
  object: 'list';
  data: ModelListEntry[];
} {
  const byId = new Map<string, string>();
  const add = (id: string, provider: string): void => {
    if (id.length > 0 && !byId.has(id)) {
      byId.set(id, provider);
    }
  };
  // Aliases and their resolved native ids.
  for (const [alias, resolved] of Object.entries(MODEL_MAPPING)) {
    add(alias, resolved.provider);
    add(resolved.model, resolved.provider);
  }
  for (const [alias, resolved] of Object.entries(DEFAULT_SMART_ALIASES)) {
    add(alias, resolved.provider);
  }
  const data: ModelListEntry[] = [...byId.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, provider]) => ({
      id,
      object: 'model',
      created,
      owned_by: provider,
    }));
  return { object: 'list', data };
}

/** Count tokens with the standard ~4-chars-per-token heuristic. */
export function countTextTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

/** Count input tokens across chat messages (with per-message overhead). */
export function countMessagesTokens(messages: unknown): number {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (const message of messages) {
    total += 4; // role + structural overhead
    const content = (message as { content?: unknown }).content;
    if (typeof content === 'string') {
      total += countTextTokens(content);
    } else if (Array.isArray(content)) {
      for (const part of content) {
        const text = (part as { text?: unknown }).text;
        if (typeof text === 'string') total += countTextTokens(text);
      }
    }
  }
  return total;
}

/** A pre-flight estimate result. */
export interface EstimateResult {
  model: string;
  provider: string;
  input_tokens: number;
  estimated_output_tokens: number;
  /** Null when the model is unpriced: no price is ever guessed. */
  estimated_cost_usd: number | null;
  currency: 'USD';
  /** Tokemetry's snapshot, or unpriced when the snapshot lacks the model. */
  pricing_source: 'tokemetry' | 'unpriced';
}

const DEFAULT_OUTPUT_MULTIPLIER = 0.5;

/** Estimate the cost of a chat request without forwarding it. */
export function estimateChat(
  body: {
    model: string;
    messages?: unknown;
    max_tokens?: number;
    max_output_tokens?: number;
  },
  options: {
    overrides?: Record<string, string>;
    /** Providers the configuration defines (Task 114). */
    providers?: ReadonlySet<string>;
    /**
     * Price lookup (Task 25: the Tokemetry snapshot). Undefined, or no
     * option, means the model is unpriced.
     */
    price?: (
      model: string,
      provider: string,
    ) =>
      | { inputPerM: number; outputPerM: number; source: 'tokemetry' }
      | undefined;
  } = {},
): EstimateResult | null {
  const resolved = resolveModel(body.model, {
    overrides: options.overrides,
    providers: options.providers,
  });
  if (!resolved) {
    return null;
  }
  const inputTokens = countMessagesTokens(body.messages);
  const requestedOutput = body.max_tokens ?? body.max_output_tokens;
  const outputTokens =
    typeof requestedOutput === 'number' && requestedOutput > 0
      ? requestedOutput
      : Math.ceil(inputTokens * DEFAULT_OUTPUT_MULTIPLIER);
  const price = options.price?.(resolved.model, resolved.provider);
  const cost = price
    ? (inputTokens / 1_000_000) * price.inputPerM +
      (outputTokens / 1_000_000) * price.outputPerM
    : undefined;
  return {
    model: resolved.model,
    provider: resolved.provider,
    input_tokens: inputTokens,
    estimated_output_tokens: outputTokens,
    estimated_cost_usd:
      cost === undefined ? null : Math.round(cost * 1_000_000) / 1_000_000,
    currency: 'USD',
    pricing_source: price ? 'tokemetry' : 'unpriced',
  };
}

/** Clients the limiter tells apart at once (Task 142). */
const MAX_CLIENTS = 1000;

/** The window of every client past {@link MAX_CLIENTS}. */
const OTHER_CLIENTS = '(other clients)';

/** A fixed-window per-client rate limiter for `/v1/estimate` (60/min legacy). */
export class EstimateRateLimiter {
  private readonly limit: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly windows = new Map<
    string,
    { count: number; start: number }
  >();

  constructor(
    options: { limit?: number; windowMs?: number; now?: () => number } = {},
  ) {
    this.limit = options.limit ?? 60;
    this.windowMs = options.windowMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  /** Record a request for `clientKey`; returns whether it is allowed. */
  check(client: string): { allowed: boolean; retryAfterMs?: number } {
    const now = this.now();
    let clientKey = client;
    if (!this.windows.has(client) && this.windows.size >= MAX_CLIENTS) {
      this.purge();
      if (this.windows.size >= MAX_CLIENTS) {
        // The name is the client's own invention: past the bound the new
        // ones share a window.
        clientKey = OTHER_CLIENTS;
      }
    }
    const entry = this.windows.get(clientKey);
    if (!entry || now - entry.start >= this.windowMs) {
      this.windows.set(clientKey, { count: 1, start: now });
      return { allowed: true };
    }
    if (entry.count >= this.limit) {
      return {
        allowed: false,
        retryAfterMs: this.windowMs - (now - entry.start),
      };
    }
    entry.count += 1;
    return { allowed: true };
  }

  /** Drop windows that have fully expired. */
  purge(): void {
    const now = this.now();
    for (const [key, entry] of this.windows) {
      if (now - entry.start >= this.windowMs) {
        this.windows.delete(key);
      }
    }
  }
}
