/**
 * `aipp config`, `aipp content-log` and `aipp migrate-from-relayplane`:
 * commands that read or write the configuration file.
 *
 * Split out of `cli.ts` (Task 114); behaviour and output are unchanged.
 */

import {
  configHome,
  loadConfig,
  setConfigValue,
  REDACTED,
  safeStringify,
  redactError,
  migrateFromRelayplane,
  formatMigrationResult,
} from '../../config/index.js';
import { contentLogDisclosure } from '../../ops/index.js';
import { contentKey, readControlFile } from '../../runtime/control.js';
import { isLocked } from '../../runtime/instance-lock.js';
import { type CliIO } from '../shared.js';
import { hasFlag } from '../args.js';

/** Headers set for a provider can carry a key under any name (Task 147). */
function withoutHeaderValues(value: unknown, inHeaders = false): unknown {
  if (Array.isArray(value)) {
    return value.map((v) => withoutHeaderValues(v, inHeaders));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        withoutHeaderValues(v, inHeaders || /headers$/i.test(k)),
      ]),
    );
  }
  return inHeaders && typeof value === 'string' ? REDACTED : value;
}

export function cmdConfigShow(io: CliIO, file: string): number {
  try {
    const { config, warnings } = loadConfig(file);
    for (const w of warnings) {
      io.err(`warning: ${w}`);
    }
    io.out(safeStringify(withoutHeaderValues(config)));
    return 0;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

export function cmdContentLog(args: string[], io: CliIO, file: string): number {
  const sub = args[0];
  if (sub === 'key') {
    // Task 142: opens logged prompts on the dashboard of the running gateway.
    const control = readControlFile(configHome());
    if (!control) {
      io.err('error: no running gateway found (aipp start)');
      return 1;
    }
    io.out(contentKey(control.token));
    return 0;
  }
  if (sub !== 'on' && sub !== 'off' && sub !== 'status') {
    io.err('usage: aipp content-log on|off|status|key');
    return 2;
  }
  try {
    const { config } = loadConfig(file);
    if (sub === 'status') {
      io.out(`content logging is ${config.contentLog.enabled ? 'on' : 'off'}`);
      io.out(
        contentLogDisclosure({
          enabled: config.contentLog.enabled,
          retentionDays: config.contentLog.retentionDays,
          home: configHome(),
        }),
      );
      return 0;
    }
    setConfigValue(['contentLog', 'enabled'], sub === 'on', file);
    io.out(`content logging is now ${sub}`);
    return 0;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

export async function cmdMigrate(args: string[], io: CliIO): Promise<number> {
  try {
    if (await isLocked(configHome())) {
      io.err(
        'error: the gateway is running and uses these files. Stop it first ' +
          '(aipp stop, with the service uninstalled), then migrate.',
      );
      return 1;
    }
    const result = migrateFromRelayplane({
      force: hasFlag(args, '--force'),
      replaceConfig: hasFlag(args, '--replace-config'),
    });
    io.out(formatMigrationResult(result));
    return 0;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}
