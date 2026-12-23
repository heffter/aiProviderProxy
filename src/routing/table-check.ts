/**
 * Checking the shipped routing tables against the model catalogue
 * (Task 109).
 *
 * Aliases, cross-provider equivalents, downgrade pairs and quality tiers
 * name models. A name the catalogue has no record of is either a model the
 * catalogue source does not list or one that no longer exists; either way
 * the gateway knows nothing about what it can serve, so a request that
 * needs a capability is not moved to it. This module lists those names so
 * the owner can see them (`aipp models status`, `aipp doctor`).
 */

import { MODEL_MAPPING } from '../models/aliases.js';
import { catalogueRecord, type Catalogue } from '../models/catalogue.js';
import {
  BUILT_IN_MODEL_MAPPING,
  type ModelFamilyMapping,
} from './cross-provider.js';
import { BUILTIN_QUALITY } from './dynamic.js';
import { DEFAULT_DOWNGRADE_MAPPING } from './fallback.js';

/** A model a routing table names that the catalogue does not hold. */
export interface TableGap {
  /** `provider/model`, or the bare id for a downgrade pair. */
  model: string;
  /** The table that names it. */
  table: 'alias' | 'cross-provider' | 'downgrade' | 'quality';
}

/**
 * The models the routing tables name that the catalogue has no record of.
 *
 * @param tables The tables in effect; the shipped ones by default. Config
 *   additions are passed here so that they are checked too.
 */
export function routingTableGaps(
  catalogue: Catalogue,
  tables: {
    crossProvider?: ModelFamilyMapping;
    downgrade?: Readonly<Record<string, string>>;
    quality?: readonly string[];
  } = {},
): TableGap[] {
  const gaps = new Map<string, TableGap>();
  const check = (
    provider: string,
    model: string,
    table: TableGap['table'],
  ): void => {
    if (!catalogueRecord(catalogue, provider, model)) {
      const key = `${provider}/${model}`;
      if (!gaps.has(key)) {
        gaps.set(key, { model: key, table });
      }
    }
  };
  for (const target of Object.values(MODEL_MAPPING)) {
    check(target.provider, target.model, 'alias');
  }
  const cross = tables.crossProvider ?? BUILT_IN_MODEL_MAPPING;
  for (const [from, targets] of Object.entries(cross)) {
    for (const [to, pairs] of Object.entries(targets)) {
      for (const [source, mapped] of Object.entries(pairs)) {
        check(from, source, 'cross-provider');
        check(to, mapped, 'cross-provider');
      }
    }
  }
  for (const id of tables.quality ?? Object.keys(BUILTIN_QUALITY)) {
    const slash = id.indexOf('/');
    if (slash > 0) {
      check(id.slice(0, slash), id.slice(slash + 1), 'quality');
    }
  }
  // Downgrade pairs carry no provider: any provider's record will do.
  const known = new Set<string>();
  for (const record of catalogue.models.values()) {
    known.add(record.id);
  }
  const downgrade = tables.downgrade ?? DEFAULT_DOWNGRADE_MAPPING;
  for (const id of new Set([
    ...Object.keys(downgrade),
    ...Object.values(downgrade),
  ])) {
    if (!known.has(id) && !gaps.has(id)) {
      gaps.set(id, { model: id, table: 'downgrade' });
    }
  }
  return [...gaps.values()].sort((a, b) => a.model.localeCompare(b.model));
}
