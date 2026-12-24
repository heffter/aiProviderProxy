/**
 * `aipp doctor`, `aipp models` and `aipp classifier-eval`: checks of the
 * installation, the model catalogue and the difficulty classifier.
 *
 * Split out of `cli.ts` (Task 114); behaviour and output are unchanged.
 */

import {
  configHome,
  loadConfig,
  redactError,
  unrestrictedStateFiles,
} from '../../config/index.js';
import {
  CONFORMANCE_FILE,
  dataFile,
  DATA_FILES,
  statusFromFile,
} from '../../ops/index.js';
import type { Config } from '../../config/index.js';
import { readPolicyFile } from '../../routing/index.js';
import {
  createReadStream,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PriceSnapshotStore } from '../../ops/pricing/store.js';
import {
  buildProviderRegistry,
  envWithCredentials,
  providerKeyEnv,
  type ProviderEntryConfig,
} from '../../gateway/providers.js';
import { MIN_NODE_VERSION, PRODUCT_VERSION } from '../../identity.js';
import { TokemetryOutbox } from '../../integrations/tokemetry/index.js';
import { proxyFiles } from '../../proxy/state.js';
import { readHistory } from '../../ops/dashboard/data.js';
import { buildSavingsReport } from '../../ops/savings/report.js';
import { resolveModel } from '../../models/aliases.js';
import { createHttpTransport } from '../../gateway/transport.js';
import { createEgressFetch } from '../../net/egress.js';
import { egressPolicyForConfig } from '../../runtime/composition.js';
import { checkProviders, type ProviderCheck } from '../provider-check.js';
import {
  doctorReport,
  catalogueLines,
  type CatalogueStats,
  type DoctorContext,
} from '../operator.js';
import {
  CATALOGUE_FILE,
  CatalogueRefreshError,
  catalogueInEffect,
  fetchCatalogue,
  saveStoredCatalogue,
} from '../../models/catalogue-store.js';
import { catalogueAgeDays } from '../../models/catalogue.js';
import { routingTableGaps } from '../../routing/table-check.js';
import {
  compareClassifiers,
  comparisonLines,
  type RecordedRequest,
} from '../../routing/classifier-eval.js';
import { estimateInputTokens } from '../../ops/budget/liability.js';
import { floorGaps, qualityTable } from '../../routing/dynamic.js';
import { defaultEgressFetch } from '../../net/egress.js';
import {
  type CliIO,
  type CliDeps,
  positiveInt,
  printReport,
} from '../shared.js';
import { flagValue, hasFlag, lastValue, parseOptions } from '../args.js';

/** The model catalogue in effect, summarised for the operator (Task 109). */
function catalogueStats(config: Config, now: Date): CatalogueStats {
  const { catalogue } = catalogueInEffect(
    dataFile(CATALOGUE_FILE),
    config.models.catalogue.overrides,
  );
  return {
    models: catalogue.models.size,
    generatedAt: catalogue.generatedAt,
    ageDays: catalogueAgeDays(catalogue.generatedAt, now.getTime()),
    maxAgeDays: config.models.catalogue.maxAgeDays,
    sources: catalogue.sources,
    problems: catalogue.problems.map((p) => p.message),
    unknownNames: [
      ...new Set(
        [
          ...routingTableGaps(catalogue),
          // The owner's own equivalents are checked like the shipped ones.
          ...routingTableGaps(catalogue, {
            crossProvider: config.routing.crossProviderCascade.modelMapping,
          }),
        ].map((g) => g.model),
      ),
    ].sort(),
    floorGaps: floorGaps(qualityTable(config.routing.dynamic.qualityTiers)).map(
      (gap) =>
        gap.servedBy
          ? `no model is rated "${gap.floor}": a ${gap.complexity} turn is routed to a "${gap.servedBy}" model (rate one in routing.dynamic.qualityTiers)`
          : `no model is rated "${gap.floor}" or better: a ${gap.complexity} turn stays where it is`,
    ),
  };
}

/** The requests recorded in a content log, one per line that has one. */
async function* recordedRequests(
  historyFile: string,
): AsyncGenerator<RecordedRequest> {
  const lines = createInterface({
    input: createReadStream(historyFile),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (!line.includes('"content"')) {
      continue;
    }
    try {
      const parsed = JSON.parse(line) as {
        sessionId?: unknown;
        content?: { request?: unknown };
      };
      const request = parsed.content?.request;
      if (request !== null && typeof request === 'object') {
        yield {
          ...(typeof parsed.sessionId === 'string'
            ? { sessionId: parsed.sessionId }
            : {}),
          request,
        };
      }
    } catch {
      // A malformed line is skipped, not fatal.
    }
  }
}

/**
 * `aipp classifier-eval` (Task 111): run both classifier modes over the
 * requests in the content log and show where their verdicts differ. Local
 * files only; no model is called and no request text is printed.
 */
export async function cmdClassifierEval(
  args: string[],
  io: CliIO,
  file: string,
): Promise<number> {
  try {
    const { config } = loadConfig(file);
    const historyFile =
      flagValue(args, '--history') ?? dataFile(DATA_FILES.history);
    if (!existsSync(historyFile)) {
      io.err(
        `No content log at ${historyFile}. Turn content logging on (contentLog.enabled) and use the gateway for a while, or pass --history <file>.`,
      );
      return 1;
    }
    const comparison = await compareClassifiers(
      recordedRequests(historyFile),
      config.routing.classifier,
      estimateInputTokens,
    );
    io.out(
      `Classifier modes compared on ${historyFile} (in effect: ${config.routing.classifier.mode})`,
    );
    for (const line of comparisonLines(comparison)) {
      io.out(line);
    }
    return 0;
  } catch (error) {
    io.err(`classifier-eval failed: ${(error as Error).message}`);
    return 1;
  }
}

const MODELS_USAGE =
  'usage: aipp models status|refresh [--dry-run] [--snapshot <file>]';

/**
 * `aipp models` (Task 109): show the model catalogue in effect, or fetch
 * it anew from `models.catalogue.refreshUrl`. A refresh contacts that one
 * endpoint and nothing else; `--dry-run` downloads and checks but writes
 * nothing. The gateway reads the new file at its next start.
 */
export async function cmdModels(
  args: string[],
  io: CliIO,
  file: string,
  deps: CliDeps,
): Promise<number> {
  try {
    const { config } = loadConfig(file);
    const now = deps.now?.() ?? new Date();
    const settings = config.models.catalogue;
    if (args[0] === 'status') {
      const stats = catalogueStats(config, now);
      let warnings = 0;
      const warned: string[] = [];
      const lines = catalogueLines(stats, (text) => {
        warnings += 1;
        warned.push(`  WARN ${text}`);
      });
      io.out('Model catalogue');
      for (const line of [lines[0], ...warned, ...lines.slice(1)]) {
        io.out(line);
      }
      io.out(`  sources: ${stats.sources.join('; ')}`);
      io.out(`  refresh endpoint: ${settings.refreshUrl} (${settings.format})`);
      return warnings > 0 ? 1 : 0;
    }
    if (args[0] !== 'refresh') {
      io.err(MODELS_USAGE);
      return 2;
    }
    const path = dataFile(CATALOGUE_FILE);
    const { catalogue } = catalogueInEffect(path, []);
    const fetched = await fetchCatalogue({
      url: settings.refreshUrl,
      format: settings.format,
      ...(settings.sha256 ? { pin: settings.sha256 } : {}),
      currentCount: catalogue.models.size,
      now,
      fetch:
        deps.catalogueFetch ?? ((url, init) => defaultEgressFetch()(url, init)),
    });
    io.out(`${fetched.models.length} model(s) from ${settings.refreshUrl}`);
    io.out(`SHA-256 of the download: ${fetched.sourceSha256}`);
    if (hasFlag(args, '--dry-run')) {
      io.out('dry run: nothing was written');
      return 0;
    }
    // For maintainers: the same records as a file to ship with the program
    // (src/models/catalogue-snapshot.json). The catalogue in use is not
    // touched.
    const snapshot = flagValue(args, '--snapshot');
    if (snapshot) {
      const { sha256: _sum, sourceSha256: _source, ...shippable } = fetched;
      writeFileSync(snapshot, JSON.stringify(shippable, null, 1) + '\n');
      io.out(`snapshot written to ${snapshot}`);
      return 0;
    }
    saveStoredCatalogue(path, fetched);
    io.out(`written to ${path}; the gateway reads it at its next start`);
    return 0;
  } catch (err) {
    if (err instanceof CatalogueRefreshError) {
      io.err(`error: ${err.message}; the catalogue in use is unchanged`);
      return 1;
    }
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

/**
 * `aipp doctor` (Task 41): versions, network exposure, durability, egress
 * guard, credential modes and the spend guarantee scope. Exits 1 when it
 * finds something to fix. Prints whether secrets are configured, never them.
 */
const DOCTOR_USAGE =
  'usage: aipp doctor [--check-providers [--timeout <seconds>]]';

/** How long one provider may take to answer `--check-providers`. */
export const DEFAULT_PROVIDER_CHECK_SECONDS = 10;

/**
 * How many of the newest history entries `aipp doctor` looks at for
 * models without a price. The history can be gigabytes; this keeps the
 * check to its tail.
 */
export const DOCTOR_HISTORY_REQUESTS = 2000;

/**
 * `aipp doctor [--check-providers]`. Without the flag nothing is sent
 * anywhere and no key is used; with it, each enabled provider is asked one
 * free question with the gateway's own key (see provider-check.ts).
 */
export async function cmdDoctor(
  args: string[],
  io: CliIO,
  file: string,
  deps: CliDeps = {},
): Promise<number> {
  const options = parseOptions(args, {
    flags: ['--check-providers'],
    values: { '--timeout': (raw) => positiveInt(raw) !== undefined },
  });
  if (!options) {
    io.err(DOCTOR_USAGE);
    return 2;
  }
  const checkProvidersAsked = options.flags.has('--check-providers');
  const timeoutSeconds =
    positiveInt(lastValue(options, '--timeout')) ??
    DEFAULT_PROVIDER_CHECK_SECONDS;
  try {
    const { config, warnings } = loadConfig(file);
    for (const w of warnings) {
      io.err(`warning: ${w}`);
    }
    const entries = config.providers as Record<
      string,
      ProviderEntryConfig | undefined
    >;
    // Only the provider list is needed here. Credentials are left out so an
    // unresolved credentialRef is reported as a warning below instead of
    // aborting the whole check.
    const providers = Object.fromEntries(
      Object.entries(entries).map(([id, e]) => [
        id,
        e ? { ...e, credential: undefined, accounts: undefined } : e,
      ]),
    );
    const registry = buildProviderRegistry({
      env: process.env,
      providers,
      warn: (m) => io.err(`warning: ${m}`),
    });
    const disabled = registry.disabledIds();
    const providerList = registry
      .ids()
      .sort()
      .map((id) => ({ id, disabled: disabled.has(id) }));
    const keyEnv = providerKeyEnv(config.providers);
    const pricing = new PriceSnapshotStore({
      path: dataFile('pricing-snapshot.json'),
    });
    pricing.load();
    const home = configHome();
    const now = deps.now?.() ?? new Date();

    // Models used lately that the snapshot has no price for. Without a
    // snapshot every model is unpriced, and the report says that instead.
    const snapshot = pricing.current();
    let unpricedSeen: DoctorContext['unpricedSeen'];
    if (snapshot) {
      const history = await readHistory(
        dataFile(DATA_FILES.history),
        DOCTOR_HISTORY_REQUESTS,
        { dropContent: true },
      );
      unpricedSeen = {
        models: buildSavingsReport(history, snapshot, {
          resolveRequested: (model) =>
            resolveModel(model, { overrides: config.models.overrides }) ??
            undefined,
        }).unpricedModels,
        requests: history.length,
      };
    }

    // The outbox is opened only when it exists: doctor creates nothing.
    let outbox: DoctorContext['outbox'];
    // The file the gateway uses (Task 127): queuePath when it is set.
    const outboxFile =
      config.integrations.tokemetry.queuePath ??
      join(home, 'tokemetry-outbox.db');
    if (deps.openTokemetryOutbox || existsSync(outboxFile)) {
      const box =
        deps.openTokemetryOutbox?.() ??
        new TokemetryOutbox({ path: outboxFile });
      try {
        const counts = box.counts();
        outbox = { pending: counts.pending, dead: counts.dead };
      } finally {
        box.close();
      }
    }

    // Only the certificate is read; the key and the token stay untouched.
    const caCert = proxyFiles(home).caCert;
    const proxyCert = config.proxy.enabled
      ? {
          certPem: existsSync(caCert)
            ? readFileSync(caCert, 'utf8')
            : undefined,
        }
      : undefined;

    let providerChecks: ProviderCheck[] | undefined;
    if (checkProvidersAsked) {
      // Credentials are resolved one provider at a time, so one reference
      // that resolves to nothing does not stop the others being checked.
      const unresolved = new Set<string>();
      let env: NodeJS.ProcessEnv = process.env;
      for (const [id, entry] of Object.entries(entries)) {
        try {
          env = envWithCredentials(env, { [id]: entry }, () => undefined);
        } catch {
          unresolved.add(id);
        }
      }
      const withKeys = buildProviderRegistry({
        env,
        providers,
        warn: () => undefined,
      });
      const transport =
        deps.providerTransport ??
        createHttpTransport(
          createEgressFetch(egressPolicyForConfig(config, withKeys)),
        );
      providerChecks = await checkProviders({
        providers: providerList,
        adapter: (id) => withKeys.get(id),
        keyEnv,
        env,
        unresolved,
        transport,
        timeoutMs: timeoutSeconds * 1000,
      });
    }

    return printReport(
      io,
      doctorReport(config, {
        version: PRODUCT_VERSION,
        nodeVersion: process.version,
        minNodeVersion: MIN_NODE_VERSION,
        platform: `${process.platform}/${process.arch}`,
        env: process.env,
        providers: providerList,
        keyEnv,
        pricing: pricing.stats(),
        catalogue: catalogueStats(config, now),
        ...((policy) => ({
          policyLoaded: config.routing.policy.enforce && policy.policy !== null,
          policyProblems: policy.problems,
          policyNotes: policy.notes,
        }))(readPolicyFile()),
        stateFiles: unrestrictedStateFiles(home),
        now,
        configFile: { path: file, warnings: warnings.length },
        ...(proxyCert ? { proxyCert } : {}),
        ...(outbox ? { outbox } : {}),
        ...(config.conformance.targets.length > 0
          ? {
              conformance: statusFromFile(
                config.conformance,
                dataFile(CONFORMANCE_FILE),
              ),
            }
          : {}),
        ...(unpricedSeen ? { unpricedSeen } : {}),
        ...(providerChecks ? { providerChecks } : {}),
      }),
    );
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}
