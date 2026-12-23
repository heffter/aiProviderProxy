/**
 * Outbound secret scan (Task 120).
 *
 * A prompt can carry a credential: a pasted `.env`, a key in a stack
 * trace, a private key in a file the agent read. When a request leaves
 * for a provider the client did not address (a fallback, an overflow
 * route), that credential goes to a third party the user never chose.
 * This module finds key-shaped strings in an outgoing body and says what
 * the configuration wants done: nothing, a log line, a redaction, or a
 * refusal of that provider.
 *
 * What it reports is metadata only: the rule and a count. The matched
 * text is never returned, logged or stored.
 *
 * Detection is by provider key formats, which have a fixed prefix and
 * length. Studies of secret scanners trace most false positives to
 * generic patterns and entropy heuristics, so the generic rule
 * (`name = high-entropy value`) is off unless switched on. Every match
 * is still dropped when it looks like a placeholder or has too little
 * entropy to be a real key (`sk-ant-api03-xxxx...`).
 */

import { JsonlLog } from '../ops/logfile/jsonl-log.js';

/** What is done with a request that carries a key-shaped string. */
export type SecretAction = 'allow' | 'log' | 'redact' | 'refuse';

/** The `routing.secretScan` settings. */
export interface SecretScanSettings {
  enabled: boolean;
  /** The action for a provider that `providers` does not name. */
  action: Exclude<SecretAction, 'allow'>;
  /** The action per provider id. */
  providers: Record<string, SecretAction>;
  /** The generic rule: a secret-like name assigned a high-entropy value. */
  generic: { enabled: boolean; minEntropy: number; minLength: number };
}

/** One rule's matches in a body. Never the matched text. */
export interface SecretFinding {
  rule: string;
  count: number;
}

interface SecretRule {
  id: string;
  /** The key's shape. No capturing groups: the rules are joined into one. */
  pattern: RegExp;
}

// The base64 body of a PEM block, as it appears in JSON text: line breaks
// are the two characters backslash and n.
const PEM_BODY = String.raw`(?:[A-Za-z0-9+/=\s]|\\[nr])*?`;

/**
 * Key formats with a fixed prefix. A rule is listed only when the
 * provider documents the shape or it is long established; each is
 * anchored on a word boundary so that a longer word does not match.
 */
const RULES: readonly SecretRule[] = [
  {
    id: 'private-key',
    pattern: new RegExp(
      `-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----${PEM_BODY}-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----`,
      'g',
    ),
  },
  {
    id: 'anthropic-key',
    pattern: /\bsk-ant-[a-z]{2,8}\d{2}-[A-Za-z0-9_-]{60,200}/g,
  },
  {
    id: 'openrouter-key',
    pattern: /\bsk-or-v1-[a-f0-9]{64}\b/g,
  },
  {
    id: 'openai-key',
    pattern:
      /\bsk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,200}|[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}\b)/g,
  },
  {
    id: 'aws-access-key-id',
    pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z2-7]{16}\b/g,
  },
  {
    id: 'github-token',
    pattern: /\bgh[pousr]_[A-Za-z0-9]{36}\b/g,
  },
  {
    id: 'github-fine-grained-token',
    pattern: /\bgithub_pat_[A-Za-z0-9_]{82}\b/g,
  },
  {
    id: 'gitlab-token',
    pattern: /\bglpat-[A-Za-z0-9_-]{20}\b/g,
  },
  {
    id: 'slack-token',
    pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,72}/g,
  },
  {
    id: 'google-api-key',
    pattern: /\bAIza[A-Za-z0-9_-]{35}\b/g,
  },
  {
    id: 'stripe-key',
    pattern: /\b[sr]k_live_[A-Za-z0-9]{20,100}\b/g,
  },
  { id: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
  {
    id: 'huggingface-token',
    pattern: /\bhf_[A-Za-z]{34}\b/g,
  },
  { id: 'xai-key', pattern: /\bxai-[A-Za-z0-9]{80}\b/g },
  { id: 'groq-key', pattern: /\bgsk_[A-Za-z0-9]{52}\b/g },
];

/**
 * All built-in rules as one pattern, a named group per rule. One pass
 * over the body instead of one per rule: measured on a 1.2 MB body it is
 * about two and a half times faster (22 ms to 8 ms).
 */
const COMBINED = new RegExp(
  RULES.map((rule, i) => `(?<r${i}>${rule.pattern.source})`).join('|'),
  'g',
);

/** The ids of the built-in rules, and of the generic one. */
export const SECRET_RULE_IDS: readonly string[] = [
  ...RULES.map((r) => r.id),
  'generic-secret',
];

/** Words that mark a documentation value, not a key. */
const PLACEHOLDER =
  /example|placeholder|dummy|redacted|your[_-]?(?:api|key|token)|x{6,}|\*{4,}|\.{4,}/i;

/**
 * The least entropy, in bits per character, a match must have to count.
 * Random base62 text has close to 6; a repeated or sequential filler
 * (`aaaa...`, `1234...`) stays under 3.
 */
export const MIN_KEY_ENTROPY = 3;

/** Shannon entropy of a string, in bits per character. */
export function shannonEntropy(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  const counts = new Map<string, number>();
  for (const ch of text) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let bits = 0;
  for (const n of counts.values()) {
    const p = n / text.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/** Whether a match is a real-looking key and not filler. */
function plausible(secret: string, minEntropy: number): boolean {
  return !PLACEHOLDER.test(secret) && shannonEntropy(secret) >= minEntropy;
}

const genericPatterns = new Map<number, RegExp>();

/**
 * The generic rule for a minimum value length: a name that says secret,
 * an assignment, and a long value. The quotes may be JSON-escaped.
 */
function genericPattern(minLength: number): RegExp {
  let pattern = genericPatterns.get(minLength);
  if (!pattern) {
    pattern = new RegExp(
      String.raw`\b[A-Za-z0-9_-]{0,40}(?:api[_-]?key|secret|token|passw(?:or)?d|credential)s?(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?([A-Za-z0-9+/_.=-]{${minLength},200})`,
      'gi',
    );
    genericPatterns.set(minLength, pattern);
  }
  return pattern;
}

/** The marker a redacted secret is replaced with. */
export function redactionMarker(rule: string): string {
  return `<redacted:${rule}>`;
}

/**
 * Replace the key-shaped strings of a body with their markers, and count
 * them. Scanning is the same pass with the text thrown away, so that a
 * scan and a redaction always agree on what they found.
 *
 * @param text The body as it would be sent (JSON text).
 */
export function redactSecrets(
  text: string,
  settings: Pick<SecretScanSettings, 'generic'>,
): { text: string; findings: SecretFinding[] } {
  const counts = new Map<string, number>();
  const count = (rule: string): string => {
    counts.set(rule, (counts.get(rule) ?? 0) + 1);
    return redactionMarker(rule);
  };
  COMBINED.lastIndex = 0;
  let out = text.replace(COMBINED, (match: string, ...rest: unknown[]) => {
    if (!plausible(match, MIN_KEY_ENTROPY)) {
      return match;
    }
    const groups = rest[rest.length - 1] as Record<string, string | undefined>;
    const index = RULES.findIndex((_, i) => groups[`r${i}`] !== undefined);
    return count(RULES[index].id);
  });
  if (settings.generic.enabled) {
    // After the built-in rules: what they replaced is not counted twice.
    const pattern = genericPattern(settings.generic.minLength);
    pattern.lastIndex = 0;
    out = out.replace(pattern, (match: string, secret: string) =>
      plausible(secret, settings.generic.minEntropy)
        ? match.slice(0, match.length - secret.length) + count('generic-secret')
        : match,
    );
  }
  // In the order of the rule list, whatever order the body had them in.
  const findings: SecretFinding[] = SECRET_RULE_IDS.flatMap((rule) => {
    const n = counts.get(rule);
    return n ? [{ rule, count: n }] : [];
  });
  return { text: out, findings };
}

/** The key-shaped strings in a body: rule and count, never the text. */
export function scanSecrets(
  text: string,
  settings: Pick<SecretScanSettings, 'generic'>,
): SecretFinding[] {
  return redactSecrets(text, settings).findings;
}

/** The action configured for a provider; `allow` when the scan is off. */
export function secretAction(
  settings: SecretScanSettings,
  provider: string,
): SecretAction {
  if (!settings.enabled) {
    return 'allow';
  }
  return Object.hasOwn(settings.providers, provider)
    ? settings.providers[provider]
    : settings.action;
}

/** How many secrets the findings add up to. */
export function findingTotal(findings: readonly SecretFinding[]): number {
  return findings.reduce((sum, f) => sum + f.count, 0);
}

/** `rule x2, other-rule` for a message or a log line. */
export function findingText(findings: readonly SecretFinding[]): string {
  return findings
    .map((f) => (f.count > 1 ? `${f.rule} x${f.count}` : f.rule))
    .join(', ');
}

/** The scan log, in the aipp data directory. */
export const SECRET_SCAN_FILE = 'secret-scan.jsonl';

/** One line of the scan log: a body with findings, and what was done. */
export interface SecretScanRecord {
  /** ISO time. */
  ts: string;
  requestId: string;
  /** The provider the body was going to. */
  provider: string;
  model: string;
  action: Exclude<SecretAction, 'allow'>;
  findings: SecretFinding[];
  /** Size of the scanned body, in characters. */
  chars: number;
}

/** Appends scan records to the scan log. */
export class SecretScanRecorder {
  /** The log file, for retention. */
  readonly log: JsonlLog;

  constructor(options: { file: string; flushIntervalMs?: number }) {
    this.log = new JsonlLog({
      file: options.file,
      ...(options.flushIntervalMs !== undefined
        ? { flushIntervalMs: options.flushIntervalMs }
        : {}),
    });
  }

  /** Write the records accepted so far (shutdown, tests). Never rejects. */
  flush(): Promise<void> {
    return this.log.flush();
  }

  /** Append a record. Never throws: a full disk must not fail a request. */
  record(rec: SecretScanRecord): void {
    this.log.append(rec);
  }
}

/** One row of the report: a provider, an action and a rule. */
export interface SecretScanRow {
  provider: string;
  action: string;
  rule: string;
  /** Requests with at least one match of the rule. */
  requests: number;
  /** Matches in total. */
  matches: number;
}

/**
 * Summarise the scan log.
 *
 * @param since Only records at or after this time count.
 */
export function buildSecretScanReport(
  records: readonly SecretScanRecord[],
  since: Date,
): { requests: number; rows: SecretScanRow[] } {
  const requests = new Set<string>();
  const rows = new Map<string, SecretScanRow & { ids: Set<string> }>();
  for (const rec of records) {
    if (Date.parse(rec.ts) < since.getTime()) {
      continue;
    }
    requests.add(rec.requestId);
    for (const finding of rec.findings) {
      const key = `${rec.provider}\n${rec.action}\n${finding.rule}`;
      let row = rows.get(key);
      if (!row) {
        row = {
          provider: rec.provider,
          action: rec.action,
          rule: finding.rule,
          requests: 0,
          matches: 0,
          ids: new Set(),
        };
        rows.set(key, row);
      }
      row.ids.add(rec.requestId);
      row.matches += finding.count;
    }
  }
  return {
    requests: requests.size,
    rows: [...rows.values()]
      .map(({ ids, ...row }) => ({ ...row, requests: ids.size }))
      .sort(
        (a, b) =>
          b.requests - a.requests ||
          a.provider.localeCompare(b.provider) ||
          a.rule.localeCompare(b.rule) ||
          a.action.localeCompare(b.action),
      ),
  };
}

const ACTION_TEXT: Record<string, string> = {
  log: 'sent, logged',
  redact: 'sent redacted',
  refuse: 'not sent',
};

/** The lines `aipp policy secrets` prints. */
export function secretScanLines(
  report: { requests: number; rows: readonly SecretScanRow[] },
  days: number,
): string[] {
  const span = `the last ${days} day${days === 1 ? '' : 's'}`;
  if (report.rows.length === 0) {
    return [
      `No key-shaped strings were found in requests leaving for another provider in ${span}.`,
    ];
  }
  const lines = [
    `Key-shaped strings in requests leaving for another provider, ${span}: ` +
      `${report.requests} request${report.requests === 1 ? '' : 's'}`,
    '  requests  matches  provider      rule                        action',
  ];
  for (const row of report.rows) {
    lines.push(
      `  ${String(row.requests).padStart(8)}  ${String(row.matches).padStart(7)}  ` +
        `${row.provider.padEnd(12)}  ${row.rule.padEnd(26)}  ${ACTION_TEXT[row.action] ?? row.action}`,
    );
  }
  return lines;
}
