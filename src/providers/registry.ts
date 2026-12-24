/**
 * Provider registry (epic AIPP-4, subtask 4.1; FR-PROV-001..015).
 *
 * Registers provider adapters under canonical lowercase ids with alias
 * normalization and conflict detection. Lookup of an unknown id is a hard
 * validation error -- it NEVER falls through to another provider. This kills the
 * legacy misroute bug where unmapped providers were silently sent to
 * api.openai.com with the wrong key.
 */

import type { ProviderAdapter } from './types.js';

/** Thrown on registration conflicts or unknown-provider lookups. */
export class ProviderRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderRegistryError';
  }
}

/** Options when registering an adapter. */
export interface RegisterOptions {
  aliases?: string[];
  /** Allow replacing an already-registered id/alias. */
  override?: boolean;
}

/** Normalize a provider id or alias to its canonical form. */
export function normalizeProviderId(id: string): string {
  return id.trim().toLowerCase();
}

/** The label of the account behind `providers.<id>.credential`. */
export const DEFAULT_ACCOUNT = 'default';

export class ProviderRegistry {
  private readonly adapters = new Map<string, ProviderAdapter>();
  private readonly aliases = new Map<string, string>();
  /** Providers turned off in config (`providers.<id>.enabled: false`, Task 24). */
  private readonly disabled = new Set<string>();
  private readonly custom = new Set<string>();
  /** Providers with a configured API key (Task 61.1). */
  private readonly keyed = new Set<string>();

  /** Adapters of a provider's further accounts, by label (Task 129). */
  private readonly accountAdapters = new Map<
    string,
    Map<string, ProviderAdapter>
  >();

  /**
   * Register a further account of a provider: the same adapter, built with
   * that account's key (Task 129).
   */
  registerAccount(id: string, label: string, adapter: ProviderAdapter): void {
    const key = normalizeProviderId(id);
    const accounts = this.accountAdapters.get(key) ?? new Map();
    accounts.set(label, adapter);
    this.accountAdapters.set(key, accounts);
  }

  /**
   * The accounts of a provider that has more than its own key, in the order
   * they are used: `default` (`providers.<id>.credential`) first, when it has
   * a key. Empty for a provider with a single account.
   */
  accounts(id: string): string[] {
    const further = this.accountAdapters.get(normalizeProviderId(id));
    return further
      ? [...(this.hasKey(id) ? [DEFAULT_ACCOUNT] : []), ...further.keys()]
      : [];
  }

  /** Record that a provider has a configured API key. */
  markKeyed(idOrAlias: string): void {
    this.keyed.add(normalizeProviderId(idOrAlias));
  }

  /** Whether a provider has a configured API key (not a client's own key). */
  hasKey(idOrAlias: string): boolean {
    return this.keyed.has(normalizeProviderId(idOrAlias));
  }

  /** Register an adapter and optional aliases. Throws on a conflict. */
  register(adapter: ProviderAdapter, options: RegisterOptions = {}): void {
    const id = normalizeProviderId(adapter.id);
    if (id.length === 0) {
      throw new ProviderRegistryError('Provider id must be non-empty.');
    }
    if (!options.override && this.adapters.has(id)) {
      throw new ProviderRegistryError(
        `Provider "${id}" is already registered.`,
      );
    }
    if (this.aliases.has(id) && this.aliases.get(id) !== id) {
      throw new ProviderRegistryError(
        `Provider id "${id}" conflicts with an existing alias.`,
      );
    }
    this.adapters.set(id, adapter);

    for (const rawAlias of options.aliases ?? []) {
      const alias = normalizeProviderId(rawAlias);
      if (alias === id) {
        continue;
      }
      const existing = this.aliases.get(alias);
      if (
        (this.adapters.has(alias) || (existing && existing !== id)) &&
        !options.override
      ) {
        throw new ProviderRegistryError(
          `Alias "${alias}" conflicts with an existing provider or alias.`,
        );
      }
      this.aliases.set(alias, id);
    }
  }

  /** True if `idOrAlias` resolves to a registered adapter. */
  has(idOrAlias: string): boolean {
    const key = normalizeProviderId(idOrAlias);
    const canonical = this.adapters.has(key) ? key : this.aliases.get(key);
    return canonical !== undefined && !this.disabled.has(canonical);
  }

  /**
   * Turn a registered provider off (Task 24): {@link get} then rejects it with
   * an actionable error, and {@link has} / {@link ids} leave it out.
   * @throws {ProviderRegistryError} if the provider is not registered.
   */
  disable(idOrAlias: string): void {
    const key = normalizeProviderId(idOrAlias);
    const canonical = this.adapters.has(key) ? key : this.aliases.get(key);
    if (!canonical) {
      throw new ProviderRegistryError(`Unknown provider "${idOrAlias}".`);
    }
    this.disabled.add(canonical);
  }

  /**
   * Record that a provider was defined by the configuration, not built in
   * (Task 114). Its base URL is the operator's input, so it is not trusted
   * the way a built-in adapter's default is.
   */
  markCustom(id: string): void {
    this.custom.add(normalizeProviderId(id));
  }

  /** The ids of the providers the configuration defined. */
  customIds(): ReadonlySet<string> {
    return this.custom;
  }

  /** Whether the provider was defined by the configuration. */
  isCustom(idOrAlias: string): boolean {
    return this.custom.has(normalizeProviderId(idOrAlias));
  }

  /** The canonical ids of providers disabled in config. */
  disabledIds(): ReadonlySet<string> {
    return this.disabled;
  }

  /**
   * Look up an adapter by id or alias.
   * @param account The account whose key it should send; the provider's own
   *   when absent.
   * @throws {ProviderRegistryError} if unknown -- never falls through.
   */
  get(idOrAlias: string, account?: string): ProviderAdapter {
    const key = normalizeProviderId(idOrAlias);
    const canonical = this.adapters.has(key) ? key : this.aliases.get(key);
    if (!canonical) {
      throw new ProviderRegistryError(
        `Unknown provider "${idOrAlias}". Register an adapter; requests are never routed to a fallback provider.`,
      );
    }
    if (this.disabled.has(canonical)) {
      throw new ProviderRegistryError(
        `Provider "${canonical}" is disabled in config (providers.${canonical}.enabled is false). Enable it, or route this model to another provider.`,
      );
    }
    const adapter =
      (account !== undefined
        ? this.accountAdapters.get(canonical)?.get(account)
        : undefined) ?? this.adapters.get(canonical);
    if (!adapter) {
      throw new ProviderRegistryError(
        `Alias "${idOrAlias}" points at unregistered provider "${canonical}".`,
      );
    }
    return adapter;
  }

  /** All registered adapters (canonical, de-duplicated). */
  list(): ProviderAdapter[] {
    return [...this.adapters.values()];
  }

  /** Canonical ids of registered adapters. */
  ids(): string[] {
    return [...this.adapters.keys()].filter((id) => !this.disabled.has(id));
  }
}
