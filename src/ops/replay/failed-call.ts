/** An answer of the gateway to a call of an evaluation. */
export interface EvalReply {
  /** 0 when there was no answer. */
  status: number;
  body: string;
  latencyMs: number;
  /** The gateway could not be reached, so no provider was asked. */
  notSent?: true;
}

/**
 * What a call of an evaluation costs when it brought no answer (Task 146). One
 * that was turned down (4xx) or never left cost nothing. One that timed out or
 * broke may have been billed, and counts at its estimate, so that a run of them
 * cannot pass the approved amount.
 */
export function failedCallUsd(
  reply: Pick<EvalReply, 'status' | 'notSent'>,
  estimateUsd: number | undefined,
): number {
  return reply.notSent || (reply.status >= 400 && reply.status < 500)
    ? 0
    : (estimateUsd ?? 0);
}
