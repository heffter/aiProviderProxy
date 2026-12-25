/**
 * Deciding where a request goes (Task 108; moved out of the Gateway class
 * unchanged).
 *
 * From the requested model, the routing configuration and the request's
 * session: the route and its fallbacks, the session pin, what a hop may
 * carry (credential, bound state), whether a hop is eligible, the budget
 * downgrade, and the dynamic choice for a subscription session (shadow
 * record and live overflow). Nothing here talks to a provider.
 */

import {
  type BoundStateKind,
  type ContinuationDecision,
  type ContinuationOrigin,
  type ContinuationSurface,
  checkContinuation,
  detectBoundState,
} from '../routing/continuation.js';
import {
  type BudgetDowngradeState,
  type ContinuationGuard,
  type GatewayDeps,
  type RequestSession,
  type RoutingHop,
} from './server.js';
import {
  CLAUDE_PLATFORMS,
  platformModelId,
  resolveModel,
} from '../models/index.js';
import {
  type Candidate,
  type DynamicDecision,
  type QualityEntry,
  chooseDynamic,
  downshiftOf,
  qualityTable,
  windowPressure,
} from '../routing/dynamic.js';
import {
  type ClientCredentialKind,
  type CredentialMode,
  DEFAULT_CREDENTIAL_MODE,
  classifyClientCredential,
  type HopRoute,
  headersForHop,
  planReplacement,
} from './credential-policy.js';
import { type Complexity, type RequestSignals } from '../routing/complexity.js';
import {
  type CredentialClass,
  type EligibilityDecision,
  checkEligibility,
  isDispatchable,
} from '../routing/eligibility.js';
import {
  DEFAULT_DOWNGRADE_MAPPING,
  type DowngradeResult,
  type RoutingDecision,
  type RoutingPolicy,
  checkDowngrade,
  classifyComplexity,
  loadPolicyFile,
  planRoute,
  requestMessages,
  requiredCapabilitiesFor,
  resolvePolicy,
} from '../routing/index.js';
import { lacksCapability } from '../routing/engine.js';
import { modelAliasNotice, type ResolvedModel } from '../models/aliases.js';
import type { CapabilityName } from '../models/capabilities.js';
import type { Config } from '../config/index.js';
import { isLoopbackHost } from '../config/loader.js';
import { type ModelRegistry } from '../models/registry.js';
import {
  type OverflowDecision,
  PROBE_MAX_TOKENS,
  inCanary,
} from '../routing/overflow.js';
import {
  policyVersion,
  PINNING_MODES,
  SessionBindingStore,
  originKey,
  sessionKey,
} from '../routing/session.js';
import {
  PROJECT_HEADER,
  awsDataRegion,
  checkDataRegion,
  projectFromHeader,
} from '../routing/data-region.js';
import { loadCatalogue } from '../models/shipped.js';
import { registryFromCatalogue } from '../models/catalogue.js';
import { requestFeatures } from '../routing/request-features.js';
import { checkContentUse } from '../routing/content-use.js';
import { estimateInputTokens } from '../ops/budget/liability.js';
import { finiteOrNull, type ShadowRecord } from '../routing/dynamic-shadow.js';
import { requestSignals } from '../routing/request-signals.js';
import { header } from './request-util.js';
import {
  findingText,
  redactSecrets,
  scanSecrets,
  secretAction,
  type SecretAction,
  type SecretFinding,
} from '../routing/secret-scan.js';
import {
  ROUTABLE_CLASSES,
  classOutcome,
  classifySession,
  quickClass,
  type ClassOutcome,
  type RoutableClass,
  type SessionClass,
} from '../routing/session-class.js';
import {
  OVERRIDE_HEADERS,
  OVERRIDE_SCOPE_HEADER,
  SessionOverrideStore,
  readOverrides,
  type RequestOverrides,
} from './request-overrides.js';
import { ratesFor } from '../ops/pricing/snapshot.js';
import { credentialFingerprint } from '../ops/cache/index.js';

/** An issuer no hop matches: the bound state is incompatible everywhere. */
const UNKNOWN_ISSUER = '(unknown issuer)';

/** What a client says about itself, which policy rules may match on. */
const FINGERPRINT_HEADER = 'x-aipp-agent-fingerprint';
const AGENT_HEADER = 'x-aipp-agent';
const TASK_TYPE_HEADER = 'x-aipp-task-type';
const POLICY_HEADERS = [FINGERPRINT_HEADER, AGENT_HEADER, TASK_TYPE_HEADER];

/** Whether a request is one of Claude Code's probes of the subscription. */
function isProbe(raw: unknown): boolean {
  const maxTokens = (raw as { max_tokens?: unknown } | null)?.max_tokens;
  return typeof maxTokens === 'number' && maxTokens < PROBE_MAX_TOKENS;
}

/** Where a Claude subscription token may go. */
const ANTHROPIC_ORIGIN = 'https://api.anthropic.com';

/**
 * The account a subscription response belongs to (Task 67): a one-way
 * fingerprint of the client's credential, so readings from two accounts are
 * kept apart without the credential ever being stored.
 */
export function subscriptionAccount(headers: Record<string, string>): string {
  const credential =
    header(headers, 'authorization') ?? header(headers, 'x-api-key') ?? '';
  return credentialFingerprint(`subscription:${credential}`).slice(0, 16);
}

/** Plans routes and answers per-hop routing questions. */
export class RoutePlanner {
  private readonly deps: GatewayDeps;
  private readonly modelRegistry: ModelRegistry;
  /**
   * Alias notices by the request's header object (Task 109): the planner is
   * where the name is resolved, the entry point is where every answer of
   * every surface passes, and the header object is what both hold.
   */
  private readonly aliasNotices = new WeakMap<object, string>();
  /** The overrides of a request, by its headers object (Task 119). */
  private readonly overrides = new WeakMap<object, RequestOverrides>();
  /** Routing settings of a local key's preset, by the headers object. */
  private readonly keyRouting = new WeakMap<object, Config['routing']>();
  private readonly sessionOverrides: SessionOverrideStore;

  /** The alias notice of a planned request, see {@link modelAliasNotice}. */
  aliasNoticeFor(headers: object): string | undefined {
    return this.aliasNotices.get(headers);
  }

  /**
   * Whether a model has a capability, by its catalogue record (Task 109).
   * A record that says nothing, or no record, leaves it to `otherwise`:
   * what the provider's adapter says of its models in general.
   */
  modelCapable(
    provider: string,
    model: string,
    capability: CapabilityName,
    otherwise: boolean,
  ): boolean {
    const state = this.modelRegistry.find(provider, model)?.capabilities[
      capability
    ];
    if (state === 'supported' || state === 'conditional') {
      return true;
    }
    return state === 'unsupported' ? false : otherwise;
  }
  private readonly routingPolicy: RoutingPolicy | null;
  /** Session pins and last-served hops (Task 38). */
  private readonly sessions: SessionBindingStore;
  /** By the preset in force; the empty name stands for none. */
  private readonly cachedPolicyVersions = new Map<string, string>();

  constructor(deps: GatewayDeps) {
    this.deps = deps;
    this.modelRegistry =
      deps.modelRegistry ??
      // Without a registry from the runtime (which adds the refreshed
      // file), the shipped catalogue plus the owner's records.
      registryFromCatalogue(
        loadCatalogue({ overrides: deps.config.models.catalogue.overrides }),
      );
    // Load the agent-routing policy only when enforcement is on and none was
    // injected. A missing/invalid file yields null (enforcement is inert).
    this.routingPolicy =
      deps.routingPolicy !== undefined
        ? deps.routingPolicy
        : deps.config.routing.policy.enforce
          ? loadPolicyFile()
          : null;
    const sessionCfg = deps.config.routing.session;
    this.sessions = new SessionBindingStore({
      ttlMs: (sessionCfg?.ttlMinutes ?? 120) * 60_000,
      // A session holds a binding plus its origin record (Task 55).
      maxEntries: 2 * (sessionCfg?.maxSessions ?? 2000),
      now: deps.now,
    });
    this.sessionOverrides = new SessionOverrideStore({
      ttlMs: (sessionCfg?.ttlMinutes ?? 120) * 60_000,
      maxEntries: sessionCfg?.maxSessions ?? 2000,
      now: deps.now ?? Date.now,
    });
  }

  /**
   * Read, check and remove the override headers of a request (Task 119).
   * Overrides kept for the request's session apply when it sends none.
   *
   * @param bodyModel The model the request body names; asked for only
   *   when a model override has to be checked against it.
   * @param client The local key of the request (Task 142). Kept overrides
   *   are its own, and a model it may not use is not kept: the refusal that
   *   follows would otherwise repeat for every later request of the session.
   * @returns The headers to go on with, or the reason the request is
   *   refused.
   */
  takeOverrides(
    headers: Record<string, string>,
    bodyModel: () => string | undefined,
    client?: { label: string; allows: (model: string) => boolean },
  ): { headers: Record<string, string> } | { error: string } {
    const reading = readOverrides(
      headers,
      this.deps.config.routing.requestOverrides,
    );
    if (!reading.ok) {
      return { error: reading.error };
    }
    const sessionId = RoutePlanner.sessionIdOf(reading.headers);
    if (reading.remember && !sessionId) {
      return {
        error: `${OVERRIDE_SCOPE_HEADER}: session needs a session id header`,
      };
    }
    const kept = sessionId && `${client?.label ?? ''}\n${sessionId}`;
    let overrides =
      reading.overrides ?? (kept ? this.sessionOverrides.get(kept) : undefined);
    if (overrides?.model !== undefined) {
      const problem = this.modelOverrideProblem(
        overrides.model,
        bodyModel(),
        reading.headers,
      );
      if (problem) {
        return { error: problem };
      }
    }
    const wanted = reading.overrides?.model;
    if (client) {
      this.keyModels.set(reading.headers, client.allows);
    }
    if (
      reading.overrides &&
      reading.remember &&
      kept &&
      (wanted === undefined || !client || client.allows(wanted))
    ) {
      this.sessionOverrides.remember(kept, reading.overrides);
      overrides = { ...reading.overrides, scope: 'session' };
    }
    if (overrides) {
      this.overrides.set(reading.headers, overrides);
    }
    return { headers: reading.headers };
  }

  /**
   * Route a request with the preset its local key names (Task 136).
   * @returns False when the configuration has no such preset.
   */
  usePreset(headers: object, name: string): boolean {
    const routing = this.deps.presetRouting?.(name);
    if (!routing) {
      return false;
    }
    this.keyRouting.set(headers, routing);
    return true;
  }

  /** Which models a request's local key allows (Task 142). */
  private readonly keyModels = new WeakMap<
    object,
    (model: string) => boolean
  >();

  /** The routing settings for a request: its key's preset, or the general. */
  routingFor(headers?: object): Config['routing'] {
    return (
      (headers && this.keyRouting.get(headers)) ?? this.deps.config.routing
    );
  }

  /** The overrides in force for a request, by its headers object. */
  overridesFor(headers: object): RequestOverrides | undefined {
    return this.overrides.get(headers);
  }

  /**
   * Why a model override cannot be honoured, if it cannot. A request on a
   * subscription credential stays with its provider: a header must not
   * move subscription traffic onto an API key.
   */
  private modelOverrideProblem(
    model: string,
    bodyModel: string | undefined,
    headers: Record<string, string>,
  ): string | undefined {
    const target = this.resolve(model);
    if (!target) {
      return `Unknown model "${model}" in ${OVERRIDE_HEADERS.model}`;
    }
    const kind = classifyClientCredential(headers);
    if (kind === 'anthropic-subscription' || kind === 'chatgpt') {
      const asked = bodyModel ? this.resolve(bodyModel) : null;
      if (asked?.provider !== target.provider) {
        return (
          `${OVERRIDE_HEADERS.model} cannot move a subscription request to ` +
          `another provider (${target.provider})`
        );
      }
    }
    return undefined;
  }

  /** The session id a client sent, if any (Task 38). */
  static sessionIdOf(headers: Record<string, string>): string | undefined {
    return (
      header(headers, 'x-aipp-session-id') ??
      header(headers, 'x-claude-code-session-id') ??
      // Codex CLI (observed with 0.114.0); Task 55.
      header(headers, 'session_id')
    );
  }

  /**
   * What the secret scan does with a hop (Task 120). `allow`, meaning
   * no scan, for the provider the client addressed and for any hop on a
   * subscription: the scan is for requests that leave for another
   * provider on the operator's key.
   */
  secretScanAction(
    route: RoutingDecision,
    provider: string,
    credential: CredentialClass,
  ): SecretAction {
    const settings = this.deps.config.routing.secretScan;
    if (
      credential === 'subscription' ||
      provider === this.requestedProvider(route)
    ) {
      return 'allow';
    }
    return secretAction(settings, provider);
  }

  /** The key-shaped strings in a body: rule and count only. */
  scanSecrets(body: string): SecretFinding[] {
    return scanSecrets(body, this.deps.config.routing.secretScan);
  }

  /** The body with its key-shaped strings replaced by markers. */
  redactSecrets(body: string): { text: string; findings: SecretFinding[] } {
    return redactSecrets(body, this.deps.config.routing.secretScan);
  }

  /** Why a hop is skipped when its provider refuses requests with secrets. */
  static secretRefusal(provider: string, findings: SecretFinding[]): string {
    return (
      `the request holds key-shaped text (${findingText(findings)}) and ` +
      `${provider} is set to refuse it (routing.secretScan)`
    );
  }

  /** Record what the scan found in a request and what was done about it. */
  recordSecretScan(
    requestId: string,
    hop: { provider: string; model: string },
    action: Exclude<SecretAction, 'allow'>,
    findings: SecretFinding[],
    chars: number,
  ): void {
    this.deps.secretScans?.record({
      ts: new Date(this.deps.now?.() ?? Date.now()).toISOString(),
      requestId,
      provider: hop.provider,
      model: hop.model,
      action,
      findings,
      chars,
    });
  }

  /**
   * The session class of a Messages request and what its class route
   * would do (Task 119). Undefined when session classes are off.
   */
  sessionClassOf(
    raw: unknown,
    planned: { provider: string; model: string },
    subscription: boolean,
  ):
    | {
        class: SessionClass;
        why: string;
        outcome: ClassOutcome;
        route?: string;
      }
    | undefined {
    const settings = this.deps.config.routing.sessionClasses;
    if (settings.mode === 'off') {
      return undefined;
    }
    const body = (raw ?? {}) as Record<string, unknown>;
    const classed = classifySession(
      body,
      () => estimateInputTokens(body),
      settings,
    );
    return {
      ...classed,
      ...this.classRoute(classed.class, planned, subscription),
    };
  }

  /** What the route configured for a class would do to a request. */
  private classRoute(
    sessionClass: SessionClass,
    planned: { provider: string; model: string },
    subscription: boolean,
  ): { outcome: ClassOutcome; route?: string } {
    const routes = this.deps.config.routing.sessionClasses.routes;
    const { outcome, target } = classOutcome(
      (ROUTABLE_CLASSES as readonly string[]).includes(sessionClass)
        ? routes[sessionClass as RoutableClass]
        : undefined,
      (name) => this.resolve(name),
      planned,
      subscription,
    );
    return {
      outcome,
      ...(target ? { route: `${target.provider}/${target.model}` } : {}),
    };
  }

  /**
   * Record, once per session and class, what a class route would have
   * done (Task 119, shadow mode). Nothing is moved. A session's main
   * conversation is classed at its first request and not again.
   */
  recordSessionClass(
    raw: unknown,
    headers: Record<string, string>,
    requestedModel: string,
    planned: { provider: string; model: string },
    subscription: boolean,
  ): void {
    const recorder = this.deps.sessionClasses;
    const settings = this.deps.config.routing.sessionClasses;
    const sessionId = RoutePlanner.sessionIdOf(headers);
    if (!recorder || settings.mode === 'off' || !sessionId) {
      return;
    }
    try {
      const body = (raw ?? {}) as Record<string, unknown>;
      const quick = quickClass(body, settings);
      if (
        quick
          ? recorder.has(sessionId, quick.class)
          : recorder.hasConversation(sessionId)
      ) {
        return;
      }
      // The token estimate is made only here, once per session.
      const classed =
        quick ??
        classifySession(body, () => estimateInputTokens(body), settings);
      recorder.record({
        ts: new Date(this.deps.now?.() ?? Date.now()).toISOString(),
        sessionId,
        class: classed.class,
        why: classed.why,
        requested: requestedModel,
        planned: `${planned.provider}/${planned.model}`,
        subscription,
        ...this.classRoute(classed.class, planned, subscription),
      });
    } catch {
      // Shadow mode is an observation; it must never fail a request.
    }
  }

  /**
   * The configuration was replaced while running (Task 115). The version
   * session pins are checked against is worked out again, so a pin taken
   * under the old routing settings is discarded at the session's next
   * request instead of living on (found with Task 119).
   */
  configChanged(): void {
    this.cachedPolicyVersions.clear();
  }

  /** Routing configuration a session pin is valid under. */
  private policyVersion(routing: Config['routing']): string {
    const name = routing.preset ?? '';
    let version = this.cachedPolicyVersions.get(name);
    if (version === undefined) {
      version = policyVersion(
        routing,
        this.deps.config.models.overrides,
        this.routingPolicy,
      );
      this.cachedPolicyVersions.set(name, version);
    }
    return version;
  }

  /**
   * Look up the request's session binding (Task 38) and, in a pinning mode,
   * route the request to the session's pinned model. Hard policies win: a
   * matched routing-policy rule is never overridden by a pin, a pin to a
   * disabled provider is ignored, and eligibility is still checked per hop.
   * A pin taken under other routing configuration, or (with
   * breakOnCompaction) before a compaction, is discarded.
   */
  applySession(
    route: RoutingDecision,
    headers: Record<string, string>,
    surface: ContinuationSurface,
    requestedModel: string,
    messageCount: number,
    pinnable: boolean,
  ): RequestSession {
    const sessionId = RoutePlanner.sessionIdOf(headers);
    const routing = this.routingFor(headers);
    const canPin =
      pinnable &&
      PINNING_MODES.has(routing.mode) &&
      !route.policy.startsWith('policy:') &&
      // Task 119: a model named by the caller is not the session's pin.
      !route.override;
    const version = this.policyVersion(routing);
    const base: RequestSession = {
      policyVersion: version,
      surface,
      messageCount,
      canPin,
      planned: { provider: route.primary.provider, model: route.primary.model },
      routeReason: route.reason,
      pinned: false,
    };
    if (!sessionId) {
      return base;
    }
    const key = sessionKey(sessionId, surface, requestedModel);
    let binding = this.sessions.get(key);
    const breakOnCompaction =
      this.deps.config.routing.session?.breakOnCompaction ?? false;
    if (
      binding &&
      (binding.policyVersion !== version ||
        (breakOnCompaction && messageCount < binding.messageCount))
    ) {
      this.sessions.delete(key);
      binding = undefined;
    }
    // The session's last served hop, whatever model it asked for: a model
    // switch keeps the origin of the state it carries (Task 55).
    const oKey = originKey(sessionId, surface);
    const session: RequestSession = {
      ...base,
      key,
      originKey: oKey,
      binding,
      origin: this.sessions.get(oKey)?.lastServed ?? binding?.lastServed,
    };
    const pin = binding?.pin;
    const disabled = this.deps.registry.disabledIds?.();
    // Task 144: a turn that needs what the pinned model cannot do (an image,
    // say) goes its own way, by the rule that chose the pin; the pin stays for
    // the turns after it.
    const unable =
      pin !== undefined &&
      lacksCapability(
        this.modelRegistry.find(pin.provider, pin.model),
        route.requiredCapabilities ?? [],
      );
    if (pin && canPin && !unable && !disabled?.has(pin.provider)) {
      session.pinned = true;
      if (
        route.primary.provider !== pin.provider ||
        route.primary.model !== pin.model
      ) {
        route.fallbacks = route.fallbacks.filter(
          (f) => f.provider !== pin.provider || f.model !== pin.model,
        );
        route.primary = {
          ...route.primary,
          provider: pin.provider,
          model: pin.model,
          routedModel: pin.model,
        };
      }
      route.reason = `session pinned to ${pin.provider}/${pin.model} (${pin.reason})`;
    }
    return session;
  }

  /**
   * Remember where a session's turn was served (Task 38). The first served
   * turn in a pinning mode also takes the pin: the model routing chose for
   * it, not a reliability fallback that happened to serve it.
   */
  recordServed(
    session: RequestSession,
    hop: RoutingHop,
    credential?: CredentialClass,
  ): void {
    if (!session.key) {
      return;
    }
    const now = this.sessions.timestamp();
    const existing = session.binding;
    const pin =
      existing?.pin ??
      (session.canPin
        ? { ...session.planned, reason: session.routeReason }
        : undefined);
    const lastServed = {
      provider: hop.provider,
      ...(hop.accountLabel ? { account: hop.accountLabel } : {}),
      ...(credential ? { credential } : {}),
    };
    this.sessions.set(session.key, {
      ...(pin ? { pin } : {}),
      lastServed,
      surface: session.surface,
      policyVersion: session.policyVersion,
      messageCount: session.messageCount,
      createdAt: existing?.createdAt ?? now,
      lastUsedAt: now,
    });
    if (session.originKey) {
      this.sessions.set(session.originKey, {
        lastServed,
        surface: session.surface,
        policyVersion: session.policyVersion,
        messageCount: session.messageCount,
        createdAt: existing?.createdAt ?? now,
        lastUsedAt: now,
      });
    }
  }

  /** The request's provider-bound state and how the guard treats it. */
  continuationFor(
    surface: ContinuationSurface,
    body: unknown,
    origin: ContinuationOrigin | undefined,
    issuers: Partial<Record<BoundStateKind, string>> = {},
  ): ContinuationGuard {
    return {
      surface,
      kinds: detectBoundState(surface, body),
      origin,
      issuers,
      policy: this.deps.config.routing.continuation?.onBoundState ?? 'reject',
    };
  }

  /**
   * The continuation guard for a Responses request. With a known origin the
   * origin decides. Without one, encrypted reasoning is presumed to come from
   * the Responses provider the request is routed to (OpenAI, or Bedrock for
   * Ergo, Task 39) when OpenAI is the only possible issuer. When Bedrock is
   * usable as well the issuer cannot be told, so the reasoning is stripped
   * and declared on every hop, whatever onBoundState says: neither forwarded
   * on a guess nor refused (owner decision, Task 61.1).
   */
  responsesGuard(
    body: unknown,
    origin: ContinuationOrigin | undefined,
    primaryProvider: string,
  ): ContinuationGuard {
    const native = this.speaks(primaryProvider, 'openai_responses');
    const guard = this.continuationFor(
      'openai_responses',
      body,
      origin,
      native ? { encrypted_reasoning: primaryProvider } : {},
    );
    if (
      origin === undefined &&
      guard.kinds.includes('encrypted_reasoning') &&
      this.reasoningIssuerAmbiguous()
    ) {
      return {
        ...guard,
        issuers: { encrypted_reasoning: UNKNOWN_ISSUER },
        policy: 'transform',
      };
    }
    return guard;
  }

  /**
   * Whether more than one provider could have issued encrypted reasoning:
   * OpenAI always can (a client may bring its own key), and any other
   * enabled, keyed provider that speaks Responses natively (Bedrock).
   */
  private reasoningIssuerAmbiguous(): boolean {
    const disabled = this.deps.registry.disabledIds?.();
    return (this.deps.registry.ids?.() ?? []).some(
      (id) =>
        id !== 'openai' &&
        !disabled?.has(id) &&
        this.deps.registry.hasKey?.(id) === true &&
        this.speaks(id, 'openai_responses'),
    );
  }

  /** The guard's verdict for one hop (Task 38). */
  continuationCheck(
    guard: ContinuationGuard,
    hop: RoutingHop,
    native: boolean,
    credential?: CredentialClass,
  ): ContinuationDecision {
    if (guard.kinds.length === 0) {
      return { action: 'allow', transforms: [], strip: [] };
    }
    return checkContinuation(
      guard.kinds,
      {
        provider: hop.provider,
        account: hop.accountLabel,
        native,
        ...(credential ? { credential } : {}),
      },
      guard.origin,
      guard.policy,
      guard.issuers,
    );
  }

  /** Whether `provider`'s adapter speaks `protocol` natively. */
  speaks(provider: string, protocol: string): boolean {
    try {
      return (
        this.deps.registry.get(provider).upstreamProtocols as readonly string[]
      ).includes(protocol);
    } catch {
      return false;
    }
  }

  /**
   * Drop the hops that cannot carry the request's bound state before any is
   * dispatched, so a failure can never fall back onto one (Task 38). A
   * removed primary hands over to the next admissible hop as a fallback.
   */
  admissibleQueue(
    guard: ContinuationGuard,
    hops: RoutingHop[],
    native: (provider: string) => boolean,
    exclusions: string[],
    credentialOf?: (hop: RoutingHop, primary: boolean) => CredentialClass,
    /** Another reason to keep a hop out, as the text to report (Task 97). */
    unfit?: (hop: RoutingHop) => string | undefined,
  ): RoutingHop[] {
    const kept: RoutingHop[] = [];
    for (const [i, hop] of hops.entries()) {
      const reason = unfit?.(hop);
      if (reason !== undefined) {
        exclusions.push(reason);
        continue;
      }
      // Only the first hop dispatched may carry the client's key (Task 33).
      const decision = this.continuationCheck(
        guard,
        hop,
        native(hop.provider),
        credentialOf?.(hop, i === 0),
      );
      if (decision.action === 'reject') {
        exclusions.push(decision.reason);
      } else {
        kept.push(hop);
      }
    }
    if (kept.length > 0 && kept[0] !== hops[0]) {
      kept[0] = {
        ...kept[0],
        fallbackFrom: kept[0].fallbackFrom ?? hops[0].model,
        fallbackTrigger: kept[0].fallbackTrigger ?? 'eligibility',
      };
    }
    return kept;
  }

  /**
   * Keep a session on the account that served its last turn, so its bound
   * state stays valid and the provider's prompt cache stays warm.
   */
  stickyAccount(hop: RoutingHop, origin: ContinuationOrigin | undefined): void {
    if (
      origin?.account &&
      origin.provider === hop.provider &&
      this.accountsFor(hop.provider).includes(origin.account)
    ) {
      hop.accountLabel = origin.account;
    }
  }

  /** `providers.<id>.credentialMode`, or the default (Task 33). */
  private credentialMode(provider: string): CredentialMode {
    // Task 141: an adapter that never forwards a client's key sends the
    // configured one, whatever the client put in its headers.
    if (
      this.deps.registry.has(provider) &&
      !this.deps.registry.get(provider).authModes.includes('header_passthrough')
    ) {
      return 'configured';
    }
    return this.explicitCredentialMode(provider) ?? DEFAULT_CREDENTIAL_MODE;
  }

  /** The `credentialMode` the configuration sets, if it sets one. */
  private explicitCredentialMode(provider: string): CredentialMode | undefined {
    return (
      this.deps.config.providers as Record<
        string,
        { credentialMode?: CredentialMode } | undefined
      >
    )[provider]?.credentialMode;
  }

  /**
   * Whether a provider's base URL is Anthropic's own or on this machine
   * (Task 141): the only places a subscription token may go.
   */
  private vendorOrigin(provider: string): boolean {
    const baseUrl = (
      this.deps.config.providers as Record<
        string,
        { baseUrl?: string } | undefined
      >
    )[provider]?.baseUrl;
    if (provider !== 'anthropic' || !baseUrl) {
      return true;
    }
    const url = new URL(baseUrl);
    return (
      url.origin === ANTHROPIC_ORIGIN ||
      isLoopbackHost(url.hostname.replace(/^\[|\]$/g, ''))
    );
  }

  /**
   * The data region of the AWS Region Bedrock is called in (Task 142): the
   * address the adapter uses, whether config or environment set it.
   */
  private homeRegion(provider: string): string | undefined {
    if (provider !== 'bedrock' || !this.deps.registry.has(provider)) {
      return undefined;
    }
    const { registry } = this.deps;
    const url = registry.get(provider).resolveBaseUrl();
    return awsDataRegion(/bedrock-runtime\.([a-z0-9-]+)\./.exec(url)?.[1]);
  }

  /** Why this hop may not stand in for the client's plan (Task 141). */
  planReplacement(
    kind: ClientCredentialKind,
    credentialClass: CredentialClass,
    hop: { provider: string; fallbackTrigger?: string },
  ): string | undefined {
    return planReplacement(
      kind,
      credentialClass,
      hop,
      this.explicitCredentialMode(hop.provider),
    );
  }

  /**
   * The provider of the model the client named, from the built-in catalogue
   * only: an operator override or alias says where aipp sends the request,
   * not whose key the client holds (Task 54.2).
   */
  requestedProvider(route: RoutingDecision): string | undefined {
    // Task 141: the body's model, not the one an `x-aipp-model` header put
    // in its place. The key belongs to the vendor the body names.
    return resolveModel(route.clientModel ?? route.requestedModel, {
      providers: this.customProviders,
    })?.provider;
  }

  /**
   * Resolve a model name the way every part of the gateway must: with the
   * configured overrides and the providers the configuration defines
   * (Task 114), so `<id>/<model>` names one of them.
   */
  resolve(
    name: string,
    options: { warn?: (message: string) => void } = {},
  ): ResolvedModel | null {
    return resolveModel(name, {
      overrides: this.deps.config.models.overrides,
      providers: this.customProviders,
      ...options,
    });
  }

  /** Provider ids the configuration defines; empty for none. */
  private get customProviders(): ReadonlySet<string> | undefined {
    return this.deps.registry.customIds?.();
  }

  /**
   * Headers for one upstream hop with the client-credential policy applied,
   * and the credential class the attempt records (Task 33).
   */
  hopHeaders(
    headers: Record<string, string>,
    kind: ClientCredentialKind,
    hop: HopRoute,
  ): ReturnType<typeof headersForHop> {
    return headersForHop(
      headers,
      kind,
      { ...hop, vendorOrigin: this.vendorOrigin(hop.provider) },
      this.credentialMode(hop.provider),
    );
  }

  /**
   * The eligibility of one hop's (provider, account, credential) tuple
   * (Task 34). Checked before every dispatch; only `allowed` is sent.
   */
  hopEligibility(
    provider: string,
    accountLabel: string | undefined,
    credential: CredentialClass,
    model: string,
    headers: Record<string, string>,
  ): EligibilityDecision {
    const decision = checkEligibility(this.deps.config.routing.eligibility, {
      provider,
      account: accountLabel ?? 'default',
      credential,
    });
    if (!isDispatchable(decision)) {
      return decision;
    }
    // Task 80: session content goes only where the provider does not train
    // on it; `unknown` is refused like `training`.
    const contentUse = checkContentUse(this.deps.config.routing.contentUse, {
      provider,
      account: accountLabel ?? 'default',
      credential,
    });
    if (!contentUse.allowed) {
      return { status: 'disallowed', reason: contentUse.reason };
    }
    // Task 69: the hop's data region must be allowed for the request's
    // project; refused hops join the eligibility exclusions like any other.
    const region = checkDataRegion(this.deps.config.routing.dataRegion, {
      provider,
      model,
      home: this.homeRegion(provider),
      project: projectFromHeader(header(headers, PROJECT_HEADER)),
    });
    if (!region.allowed) {
      return { status: 'disallowed', reason: region.reason };
    }
    // Task 77: provider limits bound API spend only; a subscription hop
    // costs nothing extra and has its own windows.
    if (credential !== 'subscription') {
      const limit = this.deps.providerLimits?.check(provider, model);
      if (limit && !limit.allowed) {
        return { status: 'disallowed', reason: limit.reason ?? 'limits' };
      }
    }
    return decision;
  }

  planRouteFor(
    requestedModel: string,
    raw: unknown,
    warn?: (message: string) => void,
    headers?: Record<string, string>,
    /**
     * Pin the route (Task 33, subscription passthrough): resolve the requested
     * model only, with no complexity, cascade, cross-provider or policy
     * rewrite, and no fallbacks.
     */
    pin = false,
  ): RoutingDecision | null {
    const body = (raw ?? {}) as Record<string, unknown>;
    const messages = requestMessages(body);
    const signals = requestSignals(body, estimateInputTokens);
    // Task 119: a model the caller named in a header replaces the one in
    // the body, and routing does not rewrite it.
    const asked = headers ? this.overrides.get(headers) : undefined;
    const named = asked?.model !== undefined;
    const clientModel = requestedModel;
    if (asked?.model !== undefined) {
      requestedModel = asked.model;
    }
    if (headers) {
      const notice = modelAliasNotice(
        requestedModel,
        this.resolve(requestedModel),
      );
      if (notice) {
        this.aliasNotices.set(headers, notice);
      }
    }
    const routing = this.routingFor(headers);
    const required = requiredCapabilitiesFor(requestFeatures(body));
    const decision = planRoute(
      {
        requestedModel,
        messages,
        signals,
        // Task 109: images, documents and a JSON schema count too.
        requiredCapabilities: required,
      },
      {
        routing:
          pin || named
            ? {
                ...routing,
                mode: 'passthrough',
                crossProviderCascade: {
                  ...routing.crossProviderCascade,
                  enabled: false,
                },
              }
            : routing,
        overrides: this.deps.config.models.overrides,
        registry: this.modelRegistry,
        // The engine resolves cascade, complexity and fallback entries
        // itself; it must know the config-defined providers too.
        resolve: (name, options) =>
          resolveModel(name, {
            ...options,
            providers: this.customProviders,
          }),
        warn,
        disabledProviders: this.deps.registry.disabledIds?.(),
      },
    );
    if (decision) {
      decision.requiredCapabilities = required;
    }
    if (decision && named) {
      decision.clientModel = clientModel;
      decision.override = true;
      decision.policy = 'override';
      decision.reason = `named in ${OVERRIDE_HEADERS.model}`;
    }
    if (decision && asked?.noFallback) {
      decision.fallbacks = [];
    }
    if (decision && pin) {
      decision.fallbacks = [];
      decision.neverDowngrade = true;
      return decision;
    }
    if (decision && !named && this.deps.config.routing.policy.enforce) {
      this.enforcePolicy(decision, messages, signals, headers ?? {});
    }
    return decision;
  }

  /**
   * Apply the agent-routing policy to a decision in place (FR-ROUTE-007/015).
   * A matching rule overrides the primary selection and records the policy name
   * and reason; a `neverDowngrade` rule blocks any later budget downgrade. Agent
   * identity and task type come from request headers. Inert when no policy is
   * loaded or no rule matches.
   */
  private enforcePolicy(
    decision: RoutingDecision,
    messages: Array<{ role: string; text: string }>,
    signals: RequestSignals,
    headers: Record<string, string>,
  ): void {
    if (!this.routingPolicy) {
      return;
    }
    const candidateModel = `${decision.primary.provider}/${decision.primary.model}`;
    const complexity =
      decision.complexity ??
      classifyComplexity(messages, {
        settings: this.routingFor(headers).classifier,
        signals,
      }).complexity;
    const resolution = resolvePolicy(
      this.routingPolicy,
      header(headers, FINGERPRINT_HEADER),
      header(headers, AGENT_HEADER),
      header(headers, TASK_TYPE_HEADER) ?? 'general',
      complexity,
      candidateModel,
    );
    decision.neverDowngrade = resolution.neverDowngrade;
    if (resolution.model === candidateModel) {
      return;
    }
    const resolved = this.resolve(resolution.model);
    if (!resolved) {
      return; // unknown policy target: leave the mode selection untouched
    }
    // Task 142: routing may leave a key's model list, a client may not. A
    // rule chosen by what the client calls itself is the client's choice.
    const allows = this.keyModels.get(headers);
    if (
      allows &&
      POLICY_HEADERS.some((name) => header(headers, name) !== undefined) &&
      !allows(resolved.model) &&
      !allows(`${resolved.provider}/${resolved.model}`)
    ) {
      return;
    }
    decision.primary = {
      provider: resolved.provider,
      model: resolved.model,
      routedModel: resolved.model,
    };
    decision.policy = `policy:${resolution.resolvedBy}`;
    decision.reason = resolution.reason;
  }

  /**
   * The Messages route (Task 33): a subscription token pins it to the
   * requested Anthropic model, with no rewrite and no fallback (D-012).
   * Shared by the request path and policy explain (Task 58).
   */
  planMessagesRoute(
    model: string,
    raw: unknown,
    headers: Record<string, string>,
    kind: ClientCredentialKind,
  ): { route: RoutingDecision; pinned: boolean } | null {
    if (kind === 'anthropic-subscription') {
      const pinnedRoute = this.planRouteFor(
        model,
        raw,
        undefined,
        headers,
        true,
      );
      if (pinnedRoute?.primary.provider === 'anthropic') {
        return { route: pinnedRoute, pinned: true };
      }
    }
    const route = this.planRouteFor(model, raw, undefined, headers);
    return route ? { route, pinned: false } : null;
  }

  /**
   * Where dynamic routing would send a Messages request (Tasks 68, 73): the
   * candidates are the rated models with a price, a key, an allowed data
   * region and a `no-training` record; the subscription is priced by its
   * window pressure. Shared by shadow and live mode so they cannot drift.
   *
   * @param requested The planned `provider/model`.
   * @param subscription Whether it is pinned to the client's subscription.
   */
  private decideDynamic(
    raw: unknown,
    headers: Record<string, string>,
    requested: string,
    subscription: boolean,
  ): {
    decision: DynamicDecision;
    complexity: Complexity;
    inputTokens: number;
    /** The verdict of the classifier mode that is not in effect. */
    classifierOther: NonNullable<ShadowRecord['classifierOther']>;
  } {
    const cfg = this.deps.config.routing.dynamic;
    const snapshot = this.deps.pricing?.current();
    const body = (raw ?? {}) as Record<string, unknown>;
    const messages = requestMessages(body);
    const priced = (id: string) => {
      const slash = id.indexOf('/');
      return snapshot
        ? ratesFor(snapshot, id.slice(0, slash), id.slice(slash + 1))
        : undefined;
    };
    const candidates: Candidate[] = [];
    const table = qualityTable(cfg.qualityTiers);
    // Task 107: the requested Claude model on Bedrock and on Vertex. It is
    // the same model, so it takes the rating of the requested one.
    const twins = new Map<string, QualityEntry>();
    const requestedQuality = table[requested];
    if (requested.startsWith('anthropic/') && requestedQuality) {
      const model = requested.slice('anthropic/'.length);
      for (const platform of CLAUDE_PLATFORMS) {
        const entry = this.deps.config.providers[platform];
        const id = `${platform}/${platformModelId(platform, model, {
          bedrockProfile: this.deps.config.providers.bedrock?.inferenceProfile,
          models: entry?.models,
        })}`;
        if (!(id in table)) {
          twins.set(id, requestedQuality);
        }
      }
    }
    // Task 109: a candidate must be shown by the catalogue to serve what
    // the request carries. One the catalogue does not hold is never
    // proposed, whatever the request carries: a model that left its
    // provider's list would otherwise be paid for and fail.
    const features = requestFeatures(body);
    const required = requiredCapabilitiesFor(features);
    for (const [id, quality] of [...Object.entries(table), ...twins]) {
      const provider = id.slice(0, id.indexOf('/'));
      const rates = priced(id);
      const record = this.modelRegistry.find(
        provider,
        id.slice(id.indexOf('/') + 1),
      );
      // Task 69/70: never propose a model outside the project's regions.
      const region = checkDataRegion(this.deps.config.routing.dataRegion, {
        provider,
        model: id.slice(id.indexOf('/') + 1),
        home: this.homeRegion(provider),
        project: projectFromHeader(header(headers, PROJECT_HEADER)),
      });
      // Task 80: overflow runs on aipp's configured keys, so a provider
      // that may train on content is never proposed.
      const contentUse = checkContentUse(this.deps.config.routing.contentUse, {
        provider,
        account: 'default',
        credential: 'configured',
      });
      if (
        rates &&
        region.allowed &&
        contentUse.allowed &&
        record !== undefined &&
        !lacksCapability(record, required) &&
        (this.deps.providerLimits?.check(
          provider,
          id.slice(id.indexOf('/') + 1),
        ).allowed ??
          true) &&
        this.deps.registry.has(provider) &&
        !this.deps.registry.disabledIds?.().has(provider) &&
        (this.deps.registry.hasKey?.(provider) ?? false)
      ) {
        candidates.push({
          id,
          quality,
          rates,
          ...(twins.has(id) ? { sameModel: true } : {}),
        });
      }
    }
    const account = subscriptionAccount(headers);
    const reading = this.deps.subscriptionWindows?.snapshotFor(account);
    // Task 77: subscriptions.claude may override the global limits.
    const own = this.deps.config.subscriptions.claude;
    const pressure = subscription
      ? windowPressure(
          reading,
          {
            softLimit: own?.softLimit ?? cfg.softLimit,
            hardLimit: own?.hardLimit ?? cfg.hardLimit,
          },
          Date.now(),
        )
      : { factor: 0 };
    const signals = requestSignals(body, estimateInputTokens);
    const classifier = this.routingFor(headers).classifier;
    const complexity = classifyComplexity(messages, {
      settings: classifier,
      signals,
    }).complexity;
    // Task 111: the other mode's verdict, for the shadow log only.
    const otherMode =
      classifier.mode === 'structural' ? 'keywords' : 'structural';
    const other = classifyComplexity(messages, {
      settings: { ...classifier, mode: otherMode },
      signals,
    });
    const inputTokens = estimateInputTokens(body);
    // The answer needs room in the window too: what the client allows the
    // model to write, or the expected size when it names no cap.
    const outputCap = Number(
      body.max_tokens ?? body.max_output_tokens ?? body.max_completion_tokens,
    );
    const decision = chooseDynamic(
      {
        complexity,
        requested,
        subscription,
        needsTools: features.tools,
        needsVision: features.vision,
        inputTokens,
        reservedOutputTokens:
          Number.isFinite(outputCap) && outputCap > 0
            ? outputCap
            : cfg.expectedOutputTokens,
        outputTokens: cfg.expectedOutputTokens,
        cachedShare: cfg.cachedShare,
        sessionTurns: cfg.sessionTurns,
      },
      priced(requested),
      candidates,
      pressure,
      cfg.preferSameModel,
    );
    return {
      decision,
      complexity,
      inputTokens,
      classifierOther: {
        mode: otherMode,
        complexity: other.complexity,
        score: other.score,
      },
    };
  }

  /**
   * Shadow mode (Task 68.2): on a session's first Messages request, work out
   * where dynamic routing would send it and append that to the shadow log.
   * Never changes the route and never throws.
   *
   * @param requested The planned `provider/model`.
   * @param subscription Whether it is pinned to the client's subscription.
   */
  recordDynamicShadow(
    raw: unknown,
    headers: Record<string, string>,
    requested: string,
    subscription: boolean,
  ): void {
    const recorder = this.deps.dynamicShadow;
    const sessionId = RoutePlanner.sessionIdOf(headers);
    if (
      !recorder ||
      !sessionId ||
      recorder.has(sessionId, requested) ||
      // Live mode never decides on a probe, so neither does this.
      isProbe(raw)
    ) {
      return;
    }
    try {
      const cfg = this.deps.config.routing.dynamic;
      const { decision, complexity, inputTokens, classifierOther } =
        this.decideDynamic(raw, headers, requested, subscription);
      recorder.record({
        ts: new Date().toISOString(),
        perModel: true,
        sessionId,
        surface: 'anthropic_messages',
        complexity,
        requested,
        subscription,
        choice: decision.choice,
        stay: decision.stay,
        floor: decision.floor,
        pressure: finiteOrNull(decision.pressure.factor),
        ...(decision.pressure.window
          ? { window: decision.pressure.window }
          : {}),
        reason: decision.reason,
        options: decision.options
          .slice(0, 5)
          .map((o) => ({ id: o.id, usd: finiteOrNull(o.usd) })),
        inputTokens,
        classifierOther,
        ...downshiftOf(cfg.downshift, requested, subscription, complexity),
      });
    } catch {
      // Shadow mode is an observation; it must never fail a request.
    }
  }

  /**
   * Live overflow (Task 73, D-012 amendment of 2026-12-16). A canary share of
   * new subscription sessions may move, once at their first real turn, to the
   * model dynamic routing chooses when it beats the window-priced
   * subscription. The decision is kept per session and requested model, so a
   * session never moves mid-way. The moved hop is marked `overflow`: not the
   * primary, so the credential policy strips the client's token and the
   * configured key is used; the token never leaves Anthropic.
   *
   * At the overflow cap new sessions stay on the subscription, and a session
   * already moved is refused (moving it back would be a mid-session move).
   *
   * @param requested The planned primary (the requested Anthropic model).
   * @param subscription Whether the request is pinned to the subscription.
   * @param carries Whether a hop can carry the conversation's bound state.
   * @returns The hop to use as primary, a refusal, or neither (unchanged).
   */
  liveOverflow(
    raw: unknown,
    headers: Record<string, string>,
    requested: { provider: string; model: string },
    subscription: boolean,
    carries: (hop: RoutingHop) => boolean,
  ): { hop?: RoutingHop; refusal?: string } {
    const cfg = this.deps.config.routing.dynamic;
    const store = this.deps.overflowDecisions;
    const sessionId = RoutePlanner.sessionIdOf(headers);
    if (cfg.mode !== 'live' || !store || !subscription || !sessionId) {
      return {};
    }
    // Task 119: the caller asked that this request is only observed.
    if (this.overrides.get(headers)?.shadowOnly) {
      return {};
    }
    if (isProbe(raw)) {
      // Claude Code's probes check the subscription itself; never decided on.
      return {};
    }
    const requestedId = `${requested.provider}/${requested.model}`;
    const cap = cfg.overflowMonthlyUsd;
    const spent = this.deps.overflowSpend?.spent() ?? 0;
    const hopFor = (choice: string): RoutingHop => {
      const slash = choice.indexOf('/');
      return {
        provider: choice.slice(0, slash),
        model: choice.slice(slash + 1),
        fallbackFrom: requested.model,
        fallbackTrigger: 'overflow',
      };
    };
    const known = store.get(sessionId, requestedId);
    if (known) {
      if (known.outcome !== 'moved' || !known.choice) {
        return {};
      }
      if (spent >= cap) {
        return {
          refusal:
            `Overflow budget reached: $${spent.toFixed(2)} of the ` +
            `$${cap.toFixed(2)} monthly overflow cap ` +
            '(routing.dynamic.overflowMonthlyUsd). This session was moved ' +
            `off the subscription to ${known.choice} and cannot move back ` +
            'mid-session; start a new session to use the subscription.',
        };
      }
      return { hop: hopFor(known.choice) };
    }
    const record = (
      outcome: OverflowDecision['outcome'],
      extra: Partial<OverflowDecision> = {},
    ): void =>
      store.set({
        ts: new Date().toISOString(),
        sessionId,
        requested: requestedId,
        outcome,
        ...extra,
      });
    if (!inCanary(sessionId, cfg.canaryPercent)) {
      record('control');
      return {};
    }
    let decided: ReturnType<RoutePlanner['decideDynamic']>;
    try {
      decided = this.decideDynamic(raw, headers, requestedId, subscription);
    } catch {
      // No decision is a decision to stay; the session is not asked again.
      record('stayed', { reason: 'no decision' });
      return {};
    }
    const { decision, complexity } = decided;
    const detail: Partial<OverflowDecision> = {
      complexity,
      pressure: finiteOrNull(decision.pressure.factor),
      reason: decision.reason,
    };
    if (decision.stay || decision.choice === requestedId) {
      record('stayed', detail);
      return {};
    }
    const hop = hopFor(decision.choice);
    if (!carries(hop)) {
      record('guard', { ...detail, choice: decision.choice });
      return {};
    }
    if (spent >= cap) {
      record('cap', { ...detail, choice: decision.choice });
      return {};
    }
    record('moved', { ...detail, choice: decision.choice });
    return { hop };
  }

  /** The live budget state a downgrade is decided on. */
  liveBudgetState(): BudgetDowngradeState {
    const breach = this.deps.budget?.breachDowngrade();
    return { percent: this.budgetPercent(), ...(breach ? { breach } : {}) };
  }

  /**
   * Budget downgrade: swap the primary model for a cheaper one when the budget
   * threshold is crossed. The swap is a distinct, header-marked routing event
   * (fallbackTrigger 'downgrade'), not a post-failure hop. A policy that pins
   * the model (neverDowngrade) suppresses it (FR-ROUTE-015). A reached budget
   * ceiling under onBreach 'downgrade' routes to budget.downgradeTo (Task
   * 60.2); the threshold downgrade wins.
   */
  budgetDowngrade(
    route: RoutingDecision,
    budget: BudgetDowngradeState,
    headers?: object,
  ): DowngradeResult {
    const model = route.primary.model;
    if (route.neverDowngrade) {
      return checkDowngrade(model, 0, {
        enabled: false,
        thresholdPercent: 100,
        mapping: {},
      });
    }
    const dgCfg = this.routingFor(headers).downgrade;
    const downgrade = checkDowngrade(model, budget.percent, {
      enabled: dgCfg.enabled,
      thresholdPercent: dgCfg.thresholdPercent,
      mapping:
        Object.keys(dgCfg.mapping).length > 0
          ? dgCfg.mapping
          : DEFAULT_DOWNGRADE_MAPPING,
    });
    const breach = budget.breach;
    if (!downgrade.downgraded && breach && breach.model !== model) {
      return {
        downgraded: true,
        originalModel: model,
        newModel: breach.model,
        reason: `budget ${breach.breachType} ceiling reached (onBreach: downgrade)`,
      };
    }
    return downgrade;
  }

  /** The primary hop after a downgrade, marked as one. */
  downgradedPrimary(
    resolved: { provider: string; model: string },
    downgrade: DowngradeResult,
  ): RoutingHop {
    if (!downgrade.downgraded) {
      return { provider: resolved.provider, model: resolved.model };
    }
    const re = this.resolve(downgrade.newModel) ?? {
      provider: resolved.provider,
      model: downgrade.newModel,
    };
    return {
      provider: re.provider,
      model: re.model,
      fallbackFrom: downgrade.originalModel,
      fallbackTrigger: 'downgrade',
    };
  }

  /** Build the lifecycle routing context for one hop of a decision. */
  hopRouting(
    route: RoutingDecision,
    hop: RoutingHop,
  ): {
    policy: string;
    reason: string;
    fallbackFrom?: string;
    fallbackTrigger?: string;
    accountLabel?: string;
  } {
    return {
      policy: route.policy,
      reason: route.reason,
      fallbackFrom: hop.fallbackFrom,
      fallbackTrigger: hop.fallbackTrigger,
      accountLabel: hop.accountLabel,
    };
  }

  /** Current budget utilisation percent (ledger daily percent, else 0). */
  private budgetPercent(): number {
    if (this.deps.budgetPercent) {
      return this.deps.budgetPercent();
    }
    return this.deps.budget?.dailyPercent() ?? 0;
  }

  /** Ordered account labels for a provider (empty when rotation is unavailable). */
  accountsFor(provider: string): string[] {
    return (
      this.deps.accountsFor?.(provider) ??
      this.deps.registry.accounts?.(provider) ??
      []
    );
  }
}
