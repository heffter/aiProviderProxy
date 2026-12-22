/**
 * Continuation-state guard (Task 38, PRD s7.3 / s11).
 *
 * Some conversation state is only valid on the provider, and often the
 * account, that produced it:
 *   - Anthropic signed thinking (`thinking` blocks with a `signature`) and
 *     `redacted_thinking` blocks: the signature is verified by Anthropic.
 *   - OpenAI Responses `reasoning` input items carrying `encrypted_content`:
 *     encrypted for the organization that produced them.
 *   - `cache_control` directives: not state, but dropping them silently costs
 *     money, so their removal is always declared.
 *   - Unsigned thinking (`thinking` blocks without a `signature`): what the
 *     gateway itself hands a Messages client when a chat upstream (GLM,
 *     DeepSeek) reports its reasoning. No provider signed it, so no provider
 *     accepts it back: Anthropic rejects a thinking block without a valid
 *     signature. It is removed on every hop and the removal is declared
 *     (Task 100). A signature is never made up.
 *
 * Before a hop is dispatched the gateway asks {@link checkContinuation}
 * whether that hop may carry the request's bound state. A hop that would drop
 * or replay it elsewhere is refused (the default) or, when configured,
 * dispatched with the state removed and the removal declared in
 * `x-aipp-transform`. A failed attempt never authorizes the migration: the
 * guard applies to retries, rotations and fallbacks alike.
 */

/** A client surface whose bodies the guard can inspect. */
export type ContinuationSurface =
  'anthropic_messages' | 'openai_responses' | 'openai_chat';

/** One kind of provider-bound state found in a request body. */
export type BoundStateKind =
  | 'signed_thinking'
  | 'encrypted_reasoning'
  | 'cache_control'
  | 'unsigned_thinking';

/** The kinds that are replay-bound to the provider that issued them. */
type IssuedKind = 'signed_thinking' | 'encrypted_reasoning';

/** What the gateway does with a hop that cannot carry the bound state. */
export type ContinuationPolicy = 'reject' | 'transform';

/** Where the bound state came from, when the gateway knows. */
export interface ContinuationOrigin {
  provider: string;
  /** The account label; undefined means the provider's only/default key. */
  account?: string;
  /**
   * The credential class that served it (client, configured, subscription;
   * Task 56): a client's own key belongs to another organization than the
   * operator's key. Undefined when not known.
   */
  credential?: string;
}

/** The hop the gateway is about to dispatch. */
export interface ContinuationTarget {
  provider: string;
  account?: string;
  /** True when the hop speaks the client's protocol (body sent as-is). */
  native: boolean;
  /** The credential class the hop is sent with (Task 56). */
  credential?: string;
}

/** The guard's verdict for one hop. */
export type ContinuationDecision =
  | {
      action: 'allow';
      /** Removals the hop must declare (cache_control on a translated hop). */
      transforms: string[];
      /** Bound state the gateway must strip from a native body. */
      strip: BoundStateKind[];
    }
  | { action: 'reject'; reason: string };

/** The provider whose own API issues each kind of replay-bound state. */
const HOME_PROVIDER: Record<IssuedKind, string> = {
  signed_thinking: 'anthropic',
  encrypted_reasoning: 'openai',
};

/** The `x-aipp-transform` entry declaring a removal. */
const DROP_TRANSFORM: Record<BoundStateKind, string> = {
  signed_thinking: 'thinking(dropped)',
  encrypted_reasoning: 'reasoning(dropped)',
  cache_control: 'cache_control(dropped)',
  unsigned_thinking: 'unsigned_thinking(dropped)',
};

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasCacheControl(value: unknown): boolean {
  return Array.isArray(value)
    ? value.some((b) => isObject(b) && 'cache_control' in b)
    : false;
}

/** A thinking block whose signature makes it replay-bound. */
function isSignedThinking(block: unknown): boolean {
  if (!isObject(block)) {
    return false;
  }
  if (block.type === 'redacted_thinking') {
    return true;
  }
  return (
    block.type === 'thinking' &&
    typeof block.signature === 'string' &&
    block.signature.length > 0
  );
}

/** A thinking block no provider signed (see the file comment). */
function isUnsignedThinking(block: unknown): boolean {
  return (
    isObject(block) &&
    block.type === 'thinking' &&
    !(typeof block.signature === 'string' && block.signature.length > 0)
  );
}

/**
 * The provider-bound state a request body carries, in a stable order.
 * Unknown shapes yield nothing: the guard never invents state.
 */
export function detectBoundState(
  surface: ContinuationSurface,
  body: unknown,
): BoundStateKind[] {
  if (!isObject(body)) {
    return [];
  }
  const found = new Set<BoundStateKind>();
  if (surface === 'anthropic_messages') {
    if (hasCacheControl(body.system) || hasCacheControl(body.tools)) {
      found.add('cache_control');
    }
    for (const message of Array.isArray(body.messages) ? body.messages : []) {
      if (!isObject(message) || !Array.isArray(message.content)) {
        continue;
      }
      if (hasCacheControl(message.content)) {
        found.add('cache_control');
      }
      if (
        message.role === 'assistant' &&
        message.content.some(isSignedThinking)
      ) {
        found.add('signed_thinking');
      }
      if (
        message.role === 'assistant' &&
        message.content.some(isUnsignedThinking)
      ) {
        found.add('unsigned_thinking');
      }
    }
  } else if (surface === 'openai_responses') {
    for (const item of Array.isArray(body.input) ? body.input : []) {
      if (
        isObject(item) &&
        item.type === 'reasoning' &&
        typeof item.encrypted_content === 'string' &&
        item.encrypted_content.length > 0
      ) {
        found.add('encrypted_reasoning');
      }
    }
  }
  const order: BoundStateKind[] = [
    'signed_thinking',
    'encrypted_reasoning',
    'cache_control',
    'unsigned_thinking',
  ];
  return order.filter((k) => found.has(k));
}

const accountOf = (account: string | undefined): string => account ?? 'default';

/**
 * Decide whether `target` may carry the bound state `kinds`.
 *
 * Replay-bound state (signed thinking, encrypted reasoning) is compatible
 * only with a native hop on the provider that issued it, and, when the
 * gateway knows the origin (the session's last served hop), on that same
 * account (undefined on both sides means the provider's default key).
 * Without a known origin the issuer is `issuers[kind]` when the caller can
 * name it (encrypted reasoning comes from whichever Responses provider the
 * conversation is routed to: OpenAI, or Bedrock for Ergo), else the kind's
 * home provider; any of its accounts is accepted, since the gateway cannot
 * tell them apart.
 *
 * An incompatible hop is rejected under `reject`. Under `transform` it is
 * allowed with the state removed: a translated hop drops it in translation,
 * a native hop has it stripped by the caller; both declare the removal.
 * `cache_control` is never a reason to reject: a translated hop drops it and
 * declares so. Unsigned thinking is never a reason to reject either: it is
 * valid nowhere, so every hop drops it (a translated hop in translation, a
 * native hop by the caller's strip) and declares so.
 */
export function checkContinuation(
  kinds: readonly BoundStateKind[],
  target: ContinuationTarget,
  origin: ContinuationOrigin | undefined,
  policy: ContinuationPolicy,
  issuers: Partial<Record<BoundStateKind, string>> = {},
): ContinuationDecision {
  const transforms: string[] = [];
  const strip: BoundStateKind[] = [];
  for (const kind of kinds) {
    if (kind === 'cache_control') {
      if (!target.native) {
        transforms.push(DROP_TRANSFORM.cache_control);
      }
      continue;
    }
    if (kind === 'unsigned_thinking') {
      transforms.push(DROP_TRANSFORM.unsigned_thinking);
      if (target.native) {
        strip.push(kind);
      }
      continue;
    }
    const issuer = origin?.provider ?? issuers[kind] ?? HOME_PROVIDER[kind];
    const compatible =
      target.native &&
      target.provider === issuer &&
      (origin === undefined ||
        (accountOf(origin.account) === accountOf(target.account) &&
          (origin.credential === undefined ||
            target.credential === undefined ||
            origin.credential === target.credential)));
    if (compatible) {
      continue;
    }
    if (policy === 'reject') {
      const from = origin
        ? `${origin.provider}${origin.account ? `/${origin.account}` : ''}` +
          (origin.credential ? ` (${origin.credential} key)` : '')
        : issuer;
      const to =
        `${target.provider}${target.account ? `/${target.account}` : ''}` +
        (origin?.credential && target.credential
          ? ` (${target.credential} key)`
          : '');
      return {
        action: 'reject',
        reason:
          `${kind.replace('_', ' ')} issued by ${from} cannot be replayed on ` +
          `${to}${target.native ? '' : ' (translated route)'}`,
      };
    }
    transforms.push(DROP_TRANSFORM[kind]);
    if (target.native) {
      strip.push(kind);
    }
  }
  return { action: 'allow', transforms, strip };
}

/**
 * Remove replay-bound state from a native body, returning a new body. Only
 * the kinds listed are removed; everything else is kept as sent.
 */
export function stripBoundState(
  surface: ContinuationSurface,
  body: Record<string, unknown>,
  kinds: readonly BoundStateKind[],
): Record<string, unknown> {
  if (
    surface === 'anthropic_messages' &&
    !kinds.includes('signed_thinking') &&
    kinds.includes('unsigned_thinking') &&
    Array.isArray(body.messages)
  ) {
    // Only the blocks nobody signed go; signed thinking stays valid here.
    return {
      ...body,
      messages: body.messages.flatMap((m: unknown) => {
        if (
          !isObject(m) ||
          m.role !== 'assistant' ||
          !Array.isArray(m.content) ||
          !m.content.some(isUnsignedThinking)
        ) {
          return [m];
        }
        const content = m.content.filter(
          (b: unknown) => !isUnsignedThinking(b),
        );
        // A turn that held nothing else would be sent empty, which
        // Anthropic rejects; it goes as a whole.
        return content.length > 0 ? [{ ...m, content }] : [];
      }),
    };
  }
  if (
    surface === 'anthropic_messages' &&
    kinds.includes('signed_thinking') &&
    Array.isArray(body.messages)
  ) {
    return {
      ...body,
      messages: body.messages.map((m: unknown) =>
        isObject(m) && m.role === 'assistant' && Array.isArray(m.content)
          ? {
              ...m,
              content: m.content.filter(
                (b: unknown) =>
                  !(
                    isObject(b) &&
                    (b.type === 'thinking' || b.type === 'redacted_thinking')
                  ),
              ),
            }
          : m,
      ),
    };
  }
  if (
    surface === 'openai_responses' &&
    kinds.includes('encrypted_reasoning') &&
    Array.isArray(body.input)
  ) {
    return {
      ...body,
      input: body.input.filter(
        (i: unknown) => !(isObject(i) && i.type === 'reasoning'),
      ),
    };
  }
  return body;
}

/** The actionable client message for a refused continuation. */
export function continuationMessage(reasons: readonly string[]): string {
  return (
    `No route can carry this conversation's provider-bound state: ` +
    `${reasons.join('; ')}. Continue on the original provider and account, ` +
    `start a new conversation, or set routing.continuation.onBoundState to ` +
    `"transform" to let aipp drop the state and declare it in x-aipp-transform.`
  );
}
