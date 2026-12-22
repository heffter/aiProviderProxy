/**
 * Unified budget enforcement (epic AIPP-11, subtask 11.2).
 */

export {
  BudgetManager,
  estimateEventCost,
  priceEvent,
  dailyWindow,
  hourlyWindow,
  DEFAULT_BUDGET_CONFIG,
  type BudgetConfig,
  type BudgetDecision,
  type BudgetStatus,
  type BreachAction,
  type BreachType,
  type BudgetManagerOptions,
  type BudgetAlertTarget,
} from './budget.js';

export { BudgetSink } from './sink.js';

export {
  DEFAULT_UNPRICED_SETTINGS,
  fallbackRates,
  mostExpensiveRates,
  priceWithFallback,
  type PriceBasis,
  type PricedUsage,
  type UnpricedSettings,
} from './unpriced.js';
export {
  assessLiability,
  estimateLiability,
  requestedCacheWrite,
} from './liability.js';
