/**
 * Answers that a provider sent with a success status and that are none
 * (Task 141).
 *
 * Some OpenAI-compatible providers and routers answer 200 with an error
 * object, and the Responses API answers 200 with `status: "failed"`. Read as
 * a normal answer, such a body becomes an empty message that ended well: the
 * client sees silence, nothing is retried and the cache may keep it.
 */

/** Statuses an embedded error code may stand for. */
const isErrorStatus = (code: unknown): code is number =>
  typeof code === 'number' &&
  Number.isInteger(code) &&
  code >= 400 &&
  code <= 599;

/** The status an answer gets when its error names none: a bad upstream. */
const DEFAULT_ERROR_STATUS = 502;

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/**
 * The HTTP status a success answer should have had, or undefined when it is
 * an answer.
 *
 * @param text The body as the provider sent it.
 * @param relayed The body goes to the client unchanged. A failed Responses
 *   object is then a valid answer the client reads itself, and a body that
 *   is no JSON is the client's to judge.
 */
export function failedAnswerStatus(
  text: string,
  relayed: boolean,
): number | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return relayed ? undefined : DEFAULT_ERROR_STATUS;
  }
  const body = record(parsed);
  if (!body) {
    return relayed ? undefined : DEFAULT_ERROR_STATUS;
  }
  const failedResponse = body.object === 'response' && body.status === 'failed';
  if (failedResponse) {
    return relayed ? undefined : DEFAULT_ERROR_STATUS;
  }
  const choice = Array.isArray(body.choices)
    ? record(body.choices[0])
    : undefined;
  // An empty field is no error (Task 145), hence `||`.
  const error =
    choice?.error ||
    // An answer may carry `error: null`, or a warning beside its content.
    (choice || body.content !== undefined || body.output !== undefined
      ? undefined
      : body.error);
  if (!error) {
    return choice?.finish_reason === 'error' ? DEFAULT_ERROR_STATUS : undefined;
  }
  const code = record(error)?.code;
  return isErrorStatus(code) ? code : DEFAULT_ERROR_STATUS;
}
