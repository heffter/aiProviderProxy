/** Task 143: one gateway per state directory. */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acquireInstanceLock,
  isLocked,
} from '../../src/runtime/instance-lock.js';
import { createGatewayRuntime } from '../../src/runtime/index.js';
import { defaultConfig } from '../../src/config/index.js';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aipp-lock-'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('the instance lock', () => {
  it('is held by one, and free again after its release', async () => {
    expect(await isLocked(home)).toBe(false);
    const release = await acquireInstanceLock(home, 0);
    expect(release).toBeDefined();
    expect(await isLocked(home)).toBe(true);
    expect(await acquireInstanceLock(home, 0)).toBeUndefined();
    // Another directory is another gateway.
    const other = await acquireInstanceLock(join(home, 'other'), 0);
    expect(other).toBeDefined();
    other?.();
    release?.();
    const again = await acquireInstanceLock(home, 5_000);
    expect(again).toBeDefined();
    again?.();
  });

  it('is waited for while a gateway stops', async () => {
    const release = await acquireInstanceLock(home, 0);
    let told = 0;
    const next = acquireInstanceLock(home, 10_000, () => (told += 1));
    setTimeout(() => release?.(), 100);
    const taken = await next;
    expect(taken).toBeDefined();
    expect(told).toBe(1);
    taken?.();
  });
});

describe('a port that is in use', () => {
  it('is an error of listen, not of the process', async () => {
    const taken = createServer();
    await new Promise<void>((r) => taken.listen(0, '127.0.0.1', r));
    const config = defaultConfig();
    config.server.port = (taken.address() as { port: number }).port;
    config.proxy.enabled = false;
    const runtime = createGatewayRuntime(config, {
      home,
      warn: () => undefined,
    });
    try {
      await expect(runtime.listen()).rejects.toThrow(/EADDRINUSE/);
    } finally {
      await runtime.stop();
      await new Promise((r) => taken.close(r));
    }
  });
});
