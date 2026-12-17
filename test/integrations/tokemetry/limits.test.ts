/**
 * Window readings pushed to Tokemetry as v2 limit snapshots (Task 67.3).
 * Field names and window kinds follow Tokemetry's LimitSnapshotV2 and its
 * collector (limits_anthropic.py, limits_openai.py).
 */
import { describe, expect, it } from 'vitest';
import type {
  Transport,
  TransportRequest,
} from '../../../src/providers/types.js';
import type { WindowSnapshot } from '../../../src/ops/subscription/windows.js';
import {
  TokemetryLimitPusher,
  limitRecords,
  windowKind,
  rejectionReason,
} from '../../../src/integrations/tokemetry/limits.js';

const SOURCE = { name: 'aiproviderproxy', version: '2.2.0' };

const claude = (u5: number, reset = 1797021600_000): WindowSnapshot => ({
  account: 'org-fp',
  observedAt: Date.parse('2026-12-12T10:00:00Z'),
  windows: [
    { window: '5h', utilization: u5, resetsAt: reset },
    { window: '7d', utilization: 0.81 },
  ],
});

function transportReturning(...statuses: number[]) {
  const requests: TransportRequest[] = [];
  const transport: Transport = async (req) => {
    requests.push(req);
    const status = statuses.shift() ?? 200;
    if (status === 0) {
      throw new Error('connection refused');
    }
    return { status, headers: {}, body: '{}' };
  };
  return { transport, requests };
}

const sentKinds = (r: TransportRequest) =>
  (
    JSON.parse(r.body ?? '{}') as {
      snapshots: Array<{ window_kind: string; utilization_pct: number }>;
    }
  ).snapshots.map((s) => `${s.window_kind}=${s.utilization_pct}`);

describe('window kinds', () => {
  it('uses the collector names', () => {
    expect(windowKind('anthropic', '5h')).toBe('five_hour');
    expect(windowKind('anthropic', '7d')).toBe('seven_day');
    expect(windowKind('anthropic', '7d_opus')).toBe('seven_day_opus');
    expect(windowKind('anthropic', '7d-Sonnet')).toBe('seven_day_sonnet');
    expect(windowKind('openai', '5h', 'primary')).toBe('primary');
    expect(windowKind('openai', '7d', 'secondary')).toBe('secondary');
    expect(windowKind('anthropic', 'overage')).toBe('overage');
    expect(windowKind('anthropic', '2h')).toBe('2h');
  });
});

describe('limit records', () => {
  it('maps a snapshot to LimitSnapshotV2 records', () => {
    expect(limitRecords(claude(0.4), { ...SOURCE, machine: 'box' })).toEqual([
      {
        schema_version: 2,
        provider: 'anthropic',
        window_kind: 'five_hour',
        ts: '2026-12-12T10:00:00.000Z',
        utilization_pct: 40,
        account: 'org-fp',
        machine: 'box',
        source: { type: 'gateway', name: 'aiproviderproxy', version: '2.2.0' },
        resets_at: '2026-12-11T20:40:00.000Z',
        provenance: 'official',
      },
      {
        schema_version: 2,
        provider: 'anthropic',
        window_kind: 'seven_day',
        ts: '2026-12-12T10:00:00.000Z',
        utilization_pct: 81,
        account: 'org-fp',
        machine: 'box',
        source: { type: 'gateway', name: 'aiproviderproxy', version: '2.2.0' },
        provenance: 'official',
      },
    ]);
  });

  it('labels Codex readings as openai with its window names', () => {
    const [r] = limitRecords(
      {
        account: 'cx',
        provider: 'openai',
        observedAt: 0,
        windows: [{ window: '5h', name: 'primary', utilization: 0.035 }],
      },
      SOURCE,
    );
    expect(r.provider).toBe('openai');
    expect(r.window_kind).toBe('primary');
    expect(r.utilization_pct).toBe(3.5);
    expect(r).not.toHaveProperty('machine');
  });
});

describe('limit pusher', () => {
  const cfg = {
    ...SOURCE,
    endpoint: 'http://tk/api/v2/ingest/limits',
    token: 'lim-token',
  };

  it('sends changed windows once, with the scoped token', async () => {
    const { transport, requests } = transportReturning(200, 200);
    const pusher = new TokemetryLimitPusher(cfg, { transport });
    expect(await pusher.flush()).toEqual({ sent: 0 });
    pusher.observe(claude(0.4));
    expect(await pusher.flush()).toEqual({ sent: 2, status: 200 });
    expect(requests[0].url).toBe('http://tk/api/v2/ingest/limits');
    expect(requests[0].headers.authorization).toBe('Bearer lim-token');
    expect(sentKinds(requests[0])).toEqual(['five_hour=40', 'seven_day=81']);
    // Tokemetry validates the envelope's schema_version too (Task 67.5).
    expect(JSON.parse(requests[0].body ?? '{}').schema_version).toBe(2);
    // Same readings again: nothing to send.
    pusher.observe(claude(0.4));
    expect(pusher.pendingCount()).toBe(0);
    // Only the window that moved.
    pusher.observe(claude(0.45));
    await pusher.flush();
    expect(sentKinds(requests[1])).toEqual(['five_hour=45']);
    // A new reset is a change too.
    pusher.observe(claude(0.45, 1797039600_000));
    expect(pusher.pendingCount()).toBe(1);
  });

  it('keeps the batch on a network error, 429 or 5xx', async () => {
    const warnings: string[] = [];
    const { transport, requests } = transportReturning(0, 503, 429, 200);
    const pusher = new TokemetryLimitPusher(cfg, {
      transport,
      warn: (m) => warnings.push(m),
    });
    pusher.observe(claude(0.4));
    expect((await pusher.flush()).status).toBe(0);
    expect((await pusher.flush()).status).toBe(503);
    expect((await pusher.flush()).status).toBe(429);
    expect(await pusher.flush()).toEqual({ sent: 2, status: 200 });
    expect(requests).toHaveLength(4);
    expect(warnings[0]).toContain('will retry');
    expect(warnings.join(' ')).not.toContain('lim-token');
  });

  it('drops a rejected batch instead of resending it forever', async () => {
    const warnings: string[] = [];
    const { transport, requests } = transportReturning(403);
    const pusher = new TokemetryLimitPusher(cfg, {
      transport,
      warn: (m) => warnings.push(m),
    });
    pusher.observe(claude(0.4));
    expect(await pusher.flush()).toEqual({ sent: 0, status: 403 });
    expect(pusher.pendingCount()).toBe(0);
    expect(warnings[0]).toContain('ingest:limits');
    expect(await pusher.flush()).toEqual({ sent: 0 });
    expect(requests).toHaveLength(1);
  });

  it('names the field Tokemetry rejected, not the scope, on a 422', () => {
    expect(
      rejectionReason(
        422,
        JSON.stringify({
          detail: {
            errors: [
              {
                index: -1,
                field_path: 'schema_version',
                message: 'schema_version must be 2',
              },
            ],
          },
        }),
      ),
    ).toBe('Tokemetry said: schema_version: schema_version must be 2');
    expect(
      rejectionReason(
        400,
        JSON.stringify({ detail: 'body must be a JSON object' }),
      ),
    ).toBe('Tokemetry said: body must be a JSON object');
    expect(rejectionReason(422, 'not json')).toBe(
      'see the Tokemetry server log',
    );
    expect(rejectionReason(401, '')).toContain('ingest:limits');
  });

  it('keeps a reading that arrived while a post was in flight', async () => {
    let release: () => void = () => undefined;
    const requests: TransportRequest[] = [];
    const pusher = new TokemetryLimitPusher(cfg, {
      transport: async (req) => {
        requests.push(req);
        await new Promise<void>((r) => (release = r));
        return { status: 200, headers: {}, body: '{}' };
      },
    });
    pusher.observe(claude(0.4));
    const first = pusher.flush();
    await Promise.resolve();
    pusher.observe(claude(0.5));
    release();
    await first;
    expect(pusher.pendingCount()).toBe(1);
  });
});
