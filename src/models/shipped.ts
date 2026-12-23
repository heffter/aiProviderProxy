/**
 * The catalogue shipped with the program (Task 109).
 *
 * Two parts: the snapshot converted from models.dev
 * (`catalogue-snapshot.json`, regenerated with `aipp models refresh
 * --snapshot src/models/catalogue-snapshot.json`), and the records in `builtin.ts` that were checked by
 * hand against the vendor's own model card. Where both describe a model the
 * hand-checked record wins.
 */

import { BUILTIN_MODELS } from './builtin.js';
import {
  buildCatalogue,
  catalogueFileSchema,
  registryFromCatalogue,
  type Catalogue,
  type CatalogueFile,
  type CatalogueModel,
} from './catalogue.js';
import type { ModelRecord, ModelRegistry } from './registry.js';
import snapshot from './catalogue-snapshot.json' with { type: 'json' };

function fromModelRecord(record: ModelRecord): CatalogueModel {
  const capabilities = Object.fromEntries(
    Object.entries(record.capabilities).filter(([, s]) => s !== 'unknown'),
  );
  return {
    provider: record.provider,
    id: record.nativeId,
    lifecycle: record.lifecycle,
    ...(record.contextLimit !== undefined
      ? { contextLimit: record.contextLimit }
      : {}),
    ...(record.outputLimit !== undefined
      ? { outputLimit: record.outputLimit }
      : {}),
    ...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
  };
}

let cached: CatalogueFile | undefined;

/** The shipped catalogue file: the snapshot plus the hand-checked records. */
export function shippedCatalogueFile(): CatalogueFile {
  if (!cached) {
    const parsed = catalogueFileSchema.parse(snapshot);
    cached = {
      ...parsed,
      models: [...parsed.models, ...BUILTIN_MODELS.map(fromModelRecord)],
    };
  }
  return cached;
}

/**
 * The catalogue in effect for the given refreshed file and overrides; with
 * neither, the shipped catalogue alone.
 */
export function loadCatalogue(
  layers: {
    refreshed?: unknown;
    overrides?: readonly unknown[];
  } = {},
): Catalogue {
  return buildCatalogue({ shipped: shippedCatalogueFile(), ...layers });
}

/** A model registry over the shipped catalogue. */
export function shippedModelRegistry(): ModelRegistry {
  return registryFromCatalogue(loadCatalogue());
}
