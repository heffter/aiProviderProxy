/**
 * Model alias resolution (epic AIPP-4, subtask 4.2; FR-CHAT-005, FR-MODEL-012).
 *
 * Faithful migration of the legacy resolution tables so every legacy alias maps
 * to the same provider/native-model as before: MODEL_MAPPING, RELAYPLANE_ALIASES,
 * the rp:* smart aliases (rebuilt from available keys), and the prefix rules.
 * The `rp:` and `relayplane:` prefixes still work but emit a deprecation warning;
 * `aipp:` is the preferred equivalent.
 */

/** Resolved provider + native model id. */
export interface ResolvedModel {
  provider: string;
  model: string;
}

/** Static friendly-name -> provider/native-model map (ported verbatim). */
export const MODEL_MAPPING: Record<string, ResolvedModel> = {
  'claude-opus-4-5': { provider: 'anthropic', model: 'claude-opus-4-6' },
  'claude-sonnet-4': { provider: 'anthropic', model: 'claude-sonnet-4-6' },
  'claude-3-5-haiku': { provider: 'anthropic', model: 'claude-haiku-4-5' },
  'claude-haiku-4-5': { provider: 'anthropic', model: 'claude-haiku-4-5' },
  haiku: { provider: 'anthropic', model: 'claude-haiku-4-5' },
  sonnet: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
  opus: { provider: 'anthropic', model: 'claude-opus-4-6' },
  'gpt-4o': { provider: 'openai', model: 'gpt-4o' },
  'gpt-4o-mini': { provider: 'openai', model: 'gpt-4o-mini' },
  'gpt-4.1': { provider: 'openai', model: 'gpt-4.1' },
  'gpt-5.4': { provider: 'openai', model: 'gpt-5.4' },
  'gpt-5.4-pro': { provider: 'openai', model: 'gpt-5.4-pro' },
  // Listed by the account's /v1/models on 2026-12-11 (Task 61.2). The pro
  // tiers are Responses-only: Chat Completions refuses them.
  'gpt-5.6-luna': { provider: 'openai', model: 'gpt-5.6-luna' },
  'gpt-5.6-sol': { provider: 'openai', model: 'gpt-5.6-sol' },
  'gpt-5.6-terra': { provider: 'openai', model: 'gpt-5.6-terra' },
  'gpt-5.5': { provider: 'openai', model: 'gpt-5.5' },
  'gpt-5.5-pro': { provider: 'openai', model: 'gpt-5.5-pro' },
  'gpt-5.4-mini': { provider: 'openai', model: 'gpt-5.4-mini' },
  'gpt-5.4-nano': { provider: 'openai', model: 'gpt-5.4-nano' },
  'gpt-5.2': { provider: 'openai', model: 'gpt-5.2' },
  'gpt-5.1': { provider: 'openai', model: 'gpt-5.1' },
  'gpt-5': { provider: 'openai', model: 'gpt-5.4' },
  'gpt-5-mini': { provider: 'openai', model: 'gpt-5-mini' },
  'gpt-5-nano': { provider: 'openai', model: 'gpt-5-nano' },
  'gpt-4.1-mini': { provider: 'openai', model: 'gpt-4.1-mini' },
  o3: { provider: 'openai', model: 'o3' },
  'gemini-3.1-pro': { provider: 'google', model: 'gemini-3.1-pro-preview' },
  'gemini-3-flash': { provider: 'google', model: 'gemini-3-flash-preview' },
  'gemini-2.5-flash-lite': {
    provider: 'google',
    model: 'gemini-2.5-flash-lite',
  },
  'grok-4.20': { provider: 'xai', model: 'grok-4.20-beta' },
  'grok-4': { provider: 'xai', model: 'grok-4' },
  'grok-4-fast': { provider: 'xai', model: 'grok-4-fast' },
  'grok-4.1-fast': { provider: 'xai', model: 'grok-4.1-fast' },
  'grok-3': { provider: 'xai', model: 'grok-3' },
  'grok-3-mini': { provider: 'xai', model: 'grok-3-mini' },
  deepseek: { provider: 'deepseek', model: 'deepseek-chat' },
  'deepseek-r1': { provider: 'deepseek', model: 'deepseek-reasoner' },
  // Z.ai GLM (epic AIPP-9).
  glm: { provider: 'zai', model: 'glm-5.2' },
  'glm-5.2': { provider: 'zai', model: 'glm-5.2' },
  'glm-5-turbo': { provider: 'zai', model: 'glm-5-turbo' },
  'glm-4.7': { provider: 'zai', model: 'glm-4.7' },
  // Amazon Ergo on Bedrock (Task 39): callable only through a cross-Region
  // inference profile. The US profile is the default: its data stays in US
  // Regions; the global profile is 10% cheaper and may route anywhere.
  ergo: { provider: 'bedrock', model: 'us.amazon.ergo-1.0' },
  'ergo-1.0': { provider: 'bedrock', model: 'us.amazon.ergo-1.0' },
  'amazon.ergo-1.0': { provider: 'bedrock', model: 'us.amazon.ergo-1.0' },
  'ergo-global': { provider: 'bedrock', model: 'global.amazon.ergo-1.0' },
};

/** Routing-mode aliases resolved before smart aliases (ported). */
export const RELAYPLANE_ALIASES: Record<string, string> = {
  'rp:auto': 'rp:balanced',
};

/** Default smart aliases (Anthropic passthrough) when no keys are configured. */
export const DEFAULT_SMART_ALIASES: Record<string, ResolvedModel> = {
  'rp:best': { provider: 'anthropic', model: 'claude-opus-4-6' },
  'rp:fast': { provider: 'anthropic', model: 'claude-sonnet-4-6' },
  'rp:cheap': { provider: 'anthropic', model: 'claude-sonnet-4-6' },
  'rp:balanced': { provider: 'anthropic', model: 'claude-sonnet-4-6' },
};

/**
 * Build provider-aware smart aliases from available API keys (ported priority:
 * OpenRouter > Anthropic > OpenAI > Anthropic passthrough default).
 */
export function buildSmartAliases(env: NodeJS.ProcessEnv = process.env): {
  aliases: Record<string, ResolvedModel>;
  via: string;
} {
  if (env.OPENROUTER_API_KEY) {
    return {
      via: 'openrouter',
      aliases: {
        'rp:best': {
          provider: 'openrouter',
          model: 'anthropic/claude-sonnet-4.6',
        },
        'rp:fast': {
          provider: 'openrouter',
          model: 'anthropic/claude-haiku-4.5',
        },
        'rp:cheap': {
          provider: 'openrouter',
          model: 'google/gemini-2.5-flash-lite',
        },
        'rp:balanced': {
          provider: 'openrouter',
          model: 'anthropic/claude-haiku-4.5',
        },
      },
    };
  }
  if (env.ANTHROPIC_API_KEY) {
    return {
      via: 'anthropic',
      aliases: {
        'rp:best': { provider: 'anthropic', model: 'claude-sonnet-4-6' },
        'rp:fast': { provider: 'anthropic', model: 'claude-haiku-4-5' },
        'rp:cheap': { provider: 'anthropic', model: 'claude-haiku-4-5' },
        'rp:balanced': { provider: 'anthropic', model: 'claude-haiku-4-5' },
      },
    };
  }
  if (env.OPENAI_API_KEY) {
    return {
      via: 'openai',
      aliases: {
        'rp:best': { provider: 'openai', model: 'gpt-4o' },
        'rp:fast': { provider: 'openai', model: 'gpt-4o-mini' },
        'rp:cheap': { provider: 'openai', model: 'gpt-4o-mini' },
        'rp:balanced': { provider: 'openai', model: 'gpt-4o-mini' },
      },
    };
  }
  return {
    via: 'anthropic (passthrough)',
    aliases: { ...DEFAULT_SMART_ALIASES },
  };
}

const VALID_SLASH_PROVIDERS = new Set([
  'openai',
  'anthropic',
  'google',
  'xai',
  'openrouter',
  'deepseek',
  'groq',
  'local',
  'ollama',
  'zai',
  'bedrock',
  // Claude on Google Vertex AI (Task 107): `vertex/claude-...`.
  'vertex',
  // Built-in OpenAI-compatible providers with no prefix rule of their own;
  // reachable only by name (Task 75.2).
  'together',
  'fireworks',
  'perplexity',
  'mistral',
]);

/** Options for {@link resolveModel}. */
export interface ResolveModelOptions {
  defaultProvider?: string;
  smartAliases?: Record<string, ResolvedModel>;
  /** config models.overrides: alias -> replacement model name. */
  overrides?: Record<string, string>;
  warn?: (message: string) => void;
  /**
   * Provider ids the configuration defines (Task 114), accepted as the
   * prefix of `<provider>/<model>` beside the built-in ones.
   */
  providers?: ReadonlySet<string>;
}

/**
 * Normalize the `aipp:`/`rp:`/`relayplane:` prefixes to a canonical `rp:*` key,
 * warning when a deprecated prefix is used. Then apply RELAYPLANE_ALIASES.
 */
export function normalizeAlias(
  modelName: string,
  warn?: (message: string) => void,
): string {
  let key = modelName;
  if (key.startsWith('aipp:')) {
    key = `rp:${key.slice('aipp:'.length)}`;
  } else if (key.startsWith('relayplane:')) {
    warn?.(
      `Model prefix "relayplane:" is deprecated; use "aipp:" (in "${modelName}").`,
    );
    key = `rp:${key.slice('relayplane:'.length)}`;
  } else if (key.startsWith('rp:')) {
    warn?.(
      `Model prefix "rp:" is deprecated; use "aipp:" (in "${modelName}").`,
    );
  }
  return RELAYPLANE_ALIASES[key] ?? key;
}

/** Response header that declares an alias the gateway resolved (Task 109). */
export const MODEL_ALIAS_HEADER = 'x-aipp-model-alias';

/**
 * What to tell the client when the name it sent is not the model that is
 * asked for (Task 109): `claude-opus-4-5` is answered by
 * `claude-opus-4-6`, `sonnet` by whatever it stands for today. The value is
 * `<name sent>=<provider>/<model>`. Undefined when the name is the model's
 * own id, with or without its provider in front.
 *
 * The name comes from the client, so it is cut to printable ASCII and a
 * fixed length before it goes into a header.
 */
export function modelAliasNotice(
  requested: string,
  resolved: ResolvedModel | null,
): string | undefined {
  if (
    !resolved ||
    requested === resolved.model ||
    requested === `${resolved.provider}/${resolved.model}`
  ) {
    return undefined;
  }
  const safe = requested.replace(/[^\x21-\x7e]/g, '').slice(0, 120);
  return `${safe}=${resolved.provider}/${resolved.model}`;
}

/**
 * Resolve a model name to a provider + native model, or null if unresolvable.
 * Migrates the legacy resolution order exactly: overrides -> alias normalization
 * -> smart aliases -> MODEL_MAPPING -> prefix rules -> provider/model slash.
 */
export function resolveModel(
  modelName: string,
  options: ResolveModelOptions = {},
): ResolvedModel | null {
  if (options.defaultProvider) {
    return { provider: options.defaultProvider, model: modelName };
  }

  const overridden = options.overrides?.[modelName];
  const name = overridden ?? modelName;

  const smart = options.smartAliases ?? DEFAULT_SMART_ALIASES;
  const alias = normalizeAlias(name, options.warn);

  if (smart[alias]) {
    return smart[alias];
  }
  if (MODEL_MAPPING[alias]) {
    return MODEL_MAPPING[alias];
  }
  if (alias !== name && MODEL_MAPPING[name]) {
    return MODEL_MAPPING[name];
  }

  if (name.startsWith('claude-')) {
    return { provider: 'anthropic', model: name };
  }
  if (
    name.startsWith('gpt-') ||
    name.startsWith('o1-') ||
    name.startsWith('o3-') ||
    name.startsWith('chatgpt-') ||
    name.startsWith('text-') ||
    name.startsWith('dall-e') ||
    name.startsWith('whisper') ||
    name.startsWith('tts-')
  ) {
    return { provider: 'openai', model: name };
  }
  if (name.startsWith('gemini-') || name.startsWith('palm-')) {
    return { provider: 'google', model: name };
  }
  if (name.startsWith('grok-')) {
    return { provider: 'xai', model: name };
  }
  if (name.startsWith('glm-')) {
    return { provider: 'zai', model: name };
  }
  // Bedrock inference-profile ids (us./global./eu./apac. + vendor.model).
  if (/^(us|global|eu|apac|jp|au|ca)\.[a-z0-9-]+\.[a-z0-9.:-]+$/.test(name)) {
    return { provider: 'bedrock', model: name };
  }
  if (name.startsWith('openrouter/')) {
    return { provider: 'openrouter', model: name.slice('openrouter/'.length) };
  }
  // A bare DeepSeek model id (deepseek-flash, deepseek-v4-pro) is DeepSeek's
  // own: the legacy rule sent it to OpenRouter, which names the same models
  // `deepseek/...` and rejects the bare id. Through OpenRouter, use
  // `openrouter/deepseek/...`.
  if (name.startsWith('deepseek-')) {
    return { provider: 'deepseek', model: name };
  }
  if (name.startsWith('groq-')) {
    return { provider: 'openrouter', model: name };
  }
  if (name.startsWith('ollama/')) {
    return { provider: 'ollama', model: name.slice('ollama/'.length) };
  }
  if (name.includes('/')) {
    // Everything after the first slash is the model: Together, Groq and
    // Fireworks ids carry their own slashes (Task 75.2).
    const slash = name.indexOf('/');
    const provider = name.slice(0, slash);
    const model = name.slice(slash + 1);
    if (
      provider &&
      model &&
      (VALID_SLASH_PROVIDERS.has(provider) ||
        options.providers?.has(provider) === true)
    ) {
      return { provider, model };
    }
  }
  return null;
}
