/**
 * Reading the models.dev catalogue (Task 109).
 *
 * models.dev (MIT licence) publishes one JSON document with every provider's
 * models under that provider's own ids, which is what a gateway needs: the
 * id it sends is the id it looks up. This module turns that document into
 * catalogue records. Only facts are taken; prices are not (Tokemetry is the
 * pricing authority, D-013).
 *
 * Field meanings were read from the live document on 2026-12-23:
 * `tool_call`, `reasoning`, `structured_output` (booleans),
 * `modalities.input` and `.output` (arrays such as `text`, `image`, `pdf`),
 * `limit.context` and `limit.output` (tokens), `status` (absent when
 * active), `cost.cache_read` (present where prompt caching is priced).
 */

import type { CapabilityState } from './capabilities.js';
import {
  CATALOGUE_SCHEMA_VERSION,
  type CatalogueFile,
  type CatalogueModel,
} from './catalogue.js';

/** models.dev provider id to this gateway's provider id. */
export const MODELS_DEV_PROVIDERS: Readonly<Record<string, string>> = {
  anthropic: 'anthropic',
  openai: 'openai',
  google: 'google',
  xai: 'xai',
  deepseek: 'deepseek',
  groq: 'groq',
  mistral: 'mistral',
  openrouter: 'openrouter',
  togetherai: 'together',
  'fireworks-ai': 'fireworks',
  perplexity: 'perplexity',
  zai: 'zai',
  'amazon-bedrock': 'bedrock',
  'google-vertex-anthropic': 'vertex',
};

/**
 * The fewest models a document must hold to be believed. A truncated or
 * emptied document would otherwise mark every model as unknown.
 */
export const MODELS_DEV_MIN_MODELS = 50;

/** The document is not a usable models.dev catalogue. */
export class ModelsDevFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelsDevFormatError';
  }
}

const flag = (value: unknown): CapabilityState | undefined =>
  value === true ? 'supported' : value === false ? 'unsupported' : undefined;

const positiveInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : undefined;

const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((v) => typeof v === 'string')
    ? (value as string[])
    : undefined;

function toRecord(
  provider: string,
  key: string,
  raw: Record<string, unknown>,
): CatalogueModel | undefined {
  const modalities = (raw.modalities ?? {}) as Record<string, unknown>;
  const input = strings(modalities.input);
  const output = strings(modalities.output);
  // Image, audio, video and embedding models are not chat models.
  if (output && !output.includes('text')) {
    return undefined;
  }
  const limit = (raw.limit ?? {}) as Record<string, unknown>;
  const cost = (raw.cost ?? {}) as Record<string, unknown>;
  const capabilities: NonNullable<CatalogueModel['capabilities']> = {};
  const set = (
    name: keyof typeof capabilities,
    state: CapabilityState | undefined,
  ): void => {
    if (state !== undefined) {
      capabilities[name] = state;
    }
  };
  set('tools', flag(raw.tool_call));
  set('reasoning', flag(raw.reasoning));
  set('structuredOutput', flag(raw.structured_output));
  if (input) {
    set('vision', input.includes('image') ? 'supported' : 'unsupported');
    set('documents', input.includes('pdf') ? 'supported' : 'unsupported');
  }
  // A price for cached reads means caching exists; no price proves nothing.
  if (typeof cost.cache_read === 'number') {
    capabilities.promptCaching = 'supported';
  }
  const status = raw.status;
  const lifecycle =
    status === 'deprecated'
      ? 'deprecated'
      : status === 'beta' || status === 'alpha'
        ? 'preview'
        : undefined;
  const contextLimit = positiveInt(limit.context);
  const outputLimit = positiveInt(limit.output);
  return {
    provider,
    // Vertex writes the default version as a suffix; requests use the bare id.
    id: provider === 'vertex' ? key.replace(/@default$/, '') : key,
    ...(lifecycle ? { lifecycle } : {}),
    ...(contextLimit !== undefined ? { contextLimit } : {}),
    ...(outputLimit !== undefined ? { outputLimit } : {}),
    ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
  };
}

/**
 * Convert a models.dev document into a catalogue file.
 *
 * @param doc The parsed `api.json`.
 * @param generatedAt When the document was fetched (ISO 8601).
 * @param source Where it was fetched from, for the operator.
 * @throws ModelsDevFormatError when the document has the wrong shape or
 *   holds fewer than {@link MODELS_DEV_MIN_MODELS} usable models.
 */
export function fromModelsDev(
  doc: unknown,
  generatedAt: string,
  source: string,
): CatalogueFile {
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new ModelsDevFormatError('the document is not a JSON object');
  }
  const models: CatalogueModel[] = [];
  for (const [theirs, ours] of Object.entries(MODELS_DEV_PROVIDERS)) {
    const entry = (doc as Record<string, unknown>)[theirs];
    const list =
      entry !== null && typeof entry === 'object'
        ? (entry as { models?: unknown }).models
        : undefined;
    if (list === null || typeof list !== 'object' || Array.isArray(list)) {
      continue;
    }
    for (const [key, raw] of Object.entries(list)) {
      if (raw === null || typeof raw !== 'object' || key.length === 0) {
        continue;
      }
      const record = toRecord(ours, key, raw as Record<string, unknown>);
      if (record) {
        models.push(record);
      }
    }
  }
  if (models.length < MODELS_DEV_MIN_MODELS) {
    throw new ModelsDevFormatError(
      `only ${models.length} usable models were found; a models.dev ` +
        `document holds far more than ${MODELS_DEV_MIN_MODELS}`,
    );
  }
  models.sort(
    (a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id),
  );
  return {
    schemaVersion: CATALOGUE_SCHEMA_VERSION,
    generatedAt,
    source,
    models,
  };
}
