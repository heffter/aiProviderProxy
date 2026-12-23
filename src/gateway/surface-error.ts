/**
 * Error bodies for failures that happen before a surface handler runs
 * (Task 99; its own module since Task 108, so the HTTP front and the
 * gateway can both use it).
 */

import { anthropicError } from '../protocols/anthropic/index.js';
import { chatError } from '../protocols/openai-chat/index.js';
import { isCodexPath } from './codex-passthrough.js';

/** Paths whose clients expect OpenAI's error envelope. */
const OPENAI_STYLE_PATHS: readonly string[] = [
  '/v1/chat/',
  '/v1/responses',
  '/v1/completions',
  '/v1/embeddings',
];

/**
 * The error body for a failure that happens before a surface handler runs
 * (no such route, body too large), in the envelope of the surface the path
 * belongs to (Task 99). An OpenAI SDK reads `error.message` and `error.type`
 * at the top of `error`; given Anthropic's envelope it reports only "400
 * status code (no body)". Paths of neither family get Anthropic's envelope,
 * as before.
 */
export function surfaceErrorBody(
  path: string,
  type: 'invalid_request_error' | 'not_found_error',
  message: string,
): string {
  const openaiStyle =
    isCodexPath(path) || OPENAI_STYLE_PATHS.some((p) => path.startsWith(p));
  return JSON.stringify(
    openaiStyle ? chatError(type, message) : anthropicError(type, message),
  );
}
