/**
 * The model catalogue (Task 109): what the gateway knows about each model.
 *
 * One record per model at a provider: what it can take (tools, images,
 * documents), what it can do (reasoning, structured output, prompt caching),
 * how much fits (context window, output limit) and whether it is still
 * offered. Routing uses the records to keep a request on models that can
 * serve it.
 *
 * Three layers, later ones winning field by field:
 *
 * 1. the snapshot shipped with the program (`catalogue-data.ts`);
 * 2. a refreshed file in the aipp home, written by `aipp models refresh`;
 * 3. the owner's records in `models.catalogue.overrides`.
 *
 * A refreshed file carries facts only. Where requests go (aliases,
 * equivalents on other providers, downgrade pairs, quality tiers) comes from
 * the shipped snapshot and from config, never from a fetched file: a file
 * from the network must not be able to move traffic to another model.
 */

import { z } from 'zod';
import {
  CAPABILITY_STATES,
  UNKNOWN_CAPABILITIES,
  type ModelCapabilities,
} from './capabilities.js';
import { anthropicModelOf } from './claude-platforms.js';
import { ModelRegistry, type ModelRecord } from './registry.js';

/** The catalogue file format this program reads and writes. */
export const CATALOGUE_SCHEMA_VERSION = 1;

const capabilityState = z.enum(CAPABILITY_STATES);

/** Facts about one model at one provider. Every fact is optional. */
export const catalogueModelSchema = z
  .object({
    provider: z.string().min(1),
    /** The model id as that provider's API takes it. */
    id: z.string().min(1),
    lifecycle: z.enum(['ga', 'preview', 'deprecated', 'retired']).optional(),
    /** Total context window, in tokens. */
    contextLimit: z.number().int().positive().optional(),
    /** Largest answer, in tokens. */
    outputLimit: z.number().int().positive().optional(),
    capabilities: z
      .object({
        streaming: capabilityState.optional(),
        tools: capabilityState.optional(),
        vision: capabilityState.optional(),
        documents: capabilityState.optional(),
        reasoning: capabilityState.optional(),
        structuredOutput: capabilityState.optional(),
        promptCaching: capabilityState.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** A catalogue file: the shipped snapshot, or a refreshed one. */
export const catalogueFileSchema = z
  .object({
    schemaVersion: z.literal(CATALOGUE_SCHEMA_VERSION),
    /** When the facts were collected (ISO 8601). */
    generatedAt: z.string().min(1),
    /** Where the facts come from, for the operator. */
    source: z.string().min(1),
    models: z.array(catalogueModelSchema),
  })
  .strict();

export type CatalogueModel = z.infer<typeof catalogueModelSchema>;
export type CatalogueFile = z.infer<typeof catalogueFileSchema>;

/** The key of a record: a provider and its model id. */
export function catalogueKey(provider: string, id: string): string {
  return `${provider}/${id}`;
}

/** Why a layer was not used, for the operator. */
export interface CatalogueProblem {
  layer: 'refreshed' | 'overrides';
  message: string;
}

/** The merged catalogue in effect. */
export interface Catalogue {
  /** Every record, by {@link catalogueKey}. */
  readonly models: ReadonlyMap<string, CatalogueModel>;
  /** When the newest used layer's facts were collected. */
  readonly generatedAt: string;
  /** The sources of the layers in use, oldest first. */
  readonly sources: readonly string[];
  readonly problems: readonly CatalogueProblem[];
}

function mergeRecord(
  base: CatalogueModel | undefined,
  next: CatalogueModel,
): CatalogueModel {
  if (!base) {
    return next;
  }
  const capabilities = { ...base.capabilities, ...next.capabilities };
  return {
    ...base,
    ...next,
    ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
  };
}

/**
 * Merge the layers into the catalogue in effect.
 *
 * A refreshed file that does not parse, or is of another schema version, is
 * left out whole and reported: half a file is not trusted. Override records
 * are checked one by one, so one bad record does not lose the others.
 */
export function buildCatalogue(layers: {
  shipped: CatalogueFile;
  /** Parsed JSON of the refreshed file, if one exists. */
  refreshed?: unknown;
  /** `models.catalogue.overrides` from config. */
  overrides?: readonly unknown[];
}): Catalogue {
  const models = new Map<string, CatalogueModel>();
  const sources = [layers.shipped.source];
  const problems: CatalogueProblem[] = [];
  let generatedAt = layers.shipped.generatedAt;
  const add = (record: CatalogueModel): void => {
    const key = catalogueKey(record.provider, record.id);
    models.set(key, mergeRecord(models.get(key), record));
  };
  layers.shipped.models.forEach(add);
  if (layers.refreshed !== undefined) {
    const parsed = catalogueFileSchema.safeParse(layers.refreshed);
    if (parsed.success) {
      parsed.data.models.forEach(add);
      sources.push(parsed.data.source);
      if (parsed.data.generatedAt > generatedAt) {
        generatedAt = parsed.data.generatedAt;
      }
    } else {
      problems.push({
        layer: 'refreshed',
        message:
          'the refreshed model catalogue is not valid and was ignored: ' +
          parsed.error.issues
            .slice(0, 3)
            .map((i) => `${i.path.join('.') || '(file)'}: ${i.message}`)
            .join('; '),
      });
    }
  }
  (layers.overrides ?? []).forEach((raw, index) => {
    const parsed = catalogueModelSchema.safeParse(raw);
    if (parsed.success) {
      add(parsed.data);
    } else {
      problems.push({
        layer: 'overrides',
        message:
          `models.catalogue.overrides[${index}] is not valid and was ignored: ` +
          parsed.error.issues
            .slice(0, 3)
            .map((i) => `${i.path.join('.') || '(record)'}: ${i.message}`)
            .join('; '),
      });
    }
  });
  if ((layers.overrides ?? []).length > 0) {
    sources.push('models.catalogue.overrides');
  }
  return { models, generatedAt, sources, problems };
}

/**
 * The record of a model at a provider.
 *
 * Claude on Amazon Bedrock or Google Vertex AI is the Anthropic model on
 * another platform; without a record of its own it has the Anthropic
 * record's facts.
 */
export function catalogueRecord(
  catalogue: Catalogue,
  provider: string,
  model: string,
): CatalogueModel | undefined {
  const own = catalogue.models.get(catalogueKey(provider, model));
  if (own) {
    return own;
  }
  if (provider === 'bedrock' || provider === 'vertex') {
    const anthropicId = anthropicModelOf(provider, model);
    const twin = anthropicId
      ? catalogue.models.get(catalogueKey('anthropic', anthropicId))
      : undefined;
    if (twin) {
      return { ...twin, provider, id: model };
    }
  }
  return undefined;
}

/** A catalogue record as the model registry holds it. */
export function toModelRecord(record: CatalogueModel): ModelRecord {
  const capabilities: ModelCapabilities = {
    ...UNKNOWN_CAPABILITIES,
    ...record.capabilities,
  };
  return {
    nativeId: record.id,
    provider: record.provider,
    aliases: [],
    lifecycle: record.lifecycle ?? 'ga',
    ...(record.contextLimit !== undefined
      ? { contextLimit: record.contextLimit }
      : {}),
    ...(record.outputLimit !== undefined
      ? { outputLimit: record.outputLimit }
      : {}),
    capabilities,
  };
}

/** A model registry holding every record of the catalogue. */
export function registryFromCatalogue(catalogue: Catalogue): ModelRegistry {
  const registry = new ModelRegistry((provider, model) => {
    const record = catalogueRecord(catalogue, provider, model);
    return record ? toModelRecord(record) : undefined;
  });
  for (const record of catalogue.models.values()) {
    registry.register(toModelRecord(record));
  }
  return registry;
}

/** Days between two instants, rounded down; never negative. */
export function catalogueAgeDays(generatedAt: string, nowMs: number): number {
  const at = Date.parse(generatedAt);
  if (!Number.isFinite(at)) {
    return Number.POSITIVE_INFINITY;
  }
  return Math.max(0, Math.floor((nowMs - at) / 86_400_000));
}
