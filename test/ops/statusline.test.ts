/** The line `aipp statusline` prints (Task 116). */

import { describe, it, expect } from 'vitest';
import {
  latestSnapshot,
  statusLine,
} from '../../src/ops/statusline/statusline.js';
import type { WindowSnapshot } from '../../src/ops/subscription/windows.js';

const H = 3_600_000;
const D = 24 * H;
const NOW = Date.parse('2026-12-23T12:00:00Z');

const claude = (
  windows: WindowSnapshot['windows'],
  over: Partial<WindowSnapshot> = {},
): WindowSnapshot => ({ account: 'a', observedAt: NOW, windows, ...over });

describe('statusLine', () => {
  it('shows each window with the time to its reset', () => {
    expect(
      statusLine({
        now: NOW,
        provider: 'anthropic',
        snapshots: [
          claude([
            { window: '5h', utilization: 0.4, resetsAt: NOW + 192 * 60_000 },
            { window: '7d', utilization: 0.19, resetsAt: NOW + 2 * D + 4 * H },
          ]),
        ],
      }),
    ).toBe('aipp 5h 40% (resets 3h 12m) | 7d 19% (resets 2d 4h)');
  });

  it('says when a window is projected to run out, instead of its reset', () => {
    const line = statusLine({
      now: NOW,
      provider: 'anthropic',
      snapshots: [
        claude([{ window: '7d', utilization: 0.91, resetsAt: NOW + 3 * D }]),
      ],
    });
    expect(line).toBe('aipp 7d 91% (out in ~16h 37m)');
  });

  it('says when a window is used up', () => {
    expect(
      statusLine({
        now: NOW,
        provider: 'anthropic',
        snapshots: [
          claude([
            { window: '5h', utilization: 1, resetsAt: NOW + 65 * 60_000 },
          ]),
        ],
      }),
    ).toBe('aipp 5h 100% (used up, resets 1h 5m)');
  });

  it('leaves out a window that has reset since it was read', () => {
    expect(
      statusLine({
        now: NOW,
        provider: 'anthropic',
        snapshots: [
          claude(
            [
              { window: '5h', utilization: 0.9, resetsAt: NOW - H },
              { window: '7d', utilization: 0.2, resetsAt: NOW + 3 * D },
            ],
            { observedAt: NOW - 2 * H },
          ),
        ],
      }),
    ).toBe('aipp 7d 20% (resets 3d 0h) | read 2h 0m ago');
  });

  it('says so when there is no reading, or every window has reset', () => {
    expect(statusLine({ now: NOW, provider: 'anthropic', snapshots: [] })).toBe(
      'aipp windows: no reading',
    );
    expect(
      statusLine({
        now: NOW,
        provider: 'anthropic',
        snapshots: [
          claude([{ window: '5h', utilization: 0.9, resetsAt: NOW - H }]),
        ],
      }),
    ).toBe('aipp windows: no reading');
  });

  it('shows a window without a reset time as a bare percentage', () => {
    expect(
      statusLine({
        now: NOW,
        provider: 'anthropic',
        snapshots: [claude([{ window: 'seven_day_opus', utilization: 0.3 }])],
      }),
    ).toBe('aipp seven_day_opus 30%');
  });

  it('adds the model of the last request, with its provider when it is another', () => {
    const base = {
      now: NOW,
      provider: 'anthropic',
      snapshots: [
        claude([{ window: '7d', utilization: 0.2, resetsAt: NOW + 3 * D }]),
      ],
    };
    expect(
      statusLine({
        ...base,
        lastRequest: { provider: 'anthropic', routedModel: 'claude-opus-5-5' },
      }),
    ).toBe('aipp 7d 20% (resets 3d 0h) | -> claude-opus-5-5');
    expect(
      statusLine({
        ...base,
        lastRequest: { provider: 'openai', routedModel: 'gpt-6' },
      }),
    ).toBe('aipp 7d 20% (resets 3d 0h) | -> openai/gpt-6');
  });

  it('adds the overflow spend of the month, with the cap when known', () => {
    const base = { now: NOW, provider: 'anthropic', snapshots: [] };
    expect(
      statusLine({ ...base, overflow: { spentUsd: 1.2, capUsd: 60 } }),
    ).toBe('aipp windows: no reading | overflow $1.20/$60.00 mo');
    expect(statusLine({ ...base, overflow: { spentUsd: 0 } })).toBe(
      'aipp windows: no reading | overflow $0.00 mo',
    );
    expect(
      statusLine({ ...base, overflow: { spentUsd: 123.4, capUsd: 250 } }),
    ).toBe('aipp windows: no reading | overflow $123/$250 mo');
  });

  it('is one line of plain ASCII', () => {
    const line = statusLine({
      now: NOW,
      provider: 'anthropic',
      snapshots: [
        claude([{ window: '7d', utilization: 0.91, resetsAt: NOW + 3 * D }]),
      ],
      lastRequest: { provider: 'anthropic', routedModel: 'claude-opus-5-5' },
      overflow: { spentUsd: 1, capUsd: 60 },
    });
    expect(line).not.toContain('\n');
    expect(line).toMatch(/^[\x20-\x7e]+$/);
  });
});

describe('latestSnapshot', () => {
  const windows = [{ window: '7d', utilization: 0.1 }];
  it('takes the newest snapshot of the provider asked for', () => {
    const snapshots: WindowSnapshot[] = [
      { account: 'old', observedAt: 1, windows },
      { account: 'new', observedAt: 3, windows },
      { account: 'codex', provider: 'openai', observedAt: 9, windows },
    ];
    expect(latestSnapshot(snapshots, 'anthropic')?.account).toBe('new');
    expect(latestSnapshot(snapshots, 'openai')?.account).toBe('codex');
    expect(latestSnapshot(snapshots, 'zai')).toBeUndefined();
  });
});
