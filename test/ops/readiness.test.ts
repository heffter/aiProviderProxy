/** Readiness report and probes (Task 115). */

import { describe, it, expect } from 'vitest';
import {
  outboxProbe,
  priceSnapshotProbe,
  proxyProbe,
  runReadiness,
  storeProbe,
  type ReadinessProbe,
} from '../../src/ops/readiness/readiness.js';
import { createAuthority } from '../../src/proxy/certs.js';
import { SessionsSink } from '../../src/ops/trackers/sessions-sink.js';
import { ResponseCache } from '../../src/ops/cache/cache.js';
import { MeshStore } from '../../src/ops/mesh/store.js';
import { TokemetryOutbox } from '../../src/integrations/tokemetry/index.js';
import { defaultConfig } from '../../src/config/schema.js';
import Database from 'better-sqlite3';

const pass: ReadinessProbe = () => ({ name: 'a', status: 'pass', detail: '' });
const warn: ReadinessProbe = () => ({ name: 'b', status: 'warn', detail: '' });
const fail: ReadinessProbe = () => ({ name: 'c', status: 'fail', detail: '' });

describe('runReadiness', () => {
  it('is ready when every check passes, and with no checks at all', () => {
    expect(runReadiness([pass, pass]).status).toBe('ready');
    expect(runReadiness([])).toEqual({ status: 'ready', checks: [] });
  });

  it('is degraded on a warning and not ready on a failure', () => {
    expect(runReadiness([pass, warn]).status).toBe('degraded');
    expect(runReadiness([warn, fail, pass]).status).toBe('not_ready');
  });

  it('reports every check in order', () => {
    expect(runReadiness([warn, pass]).checks.map((c) => c.name)).toEqual([
      'b',
      'a',
    ]);
  });

  it('turns a probe that throws into a failed check and still runs the rest', () => {
    const broken: ReadinessProbe = () => {
      throw new Error('x'.repeat(500));
    };
    const report = runReadiness([pass, broken, warn]);
    expect(report.status).toBe('not_ready');
    expect(report.checks).toHaveLength(3);
    expect(report.checks[1]).toMatchObject({ name: 'check-2', status: 'fail' });
    // The message is cut, so a huge error cannot bloat the answer.
    expect(report.checks[1].detail.length).toBeLessThan(250);
    expect(report.checks[2].name).toBe('b');
  });
});

describe('storeProbe', () => {
  it('passes while the store answers and fails once it is closed', () => {
    const sink = new SessionsSink({ database: new Database(':memory:') });
    const probe = storeProbe('sessions', () => sink.ping());
    expect(probe()).toEqual({
      name: 'store:sessions',
      status: 'pass',
      detail: 'answers',
    });
    sink.close();
    const closed = probe();
    expect(closed.status).toBe('fail');
    expect(closed.detail).toMatch(/not open|closed/i);
  });

  it('works for the other stores too', () => {
    const cache = new ResponseCache(defaultConfig().cache, {
      database: new Database(':memory:'),
    });
    const mesh = new MeshStore({ database: new Database(':memory:') });
    const outbox = new TokemetryOutbox({ database: new Database(':memory:') });
    for (const store of [cache, mesh, outbox]) {
      expect(() => store.ping()).not.toThrow();
      store.close();
      expect(() => store.ping()).toThrow();
    }
  });
});

describe('priceSnapshotProbe', () => {
  const now = () => Date.parse('2026-12-23T12:00:00Z');

  it('warns when there is no snapshot', () => {
    const check = priceSnapshotProbe(() => ({ stale: true }), now)();
    expect(check.status).toBe('warn');
    expect(check.detail).toContain('no price snapshot');
  });

  it('passes with the age of a current snapshot', () => {
    const check = priceSnapshotProbe(
      () => ({ fetchedAt: '2026-12-23T09:00:00Z', stale: false }),
      now,
    )();
    expect(check).toEqual({
      name: 'price-snapshot',
      status: 'pass',
      detail: 'fetched 3.0 h ago',
    });
  });

  it('warns when the snapshot is past its expiry', () => {
    const check = priceSnapshotProbe(
      () => ({ fetchedAt: '2026-12-20T12:00:00Z', stale: true }),
      now,
    )();
    expect(check.status).toBe('warn');
    expect(check.detail).toBe('fetched 72.0 h ago, past its expiry');
  });
});

describe('proxyProbe', () => {
  // Valid from 2026-01-01 for ten days.
  const issued = new Date('2026-01-01T00:00:00Z');
  const certPem = createAuthority(['api.example.com'], 10, issued).certPem;
  const at = (iso: string) => () => Date.parse(iso);
  const listening = () => ({ listening: true, certPem });

  it('fails when the proxy is not listening', () => {
    const check = proxyProbe(() => ({ listening: false, certPem }), 14)();
    expect(check).toMatchObject({ name: 'proxy', status: 'fail' });
    expect(check.detail).toContain('not listening');
  });

  it('fails without a certificate', () => {
    expect(proxyProbe(() => ({ listening: true }), 14)().status).toBe('fail');
  });

  it('passes while the certificate has more than the warning time left', () => {
    const check = proxyProbe(listening, 2, at('2026-01-06T00:00:00Z'))();
    expect(check.status).toBe('pass');
    expect(check.detail).toMatch(/valid for [45] more days/);
  });

  it('warns inside the warning time', () => {
    const check = proxyProbe(listening, 14, at('2026-01-06T00:00:00Z'))();
    expect(check.status).toBe('warn');
    expect(check.detail).toContain('aipp proxy init --rotate');
  });

  it('fails once the certificate has expired', () => {
    const check = proxyProbe(listening, 14, at('2026-01-12T00:00:00Z'))();
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('expired');
  });

  it('fails before the certificate is valid', () => {
    const check = proxyProbe(listening, 14, at('2025-12-01T00:00:00Z'))();
    expect(check.status).toBe('fail');
    expect(check.detail).toContain('not valid before');
  });

  it('reports a certificate that cannot be read as a failed check', () => {
    const report = runReadiness([
      proxyProbe(() => ({ listening: true, certPem: 'not a certificate' }), 14),
    ]);
    expect(report.status).toBe('not_ready');
  });
});

describe('outboxProbe', () => {
  it('passes when healthy and warns otherwise, with the counts', () => {
    expect(
      outboxProbe(() => ({ pending: 3, dead: 0, healthy: true }))(),
    ).toEqual({
      name: 'tokemetry-outbox',
      status: 'pass',
      detail: '3 pending, 0 dead',
    });
    const bad = outboxProbe(() => ({ pending: 0, dead: 2, healthy: false }))();
    expect(bad.status).toBe('warn');
    expect(bad.detail).toBe('0 pending, 2 dead');
  });
});
