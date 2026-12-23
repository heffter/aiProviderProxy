/**
 * Comparing the two classifier modes on recorded requests (Task 111).
 *
 * `routing.classifier.mode` decides what `complexity`, `auto` and dynamic
 * routing make of a request. Before it is switched, this module runs both
 * modes over the requests in the content log and shows where they differ.
 * It reads local files only, calls no model and costs nothing. It prints
 * counts and sizes, never request text.
 */

import {
  classifyComplexity,
  requestMessages,
  type ClassifierSettings,
  type Complexity,
} from './complexity.js';
import { requestSignals } from './request-signals.js';

/** A recorded request to classify. */
export interface RecordedRequest {
  sessionId?: string;
  /** The request body as the client sent it, on any surface. */
  request: unknown;
}

const BANDS: readonly Complexity[] = ['simple', 'moderate', 'complex'];

/** `counts[keywords verdict][structural verdict]`. */
export type VerdictTable = Record<Complexity, Record<Complexity, number>>;

/** Requests the two modes rate differently, one direction. */
export interface Disagreement {
  keywords: Complexity;
  structural: Complexity;
  count: number;
  /** Medians over those requests. */
  medianConversationTokens: number;
  medianToolResults: number;
  medianToolCount: number;
}

/** The comparison over one set of requests. */
export interface ComparisonSummary {
  total: number;
  table: VerdictTable;
  /** Requests the two modes rate differently. */
  changed: number;
  /** Rated higher by `structural`, and lower. */
  raised: number;
  lowered: number;
  disagreements: Disagreement[];
}

/** What {@link compareClassifiers} returns. */
export interface ClassifierComparison {
  /** Every recorded request. */
  all: ComparisonSummary;
  /**
   * The first recorded request of each session: the one a session's route
   * is decided on.
   */
  sessionStarts: ComparisonSummary;
}

function emptyTable(): VerdictTable {
  const row = (): Record<Complexity, number> => ({
    simple: 0,
    moderate: 0,
    complex: 0,
  });
  return { simple: row(), moderate: row(), complex: row() };
}

function median(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

interface Sample {
  conversationTokens: number;
  toolResults: number;
  toolCount: number;
}

class Tally {
  private readonly table = emptyTable();
  private readonly samples = new Map<string, Sample[]>();
  private total = 0;

  add(keywords: Complexity, structural: Complexity, sample: Sample): void {
    this.total += 1;
    this.table[keywords][structural] += 1;
    if (keywords !== structural) {
      const key = `${keywords}>${structural}`;
      this.samples.set(key, [...(this.samples.get(key) ?? []), sample]);
    }
  }

  summary(): ComparisonSummary {
    const disagreements: Disagreement[] = [];
    let raised = 0;
    let lowered = 0;
    for (const keywords of BANDS) {
      for (const structural of BANDS) {
        const samples = this.samples.get(`${keywords}>${structural}`);
        if (!samples) {
          continue;
        }
        if (BANDS.indexOf(structural) > BANDS.indexOf(keywords)) {
          raised += samples.length;
        } else {
          lowered += samples.length;
        }
        disagreements.push({
          keywords,
          structural,
          count: samples.length,
          medianConversationTokens: median(
            samples.map((s) => s.conversationTokens),
          ),
          medianToolResults: median(samples.map((s) => s.toolResults)),
          medianToolCount: median(samples.map((s) => s.toolCount)),
        });
      }
    }
    return {
      total: this.total,
      table: this.table,
      changed: raised + lowered,
      raised,
      lowered,
      disagreements: disagreements.sort((a, b) => b.count - a.count),
    };
  }
}

/**
 * Classify every recorded request in both modes with the same settings
 * otherwise, and count where the verdicts differ.
 *
 * @param estimateTokens The token estimator the gateway uses.
 */
export async function compareClassifiers(
  source: AsyncIterable<RecordedRequest> | Iterable<RecordedRequest>,
  settings: ClassifierSettings,
  estimateTokens: (part: unknown) => number,
): Promise<ClassifierComparison> {
  const all = new Tally();
  const starts = new Tally();
  const seen = new Set<string>();
  for await (const recorded of source) {
    const messages = requestMessages(recorded.request);
    if (messages.length === 0) {
      continue;
    }
    const signals = requestSignals(recorded.request, estimateTokens);
    const verdict = (mode: ClassifierSettings['mode']): Complexity =>
      classifyComplexity(messages, {
        settings: { ...settings, mode },
        signals,
      }).complexity;
    const keywords = verdict('keywords');
    const structural = verdict('structural');
    all.add(keywords, structural, signals);
    if (recorded.sessionId && !seen.has(recorded.sessionId)) {
      seen.add(recorded.sessionId);
      starts.add(keywords, structural, signals);
    }
  }
  return { all: all.summary(), sessionStarts: starts.summary() };
}

function percent(part: number, whole: number): string {
  return whole === 0 ? '0%' : `${Math.round((100 * part) / whole)}%`;
}

function summaryLines(title: string, s: ComparisonSummary): string[] {
  if (s.total === 0) {
    return [`${title}: none recorded`];
  }
  const lines = [
    `${title}: ${s.total}`,
    '  keywords \\ structural   simple  moderate  complex',
  ];
  for (const band of BANDS) {
    const row = s.table[band];
    lines.push(
      `  ${band.padEnd(22)} ${String(row.simple).padStart(7)} ${String(
        row.moderate,
      ).padStart(9)} ${String(row.complex).padStart(8)}`,
    );
  }
  lines.push(
    `  rated differently: ${s.changed} (${percent(s.changed, s.total)}); higher in structural: ${s.raised}, lower: ${s.lowered}`,
  );
  for (const d of s.disagreements) {
    lines.push(
      `    ${d.keywords} -> ${d.structural}: ${d.count} request(s); medians: ${d.medianConversationTokens} conversation tokens, ${d.medianToolResults} tool result(s), ${d.medianToolCount} tool(s) offered`,
    );
  }
  return lines;
}

/** The comparison as lines for the terminal. */
export function comparisonLines(comparison: ClassifierComparison): string[] {
  return [
    ...summaryLines('Session starts', comparison.sessionStarts),
    '',
    ...summaryLines('All recorded requests', comparison.all),
  ];
}
