/**
 * `aipp key` (Task 122): make, list and revoke the local keys that give
 * each client of the gateway an identity.
 */

import {
  configHome,
  configPath,
  loadConfig,
  redactError,
} from '../../config/index.js';
import {
  LOCAL_KEY_HEADER,
  LocalKeyError,
  createLocalKey,
  readLocalKeys,
  revokeLocalKey,
  type LocalKeyRecord,
} from '../../clients/local-keys.js';
import { keyUse, readKeySpend } from '../../clients/key-spend.js';
import { type CliIO } from '../shared.js';
import { lastValue, parseOptions } from '../args.js';

const KEY_USAGE =
  'usage: aipp key create LABEL [--models PATTERN[,PATTERN...]] [--daily-usd N] [--monthly-usd N] [--preset NAME]\n' +
  '       aipp key list [--json]\n' +
  '       aipp key revoke LABEL|ID';

/** What the command needs from the outside; tests replace it. */
export interface KeyDeps {
  home?: string;
  now?: () => number;
  /** The configuration file, to check a preset's name against. */
  configFile?: string;
}

/** A budget in USD: a number above zero. */
function usd(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^\d+(\.\d+)?$/.test(raw)) {
    return undefined;
  }
  const value = Number(raw);
  return value > 0 ? value : undefined;
}

/** A model list: comma-separated, at least one, none empty. */
function modelList(raw: string | undefined): string[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const models = raw.split(',').map((m) => m.trim());
  return models.length > 0 && models.every((m) => m !== '')
    ? models
    : undefined;
}

const money = (value: number): string => `$${value.toFixed(2)}`;

/** `spent / limit`, or the spend alone when there is no limit. */
const against = (spent: number, limit: number | undefined): string =>
  limit === undefined ? money(spent) : `${money(spent)} / ${money(limit)}`;

function cmdCreate(args: string[], io: CliIO, deps: KeyDeps): number {
  const options = parseOptions(args, {
    values: {
      '--models': (raw) => modelList(raw) !== undefined,
      '--daily-usd': (raw) => usd(raw) !== undefined,
      '--monthly-usd': (raw) => usd(raw) !== undefined,
      '--preset': (raw) => raw !== undefined && raw !== '',
    },
    flags: [],
    positionals: 1,
  });
  if (!options || options.positionals.length !== 1) {
    io.err(KEY_USAGE);
    return 2;
  }
  const models = modelList(lastValue(options, '--models'));
  const dailyUsd = usd(lastValue(options, '--daily-usd'));
  const monthlyUsd = usd(lastValue(options, '--monthly-usd'));
  const preset = lastValue(options, '--preset');
  if (preset !== undefined) {
    const { routing } = loadConfig(deps.configFile ?? configPath()).config;
    if (!Object.hasOwn(routing.presets, preset)) {
      const names = Object.keys(routing.presets);
      io.err(
        `error: there is no routing preset "${preset}"` +
          (names.length > 0 ? `; there are: ${names.join(', ')}` : ''),
      );
      return 1;
    }
  }
  const { key, record } = createLocalKey(
    deps.home ?? configHome(),
    options.positionals[0],
    {
      ...(models ? { models } : {}),
      ...(dailyUsd !== undefined ? { dailyUsd } : {}),
      ...(monthlyUsd !== undefined ? { monthlyUsd } : {}),
      ...(preset !== undefined ? { preset } : {}),
    },
    (deps.now ?? Date.now)(),
  );
  io.out(`created the key "${record.label}" (id ${record.id})`);
  io.out('');
  io.out(`  ${key}`);
  io.out('');
  io.out(
    'This is the only time the key is shown; aipp keeps its hash. A client',
  );
  io.out(`presents it in the ${LOCAL_KEY_HEADER} header:`);
  io.out(
    `  Claude Code     ANTHROPIC_CUSTOM_HEADERS="${LOCAL_KEY_HEADER}: KEY" in its environment`,
  );
  io.out(
    '  Claude Code through the aipp proxy     proxy.clientKey in the aipp configuration',
  );
  io.out(
    `  Codex           env_http_headers = { "${LOCAL_KEY_HEADER}" = "AIPP_KEY" } in the provider's`,
  );
  io.out(
    '                  entry of ~/.codex/config.toml, with the key in AIPP_KEY',
  );
  io.out(`  curl, scripts   -H "${LOCAL_KEY_HEADER}: KEY"`);
  return 0;
}

/** One line of `aipp key list` as data. */
function listed(record: LocalKeyRecord, home: string, now: number) {
  const use = keyUse(readKeySpend(home), record.label, now);
  return {
    label: record.label,
    id: record.id,
    state: record.revokedAt ? 'revoked' : 'valid',
    createdAt: record.createdAt,
    ...(record.revokedAt ? { revokedAt: record.revokedAt } : {}),
    models: record.models ?? null,
    dailyUsd: record.dailyUsd ?? null,
    monthlyUsd: record.monthlyUsd ?? null,
    preset: record.preset ?? null,
    today: use.today,
    month: use.month,
  };
}

function cmdList(args: string[], io: CliIO, deps: KeyDeps): number {
  const options = parseOptions(args, { values: {}, flags: ['--json'] });
  if (!options || options.positionals.length > 0) {
    io.err(KEY_USAGE);
    return 2;
  }
  const home = deps.home ?? configHome();
  const now = (deps.now ?? Date.now)();
  const rows = readLocalKeys(home).map((r) => listed(r, home, now));
  if (options.flags.has('--json')) {
    io.out(JSON.stringify({ keys: rows }, null, 2));
    return 0;
  }
  if (rows.length === 0) {
    io.out('no local keys; aipp key create LABEL makes one');
    return 0;
  }
  const table = [
    [
      'LABEL',
      'ID',
      'STATE',
      'MODELS',
      'PRESET',
      'TODAY',
      'THIS MONTH',
      'REQUESTS (MONTH)',
    ],
    ...rows.map((r) => [
      r.label,
      r.id,
      r.state,
      r.models ? r.models.join(',') : 'all',
      r.preset ?? '-',
      against(r.today.usd, r.dailyUsd ?? undefined),
      against(r.month.usd, r.monthlyUsd ?? undefined),
      String(r.month.requests) +
        (r.month.subscription > 0
          ? ` (${r.month.subscription} on a subscription)`
          : '') +
        (r.month.unpriced > 0 ? ` (${r.month.unpriced} without a price)` : ''),
    ]),
  ];
  const widths = table[0].map((_, i) =>
    Math.max(...table.map((row) => row[i].length)),
  );
  for (const row of table) {
    io.out(
      row
        .map((cell, i) => cell.padEnd(widths[i]))
        .join('  ')
        .trimEnd(),
    );
  }
  return 0;
}

function cmdRevoke(args: string[], io: CliIO, deps: KeyDeps): number {
  const options = parseOptions(args, {
    values: {},
    flags: [],
    positionals: 1,
  });
  if (!options || options.positionals.length !== 1) {
    io.err(KEY_USAGE);
    return 2;
  }
  const record = revokeLocalKey(
    deps.home ?? configHome(),
    options.positionals[0],
    (deps.now ?? Date.now)(),
  );
  io.out(
    `revoked the key "${record.label}" (id ${record.id}); a running gateway refuses it within a second`,
  );
  return 0;
}

export function cmdKey(args: string[], io: CliIO, deps: KeyDeps = {}): number {
  const [sub, ...rest] = args;
  try {
    switch (sub) {
      case 'create':
        return cmdCreate(rest, io, deps);
      case 'list':
        return cmdList(rest, io, deps);
      case 'revoke':
        return cmdRevoke(rest, io, deps);
      default:
        io.err(KEY_USAGE);
        return 2;
    }
  } catch (err) {
    io.err(
      `error: ${err instanceof LocalKeyError ? err.message : redactError(err)}`,
    );
    return 1;
  }
}
