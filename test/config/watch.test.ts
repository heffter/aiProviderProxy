/** The configuration file watcher (Task 115). */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigWatcher } from '../../src/config/watch.js';
import { loadConfig } from '../../src/config/index.js';
import { defaultConfig, type Config } from '../../src/config/schema.js';

function harness(
  over: {
    load?: (path: string) => { config: Config; warnings: string[] };
    apply?: (c: Config) => { applied: string[]; pending: string[] };
  } = {},
) {
  let version = 'v1';
  const logs: string[] = [];
  const loaded: string[] = [];
  const applied: Config[] = [];
  const watcher = new ConfigWatcher({
    path: '/etc/aipp/config.json',
    pollMs: 60_000,
    signature: () => version,
    load:
      over.load ??
      ((path) => {
        loaded.push(path);
        return { config: defaultConfig(), warnings: [] };
      }),
    apply:
      over.apply ??
      ((c) => {
        applied.push(c);
        return { applied: ['routing.mode'], pending: [] };
      }),
    log: (m) => logs.push(m),
  });
  return {
    watcher,
    logs,
    loaded,
    applied,
    write: (v: string) => {
      version = v;
    },
  };
}

describe('ConfigWatcher', () => {
  it('does nothing while the file is as it was at start', () => {
    const h = harness();
    h.watcher.check();
    h.watcher.check();
    expect(h.loaded).toEqual([]);
    expect(h.logs).toEqual([]);
  });

  it('reads a changed file only once it has stopped changing', () => {
    const h = harness();
    h.write('v2');
    h.watcher.check(); // first sight
    expect(h.loaded).toHaveLength(0);
    h.write('v3'); // still being written
    h.watcher.check();
    expect(h.loaded).toHaveLength(0);
    h.watcher.check(); // unchanged since the last check
    expect(h.loaded).toEqual(['/etc/aipp/config.json']);
    expect(h.applied).toHaveLength(1);
    expect(h.logs).toEqual([
      'config: reloaded /etc/aipp/config.json; applied: routing.mode',
    ]);
  });

  it('does not read the same version twice', () => {
    const h = harness();
    h.write('v2');
    h.watcher.check();
    h.watcher.check();
    h.watcher.check();
    h.watcher.check();
    expect(h.loaded).toHaveLength(1);
  });

  it('forgets a change that was undone before it settled', () => {
    const h = harness();
    h.write('v2');
    h.watcher.check();
    h.write('v1'); // back to the version the gateway runs with
    h.watcher.check();
    h.write('v2');
    h.watcher.check(); // first sight again, not the second
    expect(h.loaded).toHaveLength(0);
    h.watcher.check();
    expect(h.loaded).toHaveLength(1);
  });

  it('keeps the running configuration when the file is not valid, and says why once', () => {
    const h = harness({
      load: () => {
        throw new Error('routing.mode: Invalid option');
      },
    });
    h.write('v2');
    h.watcher.check();
    h.watcher.check();
    h.watcher.check();
    expect(h.applied).toHaveLength(0);
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toContain('was not applied');
    expect(h.logs[0]).toContain('keeps running with the configuration it has');
    expect(h.logs[0]).toContain('routing.mode: Invalid option');
  });

  it('tries again when the file is corrected', () => {
    let broken = true;
    const applied: Config[] = [];
    const h = harness({
      load: () => {
        if (broken) {
          throw new Error('bad');
        }
        return { config: defaultConfig(), warnings: [] };
      },
      apply: (c) => {
        applied.push(c);
        return { applied: ['models.overrides'], pending: [] };
      },
    });
    h.write('v2');
    h.watcher.check();
    h.watcher.check();
    broken = false;
    h.write('v3');
    h.watcher.check();
    h.watcher.check();
    expect(applied).toHaveLength(1);
    expect(h.logs.at(-1)).toContain('applied: models.overrides');
  });

  it('does not throw when applying fails', () => {
    const h = harness({
      apply: () => {
        throw new Error('boom');
      },
    });
    h.write('v2');
    h.watcher.check();
    expect(() => h.watcher.check()).not.toThrow();
    expect(h.logs[0]).toContain('was not applied');
  });

  it('says which settings wait for a restart', () => {
    const h = harness({
      apply: () => ({ applied: [], pending: ['server.port', 'proxy.enabled'] }),
    });
    h.write('v2');
    h.watcher.check();
    h.watcher.check();
    expect(h.logs).toEqual([
      'config: these settings differ from /etc/aipp/config.json and take effect at the next restart of the gateway: server.port, proxy.enabled',
    ]);
  });

  it('says so when the file was written without a change', () => {
    const h = harness({ apply: () => ({ applied: [], pending: [] }) });
    h.write('v2');
    h.watcher.check();
    h.watcher.check();
    expect(h.logs).toEqual([
      'config: /etc/aipp/config.json was written, but no setting changed',
    ]);
  });

  it('passes on the loader warnings', () => {
    const h = harness({
      load: () => ({ config: defaultConfig(), warnings: ['old key x'] }),
    });
    h.write('v2');
    h.watcher.check();
    h.watcher.check();
    expect(h.logs).toContain('config: warning: old key x');
  });

  it('keeps running when the file is deleted', () => {
    const h = harness();
    h.write('missing');
    h.watcher.check();
    h.watcher.check();
    expect(h.loaded).toHaveLength(0);
    expect(h.logs[0]).toContain('is gone');
  });

  it('starts once and stops', () => {
    const h = harness();
    h.watcher.start();
    h.watcher.start();
    h.watcher.stop();
    h.watcher.stop();
    expect(h.logs).toEqual([]);
  });
});

describe('ConfigWatcher with a real file and the real loader', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-watch-'));
    file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ routing: { mode: 'standard' } }));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function real() {
    const logs: string[] = [];
    const applied: Config[] = [];
    const watcher = new ConfigWatcher({
      path: file,
      pollMs: 60_000,
      load: (path) => loadConfig(path),
      apply: (c) => {
        applied.push(c);
        return { applied: ['routing.mode'], pending: [] };
      },
      log: (m) => logs.push(m),
    });
    return { watcher, logs, applied };
  }

  it('applies a valid edit', () => {
    const { watcher, applied } = real();
    // Of another length than before: a file written twice in one
    // millisecond is told apart by its size only.
    writeFileSync(file, JSON.stringify({ routing: { mode: 'cascade' } }));
    watcher.check();
    watcher.check();
    expect(applied).toHaveLength(1);
    expect(applied[0].routing.mode).toBe('cascade');
  });

  it('refuses text that is not JSON', () => {
    const { watcher, applied, logs } = real();
    writeFileSync(file, '{ "routing": { "mode": ');
    watcher.check();
    watcher.check();
    expect(applied).toHaveLength(0);
    expect(logs.join('\n')).toContain('was not applied');
  });

  it('refuses a value the schema does not allow', () => {
    const { watcher, applied, logs } = real();
    writeFileSync(file, JSON.stringify({ routing: { mode: 'no-such-mode' } }));
    watcher.check();
    watcher.check();
    expect(applied).toHaveLength(0);
    expect(logs.join('\n')).toContain('was not applied');
    expect(logs.join('\n')).toContain('mode');
  });

  it('refuses a base URL the start-up checks refuse', () => {
    const { watcher, applied, logs } = real();
    writeFileSync(
      file,
      JSON.stringify({
        providers: { openai: { baseUrl: 'http://169.254.169.254/v1' } },
      }),
    );
    watcher.check();
    watcher.check();
    expect(applied).toHaveLength(0);
    expect(logs.join('\n')).toContain('providers.openai.baseUrl');
  });
});
