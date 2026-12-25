/**
 * The council's host inside the gateway (Task 74.2).
 *
 * Every council stage is an ordinary `POST /v1/messages` through the
 * gateway's own `handle`, so it is routed, checked against the project's data
 * regions (Task 69), sent with aipp's own provider keys, priced and recorded
 * like any other request. A client's subscription credential is never used:
 * the council's calls carry none (D-012).
 */

import { z } from 'zod';
import { resolveModel } from '../models/aliases.js';
import {
  priceUsage,
  ratesFor,
  type PriceSnapshot,
} from '../ops/pricing/snapshot.js';
import {
  CouncilCallError,
  type CouncilDeps,
  type CouncilSettings,
} from './core.js';

/** The gateway's request handler, as the council uses it. */
export type CouncilHandle = (request: {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}) => Promise<{ status: number; body: string }>;

/** The body of `POST /api/council`. */
export const councilRequestSchema = z
  .object({
    question: z.string().trim().min(1).max(200_000),
    /** The project, for its data-region rules (Task 69). */
    project: z.string().min(1).max(200).optional(),
    /** A lower cap for this call; never above `council.maxCostUsd`. */
    maxCostUsd: z.number().positive().optional(),
  })
  .strict();

export type CouncilRequest = z.infer<typeof councilRequestSchema>;

/** The provider family of a model, from its name first, then the catalogue. */
export function familyOf(model: string): string {
  const m = model.toLowerCase();
  if (m.startsWith('claude')) {
    return 'anthropic';
  }
  if (/^(gpt|o\d|chatgpt|codex)/.test(m)) {
    return 'openai';
  }
  if (m.startsWith('gemini') || m.startsWith('gemma')) {
    return 'google';
  }
  if (m.startsWith('deepseek')) {
    return 'deepseek';
  }
  if (m.startsWith('glm')) {
    return 'zai';
  }
  return resolveModel(model)?.provider ?? m;
}

/** The text and usage of an Anthropic Messages response. */
function messageText(body: string): {
  text: string;
  usage: Record<string, number | undefined>;
} {
  const parsed = JSON.parse(body) as {
    content?: Array<{ type?: string; text?: string }>;
    usage?: Record<string, number | undefined>;
  };
  const text = (parsed.content ?? [])
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('');
  return { text, usage: parsed.usage ?? {} };
}

/** What the host needs from the gateway. */
export interface CouncilHostOptions {
  handle: CouncilHandle;
  pricing: () => PriceSnapshot | undefined;
  /** Characters per token for the worst-case input estimate. */
  charsPerToken: number;
  /** Sent on each stage so it passes the inference gate off loopback. */
  gatewayToken?: string;
  project?: string;
  /** Aborted when the caller has left. */
  signal?: AbortSignal;
}

/** Build the council's dependencies over the gateway. */
export function councilHost(options: CouncilHostOptions): CouncilDeps {
  const providerOf = (model: string): string =>
    resolveModel(model)?.provider ?? familyOf(model);
  return {
    ...(options.signal ? { signal: options.signal } : {}),
    familyOf,
    estimateUsd: (model, promptChars, maxTokens) => {
      const snapshot = options.pricing();
      const rates = snapshot
        ? ratesFor(snapshot, providerOf(model), model)
        : undefined;
      if (rates?.input === undefined || rates.output === undefined) {
        return undefined;
      }
      const inputTokens = Math.ceil(
        promptChars / Math.max(1, options.charsPerToken),
      );
      return inputTokens * rates.input + maxTokens * rates.output;
    },
    complete: async (call) => {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
      };
      if (options.gatewayToken) {
        headers['x-aipp-token'] = options.gatewayToken;
      }
      if (options.project) {
        headers['x-aipp-project'] = options.project;
      }
      const res = await options.handle({
        method: 'POST',
        url: '/v1/messages',
        headers,
        ...(options.signal ? { signal: options.signal } : {}),
        body: JSON.stringify({
          model: call.model,
          max_tokens: call.maxTokens,
          ...(call.system ? { system: call.system } : {}),
          messages: [{ role: 'user', content: call.prompt }],
        }),
      });
      if (res.status !== 200) {
        throw new CouncilCallError(
          `${call.model} answered HTTP ${res.status}`,
          res.status >= 400 && res.status < 500,
        );
      }
      const { text, usage } = messageText(res.body);
      const costUsd = priceUsage(options.pricing(), {
        provider: providerOf(call.model),
        model: call.model,
        inputTokens: usage.input_tokens ?? 0,
        outputTokens: usage.output_tokens ?? 0,
        cacheReadTokens: usage.cache_read_input_tokens ?? 0,
        cacheWriteShortTokens: usage.cache_creation_input_tokens ?? 0,
      });
      return { text, ...(costUsd !== undefined ? { costUsd } : {}) };
    },
  };
}

/** Settings for one call: the configured council, the request's lower cap. */
export function councilSettings(
  config: CouncilSettings,
  request: CouncilRequest,
): CouncilSettings {
  return {
    ...config,
    maxCostUsd: Math.min(config.maxCostUsd, request.maxCostUsd ?? Infinity),
  };
}
