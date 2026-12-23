/**
 * Verifies the package rename and binary wiring (epic AIPP-2, subtask 2.1;
 * FR-IDENT-001..003).
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BIN_ALIAS,
  BIN_NAME,
  PRODUCT_NAME,
  MIN_NODE_VERSION,
  PRODUCT_VERSION,
} from '../../src/identity.js';

const pkg = JSON.parse(
  readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'),
) as {
  name: string;
  version: string;
  private?: boolean;
  bin: Record<string, string>;
  scripts: Record<string, string>;
  engines: { node: string };
};

describe('package identity', () => {
  it('is renamed to aiproviderproxy and marked private', () => {
    expect(pkg.name).toBe(PRODUCT_NAME);
    expect(pkg.name).toBe('aiproviderproxy');
    expect(pkg.private).toBe(true);
  });

  it('wires the aipp and aiproviderproxy binaries to the new CLI entrypoint', () => {
    expect(pkg.bin[BIN_NAME]).toBe('dist/cli/aipp.js');
    expect(pkg.bin[BIN_ALIAS]).toBe('dist/cli/aipp.js');
  });

  it('starts the gateway through the same entrypoint with npm start (Task 54.7)', () => {
    // Found by a live run: `npm start` pointed at dist/cli.js, which the
    // build does not produce, and failed with MODULE_NOT_FOUND.
    expect(pkg.scripts.start).toBe(`node ${pkg.bin[BIN_NAME]} start`);
  });

  it('no longer exposes the RelayPlane binaries', () => {
    expect(pkg.bin).not.toHaveProperty('relayplane');
    expect(pkg.bin).not.toHaveProperty('relayplane-proxy');
  });

  it('keeps MIN_NODE_VERSION in sync with the manifest', () => {
    // aipp doctor compares the running Node with this; npm compares it
    // with engines.node. They must be the same number.
    expect(pkg.engines.node).toBe(`>=${MIN_NODE_VERSION}`);
  });

  it('keeps PRODUCT_VERSION in sync with the manifest', () => {
    // identity.ts cannot import the manifest (tsc rootDir is ./src), so the
    // version is duplicated there by necessity. Its docstring says "must be
    // kept in sync" -- this is what actually enforces it. The value is reported
    // to Tokemetry as the source version, so drift would mislabel every
    // exported usage event.
    expect(PRODUCT_VERSION).toBe(pkg.version);
  });
});
