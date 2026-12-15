/**
 * Content-use guard (Task 80): keep session content off provider endpoints
 * that may train on it.
 *
 * Every request aipp forwards carries session content: prompts, files, tool
 * output. On some endpoints the provider may use that content to improve its
 * products and let people read it, for example the Gemini API on a project
 * without billing ("Unpaid Services"). A content-use record states, per
 * provider and account, what the provider does with content sent with
 * aipp's configured key:
 *
 * - `no-training`: not used for training (paid API terms);
 * - `training`: may be used for training or human review;
 * - `unknown`: nobody has checked.
 *
 * Only `no-training` is dispatched. `unknown` is refused like `training`
 * (owner decision 2026-12-15, the same default as Vercel AI Gateway's
 * "disallow prompt training": a provider whose policy is not known is
 * assumed to train). Accepting a provider therefore takes a record that
 * states its policy, ideally with the evidence.
 *
 * The guard covers hops that use aipp's own configured keys, which is where
 * aipp decides where content goes (routing, fallbacks, replay, council). A
 * client's own credential is forwarded only to the provider it belongs to,
 * and the Claude subscription only to Anthropic, so that content goes where
 * the client was sending it anyway, under the client's own account terms.
 */

import type { CredentialClass } from './eligibility.js';
import { accountSpecificity } from './eligibility.js';

/** What a provider does with content sent to it. */
export type ContentUse = 'no-training' | 'training' | 'unknown';

/** One content-use record (`routing.contentUse[]`). */
export interface ContentUseRecord {
  /** Provider id, or `*` for any provider. */
  provider: string;
  /**
   * Account label, or `*` for any account. `default` (also when omitted) is
   * the provider's single configured account.
   */
  account?: string;
  use: ContentUse;
  /** Why: a terms page, a billing state, a contract. */
  evidence?: string;
  reviewer?: string;
  /** Review date (YYYY-MM-DD). */
  date?: string;
}

/**
 * The records that hold unless a configured one is more specific. Policies
 * as published on 2026-12-15; each can be overridden per provider or account.
 */
export const BUILTIN_CONTENT_USE: readonly ContentUseRecord[] = [
  {
    provider: 'anthropic',
    account: '*',
    use: 'no-training',
    evidence:
      'Anthropic Commercial Terms: API inputs and outputs are not used to train models',
  },
  {
    provider: 'openai',
    account: '*',
    use: 'no-training',
    evidence:
      'OpenAI API data is not used to train models unless the organization opts in',
  },
  {
    provider: 'bedrock',
    account: '*',
    use: 'no-training',
    evidence:
      'Amazon Bedrock does not use prompts or completions to train models',
  },
  {
    provider: 'google',
    account: '*',
    use: 'training',
    evidence:
      'Gemini API on a project without Cloud Billing is Unpaid Services: content ' +
      'may be used to improve Google products and read by human reviewers. The ' +
      "owner's key project had no billing on 2026-12-13 (Task 80). Add a " +
      'no-training record for the account once billing is on.',
  },
];

/** The hop a content-use check is about. */
export interface ContentUseTuple {
  provider: string;
  account: string;
  credential: CredentialClass;
}

/** The outcome of a content-use check. */
export interface ContentUseDecision {
  allowed: boolean;
  /** The policy that applied; absent for an exempt credential. */
  use?: ContentUse;
  /** The record that decided, absent when none matched or exempt. */
  record?: ContentUseRecord;
  /** A stable reason for logs, headers and replay. */
  reason: string;
}

function bestMatch(
  records: readonly ContentUseRecord[],
  provider: string,
  account: string,
): ContentUseRecord | undefined {
  let best: ContentUseRecord | undefined;
  let bestScore = -1;
  for (const record of records) {
    const score = accountSpecificity(record, provider, account);
    if (score > bestScore) {
      best = record;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Decide whether a hop may carry session content. Configured records win
 * over built-in ones; within each, the most specific match wins.
 */
export function checkContentUse(
  configured: readonly ContentUseRecord[],
  tuple: ContentUseTuple,
): ContentUseDecision {
  const label = `${tuple.provider}/${tuple.account}`;
  if (tuple.credential !== 'configured') {
    return {
      allowed: true,
      reason: `content-use:exempt:${label}/${tuple.credential}`,
    };
  }
  const record =
    bestMatch(configured, tuple.provider, tuple.account) ??
    bestMatch(BUILTIN_CONTENT_USE, tuple.provider, tuple.account);
  const use: ContentUse = record?.use ?? 'unknown';
  return {
    allowed: use === 'no-training',
    use,
    ...(record ? { record } : {}),
    reason: `content-use:${use}:${label}`,
  };
}
