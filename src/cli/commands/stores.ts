/**
 * `aipp alerts`, `aipp cache` and `aipp mesh`: read and clear the local
 * stores of those subsystems.
 *
 * Split out of `cli.ts` (Task 114); behaviour and output are unchanged.
 */

import { loadConfig, saveConfig, redactError } from '../../config/index.js';
import { AlertManager, ResponseCache } from '../../ops/index.js';
import { type CliIO } from '../shared.js';

/**
 * `aipp alerts recent|counts` -- read-only view of the local alert history. It
 * never delivers webhooks or performs any network egress.
 */
export function cmdAlerts(args: string[], io: CliIO, file: string): number {
  const sub = args[0];
  if (sub !== 'recent' && sub !== 'counts') {
    io.err('usage: aipp alerts recent|counts');
    return 2;
  }
  try {
    const { config } = loadConfig(file);
    const manager = new AlertManager({
      enabled: config.alerts.enabled,
      cooldownMs: config.alerts.cooldownMs,
      maxHistory: config.alerts.maxHistory,
    });
    try {
      if (sub === 'counts') {
        const counts = manager.getCounts();
        io.out(
          `threshold: ${counts.threshold}  anomaly: ${counts.anomaly}  breach: ${counts.breach}`,
        );
      } else {
        const recent = manager.getRecent(20);
        if (recent.length === 0) {
          io.out('no alerts recorded');
        }
        for (const a of recent) {
          io.out(`[${a.severity}] ${a.type}: ${a.message}`);
        }
      }
      return 0;
    } finally {
      manager.close();
    }
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

/**
 * `aipp cache stats|clear` -- inspect or clear the local response cache. No
 * network egress.
 */
export function cmdCache(args: string[], io: CliIO, file: string): number {
  const sub = args[0];
  if (sub !== 'stats' && sub !== 'clear') {
    io.err('usage: aipp cache stats|clear');
    return 2;
  }
  try {
    const { config } = loadConfig(file);
    const cache = new ResponseCache({
      enabled: config.cache.enabled,
      maxSizeMb: config.cache.maxSizeMb,
      defaultTtlSeconds: config.cache.defaultTtlSeconds,
      onlyWhenDeterministic: config.cache.onlyWhenDeterministic,
    });
    try {
      if (sub === 'clear') {
        cache.clear();
        io.out('cache cleared');
      } else {
        const stats = cache.getStats();
        io.out(
          `entries: ${stats.entries}  size: ${(stats.sizeBytes / 1_000_000).toFixed(2)} MB  ` +
            `hits: ${stats.hits}  misses: ${stats.misses}`,
        );
      }
      return 0;
    } finally {
      cache.close();
    }
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}

/**
 * `aipp mesh status|on|off` -- toggle the LOCAL mesh learning store. The legacy
 * sync/contribute commands are gone with the remote-sync deletion; this command
 * only edits local config and performs no network egress.
 */
export function cmdMesh(args: string[], io: CliIO, file: string): number {
  const sub = args[0];
  if (sub !== 'status' && sub !== 'on' && sub !== 'off') {
    io.err('usage: aipp mesh status|on|off');
    return 2;
  }
  try {
    const { config } = loadConfig(file);
    if (sub === 'status') {
      io.out(`mesh is ${config.mesh.enabled ? 'on' : 'off'} (local-only)`);
      return 0;
    }
    config.mesh.enabled = sub === 'on';
    saveConfig(config, file);
    io.out(`mesh is now ${sub}`);
    return 0;
  } catch (err) {
    io.err(`error: ${redactError(err)}`);
    return 1;
  }
}
