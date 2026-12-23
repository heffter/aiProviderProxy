/**
 * Claude on other platforms: how a model id maps between the Anthropic API,
 * Amazon Bedrock and Google Vertex AI (Task 107).
 *
 * The naming rules, from Anthropic's platform pages (read 2026-12-23):
 *
 * - Bedrock: `<profile>.anthropic.<anthropic id>`. The profile is a
 *   cross-Region inference profile (`us`, `eu`, `jp`, `au`, `global`); most
 *   Regions refuse the id without one. Models older than Claude 4.6 carry a
 *   date and a `-v1:0` suffix that follows no rule; those are named in
 *   `providers.bedrock.models`.
 * - Vertex: the Anthropic id itself. Models older than Claude 4.6 write the
 *   date after an `@` (`claude-haiku-4-5@20251001`); the rule below does
 *   that for a dated id.
 *
 * No table of model ids lives here: the id is derived from the one the
 * client asked for, and an owner's map entry overrides the rule.
 */

/** A platform that serves Claude with the Anthropic Messages body. */
export type ClaudePlatform = 'bedrock' | 'vertex';

/** The platforms, in the order they are preferred when both are usable. */
export const CLAUDE_PLATFORMS: readonly ClaudePlatform[] = [
  'bedrock',
  'vertex',
];

/** Bedrock inference-profile prefixes, and where each keeps the data. */
export const BEDROCK_PROFILES = [
  'us',
  'eu',
  'jp',
  'au',
  'apac',
  'ca',
  'us-gov',
  'global',
] as const;

/** A Bedrock inference-profile prefix. */
export type BedrockProfile = (typeof BEDROCK_PROFILES)[number];

const BEDROCK_CLAUDE =
  /^(?:(us-gov|us|eu|jp|au|apac|ca|global)\.)?anthropic\.(claude-[a-z0-9.@-]+?)(-v\d+(?::\d+)?)?$/;

/** The parts of a Bedrock Claude model id; undefined for any other id. */
export function parseBedrockClaude(
  model: string,
): { profile?: BedrockProfile; anthropicModel: string } | undefined {
  const m = BEDROCK_CLAUDE.exec(model);
  return m
    ? {
        ...(m[1] ? { profile: m[1] as BedrockProfile } : {}),
        anthropicModel: m[2],
      }
    : undefined;
}

/**
 * Whether a hop is Claude served with the Anthropic Messages body: the
 * Anthropic API itself, or Claude on Bedrock or Vertex. Other models on
 * Bedrock (Amazon Ergo) speak OpenAI's protocols and are not.
 */
export function speaksAnthropicMessages(
  provider: string,
  model: string,
): boolean {
  return (
    provider === 'anthropic' ||
    (provider === 'vertex' && model.startsWith('claude-')) ||
    (provider === 'bedrock' && parseBedrockClaude(model) !== undefined)
  );
}

/**
 * The Anthropic id of a Claude model on a platform, for prices and ratings;
 * undefined when the hop is not Claude on Bedrock or Vertex.
 */
export function anthropicModelOf(
  provider: string,
  model: string,
): string | undefined {
  if (provider === 'bedrock') {
    return parseBedrockClaude(model)?.anthropicModel;
  }
  if (provider === 'vertex' && model.startsWith('claude-')) {
    return model.replace(/@(\d{8})$/, '-$1');
  }
  return undefined;
}

/** What the id of a Claude model on a platform is derived from. */
export interface PlatformModelOptions {
  /** `providers.bedrock.inferenceProfile`; `us` when unset. */
  bedrockProfile?: BedrockProfile;
  /** `providers.<platform>.models`: Anthropic id to platform id. */
  models?: Readonly<Record<string, string>>;
}

/** The default Bedrock profile: US Regions only, like the Ergo default. */
export const DEFAULT_BEDROCK_PROFILE: BedrockProfile = 'us';

/** The id of an Anthropic model on a platform. */
export function platformModelId(
  platform: ClaudePlatform,
  anthropicModel: string,
  options: PlatformModelOptions = {},
): string {
  const mapped = options.models?.[anthropicModel];
  if (mapped) {
    return mapped;
  }
  if (platform === 'vertex') {
    return anthropicModel.replace(/-(\d{8})$/, '@$1');
  }
  return `${options.bedrockProfile ?? DEFAULT_BEDROCK_PROFILE}.anthropic.${anthropicModel}`;
}

/**
 * The price premium of a platform hop over the Anthropic list price.
 * Anthropic's pricing page (read 2026-12-23): on Bedrock and Vertex a
 * regional or multi-region endpoint costs 10 percent more than the global
 * one, for Claude 4.5 and later. A Bedrock id says which it is; a Vertex id
 * does not, and is priced as global (see docs/integrations/claude-platforms.md).
 */
export const REGIONAL_PREMIUM = 1.1;

/** The factor on the Anthropic list price for a Claude hop on a platform. */
export function platformPriceFactor(provider: string, model: string): number {
  if (provider !== 'bedrock') {
    return 1;
  }
  const profile = parseBedrockClaude(model)?.profile;
  return profile === undefined || profile === 'global' ? 1 : REGIONAL_PREMIUM;
}
