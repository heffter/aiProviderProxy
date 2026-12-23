/**
 * Client-credential policy (Task 33; PRD v2.3 sections 6.1 and 7.2; D-012).
 *
 * A client may send its own provider credential (Claude Code's subscription
 * OAuth token, an API key, a ChatGPT login). Every dispatch used to forward
 * whatever the client sent, ahead of the configured key, to whichever provider
 * the request was routed to, so a translated or fallback route could hand an
 * Anthropic token to another vendor.
 *
 * This module decides, per upstream hop, whether the client's credential may
 * travel with it. It is forwarded only when all of these hold:
 *
 * - the provider's `credentialMode` is `client-passthrough`;
 * - the hop is native (client and upstream speak the same protocol, no
 *   translation) and primary (not a retry, rotation, downgrade or fallback);
 * - the credential belongs to that provider's family: Anthropic tokens go to
 *   Anthropic only, ChatGPT-login credentials to OpenAI only.
 *
 * Otherwise the credential headers are removed and the adapter uses its
 * configured key. The gateway's own access token is stripped earlier
 * (D-011) and never reaches this point.
 */

/** What the client sent as its own upstream credential. */
export type ClientCredentialKind =
  | 'none'
  /** Claude subscription OAuth access token (`sk-ant-oat...`). */
  | 'anthropic-subscription'
  /** Anthropic API key (`sk-ant-...`). */
  | 'anthropic-key'
  /** ChatGPT-login credential (Codex), marked by `chatgpt-account-id`. */
  | 'chatgpt'
  /** Any other key; its owner cannot be told from its shape. */
  | 'other';

/** Whose credential an upstream attempt used, as recorded on the event. */
export type CredentialClass = 'subscription' | 'client' | 'configured';

/** `providers.<id>.credentialMode`. */
export type CredentialMode = 'configured' | 'client-passthrough';

/**
 * The mode a provider gets when its config entry sets none. Passthrough keeps
 * today's behaviour for clients that bring their own key on a native route;
 * the cross-provider and fallback leaks are closed by the hop rules, not by
 * the default.
 */
export const DEFAULT_CREDENTIAL_MODE: CredentialMode = 'client-passthrough';

/** Request headers that carry a client's upstream credential. */
const CREDENTIAL_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'api-key',
  'chatgpt-account-id',
]);

/** The route an upstream hop takes. */
export interface HopRoute {
  /** Canonical provider id of the hop. */
  provider: string;
  /** Client and upstream speak the same protocol (no translation). */
  native: boolean;
  /** The original hop: not a retry, rotation, downgrade or fallback. */
  primary: boolean;
  /**
   * The provider of the model the client named, before overrides and routing
   * (Task 54.2). A key whose vendor its shape cannot tell travels only there.
   * Undefined when the name is not a catalogue model: such a key then stays.
   */
  requestedProvider?: string;
}

function lower(headers: Record<string, string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(headers)) {
    out.set(k.toLowerCase(), v);
  }
  return out;
}

/**
 * Classify the credential a client sent. When several headers carry one, the
 * most restricted kind wins, so a subscription token can never be mistaken
 * for an ordinary key.
 */
export function classifyClientCredential(
  headers: Record<string, string>,
): ClientCredentialKind {
  const h = lower(headers);
  const tokens = [h.get('authorization'), h.get('x-api-key')]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.replace(/^Bearer\s+/i, '').trim());
  if (tokens.some((t) => t.startsWith('sk-ant-oat'))) {
    return 'anthropic-subscription';
  }
  if (tokens.some((t) => t.startsWith('sk-ant-'))) {
    return 'anthropic-key';
  }
  if (h.has('chatgpt-account-id')) {
    return 'chatgpt';
  }
  const other =
    tokens.length > 0 ||
    (h.get('x-goog-api-key') ?? '').length > 0 ||
    (h.get('api-key') ?? '').length > 0;
  return other ? 'other' : 'none';
}

/** True when the client's credential may travel on this hop. */
export function mayForwardClientCredential(
  kind: ClientCredentialKind,
  hop: HopRoute,
  mode: CredentialMode,
): boolean {
  if (kind === 'none' || mode !== 'client-passthrough') {
    return false;
  }
  if (!hop.native || !hop.primary) {
    return false;
  }
  switch (kind) {
    case 'anthropic-subscription':
    case 'anthropic-key':
      return hop.provider === 'anthropic';
    case 'chatgpt':
      return hop.provider === 'openai';
    default:
      // Bedrock takes only the configured Bedrock API key: a client's OpenAI
      // or gateway credential must never travel to AWS (Task 39).
      // The same holds for Claude on Vertex (Task 107): only the
      // configured Google credential is sent.
      if (hop.provider === 'bedrock' || hop.provider === 'vertex') {
        return false;
      }
      // The key was meant for the vendor of the model the client named. When
      // routing or an override moved the request elsewhere, sending it on
      // would hand one vendor's key to another (Task 54.2).
      return hop.provider === hop.requestedProvider;
  }
}

/**
 * The headers to hand the adapter for one hop, and the credential class the
 * attempt records. When the client's credential may not travel, every
 * credential header is removed, so the adapter falls back to its configured
 * key (or sends none).
 */
export function headersForHop(
  headers: Record<string, string>,
  kind: ClientCredentialKind,
  hop: HopRoute,
  mode: CredentialMode,
): { headers: Record<string, string>; credentialClass: CredentialClass } {
  if (mayForwardClientCredential(kind, hop, mode)) {
    return {
      headers,
      credentialClass:
        kind === 'anthropic-subscription' ? 'subscription' : 'client',
    };
  }
  if (kind === 'none') {
    return { headers, credentialClass: 'configured' };
  }
  const stripped: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!CREDENTIAL_HEADERS.has(k.toLowerCase())) {
      stripped[k] = v;
    }
  }
  return { headers: stripped, credentialClass: 'configured' };
}
