/**
 * Provider registry assembly for the gateway (epic AIPP-6, subtask 6.2).
 *
 * Registers the concrete adapters -- Anthropic, OpenAI, and the eight
 * OpenAI-compatible providers -- under their canonical ids so the gateway can
 * dispatch by resolved provider. Unknown providers remain a hard error in the
 * registry (no misroute).
 */

import { createAnthropicAdapter } from '../providers/anthropic/index.js';
import { createOpenAIAdapter } from '../providers/openai/index.js';
import { createGoogleAdapter } from '../providers/google/index.js';
import { createOllamaAdapter } from '../providers/ollama/index.js';
import { createZaiAdapter } from '../providers/zai/index.js';
import {
  BEDROCK_KEY_ENV,
  createBedrockAdapter,
  createBedrockCredentialSource,
} from '../providers/bedrock/index.js';
import { createVertexAdapter } from '../providers/vertex/index.js';
import {
  createOpenAICompatibleAdapter,
  OPENAI_COMPATIBLE_PROVIDERS,
  registerOpenAICompatibleProviders,
} from '../providers/openai-compatible.js';
import { ProviderRegistry } from '../providers/registry.js';
import type {
  ProviderAdapter,
  ProviderAdapterConfig,
  ProviderCapabilities,
} from '../providers/types.js';
import { resolveCredential } from '../config/credentials.js';
import type { ProviderLimits } from '../ops/limits/provider-limits.js';
import type { CredentialRef } from '../config/schema.js';

/** The fields of a `providers.<id>` config entry the registry applies (Task 24). */
export interface ProviderEntryConfig {
  enabled?: boolean;
  baseUrl?: string;
  credential?: CredentialRef;
  /** `providers.bedrock.region` (Task 39). */
  region?: string;
  /** `providers.bedrock.profile` (Task 107). */
  profile?: string;
  /** `providers.<bedrock|vertex>.dropBetas` (Task 107). */
  dropBetas?: readonly string[];
  /** `providers.vertex.*` (Task 107). */
  project?: string;
  location?: string;
  credentialsFile?: string;
  /** `providers.<id>.limits` (Task 77); enforced by the gateway, not here. */
  limits?: ProviderLimits;
  /** `providers.<id>.kind` (Task 114): defines a provider in config. */
  kind?: 'openai-compatible';
  /** Name shown for a provider defined with `kind`. */
  displayName?: string;
  /** What a provider defined with `kind` supports. */
  capabilities?: Partial<ProviderCapabilities>;
  /** `providers.<id>.credentialMode` (Task 33). */
  credentialMode?: 'configured' | 'client-passthrough';
  /** Further API keys by label (Task 129). */
  accounts?: Record<string, { credential: CredentialRef }>;
}

/**
 * The variable a provider defined in config reads its key from (Task 114):
 * `AIPP_PROVIDER_<ID>_API_KEY`. `providers.<id>.credential` fills it; the
 * variable can also be set directly.
 */
export function customProviderKeyEnv(id: string): string {
  return `AIPP_PROVIDER_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`;
}

/**
 * The key variable of every provider that takes one: the built-in ones and
 * those the configuration defines.
 */
export function providerKeyEnv(
  providers: Record<string, ProviderEntryConfig | undefined> = {},
): Record<string, string> {
  const custom = Object.entries(providers)
    .filter(
      ([id, entry]) =>
        entry?.kind === 'openai-compatible' && !(id in PROVIDER_KEY_ENV),
    )
    .map(([id]) => [id, customProviderKeyEnv(id)]);
  return { ...PROVIDER_KEY_ENV, ...Object.fromEntries(custom) };
}

export interface BuildRegistryDeps {
  env?: NodeJS.ProcessEnv;
  /**
   * `config.providers` (Task 24). Without it every provider uses its default
   * base URL and its own env var, as before.
   */
  providers?: Record<string, ProviderEntryConfig | undefined>;
  /** Startup warnings (e.g. a config entry for a provider with no adapter). */
  warn?: (message: string) => void;
}

/**
 * The env var each built-in adapter reads its API key from. A configured
 * `credential` is applied by overlaying this variable, so the adapters keep a
 * single key-lookup path and today's precedence is untouched: a client header
 * (where the adapter allows passthrough) first, then the key. Ollama takes no
 * key.
 */
export const PROVIDER_KEY_ENV: Readonly<Record<string, string>> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  zai: 'ZAI_API_KEY',
  google: 'GOOGLE_API_KEY',
  bedrock: BEDROCK_KEY_ENV,
  ...Object.fromEntries(
    OPENAI_COMPATIBLE_PROVIDERS.map((p) => [p.id, p.apiKeyEnv]),
  ),
};

/**
 * The env the adapters read keys from, with each configured credential
 * resolved (once, at startup) into its provider's key variable. Returns the
 * original env object when nothing is configured.
 * @throws {Error} naming the config path when a reference resolves to nothing.
 */
export function envWithCredentials(
  env: NodeJS.ProcessEnv,
  providers: Record<string, ProviderEntryConfig | undefined>,
  warn: (message: string) => void,
): NodeJS.ProcessEnv {
  let merged: NodeJS.ProcessEnv | undefined;
  for (const [id, entry] of Object.entries(providers)) {
    if (!entry?.credential) {
      continue;
    }
    const keyEnv =
      PROVIDER_KEY_ENV[id] ??
      (entry.kind === 'openai-compatible'
        ? customProviderKeyEnv(id)
        : undefined);
    if (!keyEnv) {
      warn(
        `providers.${id}.credential is set, but provider "${id}" takes no API key; the credential is ignored.`,
      );
      continue;
    }
    const value = resolveCredential(entry.credential, env);
    if (value === undefined && entry.credential.type === 'dotenv') {
      // A shared secrets file lists every provider; an empty line is a key
      // not filled in yet, so the provider keeps its own env var (Task 76).
      warn(
        `providers.${id}.credential: ${entry.credential.name} is empty in ${entry.credential.path}; ${id} uses its own environment variable, if any, until it is filled in.`,
      );
      continue;
    }
    if (value === undefined) {
      throw new Error(
        `providers.${id}.credential resolved to an empty value; set the referenced ${entry.credential.type === 'env' ? 'environment variable' : 'file'} or remove the entry.`,
      );
    }
    merged ??= { ...env };
    merged[keyEnv] = value;
  }
  const effective = merged ?? env;
  for (const [id, keyEnv] of Object.entries(providerKeyEnv(providers))) {
    // Task 141: whichever way it got here, environment variables included.
    if (keyEnv && SUBSCRIPTION_TOKEN.test(effective[keyEnv] ?? '')) {
      throw new Error(
        `${keyEnv} (provider "${id}") is a Claude subscription token; aipp takes an API key only and never holds a subscription token (D-012). Claude Code sends its own token with each request.`,
      );
    }
  }
  return effective;
}

/** Claude subscription tokens; D-012 forbids holding one as a key. */
const SUBSCRIPTION_TOKEN = /^sk-ant-oat/;

/**
 * Register the further accounts of each provider (Task 129): its adapter
 * once more per account, built from an environment in which only that
 * provider's key differs. The adapters keep a single way to find a key.
 * @throws {Error} naming the config path when an account has no usable key.
 */
function registerAccounts(
  registry: ProviderRegistry,
  env: NodeJS.ProcessEnv,
  providers: Record<string, ProviderEntryConfig | undefined>,
  warn: (message: string) => void,
): void {
  const keyEnvs = providerKeyEnv(providers);
  for (const [id, entry] of Object.entries(providers)) {
    const accounts = Object.entries(entry?.accounts ?? {});
    if (accounts.length === 0 || registry.disabledIds().has(id)) {
      continue;
    }
    if (!keyEnvs[id] || !registry.has(id)) {
      warn(
        `providers.${id}.accounts is set, but "${id}" takes no API key; the accounts are ignored.`,
      );
      continue;
    }
    // The keys are in `env` already; without the references and accounts
    // this does not come back here.
    const plain = Object.fromEntries(
      Object.entries(providers).map(([name, e]) => [
        name,
        e && { ...e, credential: undefined, accounts: undefined },
      ]),
    );
    for (const [label, account] of accounts) {
      const path = `providers.${id}.accounts.${label}.credential`;
      const key = resolveCredential(account.credential, env);
      if (key === undefined || key === '') {
        throw new Error(
          `${path} resolved to an empty value; set what it refers to or remove the account.`,
        );
      }
      if (SUBSCRIPTION_TOKEN.test(key)) {
        throw new Error(
          `${path} is a Claude subscription token; an account takes an API key only (D-012).`,
        );
      }
      const own = buildProviderRegistry({
        env: { ...env, [keyEnvs[id]]: key },
        providers: plain,
      });
      registry.registerAccount(id, label, own.get(id));
    }
  }
}

/**
 * Bind a provider's configured base URL to its adapter (Task 24), so every
 * call site (request serialization, base URL reporting, health checks) uses it
 * without threading config through the gateway. An explicit config argument
 * still wins.
 */
function withProviderConfig(
  adapter: ProviderAdapter,
  bound: ProviderAdapterConfig,
): ProviderAdapter {
  const healthCheck = adapter.healthCheck;
  return {
    ...adapter,
    resolveBaseUrl: (config) => adapter.resolveBaseUrl(config ?? bound),
    serializeRequest: (request, config) =>
      adapter.serializeRequest(request, config ?? bound),
    ...(healthCheck
      ? {
          healthCheck: (transport, config) =>
            healthCheck(transport, config ?? bound),
        }
      : {}),
  };
}

/**
 * Build a registry with every built-in provider adapter registered, with the
 * `providers.<id>` config applied: credential, baseUrl and enabled (Task 24).
 */
export function buildProviderRegistry(
  deps: BuildRegistryDeps = {},
): ProviderRegistry {
  const providers = deps.providers ?? {};
  const warn = deps.warn ?? (() => undefined);
  const env = envWithCredentials(deps.env ?? process.env, providers, warn);
  const registry = new ProviderRegistry();
  registry.register(createAnthropicAdapter({ env }));
  registry.register(createOpenAIAdapter({ env }));
  registry.register(createGoogleAdapter({ env }));
  registry.register(createOllamaAdapter());
  registry.register(createZaiAdapter({ env }));
  registry.register(
    createBedrockAdapter({
      env,
      region: providers.bedrock?.region,
      profile: providers.bedrock?.profile,
      dropBetas: providers.bedrock?.dropBetas,
    }),
  );
  const vertex = createVertexAdapter({
    env,
    project: providers.vertex?.project,
    location: providers.vertex?.location,
    credentialsFile: providers.vertex?.credentialsFile,
    dropBetas: providers.vertex?.dropBetas,
  });
  registry.register(vertex);
  registerOpenAICompatibleProviders(registry, { env });
  for (const [id, keyEnv] of Object.entries(PROVIDER_KEY_ENV)) {
    if (env[keyEnv]) {
      registry.markKeyed(id);
    }
  }
  // Task 107: these two have no single key variable. "Keyed" means a
  // credential can be found by reference, checked once at startup, so
  // overflow never proposes a platform that is not set up.
  if (
    createBedrockCredentialSource({
      env,
      profile: providers.bedrock?.profile,
    }).available()
  ) {
    registry.markKeyed('bedrock');
  }
  if (vertex.hasCredential()) {
    registry.markKeyed('vertex');
  }

  // Task 114: providers the configuration defines. Before, an entry for an
  // id without an adapter was ignored, so a new OpenAI-compatible service
  // needed a code change.
  for (const [id, entry] of Object.entries(providers)) {
    if (entry?.kind !== 'openai-compatible') {
      continue;
    }
    if (registry.has(id) || registry.disabledIds().has(id)) {
      warn(
        `providers.${id}.kind is set, but "${id}" is a built-in provider; kind, displayName and capabilities are ignored.`,
      );
      continue;
    }
    if (!entry.baseUrl) {
      // The config schema refuses this; a caller that skipped it gets a
      // warning instead of a provider with nowhere to send to.
      warn(
        `providers.${id}.kind is set without baseUrl; the entry is ignored.`,
      );
      continue;
    }
    const keyEnv = customProviderKeyEnv(id);
    registry.register(
      createOpenAICompatibleAdapter(
        {
          id,
          displayName: entry.displayName ?? id,
          baseUrl: entry.baseUrl,
          apiKeyEnv: keyEnv,
          // A client's own credential goes to an address the operator
          // typed only when the operator says so.
          authPassthroughAllowed: entry.credentialMode === 'client-passthrough',
          ...(entry.capabilities ? { capabilities: entry.capabilities } : {}),
        },
        { env },
      ),
    );
    registry.markCustom(id);
    if (env[keyEnv]) {
      registry.markKeyed(id);
    }
  }

  for (const [id, entry] of Object.entries(providers)) {
    if (!entry) {
      continue;
    }
    if (!registry.has(id)) {
      warn(
        `providers.${id} is configured, but no provider adapter is named "${id}"; the entry is ignored. To define an OpenAI-compatible provider, set providers.${id}.kind to "openai-compatible" and providers.${id}.baseUrl.`,
      );
      continue;
    }
    if (entry.baseUrl) {
      registry.register(
        withProviderConfig(registry.get(id), { baseUrl: entry.baseUrl }),
        { override: true },
      );
    }
    if (entry.enabled === false) {
      registry.disable(id);
    }
  }
  registerAccounts(registry, env, providers, warn);
  return registry;
}
