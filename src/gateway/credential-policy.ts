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
 *   translation) and primary (not a rotation, downgrade or fallback; a retry
 *   of the same hop keeps the credential it started with, Task 141);
 * - the credential belongs to that provider's family: Anthropic tokens go to
 *   Anthropic only. A ChatGPT login goes nowhere from here: only the Codex
 *   pass-through carries it, to chatgpt.com;
 * - it is in the header this provider reads (Task 141). A key in any other
 *   header is never sent, so the hop must not count as the client's: the
 *   adapter would use the operator's key under the client's exemptions.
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
  /**
   * ChatGPT-login credential (Codex), marked by `chatgpt-account-id` or by
   * the issuer of its token.
   */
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
  /**
   * The provider is reached at its vendor's own address, or on this
   * machine. False keeps a subscription token off any other host an
   * operator set as base URL (Task 141). Unset means true.
   */
  vendorOrigin?: boolean;
}

function lower(headers: Record<string, string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [k, v] of Object.entries(headers)) {
    out.set(k.toLowerCase(), v);
  }
  return out;
}

/** A header's credential without its scheme. */
function bare(value: string | undefined): string {
  return (value ?? '').replace(/^Bearer(\s+|$)/i, '').trim();
}

/** Whether a token is a JWT that OpenAI's login service issued. */
function isChatGptToken(token: string): boolean {
  const payload = token.split('.')[1];
  if (!token.startsWith('eyJ') || !payload) {
    return false;
  }
  try {
    const claims = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8'),
    ) as Record<string, unknown> | null;
    return (
      String(claims?.iss ?? '').replace(/\/$/, '') === CHATGPT_ISSUER ||
      claims?.[CHATGPT_CLAIM] !== undefined
    );
  } catch {
    return false;
  }
}

/** Who signs a ChatGPT login, and the claim its access token carries. */
const CHATGPT_ISSUER = 'https://auth.openai.com';
const CHATGPT_CLAIM = 'https://api.openai.com/auth';

/**
 * The one header whose credential would travel to a provider: the header the
 * provider reads, and for an Anthropic credential the one that holds it.
 * Undefined when the client put its key anywhere else.
 */
function carrier(
  headers: Record<string, string>,
  kind: ClientCredentialKind,
  provider: string,
): string | undefined {
  const h = lower(headers);
  const read =
    provider === 'anthropic'
      ? ['authorization', 'x-api-key']
      : ['authorization'];
  const anthropicOnly = kind.startsWith('anthropic-');
  return read.find((name) => {
    const token = bare(h.get(name));
    return anthropicOnly ? token.startsWith('sk-ant-') : token.length > 0;
  });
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
    .map(bare)
    .filter((token) => token.length > 0);
  if (tokens.some((t) => t.startsWith('sk-ant-oat'))) {
    return 'anthropic-subscription';
  }
  if (tokens.some((t) => t.startsWith('sk-ant-'))) {
    return 'anthropic-key';
  }
  if (h.has('chatgpt-account-id') || tokens.some(isChatGptToken)) {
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
      return hop.provider === 'anthropic' && hop.vendorOrigin !== false;
    case 'anthropic-key':
      return hop.provider === 'anthropic';
    case 'chatgpt':
      // Task 141: api.openai.com does not serve a ChatGPT plan. The login
      // travels only through the Codex pass-through.
      return false;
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
  const kept = mayForwardClientCredential(kind, hop, mode)
    ? carrier(headers, kind, hop.provider)
    : undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const name = k.toLowerCase();
    if (!CREDENTIAL_HEADERS.has(name) || name === kept) {
      out[k] = v;
    }
  }
  return {
    headers: out,
    credentialClass:
      kept === undefined
        ? 'configured'
        : kind === 'anthropic-subscription'
          ? 'subscription'
          : 'client',
  };
}

/** The provider whose plan a login belongs to. */
const PLAN_PROVIDER: Partial<Record<ClientCredentialKind, string>> = {
  'anthropic-subscription': 'anthropic',
  chatgpt: 'openai',
};

/**
 * Why a hop is refused that would replace the client's plan by the
 * operator's paid key (Task 141), or undefined. A client that sends a login
 * believes it uses its plan; being billed per token instead must be a
 * decision: `credentialMode: configured` on the provider, or an overflow
 * hop. A model of another vendor is no plan's, and is served as before.
 *
 * @param explicit The provider's own `credentialMode`, undefined when unset.
 */
export function planReplacement(
  kind: ClientCredentialKind,
  credentialClass: CredentialClass,
  hop: { provider: string; fallbackTrigger?: string },
  explicit: CredentialMode | undefined,
): string | undefined {
  if (
    credentialClass !== 'configured' ||
    PLAN_PROVIDER[kind] !== hop.provider ||
    explicit === 'configured' ||
    hop.fallbackTrigger === 'overflow'
  ) {
    return undefined;
  }
  const how =
    kind === 'chatgpt'
      ? 'a ChatGPT login works only through the Codex pass-through (aipp connect codex)'
      : 'a Claude subscription works only on /v1/messages with a Claude model';
  return (
    `${hop.provider}: ${how}, and aipp does not replace it by the configured ` +
    `API key, which is billed per token. Send an API key, or set ` +
    `providers.${hop.provider}.credentialMode to "configured" to allow it`
  );
}

/** The credential values a request carries, for exact redaction. */
export function credentialValues(headers: Record<string, string>): string[] {
  return Object.entries(headers)
    .filter(([name]) => CREDENTIAL_HEADERS.has(name.toLowerCase()))
    .map(([, value]) => bare(value));
}
