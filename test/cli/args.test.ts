/** The shared CLI argument readers (Task 114). */

import { describe, it, expect } from 'vitest';
import {
  flagValue,
  hasFlag,
  lastValue,
  parseOptions,
  present,
} from '../../src/cli/args.js';
import { explainHeaders } from '../../src/cli/commands/policy.js';

describe('flagValue and hasFlag (lenient commands)', () => {
  it('returns the token after the first occurrence', () => {
    expect(flagValue(['--a', '1', '--a', '2'], '--a')).toBe('1');
    expect(flagValue(['x', '--a', '--b'], '--a')).toBe('--b');
  });

  it('is undefined when the flag is absent or last', () => {
    expect(flagValue(['--b', '1'], '--a')).toBeUndefined();
    expect(flagValue(['--b', '1', '--a'], '--a')).toBeUndefined();
    expect(flagValue([], '--a')).toBeUndefined();
  });

  it('finds a flag anywhere', () => {
    expect(hasFlag(['x', '--apply'], '--apply')).toBe(true);
    expect(hasFlag(['x', '--apply-all'], '--apply')).toBe(false);
  });
});

describe('parseOptions (strict commands)', () => {
  const spec = {
    values: { '--name': present, '--count': (raw?: string) => raw === '3' },
    flags: ['--json'],
    positionals: 1,
  };

  it('reads values, flags and positionals in any order', () => {
    const parsed = parseOptions(
      ['--json', 'model', '--name', 'a', '--count', '3'],
      spec,
    );
    expect(parsed).toBeDefined();
    expect(parsed?.flags.has('--json')).toBe(true);
    expect(parsed?.positionals).toEqual(['model']);
    expect(parsed?.values['--name']).toEqual(['a']);
    expect(lastValue(parsed!, '--count')).toBe('3');
  });

  it('accepts nothing at all', () => {
    const parsed = parseOptions([], spec);
    expect(parsed?.flags.size).toBe(0);
    expect(parsed?.positionals).toEqual([]);
    expect(parsed?.values).toEqual({});
    expect(lastValue(parsed!, '--name')).toBeUndefined();
  });

  it('keeps every value of a repeated option, and the last one wins', () => {
    const parsed = parseOptions(['--name', 'a', '--name', 'b'], spec);
    expect(parsed?.values['--name']).toEqual(['a', 'b']);
    expect(lastValue(parsed!, '--name')).toBe('b');
  });

  it('takes the next token as the value whatever it looks like', () => {
    const parsed = parseOptions(['--name', '--json'], spec);
    expect(parsed?.values['--name']).toEqual(['--json']);
    expect(parsed?.flags.has('--json')).toBe(false);
  });

  it('refuses an unknown option', () => {
    expect(parseOptions(['--nope'], spec)).toBeUndefined();
    expect(parseOptions(['m', '--nope', 'x'], spec)).toBeUndefined();
  });

  it('refuses a value that fails its check', () => {
    expect(parseOptions(['--count', '4'], spec)).toBeUndefined();
    expect(parseOptions(['--count'], spec)).toBeUndefined();
    expect(parseOptions(['--name'], spec)).toBeUndefined();
  });

  it('refuses more positionals than the spec allows', () => {
    expect(parseOptions(['a', 'b'], spec)).toBeUndefined();
    expect(parseOptions(['a'], { flags: ['--json'] })).toBeUndefined();
    expect(parseOptions(['a', 'b'], { positionals: 2 })?.positionals).toEqual([
      'a',
      'b',
    ]);
  });

  it('counts a single-dash token as a positional, not an option', () => {
    expect(parseOptions(['-m'], spec)?.positionals).toEqual(['-m']);
    expect(parseOptions(['-m'], {})).toBeUndefined();
  });

  it('lists an option that was allowed to come without a value', () => {
    const parsed = parseOptions(['--reason'], {
      values: { '--reason': () => true },
    });
    expect(parsed?.values).toEqual({ '--reason': [] });
    expect('--reason' in (parsed?.values ?? {})).toBe(true);
    expect(lastValue(parsed!, '--reason')).toBeUndefined();
  });

  it('does not take a property of every object for an option', () => {
    // "toString" and "constructor" exist on any object; they are not
    // options unless the spec names them.
    expect(parseOptions(['--x'], { values: {} })).toBeUndefined();
    expect(
      parseOptions(['toString', 'v'], { values: {}, positionals: 2 })
        ?.positionals,
    ).toEqual(['toString', 'v']);
    expect(
      parseOptions(['constructor'], { values: {}, positionals: 1 })?.values,
    ).toEqual({});
  });
});

describe('explainHeaders', () => {
  it('lower-cases the name and keeps a value that contains "="', () => {
    expect(explainHeaders(['X-Aipp-Project=a=b', 'x-b=1'])).toEqual({
      'x-aipp-project': 'a=b',
      'x-b': '1',
    });
  });

  it('keeps the last value of a repeated name, and allows an empty one', () => {
    expect(explainHeaders(['x-a=1', 'X-A=2', 'x-empty='])).toEqual({
      'x-a': '2',
      'x-empty': '',
    });
    expect(explainHeaders([])).toEqual({});
  });
});
