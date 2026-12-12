/**
 * Unit tests for credential-reference resolution (Task 26).
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseDotenv,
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

describe('dotenv credentials (Task 76)', () => {
  const file = () => {
    const dir = mkdtempSync(join(tmpdir(), 'aipp-dotenv-'));
    const path = join(dir, 'secrets.env');
    writeFileSync(
      path,
      [
        '# provider keys',
        'export ANTHROPIC_API_KEY=sk-ant-api-1',
        'DEEPSEEK_API_KEY="sk-deep two" # trailing note',
        "ZAI_API_KEY='single#quoted'",
        'GOOGLE_API_KEY=plain#notacomment',
        'TOGETHER_API_KEY=',
        '  OPENROUTER_API_KEY = spaced  ',
        'not a line',
        '',
      ].join('\r\n'),
    );
    return path;
  };

  it('parses comments, export, quotes and CRLF the way dotenv does', () => {
    expect(
      parseDotenv(
        '# c\nexport A=1\nB="x y" # n\nC=\nD=\'q\'\nE=a#b\n F = g \nbad\n',
      ),
    ).toEqual({ A: '1', B: 'x y', C: '', D: 'q', E: 'a#b', F: 'g' });
    expect(parseDotenv('A="line\\nnext"')).toEqual({ A: 'line\nnext' });
  });

  it('resolves one entry of the file by name', () => {
    const path = file();
    const ref = (name: string) => ({ type: 'dotenv' as const, path, name });
    expect(resolveCredential(ref('ANTHROPIC_API_KEY'))).toBe('sk-ant-api-1');
    expect(resolveCredential(ref('DEEPSEEK_API_KEY'))).toBe('sk-deep two');
    expect(resolveCredential(ref('ZAI_API_KEY'))).toBe('single#quoted');
    expect(resolveCredential(ref('GOOGLE_API_KEY'))).toBe('plain#notacomment');
    expect(resolveCredential(ref('OPENROUTER_API_KEY'))).toBe('spaced');
  });

  it('treats an empty or absent entry as unset', () => {
    const path = file();
    expect(
      resolveCredential({ type: 'dotenv', path, name: 'TOGETHER_API_KEY' }),
    ).toBeUndefined();
    expect(
      resolveCredential({ type: 'dotenv', path, name: 'MISSING_KEY' }),
    ).toBeUndefined();
  });

  it('throws when the file itself is missing', () => {
    expect(() =>
      resolveCredential({
        type: 'dotenv',
        path: join(tmpdir(), 'no-such-dir-aipp', 'secrets.env'),
        name: 'A',
      }),
    ).toThrow();
  });
});
