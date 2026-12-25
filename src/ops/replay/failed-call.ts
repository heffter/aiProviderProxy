/**
 * What a call of an evaluation costs when it brought no answer (Task 146). One
 * that was turned down (4xx) cost nothing. One that timed out or broke may have
 * been billed, and counts at its estimate, so that a run of them cannot pass the
 * approved amount.
 */
export function failedCallUsd(
  status: number,
  estimateUsd: number | undefined,
): number {
  return status >= 400 && status < 500 ? 0 : (estimateUsd ?? 0);
}
