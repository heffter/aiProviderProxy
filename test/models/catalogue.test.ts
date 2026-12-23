/**
 * The model catalogue (Task 109): layering, the shipped snapshot, the
 * models.dev converter, the refreshed file and its checksums.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildCatalogue,
  catalogueAgeDays,
  catalogueRecord,
  registryFromCatalogue,
  type CatalogueFile,
} from '../../src/models/catalogue.js';
import {
  CATALOGUE_MAX_BYTES,
  CatalogueRefreshError,
  catalogueInEffect,
  fetchCatalogue,
  loadStoredCatalogue,
  recordsChecksum,
  saveStoredCatalogue,
  type CatalogueFetch,
} from '../../src/models/catalogue-store.js';
import {
  MODELS_DEV_MIN_MODELS,
  ModelsDevFormatError,
  fromModelsDev,
} from '../../src/models/models-dev.js';
import {
  loadCatalogue,
  shippedCatalogueFile,
  shippedModelRegistry,
} from '../../src/models/shipped.js';
import { ModelRegistry, modelRecord } from '../../src/models/registry.js';

const shipped: CatalogueFile = {
  schemaVersion: 1,
  generatedAt: '2026-12-01T00:00:00Z',
  source: 'shipped',
  models: [
    {
      provider: 'anthropic',
      id: 'claude-x',
      contextLimit: 200_000,
      outputLimit: 64_000,
      capabilities: { tools: 'supported', vision: 'supported' },
    },
    { provider: 'zai', id: 'glm-x', capabilities: { vision: 'unsupported' } },
  ],
};

describe('buildCatalogue', () => {
  it('lets a later layer win field by field and keeps the rest', () => {
    const c = buildCatalogue({
      shipped,
      refreshed: {
        schemaVersion: 1,
        generatedAt: '2026-12-20T00:00:00Z',
        source: 'refreshed',
        models: [
          {
            provider: 'anthropic',
            id: 'claude-x',
            contextLimit: 1_000_000,
            capabilities: { reasoning: 'supported' },
          },
        ],
      },
      overrides: [
        {
          provider: 'anthropic',
          id: 'claude-x',
          capabilities: { vision: 'unsupported' },
        },
      ],
    });
    expect(c.models.get('anthropic/claude-x')).toEqual({
      provider: 'anthropic',
      id: 'claude-x',
      contextLimit: 1_000_000,
      outputLimit: 64_000,
      capabilities: {
        tools: 'supported',
        vision: 'unsupported',
        reasoning: 'supported',
      },
    });
    expect(c.generatedAt).toBe('2026-12-20T00:00:00Z');
    expect(c.sources).toEqual([
      'shipped',
      'refreshed',
      'models.catalogue.overrides',
    ]);
    expect(c.problems).toEqual([]);
  });

  it('ignores a refreshed file of the wrong shape whole, and says so', () => {
    const c = buildCatalogue({
      shipped,
      refreshed: {
        schemaVersion: 2,
        generatedAt: '2026-12-20T00:00:00Z',
        source: 'future',
        models: [{ provider: 'anthropic', id: 'claude-x', contextLimit: 1 }],
      },
    });
    expect(c.models.get('anthropic/claude-x')?.contextLimit).toBe(200_000);
    expect(c.generatedAt).toBe(shipped.generatedAt);
    expect(c.sources).toEqual(['shipped']);
    expect(c.problems).toHaveLength(1);
    expect(c.problems[0].layer).toBe('refreshed');
    expect(c.problems[0].message).toContain('schemaVersion');
  });

  it('keeps the good override records when one is bad', () => {
    const c = buildCatalogue({
      shipped,
      overrides: [
        { provider: 'openai', id: 'mine', capabilities: { tools: 'yes' } },
        { provider: 'openai', id: 'mine-2', outputLimit: 10 },
      ],
    });
    expect(c.models.has('openai/mine')).toBe(false);
    expect(c.models.get('openai/mine-2')?.outputLimit).toBe(10);
    expect(c.problems.map((p) => p.layer)).toEqual(['overrides']);
    expect(c.problems[0].message).toContain('overrides[0]');
  });

  it('does not let an older refreshed file move the date back', () => {
    const c = buildCatalogue({
      shipped,
      refreshed: { ...shipped, generatedAt: '2026-01-01T00:00:00Z' },
    });
    expect(c.generatedAt).toBe(shipped.generatedAt);
  });
});

describe('catalogue records and the registry', () => {
  const c = buildCatalogue({
    shipped: {
      ...shipped,
      models: [
        ...shipped.models,
        {
          provider: 'anthropic',
          id: 'claude-opus-5-5',
          capabilities: { tools: 'supported' },
        },
        {
          provider: 'openrouter',
          id: 'claude-x',
          capabilities: { tools: 'unsupported' },
        },
      ],
    },
  });

  it('gives Claude on a platform the Anthropic record when it has none', () => {
    expect(
      catalogueRecord(c, 'bedrock', 'global.anthropic.claude-opus-5-5'),
    ).toEqual({
      provider: 'bedrock',
      id: 'global.anthropic.claude-opus-5-5',
      capabilities: { tools: 'supported' },
    });
    expect(catalogueRecord(c, 'vertex', 'claude-opus-5-5')?.provider).toBe(
      'vertex',
    );
    expect(
      catalogueRecord(c, 'bedrock', 'amazon.nova-pro-v1:0'),
    ).toBeUndefined();
    expect(catalogueRecord(c, 'openai', 'claude-opus-5-5')).toBeUndefined();
  });

  it('finds a record by provider, never another provider of the same id', () => {
    const registry = registryFromCatalogue(c);
    expect(registry.find('anthropic', 'claude-x')?.capabilities.tools).toBe(
      'supported',
    );
    expect(registry.find('openrouter', 'claude-x')?.capabilities.tools).toBe(
      'unsupported',
    );
    expect(registry.find('openai', 'claude-x')).toBeUndefined();
    // Derived records are found too.
    expect(
      registry.find('bedrock', 'global.anthropic.claude-opus-5-5')?.capabilities
        .tools,
    ).toBe('supported');
    // Capabilities the record does not name are unknown, not unsupported.
    expect(registry.find('zai', 'glm-x')?.capabilities).toMatchObject({
      vision: 'unsupported',
      tools: 'unknown',
      documents: 'unknown',
      structuredOutput: 'unknown',
    });
  });

  it('keeps the id-only lookup on the first provider that registered the id', () => {
    const registry = new ModelRegistry();
    registry.register(modelRecord({ nativeId: 'm', provider: 'a' }));
    registry.register(modelRecord({ nativeId: 'm', provider: 'b' }));
    expect(registry.get('m')?.provider).toBe('a');
    expect(registry.list().map((r) => r.provider)).toEqual(['a', 'b']);
    // The same provider registering again replaces its record.
    registry.register(
      modelRecord({ nativeId: 'm', provider: 'a', contextLimit: 5 }),
    );
    expect(registry.get('m')?.contextLimit).toBe(5);
  });

  it('counts whole days and treats an unreadable date as infinitely old', () => {
    const now = Date.parse('2026-12-23T12:00:00Z');
    expect(catalogueAgeDays('2026-12-23T00:00:00Z', now)).toBe(0);
    expect(catalogueAgeDays('2026-12-01T12:00:00Z', now)).toBe(22);
    expect(catalogueAgeDays('2027-01-01T00:00:00Z', now)).toBe(0);
    expect(catalogueAgeDays('not a date', now)).toBe(Infinity);
  });
});

describe('the shipped catalogue', () => {
  it('parses and holds the current Claude models with their facts', () => {
    const registry = shippedModelRegistry();
    const sonnet = registry.find('anthropic', 'claude-sonnet-5-5');
    expect(sonnet?.contextLimit).toBe(1_000_000);
    expect(sonnet?.capabilities).toMatchObject({
      tools: 'supported',
      vision: 'supported',
      documents: 'supported',
      structuredOutput: 'supported',
    });
    expect(shippedCatalogueFile().models.length).toBeGreaterThan(500);
  });

  it('lets a hand-checked record win over the snapshot', () => {
    // builtin.ts: GLM-5-Turbo takes no reasoning control.
    expect(
      shippedModelRegistry().find('zai', 'glm-5-turbo')?.capabilities.reasoning,
    ).toBe('unsupported');
  });

  it('knows a text-only model takes no images', () => {
    expect(
      shippedModelRegistry().find('zai', 'glm-5.2')?.capabilities.vision,
    ).toBe('unsupported');
  });

  it('adds the owner records on top', () => {
    const c = loadCatalogue({
      overrides: [{ provider: 'zai', id: 'glm-5.2', contextLimit: 7 }],
    });
    expect(c.models.get('zai/glm-5.2')?.contextLimit).toBe(7);
    expect(c.models.get('zai/glm-5.2')?.capabilities?.tools).toBe('supported');
  });
});

/** A models.dev document with `count` chat models under `openai`. */
function modelsDevDoc(count: number, extra: Record<string, unknown> = {}) {
  const models: Record<string, unknown> = {};
  for (let i = 0; i < count; i += 1) {
    models[`m-${String(i).padStart(3, '0')}`] = {
      tool_call: true,
      reasoning: false,
      modalities: { input: ['text'], output: ['text'] },
      limit: { context: 1000 + i, output: 100 },
    };
  }
  return { openai: { id: 'openai', models: { ...models, ...extra } } };
}

describe('fromModelsDev', () => {
  it('maps the fields of a model', () => {
    const file = fromModelsDev(
      {
        ...modelsDevDoc(MODELS_DEV_MIN_MODELS),
        anthropic: {
          models: {
            'claude-y': {
              tool_call: true,
              reasoning: true,
              structured_output: false,
              status: 'deprecated',
              modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
              limit: { context: 200_000, output: 64_000 },
              cost: { input: 3, output: 15, cache_read: 0.3 },
            },
          },
        },
        'google-vertex-anthropic': {
          models: { 'claude-y@default': { tool_call: true, status: 'beta' } },
        },
        'some-other-host': { models: { z: { tool_call: true } } },
      },
      '2026-12-23T00:00:00Z',
      'test',
    );
    const find = (provider: string, id: string) =>
      file.models.find((m) => m.provider === provider && m.id === id);
    expect(find('anthropic', 'claude-y')).toEqual({
      provider: 'anthropic',
      id: 'claude-y',
      lifecycle: 'deprecated',
      contextLimit: 200_000,
      outputLimit: 64_000,
      capabilities: {
        tools: 'supported',
        reasoning: 'supported',
        structuredOutput: 'unsupported',
        vision: 'supported',
        documents: 'supported',
        promptCaching: 'supported',
      },
    });
    // The default-version suffix is not part of the id a request carries.
    expect(find('vertex', 'claude-y')).toEqual({
      provider: 'vertex',
      id: 'claude-y',
      lifecycle: 'preview',
      capabilities: { tools: 'supported' },
    });
    // A provider this gateway does not know is left out.
    expect(file.models.some((m) => m.id === 'z')).toBe(false);
    // No cached-read price proves nothing about caching.
    expect(find('openai', 'm-000')?.capabilities).toEqual({
      tools: 'supported',
      reasoning: 'unsupported',
      vision: 'unsupported',
      documents: 'unsupported',
    });
    expect(file.generatedAt).toBe('2026-12-23T00:00:00Z');
    expect(file.source).toBe('test');
  });

  it('leaves out models that do not answer in text', () => {
    const file = fromModelsDev(
      modelsDevDoc(MODELS_DEV_MIN_MODELS, {
        'image-maker': { modalities: { input: ['text'], output: ['image'] } },
        embedder: { modalities: { input: ['text'], output: ['embedding'] } },
      }),
      '2026-12-23T00:00:00Z',
      'test',
    );
    expect(file.models).toHaveLength(MODELS_DEV_MIN_MODELS);
  });

  it('sorts the records so the same document gives the same file', () => {
    const file = fromModelsDev(
      modelsDevDoc(MODELS_DEV_MIN_MODELS, { 'a-first': { tool_call: true } }),
      '2026-12-23T00:00:00Z',
      'test',
    );
    expect(file.models[0].id).toBe('a-first');
  });

  it('refuses a document that is not one', () => {
    expect(() => fromModelsDev([], 'now', 'test')).toThrow(
      ModelsDevFormatError,
    );
    expect(() => fromModelsDev(null, 'now', 'test')).toThrow(
      ModelsDevFormatError,
    );
    expect(() =>
      fromModelsDev(modelsDevDoc(MODELS_DEV_MIN_MODELS - 1), 'now', 'test'),
    ).toThrow(/only 49 usable models/);
    expect(() =>
      fromModelsDev({ openai: { models: 'nope' } }, 'now', 'test'),
    ).toThrow(/only 0 usable models/);
  });
});

describe('the refreshed catalogue file', () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-catalogue-'));
    path = join(dir, 'model-catalogue.json');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const stored = () => ({
    ...shipped,
    generatedAt: '2026-12-22T00:00:00Z',
    source: 'https://example.org/c.json',
    sha256: recordsChecksum(shipped.models),
    sourceSha256: 'a'.repeat(64),
  });

  it('is absent until a refresh writes it', () => {
    expect(loadStoredCatalogue(path)).toEqual({ state: 'absent' });
  });

  it('round-trips and leaves no temporary file', () => {
    saveStoredCatalogue(path, stored());
    expect(loadStoredCatalogue(path)).toEqual({ state: 'ok', file: stored() });
    expect(existsSync(`${path}.tmp`)).toBe(false);
  });

  it('is not used when a record was edited after the checksum', () => {
    const edited = stored();
    edited.models = [
      { ...edited.models[0], contextLimit: 9 },
      edited.models[1],
    ];
    writeFileSync(path, JSON.stringify(edited));
    const loaded = loadStoredCatalogue(path);
    expect(loaded.state).toBe('invalid');
    expect(loaded).toMatchObject({
      reason: expect.stringContaining('checksum') as unknown,
    });
  });

  it('is not used when cut short, without a checksum, or of another shape', () => {
    saveStoredCatalogue(path, stored());
    const whole = readFileSync(path, 'utf8');
    writeFileSync(path, whole.slice(0, whole.length / 2));
    expect(loadStoredCatalogue(path)).toMatchObject({
      state: 'invalid',
      reason: 'is not JSON',
    });
    const { sha256: _dropped, ...noSum } = stored();
    writeFileSync(path, JSON.stringify(noSum));
    expect(loadStoredCatalogue(path)).toMatchObject({
      state: 'invalid',
      reason: 'has no checksum',
    });
    writeFileSync(path, JSON.stringify({ ...stored(), models: 'none' }));
    expect(loadStoredCatalogue(path).state).toBe('invalid');
    writeFileSync(path, 'null');
    expect(loadStoredCatalogue(path).state).toBe('invalid');
  });

  it('is layered over the shipped catalogue, under the owner records', () => {
    saveStoredCatalogue(path, {
      ...stored(),
      models: [{ provider: 'zai', id: 'glm-5.2', contextLimit: 5 }],
      sha256: recordsChecksum([
        { provider: 'zai', id: 'glm-5.2', contextLimit: 5 },
      ]),
    });
    const plain = catalogueInEffect(path);
    expect(plain.stored.state).toBe('ok');
    expect(plain.catalogue.models.get('zai/glm-5.2')?.contextLimit).toBe(5);
    expect(plain.catalogue.sources).toContain('https://example.org/c.json');
    const owned = catalogueInEffect(path, [
      { provider: 'zai', id: 'glm-5.2', contextLimit: 6 },
    ]);
    expect(owned.catalogue.models.get('zai/glm-5.2')?.contextLimit).toBe(6);
  });

  it('falls back to the shipped catalogue and reports a broken file', () => {
    writeFileSync(path, '{"broken":');
    const { catalogue, stored: state } = catalogueInEffect(path);
    expect(state.state).toBe('invalid');
    expect(catalogue.models.get('zai/glm-5.2')?.contextLimit).toBe(
      loadCatalogue().models.get('zai/glm-5.2')?.contextLimit,
    );
    expect(catalogue.problems.map((p) => p.message)).toEqual([
      'the refreshed model catalogue is not JSON and was ignored',
    ]);
  });
});

describe('fetchCatalogue', () => {
  const now = new Date('2026-12-23T08:00:00Z');
  const serve =
    (body: string | Buffer, status = 200): CatalogueFetch =>
    async () => {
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
  const doc = JSON.stringify(modelsDevDoc(60));
  const base = {
    url: 'https://example.org/api.json',
    format: 'models-dev' as const,
    currentCount: 0,
    now,
  };

  it('converts a download and records both checksums', async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetched = await fetchCatalogue({
      ...base,
      fetch: async (url, init) => {
        seen.push({ url, headers: init.headers });
        return serve(doc)(url, init);
      },
    });
    expect(seen).toEqual([
      { url: base.url, headers: { accept: 'application/json' } },
    ]);
    expect(fetched.models).toHaveLength(60);
    expect(fetched.generatedAt).toBe(now.toISOString());
    expect(fetched.source).toBe(base.url);
    expect(fetched.sourceSha256).toBe(
      createHash('sha256').update(doc).digest('hex'),
    );
    expect(fetched.sha256).toBe(recordsChecksum(fetched.models));
  });

  it('accepts the pinned download and refuses any other', async () => {
    const pin = createHash('sha256').update(doc).digest('hex');
    await expect(
      fetchCatalogue({ ...base, pin: pin.toUpperCase(), fetch: serve(doc) }),
    ).resolves.toMatchObject({ sourceSha256: pin });
    await expect(
      fetchCatalogue({ ...base, pin, fetch: serve(doc + ' ') }),
    ).rejects.toThrow(/not the pinned/);
  });

  it('refuses a status other than 200, redirects included', async () => {
    await expect(
      fetchCatalogue({ ...base, fetch: serve('', 302) }),
    ).rejects.toThrow('the catalogue endpoint returned HTTP 302');
    await expect(
      fetchCatalogue({ ...base, fetch: serve('{}', 500) }),
    ).rejects.toThrow(CatalogueRefreshError);
  });

  it('reports a failed download as a refusal', async () => {
    await expect(
      fetchCatalogue({
        ...base,
        fetch: async () => {
          throw new Error('getaddrinfo ENOTFOUND');
        },
      }),
    ).rejects.toThrow(/the download failed: getaddrinfo ENOTFOUND/);
  });

  it('refuses a download that is not a catalogue', async () => {
    await expect(
      fetchCatalogue({ ...base, fetch: serve('<html>') }),
    ).rejects.toThrow('the download is not JSON');
    await expect(
      fetchCatalogue({ ...base, fetch: serve('{}') }),
    ).rejects.toThrow(/not a models-dev catalogue/);
    await expect(
      fetchCatalogue({ ...base, format: 'aipp', fetch: serve(doc) }),
    ).rejects.toThrow(/not a aipp catalogue/);
  });

  it('refuses a download that lost most of the models in use', async () => {
    await expect(
      fetchCatalogue({ ...base, currentCount: 121, fetch: serve(doc) }),
    ).rejects.toThrow(/holds 60 models, under half of the 121 in use/);
    await expect(
      fetchCatalogue({ ...base, currentCount: 120, fetch: serve(doc) }),
    ).resolves.toBeDefined();
  });

  it('refuses a download over the size limit', async () => {
    const big: CatalogueFetch = async () => ({
      status: 200,
      arrayBuffer: async () => new ArrayBuffer(CATALOGUE_MAX_BYTES + 1),
    });
    await expect(fetchCatalogue({ ...base, fetch: big })).rejects.toThrow(
      /over the \d+ limit/,
    );
  });

  it('reads a file in its own format and stamps this download on it', async () => {
    const fetched = await fetchCatalogue({
      ...base,
      format: 'aipp',
      fetch: serve(JSON.stringify(shipped)),
    });
    expect(fetched.models).toEqual(shipped.models);
    expect(fetched.generatedAt).toBe(now.toISOString());
    expect(fetched.source).toBe(base.url);
  });
});
