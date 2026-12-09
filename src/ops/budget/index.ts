/**
 * Unified budget enforcement (epic AIPP-11, subtask 11.2).
 */

export {
  BudgetManager,
  estimateEventCost,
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
