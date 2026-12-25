/** Task 143: one gateway per state directory. */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acquireInstanceLock,
  isLocked,
  lockAddress,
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
    const next = acquireInstanceLock(home, 10_000, {
      onWait: () => (told += 1),
    });
    setTimeout(() => release?.(), 100);
    const taken = await next;
    expect(taken).toBeDefined();
    expect(told).toBe(1);
    taken?.();
  });
});

describe('what is not waited for (Task 145)', () => {
  it('is a gateway that is at work', async () => {
    const release = await acquireInstanceLock(home, 0);
    const started = Date.now();
    const next = await acquireInstanceLock(home, 60_000, {
      staying: async () => true,
    });
    expect(next).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(5_000);
    release?.();
  });

  it.skipIf(process.platform === 'win32')(
    'is the socket file of a crash, which one starter alone takes over',
    async () => {
      // A socket whose process is gone: the file stays, nobody listens.
      const { spawnSync } = await import('node:child_process');
      const address = lockAddress(home);
      spawnSync(process.execPath, [
        '-e',
        `require('net').createServer().listen(${JSON.stringify(address)}, () => process.kill(process.pid, 'SIGKILL'))`,
      ]);
      expect(existsSync(address)).toBe(true);
      const taken = await Promise.all(
        Array.from({ length: 8 }, () => acquireInstanceLock(home, 1_500)),
      );
      const winners = taken.filter((release) => release !== undefined);
      expect(winners).toHaveLength(1);
      expect(await isLocked(home)).toBe(true);
      winners[0]?.();
    },
  );

  it('is found where a service with other settings finds it', () => {
    expect(lockAddress('/srv/aipp', 'linux')).toMatch(/gateway\.lock\.sock$/);
    expect(lockAddress(`/srv/${'x'.repeat(120)}`, 'linux')).not.toContain(
      'gateway.lock.sock',
    );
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
