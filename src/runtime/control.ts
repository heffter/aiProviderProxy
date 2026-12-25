/**
 * The control file of a running gateway (Task 128).
 *
 * `aipp stop` runs in another process. It has to find the gateway (which
 * port, which process) and prove that it may stop it. Both come from one
 * file the gateway writes when it starts listening, in the state
 * directory, readable by the owner only: where it listens, its process
 * id, and a random token made for this run.
 *
 * Why a token and not "any local caller": on a loopback bind the gateway
 * trusts local callers with inference, but stopping it is a different
 * matter on a machine with more than one user, and a different process of
 * the same user can end the gateway anyway. So the right to stop it is
 * tied to what only that user can read. The gateway compares against the
 * token it holds in memory, never against the file: someone who can
 * overwrite the file can break `aipp stop`, but cannot stop the gateway
 * with a token of their own.
 */

import { createHmac, randomBytes } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { restrictToUser } from '../config/security.js';

/**
 * The file name. The `.token` ending puts it among the private state
 * files that `aipp doctor` checks (see `src/config/security.ts`).
 */
export const CONTROL_FILE = 'gateway-control.token';

/** The request header that carries the control token. */
export const CONTROL_HEADER = 'x-aipp-control';

/** The request header that carries the content key. */
export const CONTENT_KEY_HEADER = 'x-aipp-content-key';

/**
 * The key that opens logged prompts and answers on the dashboard API
 * (Task 142). The log file is readable by its owner only; the API on a
 * loopback bind answers every user and program of the machine, so it asks
 * for something only the owner can read. Derived from the control token, so
 * it ends with the run, and one-way, so a page that holds it cannot stop the
 * gateway. `aipp content-log key` prints it.
 */
export function contentKey(controlToken: string): string {
  return createHmac('sha256', controlToken).update('content').digest('hex');
}

/** What the control file holds. */
export interface ControlRecord {
  /** The gateway's process id. */
  pid: number;
  /** Where it listens. */
  host: string;
  port: number;
  /** The token of this run. */
  token: string;
  /** ISO time it started listening. */
  startedAt: string;
}

/** A new control token: 256 random bits, hex. */
export function newControlToken(): string {
  return randomBytes(32).toString('hex');
}

/** The control file's path under a state directory. */
export function controlFilePath(home: string): string {
  return join(home, CONTROL_FILE);
}

/**
 * Write the control file, replacing an older one. Written under another
 * name first and moved into place, so a reader never sees half a file;
 * restricted to the owner before the move, so it is never readable by
 * others under its real name.
 */
export function writeControlFile(home: string, record: ControlRecord): void {
  const path = controlFilePath(home);
  const temp = `${path}.${record.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  restrictToUser(temp);
  renameSync(temp, path);
}

/**
 * Read the control file.
 *
 * @returns Undefined when there is none or it is not a control record.
 */
export function readControlFile(home: string): ControlRecord | undefined {
  const path = controlFilePath(home);
  if (!existsSync(path)) {
    return undefined;
  }
  try {
    const raw = JSON.parse(
      readFileSync(path, 'utf8'),
    ) as Partial<ControlRecord>;
    if (
      typeof raw.pid === 'number' &&
      typeof raw.host === 'string' &&
      typeof raw.port === 'number' &&
      typeof raw.token === 'string' &&
      raw.token !== ''
    ) {
      return {
        pid: raw.pid,
        host: raw.host,
        port: raw.port,
        token: raw.token,
        startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '',
      };
    }
  } catch {
    // Unreadable or torn: treated as absent.
  }
  return undefined;
}

/**
 * Remove the control file at the end of a shutdown, if it is still this
 * run's: a gateway started since on the same state directory has written
 * its own, and that one stays.
 */
export function removeControlFile(home: string, token: string): void {
  if (readControlFile(home)?.token === token) {
    rmSync(controlFilePath(home), { force: true });
  }
}

/** Whether a process with this id exists. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists and belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
