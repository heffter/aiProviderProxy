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
import { rmSync } from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/** How long a start waits for the gateway before it to be gone, ms. */
export const LOCK_WAIT_MS = 45_000;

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
  return platform === 'win32'
    ? `\\\\.\\pipe\\aipp-${id}`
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

/** Whether somebody answers at the address. */
function held(address: string): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect(address);
    socket.once('connect', () => {
      socket.destroy();
      done(true);
    });
    socket.once('error', () => done(false));
  });
}

/** Whether a gateway holds the lock of a state directory now. */
export function isLocked(home: string): Promise<boolean> {
  return held(lockAddress(home));
}

/**
 * Take the lock, waiting up to `waitMs` for its holder to go.
 * @returns A function that releases it, or undefined when it stays taken.
 */
export async function acquireInstanceLock(
  home: string,
  waitMs: number = LOCK_WAIT_MS,
  onWait: () => void = () => undefined,
): Promise<(() => void) | undefined> {
  const address = lockAddress(home);
  const deadline = Date.now() + waitMs;
  let told = false;
  for (;;) {
    const server = await tryListen(address);
    if (server) {
      return () => server.close();
    }
    if (process.platform !== 'win32' && !(await held(address))) {
      // A socket file outlives a crash; nobody listens on this one.
      rmSync(address, { force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      return undefined;
    }
    if (!told) {
      told = true;
      onWait();
    }
    await new Promise((r) => setTimeout(r, RETRY_MS));
  }
}
