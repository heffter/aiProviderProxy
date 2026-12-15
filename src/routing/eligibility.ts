/**
 * Eligibility records as hard routing filters (Task 34; PRD v2.3 sections 7.2
 * and 11).
 *
 * An eligibility record states whether a (provider, account, credential class)
 * tuple may be dispatched to, with the evidence behind that judgement. Every
 * hop is checked before dispatch, including retries and fallbacks; a tuple
 * that is not `allowed` is never sent. `unknown` is treated as disallowed:
 * an unknown never becomes a permissive default (PRD section 20).
 *
 * Built-in records cover the three cases earlier decisions already settle, so
 * a deployment with no records behaves as before:
 *
 * - an operator-configured key on any account (Task 24: an account exists in
 *   the provider config or token pool only because the operator put it there);
 * - a client's own credential, which Task 33 forwards only on a native,
 *   primary route to the provider it belongs to;
 * - a Claude subscription on Anthropic (D-012, owner decision OD-2).
 *
 * Configured records override built-in ones, so any tuple can be disallowed.
 * Anything else, such as a subscription token on another provider, is unknown.
 */

/** Whose credential a hop uses (as recorded on the attempt, Task 33). */
export type CredentialClass = 'subscription' | 'client' | 'configured';

/** The judgement a record carries. */
export type EligibilityStatus = 'allowed' | 'disallowed' | 'unknown';

/** One eligibility record (`routing.eligibility[]`). */
export interface EligibilityRecord {
  /** Provider id, or `*` for any provider. */
  provider: string;
  /**
   * Account label, or `*` for any account. `default` (also when omitted) is
   * the provider's single configured account.
   */
  account?: string;
  credential: CredentialClass;
  status: EligibilityStatus;
  /** Why the status holds: a decision record, terms page or contract. */
  evidence?: string;
  reviewer?: string;
  /** Review date (YYYY-MM-DD). */
  date?: string;
  /** Who pays: for example `api`, `subscription`, `company-api`. */
  billingPool?: string;
}

/** The tuple a hop would be dispatched as. */
export interface EligibilityTuple {
  provider: string;
  account: string;
  credential: CredentialClass;
}

/** The records that hold when none are configured. */
export const BUILTIN_ELIGIBILITY: readonly EligibilityRecord[] = [
  {
    provider: '*',
    account: '*',
    credential: 'configured',
    status: 'allowed',
    evidence: 'operator-configured provider key (Task 24)',
    billingPool: 'api',
  },
  {
    provider: '*',
    account: 'default',
    credential: 'client',
    status: 'allowed',
    evidence:
      'client credential, forwarded only on a native primary route to its own provider (Task 33)',
    billingPool: 'client',
  },
  {
    provider: 'anthropic',
    account: 'default',
    credential: 'subscription',
    status: 'allowed',
    evidence: 'owner decision OD-2, D-012 (personal local use)',
    billingPool: 'subscription',
  },
];

/** The outcome of an eligibility check. */
export interface EligibilityDecision {
  status: EligibilityStatus;
  /** The record that decided, absent when no record matched (unknown). */
  record?: EligibilityRecord;
  /** A stable, human-readable reason for logs and replay. */
  reason: string;
}

/**
 * How specifically a `{provider, account}` record matches a provider and
 * account, or -1 when it does not: an exact provider beats `*`, then an exact
 * account beats `*`. An omitted account means `default`. Shared with the
 * content-use records (Task 80).
 */
export function accountSpecificity(
  record: { provider: string; account?: string },
  provider: string,
  account: string,
): number {
  const recordAccount = record.account ?? 'default';
  if (
    (record.provider !== '*' && record.provider !== provider) ||
    (recordAccount !== '*' && recordAccount !== account)
  ) {
    return -1;
  }
  return (record.provider === '*' ? 0 : 2) + (recordAccount === '*' ? 0 : 1);
}

/** {@link accountSpecificity}, plus the credential class must match. */
function specificity(
  record: EligibilityRecord,
  tuple: EligibilityTuple,
): number {
  return record.credential === tuple.credential
    ? accountSpecificity(record, tuple.provider, tuple.account)
    : -1;
}

/** The most specific matching record; the first one wins a tie. */
function bestMatch(
  records: readonly EligibilityRecord[],
  tuple: EligibilityTuple,
): EligibilityRecord | undefined {
  let best: EligibilityRecord | undefined;
  let bestScore = -1;
  for (const record of records) {
    const score = specificity(record, tuple);
    if (score > bestScore) {
      best = record;
      bestScore = score;
    }
  }
  return best;
}

/** Decide whether a tuple may be dispatched to. */
export function checkEligibility(
  configured: readonly EligibilityRecord[],
  tuple: EligibilityTuple,
): EligibilityDecision {
  const record =
    bestMatch(configured, tuple) ?? bestMatch(BUILTIN_ELIGIBILITY, tuple);
  const label = `${tuple.provider}/${tuple.account}/${tuple.credential}`;
  if (!record) {
    return { status: 'unknown', reason: `eligibility:unknown:${label}` };
  }
  return {
    status: record.status,
    record,
    reason: `eligibility:${record.status}:${label}`,
  };
}

/** True only for an `allowed` tuple; `unknown` is never permissive. */
export function isDispatchable(decision: EligibilityDecision): boolean {
  return decision.status === 'allowed';
}
