/**
 * The gateway's own endpoints, as opposed to the model surfaces (Task 108;
 * moved out of server.ts unchanged): the dashboard page and its read-only
 * API, the memory views, the cost estimate and the council.
 *
 * None of them talks to a provider directly. The council sends its stages
 * back through the gateway's request handler, like any client.
 */

import { CouncilError, runCouncil } from '../council/core.js';
import {
  councilHost,
  councilRequestSchema,
  councilSettings,
  type CouncilRequest,
} from '../council/host.js';
import { exporterHealth } from '../integrations/tokemetry/index.js';
import { DEFAULT_LIABILITY_SETTINGS } from '../ops/budget/liability.js';
import {
  dashboardHtml,
  deadLetterView,
  getRun,
  HistorySummarizer,
  listRuns,
  listSessions,
  routeOfRun,
  sessionTimeline,
} from '../ops/dashboard/index.js';
import { ratesFor } from '../ops/pricing/snapshot.js';
import { CONFORMANCE_FILE, statusFromFile } from '../ops/conformance/index.js';
import { dataFile, DATA_FILES } from '../ops/trackers/paths.js';
import { chatError } from '../protocols/openai-chat/index.js';
import { gatewayAuthorized } from './gateway-auth.js';
import { timingSafeEqualStr } from '../config/security.js';
import { isLoopbackHost } from '../config/loader.js';
import {
  CONTENT_KEY_HEADER,
  CONTROL_HEADER,
  contentKey,
} from '../runtime/control.js';
import { EstimateRateLimiter, estimateChat } from './openai-endpoints.js';
import { chatErrorResponse, header, json, queryParam } from './request-util.js';
import type { GatewayDeps, GatewayRequest, GatewayResponse } from './server.js';
import { forecastSnapshot } from '../ops/subscription/forecast.js';
import { planStopped } from '../ops/subscription/windows.js';

/**
 * Content-Security-Policy for the dashboard page (Task 93). The page carries
 * its script and style inline and talks only to this gateway.
 */
const DASHBOARD_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
  "connect-src 'self'; base-uri 'none'; form-action 'none'; " +
  "frame-ancestors 'none'";

/** Requests `GET /api/runs` lists by default, and at most. */
const DEFAULT_RUNS_LIMIT = 100;
const MAX_RUNS_LIMIT = 500;

/** `/api/runs/<id>/route`: the route one request took (Task 123). */
const RUN_ROUTE_SUFFIX = '/route';

/** A whole number from a query value, within 1..max; else the default. */
function boundedInt(
  raw: string | undefined,
  fallback: number,
  max: number,
): number {
  const value = Number(raw);
  return raw !== undefined && Number.isInteger(value) && value >= 1
    ? Math.min(value, max)
    : fallback;
}

/** A path segment with its percent-encoding undone; undefined when bad. */
function decoded(segment: string): string | undefined {
  try {
    return decodeURIComponent(segment);
  } catch {
    return undefined;
  }
}

/** What the management endpoints need from the gateway. */
export interface ManagementDeps {
  deps: GatewayDeps;
  /** The resolved gateway access token, if one is configured. */
  accessToken: string | undefined;
  /** The gateway's request handler; the council's stages go through it. */
  handle(request: GatewayRequest): Promise<GatewayResponse>;
  /** How many requests are being handled right now. */
  activeRequests?(): number;
}

/**
 * How long after its answer the shutdown route starts the stop, ms. The
 * answer has to be on its way first: the stop counts running requests,
 * and the request that asked for it should not be one of them.
 */
export const SHUTDOWN_START_DELAY_MS = 100;

/** The dashboard, memory, estimate and council endpoints. */
export class ManagementApi {
  private readonly deps: GatewayDeps;
  private readonly accessToken: string | undefined;
  private readonly handle: ManagementDeps['handle'];
  private readonly activeRequests: () => number;
  private readonly estimateLimiter: EstimateRateLimiter;
  /**
   * The dashboard summary, folded forward over the append-only history log
   * so a poll reads only what was appended since the last one (Task 84).
   * Created on first use: the data directory is only needed by the dashboard.
   */
  private historySummarizer?: HistorySummarizer;

  constructor(wiring: ManagementDeps) {
    this.deps = wiring.deps;
    this.accessToken = wiring.accessToken;
    this.handle = wiring.handle;
    this.activeRequests = wiring.activeRequests ?? (() => 0);
    this.estimateLimiter = new EstimateRateLimiter({ now: wiring.deps.now });
  }

  /**
   * Answer a management request, or return undefined when the path is not
   * a management endpoint.
   */
  route(
    request: GatewayRequest,
    path: string,
  ): Promise<GatewayResponse> | GatewayResponse | undefined {
    if (request.method === 'POST' && path === '/v1/estimate') {
      return this.handleEstimate(request);
    }
    if (request.method === 'POST' && path === '/api/council') {
      return this.handleCouncil(request);
    }
    if (request.method === 'POST' && path === '/api/conformance/run') {
      return this.handleConformanceRun(request);
    }
    if (request.method === 'POST' && path === '/api/shutdown') {
      return this.handleShutdown(request);
    }
    if (request.method === 'POST' && path === '/api/exporter/redrive') {
      return this.handleRedrive();
    }
    if (request.method === 'GET' && path === '/metrics') {
      return this.handleMetrics(request);
    }
    if (
      request.method === 'GET' &&
      (path === '/v1/mesh/stats' ||
        path === '/v1/memory/semantic' ||
        path === '/v1/memory/episodic')
    ) {
      return this.handleMemory(request, path);
    }
    if (request.method === 'GET' && (path === '/' || path === '/dashboard')) {
      if (
        !gatewayAuthorized(request.headers, this.deps.config, this.accessToken)
      ) {
        return json(403, { error: 'dashboard requires authorization' });
      }
      return {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
          // The page is self-contained: inline script and style only, and it
          // may fetch nothing but this gateway's own API (Task 93).
          'content-security-policy': DASHBOARD_CSP,
          'x-content-type-options': 'nosniff',
          'x-frame-options': 'DENY',
        },
        body: dashboardHtml(),
      };
    }
    if (request.method === 'GET' && path.startsWith('/api/')) {
      return this.handleDashboardApi(request, path);
    }
    return undefined;
  }

  /**
   * `GET /metrics` (Task 115): the process's metrics in the Prometheus
   * text format, behind the management-auth rule like the dashboard. They
   * hold no content and no identifiers, but they do tell which providers
   * are used and how much.
   */
  private handleMetrics(request: GatewayRequest): GatewayResponse {
    if (
      !gatewayAuthorized(request.headers, this.deps.config, this.accessToken)
    ) {
      return json(403, { error: 'metrics require authorization' });
    }
    if (!this.deps.metrics) {
      return json(404, {
        error: 'metrics are off; set metrics.enabled to true',
      });
    }
    return {
      status: 200,
      headers: {
        'content-type': 'text/plain; version=0.0.4; charset=utf-8',
        'cache-control': 'no-store',
      },
      body: this.deps.metrics.render(),
    };
  }

  /**
   * Whether this caller may read logged prompts and answers (Task 142):
   * with the content key, or with the access token where one is needed.
   */
  private mayReadContent(headers: Record<string, string>): boolean {
    const { control, config } = this.deps;
    const presented = header(headers, CONTENT_KEY_HEADER);
    return (
      (!isLoopbackHost(config.server.host) &&
        gatewayAuthorized(headers, config, this.accessToken)) ||
      (control !== undefined &&
        presented !== undefined &&
        timingSafeEqualStr(presented, contentKey(control.token)))
    );
  }

  /**
   * The local dashboard's read-only JSON API (behind the management-auth rule).
   * Request/response content is exposed only when content logging is on. Never
   * performs network I/O. History reads are chunked and asynchronous (Task 84):
   * the log can be gigabytes, so it is never loaded whole.
   */
  private async handleDashboardApi(
    request: GatewayRequest,
    path: string,
  ): Promise<GatewayResponse> {
    if (
      !gatewayAuthorized(request.headers, this.deps.config, this.accessToken)
    ) {
      return json(403, { error: 'dashboard API requires authorization' });
    }
    const historyPath = dataFile(DATA_FILES.history, this.deps.dataDir);
    const logging = this.deps.config.contentLog.enabled;
    const contentOn = logging && this.mayReadContent(request.headers);

    if (path === '/api/summary') {
      this.historySummarizer ??= new HistorySummarizer(
        historyPath,
        undefined,
        this.deps.config.budget.unpriced.freeProviders,
      );
      return json(200, await this.historySummarizer.read());
    }
    if (path === '/api/runs') {
      // Task 123: `limit` for a longer list, `since` (ms since the epoch)
      // for the live tail, which asks only for what is new.
      const limit = boundedInt(
        queryParam(request.url, 'limit'),
        DEFAULT_RUNS_LIMIT,
        MAX_RUNS_LIMIT,
      );
      const since = Number(queryParam(request.url, 'since'));
      return json(
        200,
        await listRuns(
          historyPath,
          // Never in the list (Task 142): 500 whole prompts at a time, which
          // the dashboard polled and did not show. One run has its content.
          false,
          limit,
          Number.isFinite(since) && since > 0 ? { since } : {},
        ),
      );
    }
    if (path.startsWith('/api/runs/') && path.endsWith(RUN_ROUTE_SUFFIX)) {
      // Task 123: the attempts one request made, from the routing log.
      const id = decoded(
        path.slice('/api/runs/'.length, -RUN_ROUTE_SUFFIX.length),
      );
      if (id === undefined) {
        return json(400, { error: 'run id is not valid percent-encoding' });
      }
      return json(200, {
        id,
        attempts: await routeOfRun(
          dataFile(DATA_FILES.routingLog, this.deps.dataDir),
          id,
        ),
      });
    }
    if (path === '/api/sessions') {
      return json(200, await listSessions(historyPath));
    }
    if (path.startsWith('/api/sessions/')) {
      const id = decoded(path.slice('/api/sessions/'.length));
      if (id === undefined) {
        return json(400, { error: 'session id is not valid percent-encoding' });
      }
      return json(200, {
        sessionId: id,
        runs: await sessionTimeline(historyPath, id),
      });
    }
    if (path === '/api/exporter/dead') {
      return json(
        200,
        this.deps.outbox
          ? deadLetterView(this.deps.outbox)
          : { total: 0, byError: [], rows: [] },
      );
    }
    if (path === '/api/conformance') {
      // Task 124: the last probe of the configured providers.
      const cfg = this.deps.config.conformance;
      return json(
        200,
        this.deps.conformance?.status() ??
          statusFromFile(cfg, dataFile(CONFORMANCE_FILE, this.deps.dataDir)),
      );
    }
    if (path === '/api/overflow') {
      // Task 123: the overflow cap and what this month has used of it.
      const dynamic = this.deps.config.routing.dynamic;
      const spend = this.deps.overflowSpend;
      return json(200, {
        mode: dynamic.mode,
        capUsd: dynamic.overflowMonthlyUsd,
        bookedUsd: spend?.booked() ?? 0,
        reservedUsd: spend?.reserved() ?? 0,
      });
    }
    if (path.startsWith('/api/runs/')) {
      let id: string;
      try {
        id = decodeURIComponent(path.slice('/api/runs/'.length));
      } catch {
        return json(400, { error: 'run id is not valid percent-encoding' });
      }
      const run = await getRun(historyPath, id, contentOn);
      return run
        ? json(200, {
            ...run,
            ...(logging && !contentOn ? { contentLocked: true } : {}),
          })
        : json(404, { error: 'run not found' });
    }
    if (path === '/api/exporter') {
      const health = this.deps.outbox
        ? exporterHealth(this.deps.outbox)
        : {
            pending: 0,
            exported: 0,
            dead: 0,
            expired: 0,
            refused: 0,
            healthy: true,
          };
      return json(200, health);
    }
    if (path === '/api/subscription-windows') {
      return json(200, {
        enabled: this.deps.config.subscriptionWindows.enabled,
        thresholds: this.deps.config.subscriptionWindows.thresholds,
        // Task 116: each snapshot with where its windows are heading.
        snapshots: (this.deps.subscriptionWindows?.snapshots() ?? []).map(
          (snapshot) => ({
            ...snapshot,
            planStopped: planStopped(snapshot, this.deps.now?.() ?? Date.now()),
            forecast: forecastSnapshot(
              snapshot,
              this.deps.now?.() ?? Date.now(),
            ),
          }),
        ),
      });
    }
    if (path === '/api/cache-health') {
      // Task 118: sessions whose prompt cache is, or is not, being reused.
      return json(200, {
        enabled: this.deps.config.cacheHealth.enabled,
        minReadShare: this.deps.config.cacheHealth.minReadShare,
        reports:
          this.deps.cacheHealth?.reports(this.deps.now?.() ?? Date.now()) ?? [],
      });
    }
    if (path === '/api/budget') {
      return json(200, this.deps.budget?.getStatus() ?? { enabled: false });
    }
    return json(404, { error: `no dashboard route for ${path}` });
  }

  /**
   * `POST /api/exporter/redrive` (Task 123): put every dead letter back
   * in the queue, as `aipp tokemetry redrive` does. A change, so a
   * POST: the listener's browser guard (Task 93) refuses it from another
   * origin or without a JSON content type, and off loopback the gateway
   * has already asked for its access token (Gateway.handle).
   */
  private handleRedrive(): GatewayResponse {
    if (!this.deps.outbox) {
      return json(404, { error: 'the Tokemetry export is off' });
    }
    const revived = this.deps.outbox.redrive(this.deps.now?.() ?? Date.now());
    return json(200, { revived });
  }

  /**
   * Read-only local memory endpoints (mesh stats, semantic and episodic
   * memory). Behind the management-auth rule; 404 when mesh is disabled or no
   * store is wired. Never performs network I/O.
   */
  private handleMemory(request: GatewayRequest, path: string): GatewayResponse {
    if (
      !gatewayAuthorized(request.headers, this.deps.config, this.accessToken)
    ) {
      return json(403, { error: 'management endpoint requires authorization' });
    }
    if (!this.deps.mesh || !this.deps.config.mesh.enabled) {
      return json(404, { error: 'mesh is disabled' });
    }
    const store = this.deps.mesh;
    if (path === '/v1/mesh/stats') {
      return json(200, store.stats());
    }
    if (path === '/v1/memory/semantic') {
      return json(200, { atoms: store.querySemantic() });
    }
    const session = queryParam(request.url, 'session');
    return json(200, { events: store.queryEpisodic(session) });
  }

  /**
   * `POST /v1/estimate` (epic AIPP-8). Pre-flight token and cost estimate,
   * priced from the Tokemetry snapshot only (unpriced models get no cost);
   * never forwards to a provider. Rate-limited per
   * client to 60/min (legacy parity).
   */
  private handleEstimate(request: GatewayRequest): GatewayResponse {
    const clientKey =
      request.client?.label ??
      header(request.headers, 'x-client-id') ??
      header(request.headers, 'x-forwarded-for') ??
      header(request.headers, 'x-claude-code-session-id') ??
      'anonymous';
    const limit = this.estimateLimiter.check(clientKey);
    if (!limit.allowed) {
      return {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'retry-after': String(
            Math.ceil((limit.retryAfterMs ?? 60_000) / 1000),
          ),
        },
        body: JSON.stringify(
          chatError(
            'rate_limit_error',
            'Estimate rate limit exceeded (60/min)',
            {
              code: 'rate_limited',
            },
          ),
        ),
      };
    }

    let body: unknown;
    try {
      body = JSON.parse(request.body);
    } catch {
      return chatErrorResponse(
        400,
        chatError('invalid_request_error', 'Request body is not valid JSON'),
      );
    }
    const model = (body as { model?: unknown } | null)?.model;
    if (typeof model !== 'string' || model.length === 0) {
      return chatErrorResponse(
        400,
        chatError('invalid_request_error', 'model: Field required', {
          param: 'model',
        }),
      );
    }
    const snapshot = this.deps.pricing?.current();
    const estimate = estimateChat(body as { model: string }, {
      overrides: this.deps.config.models.overrides,
      providers: this.deps.registry.customIds?.(),
      // Task 25: Tokemetry's prices when the snapshot has the model;
      // otherwise unpriced (no cost), never a guess (Q7).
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
    if (!estimate) {
      return chatErrorResponse(
        400,
        chatError('invalid_request_error', `Unknown model "${model}"`, {
          param: 'model',
        }),
      );
    }
    return json(200, estimate);
  }

  /**
   * `POST /api/council` (Task 74.2): run the council on one question. Every
   * stage goes back through {@link handle} as an ordinary request.
   */
  /**
   * `POST /api/conformance/run` (Task 124): probe the configured targets
   * now. Without `approveUsd` in the body nothing is sent: the answer is
   * the plan and its cost estimate. With it, the run starts when the
   * estimate is within that amount.
   */
  private async handleConformanceRun(
    request: GatewayRequest,
  ): Promise<GatewayResponse> {
    const service = this.deps.conformance;
    if (!service) {
      return json(501, { error: 'this gateway has no conformance probe' });
    }
    let approveUsd: unknown;
    try {
      const body = JSON.parse(request.body === '' ? '{}' : request.body) as {
        approveUsd?: unknown;
      } | null;
      approveUsd = body?.approveUsd;
    } catch {
      return json(400, { error: 'the body is not JSON' });
    }
    if (approveUsd === undefined) {
      return json(200, {
        ran: false,
        reason: 'not approved',
        plan: service.plan(),
      });
    }
    if (
      typeof approveUsd !== 'number' ||
      !Number.isFinite(approveUsd) ||
      approveUsd <= 0
    ) {
      return json(400, { error: 'approveUsd must be a positive number' });
    }
    const outcome = await service.run('manual', approveUsd);
    return json(outcome.ran ? 200 : 409, outcome);
  }

  /**
   * `POST /api/shutdown` (Task 128): start the orderly stop a stop signal
   * starts. The caller must present the control token of this run, which
   * the gateway wrote to a file only its owner can read; being a local
   * caller is not enough. Body: `{"force": true}` ends the wait for
   * running requests, as a second stop signal does.
   */
  private handleShutdown(request: GatewayRequest): GatewayResponse {
    // Off loopback the gateway has already asked for its access token
    // (Gateway.handle, which then takes it off the headers).
    const control = this.deps.control;
    if (!control) {
      return json(501, {
        error: 'this gateway cannot be stopped over its port',
      });
    }
    const presented = header(request.headers, CONTROL_HEADER);
    if (
      presented === undefined ||
      !timingSafeEqualStr(presented, control.token)
    ) {
      return json(403, {
        error:
          'the control token is missing or wrong; aipp stop reads it from ' +
          'the gateway-control.token file in the state directory',
      });
    }
    let force = false;
    if (request.body.trim() !== '') {
      let body: unknown;
      try {
        body = JSON.parse(request.body);
      } catch {
        return json(400, { error: 'the body is not JSON' });
      }
      const value = (body as { force?: unknown } | null)?.force;
      if (value !== undefined && typeof value !== 'boolean') {
        return json(400, { error: 'force must be true or false' });
      }
      force = value === true;
    }
    const timer = setTimeout(
      () => control.requestStop(force),
      SHUTDOWN_START_DELAY_MS,
    );
    // Not a reason to keep the process alive if it is ending anyway.
    timer.unref?.();
    return json(202, {
      stopping: true,
      force,
      graceSeconds: this.deps.config.server.shutdownGraceSeconds,
      // Without this request.
      activeRequests: Math.max(0, this.activeRequests() - 1),
    });
  }

  private async handleCouncil(
    request: GatewayRequest,
  ): Promise<GatewayResponse> {
    const cfg = this.deps.config.council;
    if (!cfg.enabled) {
      return json(403, {
        error: 'the council is off (council.enabled is false)',
      });
    }
    let body: CouncilRequest;
    try {
      body = councilRequestSchema.parse(JSON.parse(request.body));
    } catch (err) {
      return json(400, {
        error: `bad council request: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    const project = body.project ?? header(request.headers, 'x-aipp-project');
    const deps = councilHost({
      // The council's own requests are the caller's (Task 122): they are
      // recorded under its local key and held to that key's limits.
      handle: (r) =>
        this.handle({
          ...r,
          ...(request.client ? { client: request.client } : {}),
        }),
      pricing: () => this.deps.pricing?.current(),
      charsPerToken:
        this.deps.config.budget.admission?.charsPerToken ??
        DEFAULT_LIABILITY_SETTINGS.charsPerToken,
      ...(this.accessToken ? { gatewayToken: this.accessToken } : {}),
      ...(project ? { project } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
    });
    try {
      const result = await runCouncil(
        body.question,
        councilSettings(cfg, body),
        deps,
      );
      return json(200, result);
    } catch (err) {
      if (err instanceof CouncilError) {
        return json(422, { error: err.message, costUsd: err.spentUsd });
      }
      throw err;
    }
  }
}
