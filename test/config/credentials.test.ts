/**
 * Unit tests for credential-reference resolution (Task 26).
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveCredential,
  resolveSecret,
} from '../../src/config/credentials.js';

describe('resolveSecret', () => {
  it('returns undefined for null, undefined and empty inline values', () => {
    expect(resolveSecret(null)).toBeUndefined();
    expect(resolveSecret(undefined)).toBeUndefined();
    expect(resolveSecret('')).toBeUndefined();
  });

  it('returns an inline string unchanged', () => {
    expect(resolveSecret('inline-token')).toBe('inline-token');
  });

  it('resolves env and file references', () => {
    const name = 'AIPP_TEST_SECRET_REF';
    process.env[name] = 'env-token';
    const dir = mkdtempSync(join(tmpdir(), 'aipp-cred-'));
    const file = join(dir, 'token');
    writeFileSync(file, '  file-token\n', 'utf8');
    try {
      expect(resolveSecret({ type: 'env', name })).toBe('env-token');
      expect(resolveSecret({ type: 'file', path: file })).toBe('file-token');
    } finally {
      delete process.env[name];
    }
  });
});

describe('resolveCredential', () => {
  it('treats an unset env var and a blank file as absent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aipp-cred-'));
    const file = join(dir, 'blank');
    writeFileSync(file, '\n', 'utf8');
    expect(
      resolveCredential({ type: 'env', name: 'AIPP_TEST_DEFINITELY_UNSET' }),
    ).toBeUndefined();
    expect(resolveCredential({ type: 'file', path: file })).toBeUndefined();
    expect(resolveCredential(undefined)).toBeUndefined();
  });
});
