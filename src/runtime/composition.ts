/**
 * Runtime composition root (Task 15).
 *
 * `createGateway` accepts every subsystem as an OPTIONAL injected dependency and
 * builds none of them; the `aipp start` path historically passed only
 * `{ config, registry }`, so it ran a bare routing proxy: nothing wrote
 * `history.jsonl` (empty dashboard), budget/anomaly/alerts/mesh captured
 * nothing, and no Tokemetry export loop ran even when enabled. Every subsystem
 * was built, unit-tested, and injectable via {@link GatewayDeps} -- but the
 * composition root that assembles them from config and owns their lifecycle was
 * never written.
 *
 * This module is that root. {@link createGatewayRuntime} constructs the
 * {@link EventSinkRegistry} and registers the observability trackers plus the
 * config-gated subsystem sinks, builds the Tokemetry outbox and a batcher export
 * pump, constructs the budget/cache/mesh managers, and passes them all into
 * {@link createGateway}. The returned {@link GatewayRuntime} owns an orderly
 * shutdown: stop listening, stop the export pump, drain the sinks, flush and
 * close the outbox, and close every SQLite-backed component.
 *
 * Without this root the AIPP-5 (Tokemetry export) and AIPP-11 (ported
 * subsystems) features do not run in production.
 */

import { join } from 'node:path';

import { configHome, loadConfig, type Config } from '../config/index.js';
import { isLoopbackHost } from '../config/loader.js';
import { resolveCredential, resolveSecret } from '../config/credentials.js';
import { configureSqlite } from '../ops/sqlite.js';
import { PRODUCT_NAME, PRODUCT_VERSION } from '../identity.js';
import { createGateway, type Gateway } from '../gateway/server.js';
import { ContentBuffer } from '../gateway/content-buffer.js';
import {
  PriceSnapshotStore,
  fetchTokemetryPricing,
} from '../ops/pricing/store.js';
import {
  buildProviderRegistry,
  type ProviderEntryConfig,
} from '../gateway/providers.js';
import { createHttpTransport } from '../gateway/transport.js';
import {
  buildEgressPolicy,
  createEgressFetch,
  type EgressFetch,
  type EgressPolicy,
} from '../net/egress.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { Transport } from '../providers/types.js';
import {
  BURN_FILE,
  SubscriptionWindowTracker,
  WINDOWS_FILE,
  type WindowSnapshot,
} from '../ops/subscription/windows.js';
import { dataFile } from '../ops/trackers/paths.js';
import {
  CONFORMANCE_CLIENT_LABEL,
  CONFORMANCE_FILE,
  ConformanceService,
} from '../ops/conformance/index.js';
import { estimateChat } from '../gateway/openai-endpoints.js';
import { ratesFor } from '../ops/pricing/snapshot.js';
import { registryFromCatalogue } from '../models/catalogue.js';
import { resolveModel } from '../models/aliases.js';
import { DEFAULT_RESPONSES_MODELS } from '../config/schema.js';
import { usesResponsesApi } from '../gateway/responses-bridge.js';
import {
  CATALOGUE_FILE,
  catalogueInEffect,
} from '../models/catalogue-store.js';
import {
  PROVIDER_LIMITS_FILE,
  ProviderLimitTracker,
  type ProviderLimits,
} from '../ops/limits/provider-limits.js';
import { SHADOW_FILE, ShadowRecorder } from '../routing/dynamic-shadow.js';
import { LocalKeyGate, hasBudgetedKey } from '../clients/local-keys.js';
import { LocalKeySpend, LocalKeySpendSink } from '../clients/key-spend.js';
import {
  newControlToken,
  removeControlFile,
  writeControlFile,
} from './control.js';
import {
  SECRET_SCAN_FILE,
  SecretScanRecorder,
} from '../routing/secret-scan.js';
import {
  SESSION_CLASS_FILE,
  SessionClassRecorder,
} from '../routing/session-class.js';
import type { JsonlLog } from '../ops/logfile/jsonl-log.js';
import { POLICY_FILE, readPolicyFile } from '../routing/policy.js';
import { ToolAuthorizer } from '../tools/index.js';
import {
  OVERFLOW_DECISIONS_FILE,
  OVERFLOW_SPEND_FILE,
  OverflowDecisionStore,
  OverflowSpend,
} from '../routing/overflow.js';
import { EventSinkRegistry } from '../lifecycle/event-sinks.js';
import {
  HistorySink,
  AgentsSink,
  SessionsSink,
  TracesSink,
  RoutingLogSink,
  BudgetManager,
  BudgetSink,
  estimateEventCost,
  priceEvent,
  estimateLiability,
  ResponseCache,
  MeshStore,
  MeshSink,
  AnomalyDetector,
  AlertManager,
  type Alert,
  AnomalyAlertSink,
} from '../ops/index.js';
import {
  outboxProbe,
  priceSnapshotProbe,
  proxyProbe,
  runReadiness,
  storeProbe,
  type ProxyState,
  type ReadinessProbe,
} from '../ops/readiness/readiness.js';
import { planReload } from '../config/reload.js';
import { applyRoutingPreset, routingForKey } from '../config/presets.js';
import {
  createDesktopNotifier,
  type DesktopNotification,
} from '../ops/notify/desktop.js';
import { thresholdNotification } from '../ops/subscription/forecast.js';
import { cacheAlertText } from '../ops/cache-health/cache-health.js';
import { CacheHealthMonitor } from '../ops/cache-health/monitor.js';
import { ConfigWatcher, type ApplyResult } from '../config/watch.js';
import {
  MetricsRegistry,
  MetricsSink,
  type GaugeSample,
} from '../ops/metrics/metrics.js';
import {
  TokemetryOutbox,
  TokemetryBatcher,
  TokemetryLimitPusher,
  LIMITS_INGEST_PATH,
  exporterHealth,
} from '../integrations/tokemetry/index.js';

import { createClaudeProxy, type ClaudeProxy } from '../proxy/server.js';
import {
  INTERCEPT_HOSTS,
  initProxyState,
  loadProxyState,
} from '../proxy/state.js';

// Re-exported so existing importers of the composition root keep working.
export { resolveCredential };

/** Default cadence of the Tokemetry export pump. */
const DEFAULT_FLUSH_INTERVAL_MS = 5_000;

/** How often the export pump applies the outbox retention (Task 103). */
const OUTBOX_RETENTION_INTERVAL_MS = 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long a shutdown waits for requests it has just cut to record their
 * usage (Task 105). They need milliseconds; this only bounds a stuck one.
 */
const SHUTDOWN_SETTLE_MS = 5_000;

/** How long a stop waits for a running prune of the logs, ms. */
const PRUNE_WAIT_MS = 120_000;

/** How long a stop waits for the last export; what is left goes later, ms. */
const FINAL_EXPORT_MS = 20_000;

/** Path (under the base URL) of the Tokemetry v2 ingest endpoint. */
const INGEST_PATH = '/api/v2/ingest/events';

/** Options for {@link createGatewayRuntime}. */
export interface RuntimeOptions {
  /** State/config home; defaults to {@link configHome}. All DBs live here. */
  home?: string;
  /**
   * Provider transport, shared by the gateway and the Tokemetry batcher.
   * Defaults to a transport over the guarded egress fetch; tests inject a fake.
   */
  transport?: Transport;
  /**
   * The guarded fetch for every outbound call (Task 30). Defaults to one built
   * from {@link egressPolicyForConfig}; tests inject a recorder.
   */
  egressFetch?: EgressFetch;
  /** Export-pump cadence in ms (default 5000). Ignored when Tokemetry is off. */
  flushIntervalMs?: number;
  /** Clock injection for deterministic tests. */
  now?: () => number;
  /** Warning sink for misconfiguration; defaults to stderr. */
  warn?: (message: string) => void;
  /** Start the Claude Code proxy with the gateway (default true; tests off). */
  startProxy?: boolean;
  /**
   * Shows a desktop notification (Task 116). Defaults to the operating
   * system's own when `subscriptionWindows.desktopNotifications.enabled`
   * is on; tests inject a recorder.
   */
  desktopNotify?: (notification: DesktopNotification) => void;
  /**
   * The file the configuration was loaded from (Task 115). When given and
   * `server.configReload.enabled` is on, a serving runtime watches it and
   * applies valid changes through {@link GatewayRuntime.reload}.
   */
  configFile?: string;
}

/** A composed, lifecycle-owning gateway ready to serve and shut down cleanly. */
export interface GatewayRuntime {
  /** The composed gateway. */
  readonly gateway: Gateway;
  /** The sink registry, exposed for tests and introspection. */
  readonly sinks: EventSinkRegistry;
  /** The Tokemetry outbox when export is enabled, else undefined. */
  readonly outbox?: TokemetryOutbox;
  /** Bind the HTTP listener. Resolves with the bound host/port. */
  listen(): Promise<{ host: string; port: number }>;
  /**
   * Take over what can change under a running gateway from another
   * configuration (Task 115), and say what was applied and what waits for
   * a restart. The configuration must be valid (as `loadConfig` returns
   * it); nothing is applied half-way.
   */
  reload(next: Config): ApplyResult;
  /**
   * Orderly shutdown (Task 105): refuse new requests, wait up to
   * `server.shutdownGraceSeconds` for the running ones, cut what is left,
   * then drain the sinks, flush and close the outbox, and close every
   * SQLite-backed component. Idempotent: a second call returns the same
   * promise, and with `force` it ends the wait for running requests.
   */
  stop(options?: { force?: boolean }): Promise<void>;
  /**
   * Be told when a stop is asked for over the gateway's port (Task 128,
   * `aipp stop`). Whoever owns the process registers here and stops the
   * runtime, as it does for a stop signal. Without a listener the runtime
   * stops itself.
   */
  onStopRequest(listener: (force: boolean) => void): void;
}

/** Join a base URL and a path without doubling or dropping the separator. */
function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${path}`;
}

/**
 * The egress allowlist for a config (Task 30): built-in provider base URLs
 * (Ollama's loopback default), provider base URLs that opted in with
 * `allowPrivateNetwork`, and the Tokemetry endpoint and alert webhook when
 * they opted in. {@link buildEgressPolicy} keeps only origins that are private
 * by name or literal; everything else goes through the guarded resolver.
 */
export function egressPolicyForConfig(
  config: Config,
  registry: ProviderRegistry,
): EgressPolicy {
  const urls: string[] = [];
  const providers = config.providers as Record<
    string,
    { baseUrl?: string; allowPrivateNetwork?: boolean } | undefined
  >;
  for (const id of registry.ids()) {
    const adapter = registry.get(id);
    const provider = providers[id];
    try {
      // A built-in adapter's default is aipp's own choice. A provider
      // defined in config (Task 114) has no default but what the operator
      // typed, which is private only with the opt-in below.
      if (!registry.isCustom(id)) {
        urls.push(adapter.resolveBaseUrl());
      }
      if (provider?.baseUrl && provider.allowPrivateNetwork === true) {
        urls.push(adapter.resolveBaseUrl(provider));
      }
    } catch {
      // An adapter without a resolvable base URL contributes nothing.
    }
  }
  const tk = config.integrations.tokemetry;
  if (tk.baseUrl && tk.allowPrivateNetwork) {
    urls.push(tk.baseUrl);
  }
  if (config.alerts.webhookUrl && config.alerts.webhookAllowPrivateNetwork) {
    urls.push(config.alerts.webhookUrl);
  }
  return buildEgressPolicy(urls);
}

/**
 * Build a fully wired gateway runtime from config.
 *
 * Driven by config flags, this constructs the sink registry (history + agents +
 * sessions + traces + routing-log always on; budget/anomaly-alert/mesh sinks
 * gated by their `enabled` flags), the Tokemetry outbox and export pump (when
 * `integrations.tokemetry.enabled`), and the budget/cache/mesh managers, then
 * injects them into {@link createGateway}. Nothing binds a socket until
 * {@link GatewayRuntime.listen} is called.
 */
export function createGatewayRuntime(
  written: Config,
  options: RuntimeOptions = {},
): GatewayRuntime {
  // Task 119: the routing preset in force is applied here, to a copy; every
  // part below sees the routing settings it gives.
  const config = applyRoutingPreset(written);
  const home = options.home ?? configHome();
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((m: string) => process.stderr.write(`${m}\n`));
  // providers.<id> config (credential, baseUrl, enabled) is applied here
  // (Task 24); before, the registry read env vars and defaults only.
  const registry = buildProviderRegistry({
    providers: config.providers as Record<string, ProviderEntryConfig>,
    warn,
  });
  // One guarded fetch for every outbound call: providers, Tokemetry, webhook.
  const egressFetch: EgressFetch =
    options.egressFetch ??
    createEgressFetch(egressPolicyForConfig(config, registry));
  const transport = options.transport ?? createHttpTransport(egressFetch);
  // Durability settings must be in force before any subsystem opens a database.
  configureSqlite(config.storage.sqlite);

  // Components that hold a SQLite handle and must be closed on shutdown.
  const closables: Array<{ close(): void }> = [];
  // What GET /readyz checks (Task 115). Filled as the parts are built; the
  // gateway calls it per request, so later additions are seen.
  const readinessProbes: ReadinessProbe[] = [];
  const proxyState: ProxyState = { listening: false };

  // --- Event sink registry: observability trackers (always on) ---------------
  const sinks = new EventSinkRegistry();
  // Local metrics (Task 115): fed by the usage events like any tracker,
  // plus gauges that are read when the metrics are asked for.
  let metrics: MetricsRegistry | undefined;
  if (config.metrics.enabled) {
    metrics = new MetricsRegistry({ maxSeries: config.metrics.maxSeries });
    sinks.register(
      new MetricsSink(metrics, {
        duration: config.metrics.durationBucketsSeconds,
        firstToken: config.metrics.firstTokenBucketsSeconds,
      }),
    );
  }
  // Local-only content buffer: the gateway records the winning attempt's
  // request/response here (when content logging is on) and the HistorySink
  // drains it. Content lives only in this buffer and history.jsonl -- never in
  // a canonical usage event, so it cannot reach the Tokemetry export (Task 16).
  const contentBuffer = new ContentBuffer({
    maxEntries: config.contentLog.maxEntries,
    generic: () => running.routing.secretScan.generic,
  });
  // Task 113: the local logs are written by buffered asynchronous writers.
  const logWriter = {
    flushIntervalMs: config.logs.flushIntervalMs,
    onError: (message: string) => warn(`log: ${message}`),
  };
  const historySink = new HistorySink({
    dir: home,
    contentLogEnabled: config.contentLog.enabled,
    getContent: (event) => contentBuffer.take(event.logicalRequestId),
    // From the budget's price snapshot, without its fallback price: a cost
    // that is not known stays unknown here.
    price: (event) =>
      event.routing?.credentialClass === 'subscription'
        ? undefined
        : priceEvent(event, pricing?.current()).usd,
    ...logWriter,
  });
  sinks.register(historySink);
  sinks.register(new AgentsSink({ dir: home }));

  // --- History retention (Task 85): at start, then periodically -------------
  const retention = {
    retentionDays: config.contentLog.retentionDays,
    maxEntries: config.contentLog.maxEntries,
    maxBytes: config.contentLog.maxBytes,
  };
  let pruneTimer: ReturnType<typeof setInterval> | undefined;
  // Task 115: the configuration in effect. It starts as the one given and
  // changes only through reload().
  let running: Config = config;
  /** The routing settings as written, without the preset in force. */
  let writtenRouting = written.routing;
  const presetRoutings = new Map<string, Config['routing'] | undefined>();
  let configWatcher: ConfigWatcher | undefined;
  let anomalyDetector: AnomalyDetector | undefined;
  let pruning: Promise<unknown> | undefined;
  // Task 113: the other JSON-lines logs share one retention (`logs`).
  // They hold no content to strip, so past the size cap the oldest entries
  // go whole. Each entry: the log, the field that dates a line, a name.
  const logRetention = {
    retentionDays: config.logs.retentionDays,
    maxBytes: config.logs.maxBytes,
  };
  const prunedLogs: Array<{ log: JsonlLog; field: string; name: string }> = [];
  const pruneLogs = (): Promise<void> =>
    Promise.all(
      prunedLogs.map(({ log, field, name }) =>
        log
          .prune(logRetention, undefined, {
            timestampField: field,
            overCap: 'drop-oldest',
          })
          .then(
            (r) => {
              if (r.pruned > 0) {
                warn(
                  `${name}: ${r.pruned} entr${r.pruned === 1 ? 'y' : 'ies'} past the retention removed ` +
                    `(logs.retentionDays ${config.logs.retentionDays}, logs.maxBytes ${config.logs.maxBytes})`,
                );
              }
            },
            (err: unknown) => warn(`${name}: prune failed: ${String(err)}`),
          ),
      ),
    ).then(() => undefined);
  const pruneNow = (): void => {
    // Task 143: the small databases grew for ever. They follow the logs'
    // retention; what a user stored in memory (mesh atoms) is not touched.
    const oldest = now() - config.logs.retentionDays * DAY_MS;
    for (const [name, store] of [
      ['sessions', sessionsSink],
      ['traces', tracesSink],
      ['mesh', mesh],
    ] as const) {
      try {
        store?.prune(oldest);
      } catch (err) {
        warn(`${name}: prune failed: ${String(err)}`);
      }
    }
    const run = Promise.all([pruneHistoryNow(), pruneLogs()]);
    pruning = run;
    void run.finally(() => {
      if (pruning === run) pruning = undefined;
    });
  };
  const pruneHistoryNow = (): Promise<void> =>
    historySink.prune(retention).then(
      (r) => {
        if (r.contentDropped > 0) {
          warn(
            `history: content of ${r.contentDropped} oldest entr${r.contentDropped === 1 ? 'y' : 'ies'} dropped ` +
              `to stay within contentLog.maxBytes (${config.contentLog.maxBytes} bytes)`,
          );
        }
      },
      (err: unknown) => warn(`history: prune failed: ${String(err)}`),
    );

  const sessionsSink = new SessionsSink({ dir: home });
  closables.push(sessionsSink);
  readinessProbes.push(storeProbe('sessions', () => sessionsSink.ping()));
  sinks.register(sessionsSink);

  const tracesSink = new TracesSink({ dir: home });
  closables.push(tracesSink);
  readinessProbes.push(storeProbe('traces', () => tracesSink.ping()));
  sinks.register(tracesSink);

  const routingLogSink = new RoutingLogSink({ dir: home, ...logWriter });
  sinks.register(routingLogSink);
  prunedLogs.push({
    log: routingLogSink.log,
    field: 'timestamp',
    name: 'routing log',
  });

  // --- Price snapshot from Tokemetry (Task 25, D-013) ------------------------
  // Only budgets and cost anomaly detection need prices. The snapshot is
  // persisted so a restart has prices before the first refresh completes.
  const anomalyOn = config.anomaly.enabled && config.alerts.enabled;
  // Task 77: providers with limits; a budget among them needs prices.
  const limitedProviders = Object.fromEntries(
    Object.entries(
      config.providers as Record<string, ProviderEntryConfig | undefined>,
    ).flatMap(([id, e]) => (e?.limits ? [[id, e.limits]] : [])),
  ) as Record<string, ProviderLimits>;
  const limitsOn = Object.keys(limitedProviders).length > 0;
  const limitBudgetsOn = Object.values(limitedProviders).some(
    (l) => l.budgetUsd !== undefined,
  );
  // Task 109: the model catalogue is read once, here. A refreshed file that
  // fails its checks is reported and the shipped catalogue is used.
  const { catalogue: modelCatalogue } = catalogueInEffect(
    dataFile(CATALOGUE_FILE, home),
    config.models.catalogue.overrides,
  );
  for (const problem of modelCatalogue.problems) {
    warn(`models: ${problem.message}`);
  }
  let pricing: PriceSnapshotStore | undefined;
  // Task 143: a key's budget is held to these prices. A key made later finds
  // none, and its gate then says so instead of letting everything through.
  const keyBudgetsOn =
    config.server.localKeys.mode !== 'off' && hasBudgetedKey(home);
  if (
    config.budget.useTokemetryPricing &&
    (config.budget.enabled ||
      anomalyOn ||
      limitBudgetsOn ||
      keyBudgetsOn ||
      // The conformance probe bounds a run's cost from these prices.
      config.conformance.targets.length > 0 ||
      config.routing.dynamic.mode !== 'off')
  ) {
    const tk = config.integrations.tokemetry;
    const pricingToken = resolveCredential(tk.credential);
    const ttlMs = config.budget.pricingTtlMinutes * 60_000;
    if (!tk.baseUrl || !pricingToken) {
      warn(
        'pricing: integrations.tokemetry.baseUrl or credential is missing, so ' +
          'no price snapshot can be fetched; costs stay unpriced unless a ' +
          'saved snapshot exists',
      );
    }
    const baseUrl = tk.baseUrl;
    pricing = new PriceSnapshotStore({
      path: join(home, 'pricing-snapshot.json'),
      now: () => new Date(now()),
      warn,
      ...(baseUrl && pricingToken
        ? {
            fetchSnapshot: () =>
              fetchTokemetryPricing(
                {
                  baseUrl,
                  token: pricingToken,
                  fetch: async (url, init) => {
                    const res = await transport({
                      url,
                      method: init.method,
                      headers: init.headers,
                    });
                    return {
                      status: res.status,
                      json: async () => JSON.parse(res.body) as unknown,
                    };
                  },
                },
                { now: new Date(now()), ttlMs },
              ),
          }
        : {}),
    });
    pricing.load();
    pricing.refreshIfExpired();
  }

  // --- Alerts: shared by budget thresholds/breaches and anomalies -----------
  // Built whenever alerts are on and something can raise one (Task 51:
  // budget alerts used to be computed and dropped).
  // Plan limits and the prompt cache have notifications of their own (Tasks
  // 116, 118), with more to say than their alerts.
  const desktopNotify =
    options.desktopNotify ??
    (config.subscriptionWindows.desktopNotifications.enabled
      ? createDesktopNotifier({
          timeoutMs:
            config.subscriptionWindows.desktopNotifications.timeoutSeconds *
            1000,
          warn,
        })
      : undefined);
  const alertNotifications = config.alerts.desktopNotifications;
  const notifyAlert = alertNotifications.enabled
    ? (options.desktopNotify ??
      createDesktopNotifier({
        timeoutMs: alertNotifications.timeoutSeconds * 1000,
        warn,
      }))
    : undefined;
  let alerts: AlertManager | undefined;
  if (
    config.alerts.enabled &&
    (anomalyOn ||
      config.budget.enabled ||
      config.subscriptionWindows.enabled ||
      config.cacheHealth.enabled ||
      config.conformance.targets.length > 0 ||
      limitBudgetsOn)
  ) {
    alerts = new AlertManager(config.alerts, {
      dir: home,
      now,
      deliver: async (url, payload) => {
        const res = await egressFetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        await res.body?.cancel();
      },
      ...(notifyAlert
        ? {
            onAlert: (alert: Alert) => {
              const shownElsewhere =
                desktopNotify !== undefined &&
                (alert.type === 'subscription' || alert.type === 'cache');
              if (!shownElsewhere) {
                notifyAlert({
                  title: `aipp: ${alert.severity}`,
                  body: alert.message,
                });
              }
            },
          }
        : {}),
    });
    closables.push(alerts);
    const alertStore = alerts;
    readinessProbes.push(storeProbe('alerts', () => alertStore.ping()));
  }

  // --- Window readings to Tokemetry as limit snapshots (Task 67.3) -----------
  let limitPusher: TokemetryLimitPusher | undefined;
  let limitPump: ReturnType<typeof setInterval> | undefined;
  const tkLimits = config.integrations.tokemetry.limits;
  if (tkLimits.enabled && config.subscriptionWindows.enabled) {
    const tk = config.integrations.tokemetry;
    const token = resolveCredential(tkLimits.credential ?? tk.credential);
    if (!tk.baseUrl || !token) {
      warn(
        'tokemetry: limit push enabled but integrations.tokemetry.baseUrl or ' +
          'a credential is missing; window readings stay local',
      );
    } else {
      const pusher = new TokemetryLimitPusher(
        {
          endpoint: joinUrl(tk.baseUrl, LIMITS_INGEST_PATH),
          token,
          name: PRODUCT_NAME,
          version: PRODUCT_VERSION,
          ...(tk.machine ? { machine: tk.machine } : {}),
        },
        { transport, warn },
      );
      limitPusher = pusher;
      let pushing = false;
      limitPump = setInterval(() => {
        if (pushing) {
          return;
        }
        pushing = true;
        void pusher.flush().finally(() => {
          pushing = false;
        });
      }, options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
      limitPump.unref?.();
    }
  }

  // --- Subscription windows (Task 67, config-gated, on by default) ----------
  // Readings come from responses the client receives anyway; nothing is sent
  // unless the Tokemetry limit push above is on.
  let subscriptionWindows: SubscriptionWindowTracker | undefined;
  if (config.subscriptionWindows.enabled) {
    subscriptionWindows = new SubscriptionWindowTracker({
      file: dataFile(WINDOWS_FILE, home),
      burnLog: dataFile(BURN_FILE, home),
      flushIntervalMs: config.logs.flushIntervalMs,
      writeIntervalMs: config.subscriptionWindows.writeIntervalMs,
      // Task 77: subscriptions.claude / codex alertThresholds override the
      // default for that plan's windows.
      thresholds: config.subscriptionWindows.thresholds,
      providerThresholds: {
        ...(config.subscriptions.claude?.alertThresholds
          ? { anthropic: config.subscriptions.claude.alertThresholds }
          : {}),
        ...(config.subscriptions.codex?.alertThresholds
          ? { openai: config.subscriptions.codex.alertThresholds }
          : {}),
      },
      now,
      ...(limitPusher
        ? { onSnapshot: (s: WindowSnapshot) => limitPusher.observe(s) }
        : {}),
      onThreshold: (a) => {
        warn(
          `subscription: ${a.provider ? `${a.provider} ` : ''}${a.window} window at ${Math.round(a.utilization * 100)}% ` +
            `(threshold ${a.threshold}%)`,
        );
        alerts?.fireSubscriptionWindow(a);
        // Task 116: the same crossing on the desktop, when asked for.
        if (desktopNotify) {
          desktopNotify(thresholdNotification(a, now()));
        }
      },
    });
  }

  // --- Prompt-cache health per session (Task 118) ---------------------------
  let cacheHealth: CacheHealthMonitor | undefined;
  if (config.cacheHealth.enabled) {
    cacheHealth = new CacheHealthMonitor({
      settings: config.cacheHealth,
      onDegraded: (report) => {
        const message = cacheAlertText(report);
        warn(`cache: ${message}`);
        alerts?.fireCacheHealth({
          sessionId: report.sessionId,
          model: report.model,
          readShare: report.readShare,
          requests: report.requests,
          rewrittenTokens: report.rewrittenTokens,
          message,
        });
        if (desktopNotify) {
          desktopNotify({
            title: 'aipp: prompt cache not reused',
            body: message,
          });
        }
      },
    });
    sinks.register(cacheHealth);
  }

  // --- Per-provider limits (Task 77, config-gated) ---------------------------
  let providerLimits: ProviderLimitTracker | undefined;
  if (limitsOn) {
    providerLimits = new ProviderLimitTracker({
      limits: limitedProviders,
      file: dataFile(PROVIDER_LIMITS_FILE, home),
      now,
      warn,
      // With the fallback price (Task 102), as the budget books it.
      price: (event) =>
        estimateEventCost(event, pricing?.current(), config.budget.unpriced),
      onThreshold: (a) => {
        warn(
          `limits: ${a.provider} at ${a.threshold}% of its ${a.period} budget ` +
            `($${a.spendUsd.toFixed(2)} / $${a.budgetUsd})`,
        );
        alerts?.fireProviderLimit(a);
      },
    });
    sinks.register(providerLimits);
  }

  // --- Budget: manager + gate + spend sink (config-gated) --------------------
  let budget: BudgetManager | undefined;
  if (config.budget.enabled) {
    budget = new BudgetManager(config.budget, {
      dir: home,
      now,
      pricing,
      ...(alerts ? { alerts } : {}),
    });
    closables.push(budget);
    const budgetStore = budget;
    readinessProbes.push(storeProbe('budget', () => budgetStore.ping()));
    sinks.register(new BudgetSink(budget));
  }

  // Task 122: local keys. What each key used is booked from its usage
  // events, priced as the budget prices them.
  const keySpend = new LocalKeySpend(home, { warn });
  closables.push(keySpend);
  sinks.register(
    new LocalKeySpendSink(
      keySpend,
      (event) =>
        estimateEventCost(event, pricing?.current(), config.budget.unpriced),
      now,
    ),
  );
  const localKeys = new LocalKeyGate(home, keySpend, {
    now,
    warn,
    canPrice: () =>
      pricing?.current() !== undefined ||
      (config.budget.unpriced.inputUsdPerMTok !== undefined &&
        config.budget.unpriced.outputUsdPerMTok !== undefined),
  });

  // --- Live overflow spend (Task 73, live mode only) ------------------------
  let overflowSpend: OverflowSpend | undefined;
  if (config.routing.dynamic.mode === 'live') {
    overflowSpend = new OverflowSpend({
      file: dataFile(OVERFLOW_SPEND_FILE, home),
      now,
      warn,
      // With the fallback price (Task 102): an overflow model the snapshot
      // does not know still counts against the overflow cap.
      price: (event) =>
        estimateEventCost(event, pricing?.current(), config.budget.unpriced),
      estimate: (hop) =>
        estimateLiability(
          pricing?.current(),
          hop,
          config.budget.admission,
          config.budget.unpriced,
        ),
    });
    sinks.register(overflowSpend);
  }

  // --- Anomaly detection (needs alerts) -------------------------------------
  if (anomalyOn && alerts) {
    const detector = new AnomalyDetector(config.anomaly, { now });
    anomalyDetector = detector;
    sinks.register(new AnomalyAlertSink(detector, alerts, pricing));
  }

  // --- Mesh: episodic memory store + capture sink (config-gated) -------------
  let mesh: MeshStore | undefined;
  if (config.mesh.enabled) {
    mesh = new MeshStore({ dir: home, now });
    closables.push(mesh);
    const meshStore = mesh;
    readinessProbes.push(storeProbe('mesh', () => meshStore.ping()));
    sinks.register(new MeshSink(mesh));
  }

  // --- Response cache (config-gated) -----------------------------------------
  let cache: ResponseCache | undefined;
  if (config.cache.enabled) {
    cache = new ResponseCache(config.cache, { dir: home, now });
    closables.push(cache);
    const cacheStore = cache;
    readinessProbes.push(storeProbe('cache', () => cacheStore.ping()));
  }

  // --- Tokemetry durable export: outbox + batcher pump (config-gated) --------
  let outbox: TokemetryOutbox | undefined;
  let pump: ReturnType<typeof setInterval> | undefined;
  let batcher: TokemetryBatcher | undefined;
  if (config.integrations.tokemetry.enabled) {
    const tk = config.integrations.tokemetry;
    outbox = new TokemetryOutbox({
      path: tk.queuePath ?? join(home, 'tokemetry-outbox.db'),
      // Task 127: bounded disk use when Tokemetry cannot be reached.
      maxBytes: tk.queueMaxBytes,
      onFull: (usedBytes) =>
        warn(
          `tokemetry: the outbox is full (${usedBytes} bytes in use, limit ` +
            `${tk.queueMaxBytes}); new usage events are not queued until ` +
            'events are exported. aipp tokemetry status shows the count; ' +
            'aipp tokemetry backfill queues them again from the request ' +
            'history (integrations.tokemetry.queueMaxBytes)',
        ),
    });
    closables.push(outbox);
    const box = outbox;
    readinessProbes.push(
      storeProbe('tokemetry-outbox', () => box.ping()),
      outboxProbe(() =>
        exporterHealth(box, {
          pendingWarn: config.server.readiness.outboxPendingWarn,
          now: now(),
        }),
      ),
    );

    const token = resolveCredential(tk.credential);
    if (!tk.baseUrl || !token) {
      // Enabled but not fully configured: events still accrue durably in the
      // outbox (visible via `aipp tokemetry status`), but nothing exports until
      // baseUrl and a resolvable credential are present.
      warn(
        'tokemetry: export enabled but baseUrl or credential is missing; ' +
          'events will queue in the outbox but not be exported',
      );
    } else {
      batcher = new TokemetryBatcher(
        {
          endpoint: joinUrl(tk.baseUrl, INGEST_PATH),
          token,
          batchSize: tk.batchMaxEvents,
          batchMaxBytes: tk.batchMaxBytes,
          maxAgeMs: tk.retry.maxAgeDays * DAY_MS,
          baseBackoffMs: tk.retry.baseBackoffMs,
          maxBackoffMs: tk.retry.maxBackoffMs,
          claimLeaseMs: tk.claimLeaseSeconds * 1000,
          mapperConfig: {
            machine: tk.machine,
            project: { mode: tk.project.mode, value: tk.project.value },
            proxyVersion: PRODUCT_VERSION,
            sourceName: PRODUCT_NAME,
          },
        },
        { outbox, transport, now },
      );
      const intervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
      let flushing = false;
      // Retention (Task 103): at start and then hourly, from the pump. Only
      // rows that are finished are removed; a failure here never stops the
      // export.
      const retentionOutbox = outbox;
      let retentionDueAt = 0;
      const applyRetention = (): void => {
        const at = now();
        if (at < retentionDueAt) {
          return;
        }
        retentionDueAt = at + OUTBOX_RETENTION_INTERVAL_MS;
        try {
          const { expired } = retentionOutbox.applyRetention(
            {
              exportedMs: tk.retention.exportedDays * DAY_MS,
              deadMs: tk.retention.deadDays * DAY_MS,
            },
            at,
          );
          if (expired > 0) {
            warn(
              `tokemetry: ${expired} dead-lettered event(s) older than ` +
                `${tk.retention.deadDays} days were removed without ` +
                'being delivered (integrations.tokemetry.retention.deadDays)',
            );
          }
        } catch (err) {
          warn(`tokemetry: outbox retention failed: ${String(err)}`);
        }
      };
      applyRetention();
      pump = setInterval(() => {
        // Guard against overlapping flushes if one exceeds the interval.
        if (flushing) {
          return;
        }
        applyRetention();
        flushing = true;
        void Promise.resolve(batcher!.flushOnce())
          .catch((err: unknown) => {
            warn(`tokemetry: export flush failed: ${String(err)}`);
          })
          .finally(() => {
            flushing = false;
          });
      }, intervalMs);
      // Do not let the pump keep the process alive on its own.
      pump.unref?.();
    }
  }

  // Task 128: the token of this run, and who wants to hear a stop request.
  const controlToken = newControlToken();
  const stopListeners: Array<(force: boolean) => void> = [];

  // --- Compose the gateway ---------------------------------------------------
  // Live mode keeps the shadow log: `aipp savings` reads it either way.
  const shadowRecorder =
    config.routing.dynamic.mode !== 'off'
      ? new ShadowRecorder({
          file: dataFile(SHADOW_FILE, home),
          flushIntervalMs: config.logs.flushIntervalMs,
        })
      : undefined;
  if (shadowRecorder) {
    prunedLogs.push({
      log: shadowRecorder.log,
      field: 'ts',
      name: 'dynamic shadow log',
    });
  }
  // Task 119: session classes, shadow mode. Records only.
  const sessionClassRecorder =
    config.routing.sessionClasses.mode !== 'off'
      ? new SessionClassRecorder({
          file: dataFile(SESSION_CLASS_FILE, home),
          flushIntervalMs: config.logs.flushIntervalMs,
        })
      : undefined;
  if (sessionClassRecorder) {
    prunedLogs.push({
      log: sessionClassRecorder.log,
      field: 'ts',
      name: 'session class log',
    });
  }
  // Task 120: what the outbound secret scan found (rule and count only).
  // Always there: the scan can be switched on while the gateway runs, and
  // the file is written only when there is something to record.
  const secretScanRecorder = new SecretScanRecorder({
    file: dataFile(SECRET_SCAN_FILE, home),
    flushIntervalMs: config.logs.flushIntervalMs,
  });
  prunedLogs.push({
    log: secretScanRecorder.log,
    field: 'ts',
    name: 'secret scan log',
  });
  if (subscriptionWindows?.burnLog) {
    prunedLogs.push({
      log: subscriptionWindows.burnLog,
      field: 'ts',
      name: 'window-burn log',
    });
  }
  // Task 112: a tool policy that cannot work as written is said at startup.
  for (const problem of new ToolAuthorizer(config.tools).configProblems()) {
    warn(problem);
  }
  // Task 112: a policy file that cannot be applied is said so at startup.
  const policyPath = join(home, POLICY_FILE);
  const policyRead = config.routing.policy.enforce
    ? readPolicyFile(policyPath)
    : undefined;
  if (policyRead?.missing) {
    warn(
      `routing policy: routing.policy.enforce is on but ${policyPath} does not exist; no policy is applied`,
    );
  }
  for (const problem of policyRead?.problems ?? []) {
    warn(`routing policy not applied: ${problem}`);
  }
  for (const note of policyRead?.notes ?? []) {
    warn(`routing policy: ${note}`);
  }
  if (pricing) {
    const prices = pricing;
    readinessProbes.push(priceSnapshotProbe(() => prices.stats(), now));
  }
  if (config.proxy.enabled && options.startProxy !== false) {
    readinessProbes.push(
      proxyProbe(
        () => proxyState,
        config.server.readiness.certificateWarnDays,
        now,
      ),
    );
  }
  // --- Live conformance probe (Task 124) -------------------------------------
  // Built whenever a target is configured, so a run can be asked for; the
  // schedule itself starts only with conformance.enabled. Its requests go
  // through the gateway's own handler with no credential of their own, so
  // only a provider's configured key is ever used, and their usage is
  // counted like any other request's.
  const modelRegistry = registryFromCatalogue(modelCatalogue);
  let conformance: ConformanceService | undefined;
  if (config.conformance.targets.length > 0) {
    const probeToken = resolveSecret(config.server.accessToken);
    const probeClient = {
      id: 'internal',
      label: CONFORMANCE_CLIENT_LABEL,
      hash: '',
      createdAt: new Date(now()).toISOString(),
    };
    const alertSink = alerts;
    conformance = new ConformanceService({
      settings: config.conformance,
      file: dataFile(CONFORMANCE_FILE, home),
      // The gateway's own request, not a client's: it is not asked for a
      // local key, and is recorded under the probe's label.
      handle: (request) => gateway.handle({ ...request, client: probeClient }),
      traits: (model) => {
        const resolved = resolveModel(model, {
          overrides: config.models.overrides,
          providers: registry.customIds?.(),
        });
        const adapter = resolved && registry.get(resolved.provider);
        return {
          limitField: adapter?.chatMaxTokensField,
          toolSurface:
            resolved?.provider === 'openai' &&
            usesResponsesApi(
              resolved.model,
              config.providers.openai?.responsesModels ??
                DEFAULT_RESPONSES_MODELS,
            )
              ? 'messages'
              : 'chat',
          tools:
            !resolved ||
            modelRegistry.find(resolved.provider, resolved.model)?.capabilities
              .tools !== 'unsupported',
        };
      },
      estimateUsd: ({ max_completion_tokens: cap, ...body }) => {
        const snapshot = pricing?.current();
        const request = {
          ...body,
          ...(typeof cap === 'number' ? { max_tokens: cap } : {}),
        };
        const estimate = estimateChat(request as { model: string }, {
          overrides: config.models.overrides,
          providers: registry.customIds?.(),
          price: (model, provider) => {
            const rates = snapshot && ratesFor(snapshot, provider, model);
            return rates?.input !== undefined && rates.output !== undefined
              ? {
                  inputPerM: rates.input * 1_000_000,
                  outputPerM: rates.output * 1_000_000,
                  source: 'tokemetry' as const,
                }
              : undefined;
          },
        });
        return estimate ? estimate.estimated_cost_usd : undefined;
      },
      ...(probeToken ? { headers: { 'x-aipp-token': probeToken } } : {}),
      onChanges: (changes) => {
        for (const change of changes) {
          if (change.kind === 'recovered') {
            continue;
          }
          warn(
            `conformance: ${change.model} fails the ${change.check} check: ${change.detail}`,
          );
          alertSink?.fireConformance(change);
        }
      },
      warn,
      now,
    });
  }
  const gateway = createGateway({
    config,
    ...(conformance ? { conformance } : {}),
    readiness: () => runReadiness(readinessProbes),
    ...(metrics ? { metrics } : {}),
    ...(policyRead ? { routingPolicy: policyRead.policy } : {}),
    registry,
    transport,
    sinks,
    outbox,
    budget,
    subscriptionWindows,
    ...(cacheHealth ? { cacheHealth } : {}),
    ...(providerLimits ? { providerLimits } : {}),
    ...(shadowRecorder ? { dynamicShadow: shadowRecorder } : {}),
    ...(sessionClassRecorder ? { sessionClasses: sessionClassRecorder } : {}),
    secretScans: secretScanRecorder,
    localKeys,
    presetRouting: (name) => {
      if (!presetRoutings.has(name)) {
        presetRoutings.set(
          name,
          routingForKey(writtenRouting, running.routing, name),
        );
      }
      return presetRoutings.get(name);
    },
    // Task 128: `aipp stop` presents this token to stop the gateway.
    control: {
      token: controlToken,
      requestStop: (force) => {
        if (stopListeners.length === 0) {
          void runtime.stop({ force }).catch(() => undefined);
          return;
        }
        for (const listener of stopListeners) {
          listener(force);
        }
      },
    },
    estimateHop: (hop) =>
      estimateLiability(
        pricing?.current(),
        hop,
        config.budget.admission,
        config.budget.unpriced,
      ),
    ...(overflowSpend
      ? {
          overflowSpend,
          overflowDecisions: new OverflowDecisionStore({
            file: dataFile(OVERFLOW_DECISIONS_FILE, home),
            now,
          }),
        }
      : {}),
    cache,
    mesh,
    pricing,
    dataDir: home,
    contentBuffer,
    modelRegistry,
  });

  if (metrics) {
    metrics.gauge(
      'aipp_build_info',
      'The running version; the value is always 1.',
      () => [{ labels: { version: PRODUCT_VERSION }, value: 1 }],
    );
    metrics.gauge(
      'aipp_active_requests',
      'Client requests being handled right now.',
      () => [{ value: gateway.activeRequests() }],
    );
    metrics.gauge(
      'aipp_cooldowns_open',
      'Circuit breakers that are open now.',
      () => [{ value: gateway.openBreakers().length }],
    );
    metrics.gauge(
      'aipp_cooldown_retry_seconds',
      'Seconds until an open circuit breaker lets a probe through.',
      () =>
        gateway.openBreakers().map((b) => ({
          labels: {
            provider: b.provider,
            model: b.model ?? '',
            account: b.account ?? '',
            scope: b.scope,
            reason: b.reason,
          },
          value: Math.max(0, (b.retryAt - now()) / 1000),
        })),
    );
    const sinkGauge =
      (field: 'queued' | 'dropped' | 'errors') => (): GaugeSample[] =>
        sinks.names().map((sink) => ({
          labels: { sink },
          value: sinks.getStats(sink)?.[field] ?? 0,
        }));
    metrics.gauge(
      'aipp_sink_queue_depth',
      'Usage events waiting to be written by each local tracker.',
      sinkGauge('queued'),
    );
    metrics.gauge(
      'aipp_sink_dropped_events',
      'Usage events each local tracker dropped since start.',
      sinkGauge('dropped'),
    );
    metrics.gauge(
      'aipp_sink_errors',
      'Write errors of each local tracker since start.',
      sinkGauge('errors'),
    );
    if (outbox) {
      const box = outbox;
      metrics.gauge(
        'aipp_outbox_events',
        'Events in the Tokemetry outbox, by state.',
        () => {
          const counts = box.counts();
          return [
            { labels: { state: 'pending' }, value: counts.pending },
            { labels: { state: 'dead' }, value: counts.dead },
          ];
        },
      );
    }
  }

  // The Claude Code proxy (Task 82): started with the gateway when enabled
  // and bound to loopback. A failure to start it is reported and never
  // stops the gateway.
  let proxy: ClaudeProxy | undefined;
  const startProxy = async (gatewayHost: string, gatewayPort: number) => {
    if (!config.proxy.enabled || options.startProxy === false) {
      return;
    }
    if (!['127.0.0.1', '::1', 'localhost'].includes(config.proxy.host)) {
      warn(
        `proxy: host ${config.proxy.host} is not loopback; the Claude Code proxy stays off`,
      );
      return;
    }
    // First start: create the authority and token here, so the first
    // `aipp connect claude` needs no gateway restart. Nothing trusts the
    // authority until `connect` writes NODE_EXTRA_CA_CERTS, and the proxy
    // refuses every client without the token.
    let state = loadProxyState(home);
    if (!state) {
      try {
        const init = initProxyState(home);
        state = init.state;
        for (const f of init.unsecured) {
          warn(`proxy: could not restrict ${f} to the current user`);
        }
      } catch (err) {
        warn(`proxy: could not create its authority: ${String(err)}`);
        return;
      }
    }
    const target = ['0.0.0.0', '::'].includes(gatewayHost)
      ? '127.0.0.1'
      : gatewayHost;
    const gatewayToken = resolveSecret(config.server.accessToken);
    const proxyClientKey = resolveSecret(config.proxy.clientKey);
    proxy = createClaudeProxy({
      host: config.proxy.host,
      port: config.proxy.port,
      token: state.token,
      authority: state.authority,
      interceptHosts: INTERCEPT_HOSTS,
      gatewayUrl: `http://${target.includes(':') ? `[${target}]` : target}:${gatewayPort}`,
      ...(gatewayToken ? { gatewayToken } : {}),
      ...(proxyClientKey ? { clientKey: proxyClientKey } : {}),
      // Off loopback the proxy must not lend remote callers this machine's
      // view of the local network (Task 94).
      refusePrivateTunnels: !isLoopbackHost(config.proxy.host),
      maxConnections: config.server.maxConnections,
    });
    proxyState.certPem = state.authority.certPem;
    try {
      const bound = await proxy.listen();
      proxyState.listening = true;
      warn(`proxy: Claude Code proxy listening on ${bound.host}:${bound.port}`);
    } catch (err) {
      warn(
        `proxy: could not listen on ${config.proxy.host}:${config.proxy.port}: ${String(err)}`,
      );
      proxy = undefined;
    }
  };

  const runtime: GatewayRuntime = {
    gateway,
    sinks,
    outbox,
    async listen() {
      const bound = await gateway.listen();
      // Retention runs only for a serving gateway, never for a composed one.
      if (!pruneTimer) {
        pruneNow();
        pruneTimer = setInterval(
          pruneNow,
          config.contentLog.pruneIntervalMinutes * 60_000,
        );
        pruneTimer.unref?.();
      }
      await startProxy(bound.host, bound.port);
      // Like retention, the probe's schedule runs only for a serving gateway.
      conformance?.start();
      // Task 128: where `aipp stop` finds this gateway. Not being able to
      // write it costs the stop command, not the gateway.
      try {
        writeControlFile(home, {
          pid: process.pid,
          host: bound.host,
          port: bound.port,
          token: controlToken,
          startedAt: new Date(now()).toISOString(),
        });
      } catch (err) {
        warn(
          `control file not written, aipp stop will not find this gateway: ${String(err)}`,
        );
      }
      if (
        options.configFile &&
        config.server.configReload.enabled &&
        !configWatcher
      ) {
        configWatcher = new ConfigWatcher({
          path: options.configFile,
          pollMs: config.server.configReload.pollSeconds * 1000,
          load: (path) => loadConfig(path),
          apply: (next) => runtime.reload(next),
          log: warn,
        });
        configWatcher.start();
      }
      return bound;
    },
    reload(next) {
      const plan = planReload(running, applyRoutingPreset(next));
      // Task 136. Also when nothing is applied: the gateway's own preset may
      // cover the setting that changed, while a key's preset does not.
      writtenRouting = next.routing;
      presetRoutings.clear();
      if (plan.applied.length > 0) {
        // No await from here to the end: the parts change together.
        running = plan.effective;
        gateway.applyConfig(running);
        budget?.updateConfig(running.budget);
        alerts?.updateConfig(running.alerts);
        anomalyDetector?.updateConfig(running.anomaly);
        cache?.updateConfig(running.cache);
      }
      return { applied: plan.applied, pending: plan.pending };
    },
    stop(options = {}) {
      if (options.force) {
        forced = true;
        endGrace?.();
      }
      stopping ??= shutDown();
      return stopping;
    },
    onStopRequest(listener) {
      stopListeners.push(listener);
    },
  };

  /** Ends the wait for running requests; set while a shutdown waits. */
  let endGrace: (() => void) | undefined;
  /** A forced stop was asked for, possibly before the wait began. */
  let forced = false;
  let stopping: Promise<void> | undefined;

  /**
   * Wait for running requests, at most the grace period, then cut the rest
   * (Task 105). The stores are closed only after this: a stream that ends
   * here still has to write its usage event to the outbox and the ledger.
   */
  const drainRequests = async (): Promise<void> => {
    const active = (): number =>
      gateway.activeRequests() + (proxy?.activeRequests() ?? 0);
    const graceMs = config.server.shutdownGraceSeconds * 1000;
    if (active() > 0 && graceMs > 0 && !forced) {
      // A request relayed by the proxy is counted by both; one sent to the
      // gateway directly, or relayed to Anthropic, by one of them.
      const running = Math.max(
        gateway.activeRequests(),
        proxy?.activeRequests() ?? 0,
      );
      warn(
        `shutdown: waiting up to ${config.server.shutdownGraceSeconds} s for ` +
          `${running} running request(s); stop again to cut them now`,
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all([gateway.whenIdle(), proxy?.whenIdle()]),
        new Promise<void>((resolve) => {
          endGrace = resolve;
          timer = setTimeout(resolve, graceMs);
        }),
      ]);
      clearTimeout(timer);
      endGrace = undefined;
    }
    const left = gateway.activeRequests();
    if (left > 0) {
      warn(`shutdown: cutting ${left} request(s) that did not finish in time`);
      gateway.closeConnections();
    }
    proxyState.listening = false;
    await within(SHUTDOWN_SETTLE_MS, proxy?.close());
    // A cut request still has to notice, estimate its usage and emit its
    // event. That takes milliseconds; the bound only stops a stuck handler
    // from holding the process open.
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      gateway.whenIdle(),
      new Promise<void>((resolve) => {
        settleTimer = setTimeout(resolve, SHUTDOWN_SETTLE_MS);
      }),
    ]);
    clearTimeout(settleTimer);
    if (gateway.activeRequests() > 0) {
      warn(
        `shutdown: ${gateway.activeRequests()} request(s) did not end after being cut; their usage events may be missing`,
      );
    }
    // Whatever is still connected would keep the process alive.
    gateway.closeConnections();
    gateway.close();
  };

  /** Wait for work, but no longer than `ms`: a stop must end. */
  const within = async (
    ms: number,
    work: Promise<unknown> | undefined,
  ): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
    clearTimeout(timer);
  };

  const shutDown = async (): Promise<void> => {
    // 1. Stop accepting new work, then let running requests finish.
    proxy?.stopAccepting();
    gateway.beginShutdown();
    await drainRequests();
    // 2. Stop the export pump so no new flush starts during teardown.
    if (pump) {
      clearInterval(pump);
    }
    if (limitPump) {
      clearInterval(limitPump);
    }
    if (pruneTimer) {
      clearInterval(pruneTimer);
    }
    // A probe under way ends after its current request (Task 143): its usage
    // must be recorded before the stores close.
    await within(SHUTDOWN_SETTLE_MS, conformance?.close());
    configWatcher?.stop();
    // A running prune finishes its rewrite before the sinks drain; it can
    // take a minute on a large log, so say why shutdown waits.
    if (pruning) {
      warn('history: waiting for the running prune to finish before exit');
      await within(PRUNE_WAIT_MS, pruning);
    }
    // 3. Drain in-flight sink queues so buffered events are persisted, then
    //    the logs that are not sinks (Task 113).
    await sinks.drain();
    await subscriptionWindows?.flush();
    await shadowRecorder?.flush();
    await sessionClassRecorder?.flush();
    await secretScanRecorder.flush();
    // 4. Final Tokemetry flush so committed events export before exit.
    if (batcher) {
      try {
        await within(FINAL_EXPORT_MS, batcher.flushOnce());
      } catch (err) {
        warn(`tokemetry: final flush failed: ${String(err)}`);
      }
    }
    // Last window readings for Tokemetry (Task 67.3); never throws.
    await within(FINAL_EXPORT_MS, limitPusher?.flush());
    // 5. Close every SQLite-backed component (outbox, budget, cache, mesh,
    //    sessions, traces, alerts).
    for (const c of closables) {
      try {
        c.close();
      } catch {
        // Best-effort: a failed close must not block the rest of teardown.
      }
    }
    // Last (Task 128): `aipp stop` waits for this file to go, and by then
    // everything is written and closed.
    try {
      removeControlFile(home, controlToken);
    } catch {
      // A file that stays is recognised as stale by its dead process id.
    }
  };
  return runtime;
}
