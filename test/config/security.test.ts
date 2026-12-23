/**
 * Security helper tests (epic AIPP-12, subtask 12.3; NFR-SEC-002).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  timingSafeEqualStr,
  existingStateFiles,
  isRestrictedToUser,
  restrictToUser,
  secureFile,
  secureStateFiles,
  unrestrictedStateFiles,
} from '../../src/config/security.js';

describe('timingSafeEqualStr', () => {
  it('is true only for an exact match', () => {
    expect(timingSafeEqualStr('s3cret', 's3cret')).toBe(true);
    expect(timingSafeEqualStr('s3cret', 's3crey')).toBe(false);
  });

  it('is false for a length mismatch (no early-return leak)', () => {
    expect(timingSafeEqualStr('short', 'longer-token')).toBe(false);
    expect(timingSafeEqualStr('', 'x')).toBe(false);
    expect(timingSafeEqualStr('', '')).toBe(true);
  });
});

describe('secureFile / secureStateFiles', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-sec-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('returns a boolean and does not throw for a missing file', () => {
    expect(typeof secureFile(join(dir, 'nope'))).toBe('boolean');
  });

  it('secures only the state files that exist', () => {
    writeFileSync(join(dir, 'config.json'), '{}', 'utf8');
    writeFileSync(join(dir, 'history.jsonl'), '', 'utf8');
    const secured = secureStateFiles(dir);
    // Both existing files are returned; the many non-existent ones are skipped.
    expect(secured.some((p) => p.endsWith('config.json'))).toBe(true);
    expect(secured.some((p) => p.endsWith('history.jsonl'))).toBe(true);
    expect(secured.every((p) => !p.endsWith('budget.db'))).toBe(true);
  });

  it.runIf(process.platform === 'win32')(
    'takes away access that names another account explicitly',
    () => {
      const path = join(dir, 'history.jsonl');
      writeFileSync(path, 'private', 'utf8');
      // The built-in Users group, by its SID: names are localized.
      const share = (target: string, rights: string) =>
        execFileSync('icacls', [target, '/grant', `*S-1-5-32-545:${rights}`]);
      share(path, 'R');
      expect(secureFile(path)).toBe(true);
      expect(isRestrictedToUser(path)).toBe(true);
      // The same for a directory, and what is created in it afterwards.
      share(dir, '(OI)(CI)R');
      expect(restrictToUser(dir, process.platform, true)).toBe(true);
      const later = join(dir, 'later.json');
      writeFileSync(later, '{}');
      expect(isRestrictedToUser(later)).toBe(true);
    },
  );

  it('restricts a state file so that only this user is on its access list', () => {
    const path = join(dir, 'history.jsonl');
    writeFileSync(path, 'private', 'utf8');
    if (process.platform !== 'win32') {
      chmodSync(path, 0o644);
    }
    // A fresh temp file inherits entries for other principals on Windows and
    // is world-readable on POSIX after the chmod above.
    expect(isRestrictedToUser(path)).toBe(false);
    expect(secureFile(path)).toBe(true);
    expect(isRestrictedToUser(path)).toBe(true);
  });

  it('restricts the state directory, so files created later are covered', () => {
    const home = join(dir, 'home');
    mkdirSync(home);
    writeFileSync(join(home, 'config.json'), '{}', 'utf8');
    const secured = secureStateFiles(home);
    expect(secured).toContain(home);
    // Created after the call: a SQLite sidecar, a token, a log.
    const late = join(home, 'budget.db-wal');
    writeFileSync(late, 'x', 'utf8');
    if (process.platform === 'win32') {
      expect(isRestrictedToUser(late)).toBe(true);
    } else {
      expect(statSync(home).mode & 0o777).toBe(0o700);
    }
  });

  it('finds sidecars, tokens and reports besides the fixed list', () => {
    for (const name of [
      'budget.db',
      'budget.db-wal',
      'budget.db-shm',
      'secrets.env',
      'tokemetry-gateway.token',
      'replay-eval-2026-12-13T21-25-11.339Z.json',
      'config.json.bak-20261211-shadow',
      'window-burn.jsonl',
      'gateway.log',
    ]) {
      writeFileSync(join(dir, name), 'x', 'utf8');
    }
    const names = existingStateFiles(dir).map((p) => p.slice(dir.length + 1));
    expect(names.sort()).toEqual(
      [
        'budget.db',
        'budget.db-shm',
        'budget.db-wal',
        'config.json.bak-20261211-shadow',
        'replay-eval-2026-12-13T21-25-11.339Z.json',
        'secrets.env',
        'tokemetry-gateway.token',
        'window-burn.jsonl',
      ].sort(),
    );
  });

  it('reports the files other users can read, for doctor', () => {
    const open = join(dir, 'history.jsonl');
    const closed = join(dir, 'config.json');
    writeFileSync(open, 'x', 'utf8');
    writeFileSync(closed, '{}', 'utf8');
    if (process.platform !== 'win32') {
      chmodSync(open, 0o644);
    }
    secureFile(closed);
    expect(unrestrictedStateFiles(dir)).toEqual({ open: [open], unknown: 0 });
  });

  it('cannot tell for a missing file', () => {
    expect(isRestrictedToUser(join(dir, 'nope'))).toBeUndefined();
  });

  it.runIf(process.platform !== 'win32')(
    'applies owner-only mode on POSIX',
    () => {
      const path = join(dir, 'config.json');
      writeFileSync(path, '{}', 'utf8');
      chmodSync(path, 0o644);
      secureFile(path);
      expect(statSync(path).mode & 0o777).toBe(0o600);
    },
  );
});
