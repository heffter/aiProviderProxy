/**
 * Per-project data-region rule (Task 69, owner Decision 2, 2026-12-12).
 *
 * Every provider (and, where it depends on the model, every model prefix) has
 * a data region. A request's project, named by the `x-aipp-project` header that
 * `aipp connect --project` writes, may use only the regions allowed for it;
 * a request without a project gets the default list. China-hosted providers
 * (`cn`) are not in the default list, so they are refused unless a project is
 * allowlisted. A provider with no known region is refused, the same way an
 * unknown eligibility tuple is never permissive.
 *
 * The project name is set by the operator on their own machine. The rule
 * guards against accidents (client code reaching a provider it should not),
 * not against the operator deliberately bypassing it.
 */

/** A data region label: `us`, `eu`, `cn`, `global` (any commercial region), `local`. */
export type DataRegion = string;

/** One model-prefix region rule (`routing.dataRegion.models[]`). */
export interface ModelRegionRule {
  provider: string;
  /** Matches models that start with this prefix; the longest prefix wins. */
  modelPrefix: string;
  region: DataRegion;
}

/** The `routing.dataRegion` configuration. */
export interface DataRegionConfig {
  /** Regions any request may use, including one without a project. */
  default: readonly DataRegion[];
  /** Regions per project name; replaces the default list for that project. */
  projects: Readonly<Record<string, readonly DataRegion[]>>;
  /** Provider region overrides and regions for custom providers. */
  providers: Readonly<Record<string, DataRegion>>;
  /** Model-prefix overrides, checked before the provider region. */
  models: readonly ModelRegionRule[];
}

/**
 * Where each built-in provider processes and stores data. The China-hosted
 * entries follow the vendors' own hosting (researched 2026-12-11); US hosts
 * of open-weight models (Together, Fireworks, Groq) are `us`.
 */
export const BUILTIN_PROVIDER_REGIONS: Readonly<Record<string, DataRegion>> = {
  anthropic: 'us',
  openai: 'us',
  google: 'us',
  bedrock: 'us',
  // Task 107: the default Vertex location is `global`, which may process
  // anywhere; `routing.dataRegion` can state a narrower one when
  // `providers.vertex.location` is set to it.
  vertex: 'global',
  xai: 'us',
  // OpenRouter has none (Task 142): it depends on who made the model, see
  // BUILTIN_MODEL_REGIONS.
  groq: 'us',
  together: 'us',
  fireworks: 'us',
  perplexity: 'us',
  mistral: 'eu',
  deepseek: 'cn',
  zai: 'cn',
  moonshot: 'cn',
  minimax: 'cn',
  dashscope: 'cn',
  ollama: 'local',
};

/**
 * Model vendors on OpenRouter whose models are served from commercial regions
 * outside China. Any other vendor, and OpenRouter's own `auto`, which picks
 * one, has no known region and is refused (Task 142): a list of the Chinese
 * vendors alone let every one it did not name pass as `us`.
 */
const OPENROUTER_US_VENDORS = [
  'ai21',
  'allenai',
  'amazon',
  'anthropic',
  'arcee-ai',
  'cohere',
  'google',
  'ibm-granite',
  'inception',
  'liquid',
  'meta-llama',
  'microsoft',
  'mistralai',
  'nousresearch',
  'nvidia',
  'openai',
  'perplexity',
  'x-ai',
];

/**
 * Model rules the provider region alone cannot express: OpenRouter serves
 * China-hosted vendors' models (often from the vendor's own endpoint), and a
 * Bedrock `global.` inference profile may run in any commercial AWS Region.
 */
export const BUILTIN_MODEL_REGIONS: readonly ModelRegionRule[] = [
  ...OPENROUTER_US_VENDORS.map((vendor) => ({
    provider: 'openrouter',
    modelPrefix: `${vendor}/`,
    region: 'us',
  })),
  { provider: 'openrouter', modelPrefix: 'deepseek/', region: 'cn' },
  { provider: 'openrouter', modelPrefix: 'moonshotai/', region: 'cn' },
  { provider: 'openrouter', modelPrefix: 'qwen/', region: 'cn' },
  { provider: 'openrouter', modelPrefix: 'z-ai/', region: 'cn' },
  { provider: 'openrouter', modelPrefix: 'thudm/', region: 'cn' },
  { provider: 'openrouter', modelPrefix: 'minimax/', region: 'cn' },
  { provider: 'openrouter', modelPrefix: 'baidu/', region: 'cn' },
  { provider: 'openrouter', modelPrefix: 'bytedance/', region: 'cn' },
  { provider: 'bedrock', modelPrefix: 'global.', region: 'global' },
  // Task 107: a geographic inference profile keeps processing in that
  // geography (AWS "cross-Region inference").
  { provider: 'bedrock', modelPrefix: 'us-gov.', region: 'us' },
  ...['us', 'eu', 'apac', 'jp', 'au', 'ca'].map((geography) => ({
    provider: 'bedrock',
    modelPrefix: `${geography}.`,
    region: geography,
  })),
];

/** What stands before the name of an OpenRouter preset in a model name. */
const PRESET_MARK = '@preset/';

/** The first part of an AWS Region name, as a data region. */
const AWS_GEOGRAPHIES: Readonly<Record<string, DataRegion>> = {
  ap: 'apac',
};

/** The data region of an AWS Region: `eu-central-1` is `eu`. */
export function awsDataRegion(
  region: string | undefined,
): DataRegion | undefined {
  const geography = region?.split('-')[0];
  return geography && (AWS_GEOGRAPHIES[geography] ?? geography);
}

/** The longest-prefix rule for a provider and model, if any. */
function modelRule(
  rules: readonly ModelRegionRule[],
  provider: string,
  model: string,
): ModelRegionRule | undefined {
  let best: ModelRegionRule | undefined;
  for (const rule of rules) {
    if (
      rule.provider === provider &&
      model.startsWith(rule.modelPrefix) &&
      (!best || rule.modelPrefix.length > best.modelPrefix.length)
    ) {
      best = rule;
    }
  }
  return best;
}

/**
 * The data region of a provider and model: configured model rules, then
 * built-in model rules, then configured providers, then the region the
 * provider is called in, then built-in providers. Undefined when nothing is
 * known.
 *
 * @param home The data region the provider is called in, when that is a
 *   setting (Bedrock).
 */
export function regionOf(
  config: DataRegionConfig,
  provider: string,
  model: string,
  home?: DataRegion,
): DataRegion | undefined {
  if (provider === 'openrouter' && model.includes(PRESET_MARK)) {
    // The preset decides, whatever model stands before it (Task 145). Only a
    // rule that names the preset can say where it goes.
    const rule = modelRule(config.models, provider, model);
    return rule?.modelPrefix.includes(PRESET_MARK) ? rule.region : undefined;
  }
  return (
    modelRule(config.models, provider, model)?.region ??
    modelRule(BUILTIN_MODEL_REGIONS, provider, model)?.region ??
    config.providers[provider] ??
    home ??
    BUILTIN_PROVIDER_REGIONS[provider]
  );
}

/** What a hop would be sent as, for the region check. */
export interface RegionTarget {
  provider: string;
  model: string;
  /** The data region the provider is called in, when it is a setting. */
  home?: DataRegion;
  /** The request's project, from {@link projectFromHeader}. */
  project?: string;
}

/** The outcome of a region check. */
export interface RegionDecision {
  allowed: boolean;
  region?: DataRegion;
  /** A stable reason for logs and the excluded-hop header. */
  reason: string;
}

/** Decide whether a hop's region is allowed for the request's project. */
export function checkDataRegion(
  config: DataRegionConfig,
  target: RegionTarget,
): RegionDecision {
  const region = regionOf(config, target.provider, target.model, target.home);
  const project = target.project ?? 'none';
  if (region === undefined) {
    return {
      allowed: false,
      reason: `region:unknown:project=${project}:${target.provider}`,
    };
  }
  const allowedRegions =
    (target.project !== undefined
      ? config.projects[target.project]
      : undefined) ?? config.default;
  if (allowedRegions.includes(region)) {
    return {
      allowed: true,
      region,
      reason: `region:allowed:${region}:project=${project}:${target.provider}`,
    };
  }
  return {
    allowed: false,
    region,
    reason: `region:denied:${region}:project=${project}:${target.provider}`,
  };
}

/** The header that names the request's project. */
export const PROJECT_HEADER = 'x-aipp-project';

const PROJECT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * The project named by an `x-aipp-project` header value, or undefined when it
 * is missing or not a plain name (letters, digits, `.`, `_`, `-`; at most 128
 * characters). A malformed value counts as no project, so it gets the default
 * regions and never an allowlist it does not exactly name.
 */
export function projectFromHeader(
  value: string | undefined,
): string | undefined {
  const name = value?.trim();
  return name && PROJECT_NAME.test(name) ? name : undefined;
}
