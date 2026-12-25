/**
 * One gateway per state directory (Task 143).
 *
 * Several state files are held in memory and written whole, so two gateways
 * on the same directory erase each other's spending. That happened without
 * anyone starting two: a stopping gateway closes its port first and then waits
 * for running requests, and a supervisor that finds the port closed starts the
 * next one.
 *
 * The lock is a local socket (a named pipe on Windows) named after the
 * directory. The system releases it when the process ends, however it ends,
 * so there is no stale lock file and no guessing about reused process ids.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, rmdirSync, statSync } from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * How long a stop may take after its grace period, ms: cutting requests,
 * pruning the logs and the last export (see `shutDown` in composition.ts).
 */
const STOP_AFTER_GRACE_MS = 180_000;

/** How long a start waits for the gateway before it to be gone, ms. */
export const lockWaitMs = (shutdownGraceSeconds: number): number =>
  shutdownGraceSeconds * 1000 + STOP_AFTER_GRACE_MS;

/** The longest path a local socket may have on every system, in bytes. */
const MAX_SOCKET_PATH = 100;

/** After this long a guard directory belongs to a process that died, ms. */
const GUARD_STALE_MS = 10_000;

const RETRY_MS = 500;

/** The lock's address for a state directory. */
export function lockAddress(
  home: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const full = resolve(home);
  // Windows paths differ in case only and name the same directory.
  const id = createHash('sha256')
    .update(platform === 'win32' ? full.toLowerCase() : full)
    .digest('hex')
    .slice(0, 24);
  if (platform === 'win32') {
    return `\\\\.\\pipe\\aipp-${id}`;
  }
  // In the directory itself (Task 145): a service and a shell can have
  // different temporary directories, and would not see each other there.
  const inside = join(full, 'gateway.lock.sock');
  return Buffer.byteLength(inside) <= MAX_SOCKET_PATH
    ? inside
    : join(tmpdir(), `aipp-${id}.sock`);
}

function tryListen(address: string): Promise<Server | undefined> {
  return new Promise((done, fail) => {
    const server = createServer((socket) => socket.destroy());
    server.once('error', (err: NodeJS.ErrnoException) =>
      err.code === 'EADDRINUSE' || err.code === 'EACCES'
        ? done(undefined)
        : fail(err),
    );
    server.listen(address, () => {
      // It must not keep a finished process alive.
      server.unref();
      done(server);
    });
  });
}

/**
 * What is at the address: a holder that answers, the socket file of one that
 * is gone, or nothing.
 */
function lookAt(address: string): Promise<'held' | 'dead' | 'free'> {
  return new Promise((done) => {
    const socket = connect(address);
    socket.once('connect', () => {
      socket.destroy();
      done('held');
    });
    socket.once('error', (err: NodeJS.ErrnoException) =>
      done(err.code === 'ECONNREFUSED' ? 'dead' : 'free'),
    );
  });
}

/**
 * Take over the socket file a crash left behind. One process at a time: of two
 * that both find it dead, the second would otherwise remove the live socket of
 * the first (Task 145).
 */
async function takeOver(address: string): Promise<Server | undefined> {
  const guard = `${address}.guard`;
  try {
    mkdirSync(guard);
  } catch {
    try {
      if (Date.now() - statSync(guard).mtimeMs > GUARD_STALE_MS) {
        rmdirSync(guard);
      }
    } catch {
      // Gone in the meantime: the next round sees.
    }
    return undefined;
  }
  try {
    // Looked at again under the guard, and removed only when it is a file
    // nobody listens on. One that a stopping gateway has just taken away may
    // be another starter's by now.
    if ((await lookAt(address)) === 'dead') {
      rmSync(address, { force: true });
    }
    return await tryListen(address);
  } finally {
    rmdirSync(guard);
  }
}

/** Whether a gateway holds the lock of a state directory now. */
export async function isLocked(home: string): Promise<boolean> {
  return (await lookAt(lockAddress(home))) === 'held';
}

/**
 * Take the lock, waiting up to `waitMs` for its holder to go.
 * @param options.staying Whether the holder is a gateway at work, not one that
 *   is stopping; then there is nothing to wait for.
 * @returns A function that releases it, or undefined when it stays taken.
 */
export async function acquireInstanceLock(
  home: string,
  waitMs: number,
  options: { onWait?: () => void; staying?: () => Promise<boolean> } = {},
): Promise<(() => void) | undefined> {
  if (process.platform !== 'win32') {
    // The socket is a file in it.
    mkdirSync(home, { recursive: true });
  }
  const address = lockAddress(home);
  const deadline = Date.now() + waitMs;
  let told = false;
  for (;;) {
    // A named pipe goes with its process; a socket file outlives a crash.
    const server =
      (await tryListen(address)) ??
      (process.platform !== 'win32' && (await lookAt(address)) === 'dead'
        ? await takeOver(address)
        : undefined);
    if (server) {
      return () => server.close();
    }
    if (Date.now() >= deadline || (await options.staying?.())) {
      return undefined;
    }
    if (!told) {
      told = true;
      options.onWait?.();
    }
    await new Promise((r) => setTimeout(r, RETRY_MS));
  }
}
