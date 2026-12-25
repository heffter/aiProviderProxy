/** What a running gateway takes from a changed configuration (Task 115). */

import { describe, it, expect } from 'vitest';
import {
  changedSettings,
  HOT_SECTIONS,
  HOT_SETTINGS,
  isHotSetting,
  planReload,
} from '../../src/config/reload.js';
import { defaultConfig, type Config } from '../../src/config/schema.js';

const changed = (edit: (c: Config) => void): Config => {
  const c = defaultConfig();
  edit(c);
  return c;
};

describe('isHotSetting', () => {
  it('accepts the listed settings', () => {
    expect(isHotSetting('routing.mode')).toBe(true);
    expect(isHotSetting('models.overrides')).toBe(true);
    expect(isHotSetting('routing.cooldown')).toBe(true);
  });

  it('accepts every key of a hot section but its exceptions', () => {
    expect(isHotSetting('budget.dailyUsd')).toBe(true);
    expect(isHotSetting('budget.enabled')).toBe(false);
    expect(isHotSetting('budget.admission')).toBe(false);
    expect(isHotSetting('cache.enabled')).toBe(false);
    expect(isHotSetting('alerts.webhookUrl')).toBe(false);
    expect(isHotSetting('alerts.dedupWindowSeconds')).toBe(true);
    // Read once, when the gateway starts (Task 143).
    expect(isHotSetting('alerts.retentionDays')).toBe(false);
    expect(isHotSetting('alerts.desktopNotifications')).toBe(false);
    expect(isHotSetting('anomaly.maxBufferSize')).toBe(true);
  });

  it('refuses everything else', () => {
    for (const path of [
      'server.port',
      'server.accessToken',
      'providers.openai',
      'proxy.enabled',
      'routing.dynamic',
      'routing.policy',
      'routing.session',
      'routing.somethingNew',
      'models.catalogue',
      'tools.enabled',
      'integrations.tokemetry',
      'storage.sqlite',
      'metrics.enabled',
      'version',
      'budget',
      'toString.x',
    ]) {
      expect(isHotSetting(path), path).toBe(false);
    }
  });

  it('never lists a setting that decides where requests or secrets go', () => {
    // The egress guard and the provider adapters are built at start.
    const all = [...HOT_SETTINGS, ...Object.keys(HOT_SECTIONS)].join(' ');
    for (const word of ['providers', 'server', 'proxy', 'integrations']) {
      expect(all).not.toContain(word);
    }
  });
});

describe('changedSettings', () => {
  it('finds nothing between equal configurations', () => {
    expect(changedSettings(defaultConfig(), defaultConfig())).toEqual([]);
  });

  it('names each changed setting as section.key, sorted', () => {
    const next = changed((c) => {
      c.server.port = 4999;
      c.routing.mode = 'cascade';
      c.models.overrides = { a: 'b' };
    });
    expect(changedSettings(defaultConfig(), next)).toEqual([
      'models.overrides',
      'routing.mode',
      'server.port',
    ]);
  });

  it('sees a change deep inside a setting as that setting', () => {
    const next = changed((c) => {
      c.routing.cooldown.allowedFails += 1;
    });
    expect(changedSettings(defaultConfig(), next)).toEqual([
      'routing.cooldown',
    ]);
  });

  it('sees a key that was added or removed', () => {
    const next = changed((c) => {
      (c.providers as Record<string, unknown>).acme = { enabled: true };
    });
    expect(changedSettings(defaultConfig(), next)).toEqual(['providers.acme']);
    expect(changedSettings(next, defaultConfig())).toEqual(['providers.acme']);
  });
});

describe('planReload', () => {
  it('applies a hot setting and leaves the rest as it runs', () => {
    const running = defaultConfig();
    const next = changed((c) => {
      c.routing.mode = 'cascade';
      c.server.port = 4999;
    });
    const plan = planReload(running, next);
    expect(plan.applied).toEqual(['routing.mode']);
    expect(plan.pending).toEqual(['server.port']);
    expect(plan.effective.routing.mode).toBe('cascade');
    // The port the gateway is bound to is still what it runs with.
    expect(plan.effective.server.port).toBe(running.server.port);
  });

  it('does not modify the running configuration or share parts with the new one', () => {
    const running = defaultConfig();
    const before = structuredClone(running);
    const next = changed((c) => {
      c.models.overrides = { a: 'b' };
    });
    const plan = planReload(running, next);
    expect(running).toEqual(before);
    next.models.overrides.a = 'changed later';
    expect(plan.effective.models.overrides).toEqual({ a: 'b' });
  });

  it('applies budget limits but not whether the budget exists', () => {
    const next = changed((c) => {
      c.budget.dailyUsd = 1;
      c.budget.enabled = !c.budget.enabled;
    });
    const plan = planReload(defaultConfig(), next);
    expect(plan.applied).toEqual(['budget.dailyUsd']);
    expect(plan.pending).toEqual(['budget.enabled']);
    expect(plan.effective.budget.dailyUsd).toBe(1);
    expect(plan.effective.budget.enabled).toBe(defaultConfig().budget.enabled);
  });

  it('stops reporting a setting once the file is changed back', () => {
    const running = defaultConfig();
    const first = planReload(
      running,
      changed((c) => {
        c.server.port = 4999;
        c.routing.mode = 'cascade';
      }),
    );
    expect(first.pending).toEqual(['server.port']);
    // The owner undoes the port change; the mode stays.
    const second = planReload(
      first.effective,
      changed((c) => {
        c.routing.mode = 'cascade';
      }),
    );
    expect(second.pending).toEqual([]);
    expect(second.applied).toEqual([]);
  });

  it('keeps reporting a pending setting on every later reload', () => {
    const next = changed((c) => {
      c.server.port = 4999;
    });
    const first = planReload(defaultConfig(), next);
    const again = planReload(first.effective, next);
    expect(again.pending).toEqual(['server.port']);
  });

  it('takes a hot key back to its default, and removes one the new file does not have', () => {
    const running = changed((c) => {
      (c.budget as Record<string, unknown>).monthlyUsd = 100;
      (c.cache as Record<string, unknown>).extra = 1;
    });
    const plan = planReload(running, defaultConfig());
    expect(plan.applied).toEqual(['budget.monthlyUsd', 'cache.extra']);
    expect(plan.effective.budget.monthlyUsd).toBe(
      defaultConfig().budget.monthlyUsd,
    );
    expect('extra' in plan.effective.cache).toBe(false);
    expect(plan.effective).toEqual(defaultConfig());
  });

  it('changes nothing for an equal configuration', () => {
    const plan = planReload(defaultConfig(), defaultConfig());
    expect(plan.applied).toEqual([]);
    expect(plan.pending).toEqual([]);
    expect(plan.effective).toEqual(defaultConfig());
  });
});
