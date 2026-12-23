/**
 * The Anthropic Messages body as Bedrock and Vertex take it (Task 107).
 *
 * Both platforms take the body a client sends to `POST /v1/messages` with
 * three differences (Anthropic's platform pages, read 2026-12-23, and what
 * the official `@anthropic-ai/bedrock-sdk` and `vertex-sdk` do):
 *
 * - `model` is not in the body; it is in the URL.
 * - `anthropic_version` is in the body, with a platform value, instead of
 *   the `anthropic-version` header.
 * - Bedrock only: `stream` is not in the body (the URL chooses), and the
 *   beta flags are in the body as `anthropic_beta`, not in a header.
 */

/** `anthropic_version` for Bedrock InvokeModel. */
export const BEDROCK_ANTHROPIC_VERSION = 'bedrock-2023-05-31';

/** `anthropic_version` for Vertex rawPredict. */
export const VERTEX_ANTHROPIC_VERSION = 'vertex-2023-10-16';

/**
 * Beta flags that are never forwarded to another platform, by prefix.
 *
 * `oauth-` marks a request made with a Claude subscription token; it has
 * no meaning with the gateway's own cloud credential. The others name
 * features Bedrock and Vertex do not offer (Files API, MCP connector,
 * Agent Skills, fast mode and so on); a platform answers 400 to a beta it
 * does not know, which would fail the whole request for a flag the client
 * sets on every call. The list follows what other gateways drop for
 * Bedrock (Bifrost's documented list) and `providers.<id>.dropBetas`
 * replaces it.
 */
export const DEFAULT_DROPPED_BETA_PREFIXES: readonly string[] = [
  'oauth-',
  'claude-code-',
  'advanced-tool-use-',
  'mcp-client-',
  'prompt-caching-scope-',
  'files-api-',
  'skills-',
  'fast-mode-',
  'redact-thinking-',
];

/** The beta flags of an `anthropic-beta` header value that are forwarded. */
export function forwardedBetas(
  header: string | undefined,
  dropPrefixes: readonly string[] = DEFAULT_DROPPED_BETA_PREFIXES,
): string[] {
  if (!header) {
    return [];
  }
  const seen = new Set<string>();
  for (const raw of header.split(',')) {
    const beta = raw.trim();
    if (beta !== '' && !dropPrefixes.some((p) => beta.startsWith(p))) {
      seen.add(beta);
    }
  }
  return [...seen];
}

/** A case-insensitive header lookup. */
export function headerOf(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  return undefined;
}

/**
 * The body for a platform.
 *
 * @param body The Messages body, as the gateway would send it to Anthropic.
 * @param version The platform's `anthropic_version`; a value the client
 *   already put in the body is kept.
 * @param options.betas Beta flags to put in the body (Bedrock).
 * @param options.dropStream Remove `stream` (Bedrock).
 */
export function platformMessagesBody(
  body: Readonly<Record<string, unknown>>,
  version: string,
  options: { betas?: readonly string[]; dropStream?: boolean } = {},
): Record<string, unknown> {
  const { model: _model, stream, anthropic_version, ...rest } = body;
  const fromBody = Array.isArray(body.anthropic_beta)
    ? (body.anthropic_beta as unknown[]).filter(
        (b): b is string => typeof b === 'string',
      )
    : [];
  const betas = [...new Set([...fromBody, ...(options.betas ?? [])])];
  return {
    anthropic_version:
      typeof anthropic_version === 'string' ? anthropic_version : version,
    ...rest,
    ...(options.dropStream || stream === undefined ? {} : { stream }),
    ...(betas.length > 0 ? { anthropic_beta: betas } : {}),
  };
}
