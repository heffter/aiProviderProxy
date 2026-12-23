/**
 * Routing engine: modes, complexity classification, capability-preserving
 * candidate selection (epic AIPP-10; PRD section 11.12).
 *
 * The engine (engine.ts) turns a surface-agnostic request into an ordered
 * candidate list plus a decision record; the classifier (complexity.ts) scores
 * prompt complexity. Structured attempt records, retry/backoff, cross-provider
 * fallback, and live policy enforcement layer on in later subtasks.
 */

/** Identifies this module within the target skeleton. */
export const MODULE_NAME = 'routing';

export {
  classifyComplexity,
  messageText,
  normalizeMessages,
  requestMessages,
  type Complexity,
  type ClassifierMessage,
  type ComplexityResult,
} from './complexity.js';

export {
  planRoute,
  filterByCapabilities,
  knownUnsupported,
  requiredCapabilitiesFor,
  type RoutingRequest,
  type RoutingDecision,
  type RoutingCandidate,
  type RoutingConfig,
  type RoutePlannerContext,
  type ModelResolver,
} from './engine.js';

export {
  checkEligibility,
  isDispatchable,
  BUILTIN_ELIGIBILITY,
  type CredentialClass,
  type EligibilityDecision,
  type EligibilityRecord,
  type EligibilityStatus,
  type EligibilityTuple,
} from './eligibility.js';

export {
  checkContentUse,
  BUILTIN_CONTENT_USE,
  type ContentUse,
  type ContentUseDecision,
  type ContentUseRecord,
  type ContentUseTuple,
} from './content-use.js';

export {
  checkDowngrade,
  applyDowngradeHeaders,
  applyOverflowHeaders,
  isReliabilityStatus,
  isReliabilityCategory,
  DEFAULT_DOWNGRADE_MAPPING,
  DEFAULT_DOWNGRADE_CONFIG,
  RELIABILITY_TRIGGER_CATEGORIES,
  type FallbackTrigger,
  type DowngradeConfig,
  type DowngradeResult,
} from './fallback.js';

export {
  isPreStreamRetryable,
  backoffDelayMs,
  shouldPreStreamRetry,
  PRESTREAM_RETRYABLE_CATEGORIES,
  DEFAULT_RETRY_POLICY,
  type RetryPolicy,
} from './retry.js';

export {
  CooldownManager,
  DEFAULT_COOLDOWN_CONFIG,
  type CooldownConfig,
  type CooldownAdmission,
  type CooldownBlock,
  type OpenBreaker,
  type CooldownScope,
  type CooldownTarget,
} from './cooldown.js';
export {
  parseDurationMs,
  retryAfterHeader,
  retryAfterMs,
  type HeaderBag,
} from './rate-limit-headers.js';

export {
  mapModel,
  fallbackProviders,
  crossProviderCandidates,
  BUILT_IN_MODEL_MAPPING,
  type ModelFamilyMapping,
} from './cross-provider.js';

export {
  resolvePolicy,
  replayPolicy,
  loadPolicyFile,
  readPolicyFile,
  type PolicyFileResult,
  policyFilePath,
  POLICY_VERSION,
  type RoutingPolicy,
  type AgentPolicy,
  type TaskPolicy,
  type PolicyResolution,
  type ResolvedBy,
  type ReplayRecord,
  type ReplaySummary,
  type ReplayChange,
} from './policy.js';
