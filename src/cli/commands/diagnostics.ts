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
import { dataFile, DATA_FILES } from '../../ops/index.js';
import type { Config } from '../../config/index.js';
import { readPolicyFile } from '../../routing/index.js';
import { createReadStream, existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { PriceSnapshotStore } from '../../ops/pricing/store.js';
import {
  buildProviderRegistry,
  providerKeyEnv,
  type ProviderEntryConfig,
} from '../../gateway/providers.js';
import { PRODUCT_VERSION } from '../../identity.js';
import {
  doctorReport,
  catalogueLines,
  type CatalogueStats,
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
import { type CliIO, type CliDeps, printReport } from '../shared.js';
import { flagValue, hasFlag } from '../args.js';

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
export function cmdDoctor(io: CliIO, file: string): number {
  try {
    const { config, warnings } = loadConfig(file);
    for (const w of warnings) {
      io.err(`warning: ${w}`);
    }
    // Only the provider list is needed here. Credentials are left out so an
    // unresolved credentialRef is reported as a warning below instead of
    // aborting the whole check.
    const providers = Object.fromEntries(
      Object.entries(
        config.providers as Record<string, ProviderEntryConfig | undefined>,
      ).map(([id, e]) => [id, e ? { ...e, credential: undefined } : e]),
    );
    const registry = buildProviderRegistry({
      env: process.env,
      providers,
      warn: (m) => io.err(`warning: ${m}`),
    });
    const disabled = registry.disabledIds();
    const pricing = new PriceSnapshotStore({
      path: dataFile('pricing-snapshot.json'),
    });
    pricing.load();
    return printReport(
      io,
      doctorReport(config, {
        version: PRODUCT_VERSION,
        nodeVersion: process.version,
        platform: `${process.platform}/${process.arch}`,
        env: process.env,
        providers: registry
          .ids()
          .sort()
          .map((id) => ({ id, disabled: disabled.has(id) })),
        keyEnv: providerKeyEnv(config.providers),
        pricing: pricing.stats(),
        catalogue: catalogueStats(config, new Date()),
        ...((policy) => ({
          policyLoaded: config.routing.policy.enforce && policy.policy !== null,
          policyProblems: policy.problems,
          policyNotes: policy.notes,
        }))(readPolicyFile()),
        stateFiles: unrestrictedStateFiles(configHome()),
      }),
    );
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}
