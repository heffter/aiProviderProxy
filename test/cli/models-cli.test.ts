/**
 * `aipp models` (Task 109): the catalogue in effect and its refresh.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli, type CliIO } from '../../src/cli/cli.js';
import {
  CATALOGUE_FILE,
  loadStoredCatalogue,
  type CatalogueFetch,
} from '../../src/models/catalogue-store.js';
import { shippedCatalogueFile } from '../../src/models/shipped.js';
import { catalogueFileSchema } from '../../src/models/catalogue.js';
import { withEgressGuard } from '../helpers/egress-guard.js';

function capture(): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (l) => out.push(l), err: (l) => err.push(l) }, out, err };
}

/** A models.dev document large enough to pass the shrink check. */
function document(): string {
  const models: Record<string, unknown> = {};
  const count = shippedCatalogueFile().models.length;
  for (let i = 0; i < count; i += 1) {
    models[`model-${i}`] = {
      tool_call: true,
      modalities: { input: ['text'], output: ['text'] },
      limit: { context: 1000, output: 100 },
    };
  }
  models['glm-5.2'] = {
    tool_call: true,
    modalities: { input: ['text', 'image'], output: ['text'] },
    limit: { context: 123_456, output: 100 },
  };
  return JSON.stringify({ zai: { models } });
}

function serving(body: string, status = 200) {
  const urls: string[] = [];
  const fetch: CatalogueFetch = async (url) => {
    urls.push(url);
    const bytes = Buffer.from(body);
    return {
      status,
      arrayBuffer: async () =>
        bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ) as ArrayBuffer,
    };
  };
  return { fetch, urls };
}

describe('aipp models', () => {
  let dir: string;
  let cfg: string;
  let savedHome: string | undefined;
  const now = () => new Date('2026-12-23T09:00:00Z');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-modelscli-'));
    cfg = join(dir, 'config.json');
    savedHome = process.env.AIPP_HOME;
    process.env.AIPP_HOME = dir;
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.AIPP_HOME;
    else process.env.AIPP_HOME = savedHome;
    rmSync(dir, { recursive: true, force: true });
  });

  it('shows the shipped catalogue on a fresh install', async () => {
    const { io, out } = capture();
    const code = await runCli(['models', 'status'], {
      io,
      configFile: cfg,
      now,
    });
    const text = out.join('\n');
    expect(code).toBe(0);
    expect(text).toContain('Model catalogue');
    expect(text).toMatch(
      /model catalogue: \d{3,} model\(s\), facts of 2026-12-23/,
    );
    expect(text).toContain('refresh endpoint: https://models.dev/api.json');
    // Task 111: the shipped ratings have no model at the moderate floor.
    expect(text).toContain(
      'no model is rated "strong": a moderate turn is routed to a "frontier" model (rate one in routing.dynamic.qualityTiers)',
    );
    expect(text).toContain('openai/gpt-5-mini');
    expect(text).not.toContain('WARN');
  });

  it('warns and exits 1 once the facts are older than the limit', async () => {
    const { io, out } = capture();
    const code = await runCli(['models', 'status'], {
      io,
      configFile: cfg,
      now: () => new Date('2027-03-01T00:00:00Z'),
    });
    expect(code).toBe(1);
    expect(out.join('\n')).toMatch(
      /WARN the model catalogue is \d+ days old \(limit 60\): run "aipp models refresh"/,
    );
  });

  it('refreshes from the configured endpoint and the gateway side reads it', async () => {
    const { fetch, urls } = serving(document());
    const { io, out } = capture();
    const code = await runCli(['models', 'refresh'], {
      io,
      configFile: cfg,
      catalogueFetch: fetch,
      now,
    });
    expect(code).toBe(0);
    expect(urls).toEqual(['https://models.dev/api.json']);
    const text = out.join('\n');
    expect(text).toContain(
      `SHA-256 of the download: ${createHash('sha256').update(document()).digest('hex')}`,
    );
    const loaded = loadStoredCatalogue(join(dir, CATALOGUE_FILE));
    expect(loaded.state).toBe('ok');

    const status = capture();
    await runCli(['models', 'status'], {
      io: status.io,
      configFile: cfg,
      now,
    });
    expect(status.out.join('\n')).toContain(
      'sources: models.dev (api.json, MIT licence), read 2026-12-23; https://models.dev/api.json',
    );
  });

  it('downloads and checks but writes nothing on a dry run', async () => {
    const { fetch, urls } = serving(document());
    const { io, out } = capture();
    const code = await runCli(['models', 'refresh', '--dry-run'], {
      io,
      configFile: cfg,
      catalogueFetch: fetch,
      now,
    });
    expect(code).toBe(0);
    expect(urls).toHaveLength(1);
    expect(out.join('\n')).toContain('dry run: nothing was written');
    expect(existsSync(join(dir, CATALOGUE_FILE))).toBe(false);
  });

  it('writes a snapshot to ship, in the format the program loads, and nothing else', async () => {
    const target = join(dir, 'snapshot.json');
    const { io, out } = capture();
    const code = await runCli(['models', 'refresh', '--snapshot', target], {
      io,
      configFile: cfg,
      catalogueFetch: serving(document()).fetch,
      now,
    });
    expect(code).toBe(0);
    expect(out.join('\n')).toContain(`snapshot written to ${target}`);
    expect(existsSync(join(dir, CATALOGUE_FILE))).toBe(false);
    const written = catalogueFileSchema.parse(
      JSON.parse(readFileSync(target, 'utf8')),
    );
    expect(written.generatedAt).toBe('2026-12-23T09:00:00.000Z');
    expect(written.models.find((m) => m.id === 'glm-5.2')?.contextLimit).toBe(
      123_456,
    );
  });

  it('refuses a download that is not the pinned one and keeps the file in use', async () => {
    const first = serving(document());
    await runCli(['models', 'refresh'], {
      io: capture().io,
      configFile: cfg,
      catalogueFetch: first.fetch,
      now,
    });
    const before = readFileSync(join(dir, CATALOGUE_FILE), 'utf8');
    writeFileSync(
      cfg,
      JSON.stringify({ models: { catalogue: { sha256: 'ab'.repeat(32) } } }),
    );
    const { io, err } = capture();
    const code = await runCli(['models', 'refresh'], {
      io,
      configFile: cfg,
      catalogueFetch: serving(document()).fetch,
      now,
    });
    expect(code).toBe(1);
    expect(err.join('\n')).toMatch(
      /not the pinned abab.* the catalogue in use is unchanged/,
    );
    expect(readFileSync(join(dir, CATALOGUE_FILE), 'utf8')).toBe(before);
  });

  it('refuses a broken download with exit 1', async () => {
    const { io, err } = capture();
    const code = await runCli(['models', 'refresh'], {
      io,
      configFile: cfg,
      catalogueFetch: serving('{}').fetch,
      now,
    });
    expect(code).toBe(1);
    expect(err.join('\n')).toContain('not a models-dev catalogue');
    expect(existsSync(join(dir, CATALOGUE_FILE))).toBe(false);
  });

  it('reports a refreshed file that fails its checksum and uses the shipped one', async () => {
    writeFileSync(join(dir, CATALOGUE_FILE), '{"schemaVersion":1}');
    const { io, out } = capture();
    const code = await runCli(['models', 'status'], {
      io,
      configFile: cfg,
      now,
    });
    expect(code).toBe(1);
    expect(out.join('\n')).toContain(
      'WARN the refreshed model catalogue does not have the catalogue format',
    );
  });

  it('prints usage for anything else', async () => {
    const { io, err } = capture();
    expect(await runCli(['models'], { io, configFile: cfg })).toBe(2);
    expect(err.join('\n')).toContain('usage: aipp models status|refresh');
  });

  it('contacts the configured endpoint and no other host', async () => {
    writeFileSync(
      cfg,
      JSON.stringify({
        models: {
          catalogue: { refreshUrl: 'https://catalogue.example.org/c.json' },
        },
      }),
    );
    const { calls } = await withEgressGuard([], async () => {
      await runCli(['models', 'refresh'], {
        io: capture().io,
        configFile: cfg,
      });
      await runCli(['models', 'status'], { io: capture().io, configFile: cfg });
    });
    expect(calls).toEqual(['catalogue.example.org']);
  });

  it('shows the catalogue in aipp doctor', async () => {
    const { io, out } = capture();
    await runCli(['doctor'], { io, configFile: cfg });
    expect(out.join('\n')).toMatch(/model catalogue: \d{3,} model\(s\)/);
  });
});
