/**
 * The dashboard page's own script, run against a fake page (Task 116):
 * the subscription window cards show where each window is heading.
 */

import { describe, it, expect } from 'vitest';
import { dashboardHtml } from '../../src/ops/dashboard/index.js';

const H = 3_600_000;

/** Run the page's script with the given API answers; returns the elements. */
async function render(
  windows: unknown,
  cache: unknown = { enabled: false, reports: [] },
): Promise<Record<string, { innerHTML: string }>> {
  const script = /<script>([\s\S]*)<\/script>/.exec(dashboardHtml())?.[1];
  if (script === undefined) {
    throw new Error('no script in the page');
  }
  const elements: Record<string, { innerHTML: string }> = {};
  const element = (id: string) => (elements[id] ??= { innerHTML: '' });
  const answers: Record<string, unknown> = {
    '/api/summary': {
      totalRequests: 0,
      successRate: 1,
      totalCostUsd: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
    },
    '/api/subscription-windows': windows,
    '/api/cache-health': cache,
    '/api/exporter': { pending: 0, exported: 0, dead: 0, healthy: true },
    '/api/runs': [],
  };
  const errors: unknown[] = [];
  const run = new Function(
    'document',
    'fetch',
    'setInterval',
    'console',
    script,
  ) as (...args: unknown[]) => void;
  run(
    {
      getElementById: element,
      querySelector: (selector: string) => element(selector),
    },
    (url: string) =>
      Promise.resolve({ ok: true, json: () => Promise.resolve(answers[url]) }),
    () => 0,
    { error: (e: unknown) => errors.push(e) },
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(errors).toEqual([]);
  return elements;
}

describe('dashboard: subscription window cards', () => {
  const now = Date.now();

  it('shows the forecast with the reading', async () => {
    const page = await render({
      enabled: true,
      thresholds: [80, 95],
      snapshots: [
        {
          windows: [
            { window: '5h', utilization: 0.4, resetsAt: now + 2.2 * H },
            { window: '7d', utilization: 0.5, resetsAt: now + 72 * H },
          ],
          forecast: [
            { window: '5h', state: 'holds', projectedAtReset: 0.6 },
            { window: '7d', state: 'runs-out', exhaustsAt: now + 200 * 60_000 },
          ],
        },
      ],
    });
    const html = page.windows.innerHTML;
    expect(html).toContain('5h window, 2h to reset, about 60% at reset');
    expect(html).toMatch(
      /7d window, 72h to reset, runs out in about 3h (19|20)m/,
    );
    // A window that is projected to run out is marked, also below the
    // alert threshold.
    expect(html).toMatch(/class="n ok">40%/);
    expect(html).toMatch(/class="n bad">50%/);
  });

  it('does not show an old reading as current once the window has reset', async () => {
    const page = await render({
      enabled: true,
      thresholds: [80],
      snapshots: [
        {
          windows: [{ window: '5h', utilization: 0.9, resetsAt: now - H }],
          forecast: [{ window: '5h', state: 'reset' }],
        },
      ],
    });
    expect(page.windows.innerHTML).toContain(
      '5h window, has reset since this reading',
    );
    expect(page.windows.innerHTML).not.toContain('to reset');
  });

  it('says when the plan itself is stopped (Task 146)', async () => {
    const windows = [{ window: '5h', utilization: 0.1, resetsAt: now + H }];
    const page = await render({
      enabled: true,
      thresholds: [80],
      snapshots: [{ windows, planStopped: true }],
    });
    expect(page.windows.innerHTML).toContain('the plan refused the last');
  });

  it('still renders readings that come without a forecast', async () => {
    const page = await render({
      enabled: true,
      thresholds: [80],
      snapshots: [
        { windows: [{ window: '5h', utilization: 0.85, resetsAt: now + H }] },
      ],
    });
    expect(page.windows.innerHTML).toContain('5h window, 1h to reset<');
    expect(page.windows.innerHTML).toMatch(/class="n bad">85%/);
  });

  it('says when window reading is off or empty', async () => {
    expect(
      (await render({ enabled: false, thresholds: [80], snapshots: [] }))
        .windows.innerHTML,
    ).toContain('off');
    expect(
      (await render({ enabled: true, thresholds: [80], snapshots: [] })).windows
        .innerHTML,
    ).toContain('no reading yet');
  });
});

describe('dashboard: prompt cache cards (Task 118)', () => {
  const windows = { enabled: false, thresholds: [], snapshots: [] };
  const report = (over: Record<string, unknown>) => ({
    sessionId: 'sess-0001-abcd',
    model: 'claude-fable-5-2',
    state: 'healthy',
    requests: 6,
    readShare: 0.987,
    causes: {},
    ...over,
  });

  it('shows the share read from cache per session, and marks a broken one', async () => {
    const page = await render(windows, {
      enabled: true,
      reports: [
        report({
          state: 'degraded',
          readShare: 0.12,
          causes: { 'new-context': 1, 'tools-changed': 4 },
        }),
        report({ sessionId: 'sess-0002', model: 'claude-opus-5-5' }),
        report({ sessionId: 'sess-0003', state: 'warming', requests: 2 }),
        report({ state: 'degraded', readShare: 0, causes: { unknown: 5 } }),
      ],
    });
    const cards = page.cache.innerHTML.split('<div class="card">').slice(1);
    expect(cards).toHaveLength(4);
    expect(cards[0]).toContain('class="n bad">12%');
    expect(cards[0]).toContain(
      'sess-000 claude-fable-5-2, not reused: the tool list changed between turns (6 requests)',
    );
    expect(cards[1]).toContain('class="n ok">99%');
    expect(cards[1]).toContain('sess-000 claude-opus-5-5, read from cache');
    expect(cards[2]).toContain('too few requests to judge (2 requests)');
    // No cause visible: the card says only that the cache is not reused.
    expect(cards[3]).toContain('claude-fable-5-2, not reused (6 requests)');
  });

  it('escapes what a client chose', async () => {
    const page = await render(windows, {
      enabled: true,
      reports: [report({ sessionId: '<b>x</b>', model: '<i>m</i>' })],
    });
    expect(page.cache.innerHTML).not.toContain('<b>');
    expect(page.cache.innerHTML).not.toContain('<i>');
  });

  it('says when it is off or has nothing to show', async () => {
    expect((await render(windows)).cache.innerHTML).toContain('off');
    expect(
      (await render(windows, { enabled: true, reports: [] })).cache.innerHTML,
    ).toContain('no cached session lately');
  });
});
