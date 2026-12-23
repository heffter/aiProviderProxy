/**
 * Model registry (epic AIPP-4, subtask 4.2).
 *
 * Holds model records (provider, native id, aliases, lifecycle, context/output
 * limits, capability states) and offers capability filtering for the routing
 * layer. Alias/prefix resolution lives in aliases.ts; this registry keys records
 * by their native id.
 */

import {
  supportsCapability,
  UNKNOWN_CAPABILITIES,
  type CapabilityName,
  type ModelCapabilities,
} from './capabilities.js';

/** Model lifecycle status. */
export type LifecycleStatus = 'ga' | 'preview' | 'deprecated' | 'retired';

/** A registered model. */
export interface ModelRecord {
  /** Native (upstream) model id -- the registry key. */
  nativeId: string;
  provider: string;
  aliases: string[];
  lifecycle: LifecycleStatus;
  contextLimit?: number;
  outputLimit?: number;
  capabilities: ModelCapabilities;
}

/** Build a model record with sensible defaults. */
export function modelRecord(
  init: Partial<Omit<ModelRecord, 'capabilities'>> & {
    nativeId: string;
    provider: string;
    /** Capabilities not named stay `unknown`. */
    capabilities?: Partial<ModelCapabilities>;
  },
): ModelRecord {
  return {
    aliases: [],
    lifecycle: 'ga',
    ...init,
    capabilities: { ...UNKNOWN_CAPABILITIES, ...init.capabilities },
  };
}

/** Finds a record the registry does not hold by id (Task 109). */
export type ModelLookup = (
  provider: string,
  model: string,
) => ModelRecord | undefined;

export class ModelRegistry {
  private readonly byId = new Map<string, ModelRecord>();
  /** By provider and id: two providers may use the same id (Task 109). */
  private readonly byKey = new Map<string, ModelRecord>();

  /**
   * @param lookup Asked by {@link find} when no record matches, for
   *   records that are derived (Claude on a cloud platform).
   */
  constructor(private readonly lookup?: ModelLookup) {}

  register(record: ModelRecord): void {
    // The first provider to register an id keeps the id-only entry, so the
    // id-only lookup does not depend on which provider was loaded last.
    const held = this.byId.get(record.nativeId);
    if (!held || held.provider === record.provider) {
      this.byId.set(record.nativeId, record);
    }
    this.byKey.set(`${record.provider}/${record.nativeId}`, record);
  }

  /**
   * The record of a model at a provider (Task 109). Unlike {@link get} it
   * never answers with another provider's record of the same id.
   */
  find(provider: string, model: string): ModelRecord | undefined {
    return (
      this.byKey.get(`${provider}/${model}`) ?? this.lookup?.(provider, model)
    );
  }

  registerAll(records: ModelRecord[]): void {
    for (const record of records) {
      this.register(record);
    }
  }

  get(nativeId: string): ModelRecord | undefined {
    return this.byId.get(nativeId);
  }

  list(): ModelRecord[] {
    return [...this.byKey.values()];
  }

  /** Models (optionally within a provider) that support `capability`. */
  filterByCapability(
    capability: CapabilityName,
    options: { provider?: string; conditionalCounts?: boolean } = {},
  ): ModelRecord[] {
    return this.list().filter((record) => {
      if (options.provider && record.provider !== options.provider) {
        return false;
      }
      return supportsCapability(record.capabilities, capability, {
        conditionalCounts: options.conditionalCounts,
      });
    });
  }
}
