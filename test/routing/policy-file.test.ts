/**
 * Task 112: a policy file that cannot be applied says why, and a part of
 * an applied file that has no effect is named.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadPolicyFile,
  readPolicyFile,
  resolvePolicy,
} from '../../src/routing/policy.js';

describe('readPolicyFile', () => {
  let dir: string;
  let path: string;
  const write = (text: string) => writeFileSync(path, text, 'utf8');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-policyfile-'));
    path = join(dir, 'policy.yaml');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('applies a valid file and has nothing to say about it', () => {
    write(
      [
        'version: 1',
        'tasks:',
        '  review:',
        '    preferred: anthropic/claude-opus-4-6',
        'agents:',
        '  claude-code:',
        '    preferred: anthropic/claude-sonnet-4-6',
        '    escalateTo: anthropic/claude-opus-4-6',
        '    escalateOn: [complexity_high]',
      ].join('\n'),
    );
    const read = readPolicyFile(path);
    expect(read).toMatchObject({ missing: false, problems: [], notes: [] });
    expect(read.policy?.agents?.['claude-code'].escalateOn).toEqual([
      'complexity_high',
    ]);
  });

  it('tells a missing file from a bad one', () => {
    const read = readPolicyFile(join(dir, 'nope.yaml'));
    expect(read).toEqual({
      policy: null,
      missing: true,
      problems: [],
      notes: [],
    });
  });

  it('names the version it found and the one it reads', () => {
    write('version: 2\n');
    const read = readPolicyFile(path);
    expect(read.policy).toBeNull();
    expect(read.problems).toEqual([
      `${path} has version 2; this aipp reads version 1`,
    ]);
    write('tasks: {}\n');
    expect(readPolicyFile(path).problems[0]).toContain('has version none');
  });

  it('reports YAML it cannot read and a file that is not a mapping', () => {
    write('version: 1\ntasks: [unclosed\n');
    expect(readPolicyFile(path).problems[0]).toContain('is not valid YAML');
    write('- just\n- a list\n');
    expect(readPolicyFile(path).problems).toEqual([
      `${path} does not hold a policy (a mapping is expected)`,
    ]);
  });

  it('refuses a misspelt key instead of ignoring the rule', () => {
    write(
      'version: 1\ntasks:\n  review:\n    prefered: anthropic/claude-opus-4-6\n',
    );
    const read = readPolicyFile(path);
    expect(read.policy).toBeNull();
    expect(read.problems.join('\n')).toContain('tasks.review');
    expect(loadPolicyFile(path)).toBeNull();
  });

  it('refuses an escalation trigger it does not know', () => {
    write(
      'version: 1\ntasks:\n  review:\n    preferred: a/b\n    escalateTo: a/c\n    escalateOn: [complexity_hi]\n',
    );
    expect(readPolicyFile(path).problems).toEqual([
      'tasks.review.escalateOn: "complexity_hi" is not a known value (use "complexity_high")',
    ]);
  });

  it('refuses a trigger without a model to escalate to', () => {
    write(
      'version: 1\nagents:\n  a:\n    preferred: a/b\n    escalateOn: [complexity_high]\n',
    );
    expect(readPolicyFile(path).problems).toEqual([
      'agents.a: escalateOn is set but escalateTo is not',
    ]);
  });

  it('applies a file with settings that never had an effect, and names them', () => {
    write(
      [
        'version: 1',
        'agents:',
        '  worker:',
        '    preferred: a/small',
        '    escalateTo: a/large',
        '    escalateOn: [rate_limit, complexity_high, error]',
        '    fallback: a/other',
        '    budgetPerDay: 5',
        '    tasks:',
        '      review:',
        '        preferred: a/mid',
        '        escalateTo: a/large',
        '        escalateOn: [error]',
      ].join('\n'),
    );
    const read = readPolicyFile(path);
    expect(read.problems).toEqual([]);
    expect(read.notes).toEqual([
      'agents.worker.escalateOn: "rate_limit" has no effect and is ignored; rate limits and errors are handled by the fallback chain',
      'agents.worker.escalateOn: "error" has no effect and is ignored; rate limits and errors are handled by the fallback chain',
      'agents.worker.fallback has no effect and is ignored',
      'agents.worker.budgetPerDay has no effect and is ignored',
      'agents.worker.tasks.review.escalateOn: "error" has no effect and is ignored; rate limits and errors are handled by the fallback chain',
    ]);
    const policy = read.policy!;
    expect(policy.agents?.worker.escalateOn).toEqual(['complexity_high']);
    // The rule that is acted on still works.
    expect(
      resolvePolicy(policy, undefined, 'worker', 'general', 'complex', 'x/y')
        .model,
    ).toBe('a/large');
    expect(
      resolvePolicy(policy, undefined, 'worker', 'review', 'complex', 'x/y')
        .model,
    ).toBe('a/mid');
  });
});
