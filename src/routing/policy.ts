/**
 * Agent-aware routing policy (epic AIPP-10, subtask 10.5; FR-ROUTE-007/015/016).
 *
 * A YAML policy at `<home>/policy.yaml` maps agents and task types to preferred
 * models. Resolution (ported from the legacy agent-policy engine) has a fixed
 * priority -- agent-task override, then global task rule, then agent rule, then
 * pass-through -- with a complexity-based escalation hook. Enforcement is gated
 * behind `routing.policy.enforce` (default off), and the same pure resolver
 * powers the offline replay/simulation tool against routing-log v2.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load as yamlLoad } from 'js-yaml';
import { z } from 'zod';
import { configHome } from '../config/index.js';
import type { Complexity } from './complexity.js';

/** A per-task routing rule. */
export interface TaskPolicy {
  preferred: string;
  neverDowngrade?: boolean;
  escalateTo?: string;
  /** Only `complexity_high` is acted on. */
  escalateOn?: Array<'complexity_high' | 'rate_limit' | 'error'>;
}

/** A per-agent routing rule (optionally with per-task overrides). */
export interface AgentPolicy {
  fingerprint?: string;
  preferred: string;
  escalateTo?: string;
  escalateOn?: Array<'complexity_high' | 'rate_limit' | 'error'>;
  fallback?: string;
  neverDowngrade?: boolean;
  budgetPerDay?: number;
  tasks?: Record<string, TaskPolicy>;
}

/** The full routing policy document. */
export interface RoutingPolicy {
  version: number;
  agents?: Record<string, AgentPolicy>;
  tasks?: Record<string, TaskPolicy>;
}

/** Which rule produced a resolution. */
export type ResolvedBy =
  | 'agent_task_override'
  | 'task_rule'
  | 'agent_rule'
  | 'complexity_routing'
  | 'default_routing'
  | 'passthrough';

/** The outcome of {@link resolvePolicy}. */
export interface PolicyResolution {
  model: string;
  resolvedBy: ResolvedBy;
  neverDowngrade: boolean;
  reason: string;
  candidateModel?: string;
}

/** The policy file version this engine understands. */
export const POLICY_VERSION = 1 as const;

/** The policy file's name in the aipp home directory. */
export const POLICY_FILE = 'policy.yaml';

/** Absolute path to the policy file (`<home>/policy.yaml`). */
export function policyFilePath(): string {
  return join(configHome(), POLICY_FILE);
}

/** The one `escalateOn` value the engine acts on. */
const ESCALATE_ON_ACTED = 'complexity_high';
/**
 * Values older policy files carry that were accepted and never acted on
 * (Task 112). Rate limits and errors are handled by the fallback chain.
 */
const ESCALATE_ON_IGNORED: ReadonlySet<string> = new Set([
  'rate_limit',
  'error',
]);
/** Agent fields that were accepted and never acted on. */
const AGENT_FIELDS_IGNORED = ['fallback', 'budgetPerDay'] as const;

const taskPolicySchema = z
  .object({
    preferred: z.string().min(1),
    neverDowngrade: z.boolean().optional(),
    escalateTo: z.string().min(1).optional(),
    escalateOn: z.array(z.string()).optional(),
  })
  .strict();

const agentPolicySchema = z
  .object({
    fingerprint: z.string().min(1).optional(),
    preferred: z.string().min(1),
    escalateTo: z.string().min(1).optional(),
    escalateOn: z.array(z.string()).optional(),
    fallback: z.string().optional(),
    neverDowngrade: z.boolean().optional(),
    budgetPerDay: z.number().optional(),
    tasks: z.record(z.string(), taskPolicySchema).optional(),
  })
  .strict();

const policySchema = z
  .object({
    version: z.number(),
    agents: z.record(z.string(), agentPolicySchema).optional(),
    tasks: z.record(z.string(), taskPolicySchema).optional(),
  })
  .strict();

/** What reading the policy file found. */
export interface PolicyFileResult {
  /** The policy to apply; null when there is none or the file is not usable. */
  policy: RoutingPolicy | null;
  /** The file does not exist. Not a problem in itself. */
  missing: boolean;
  /**
   * Why the file is not applied, in the owner's terms. Empty when it is
   * applied or missing.
   */
  problems: string[];
  /**
   * Parts of an applied file that have no effect, so the owner does not
   * rely on them.
   */
  notes: string[];
}

/**
 * Check one rule's `escalateOn`: keep the value that is acted on, note the
 * ones that never were, and report any other as a mistake.
 */
function checkEscalation(
  where: string,
  rule: { escalateOn?: string[]; escalateTo?: string },
  problems: string[],
  notes: string[],
): void {
  const kept: string[] = [];
  for (const value of rule.escalateOn ?? []) {
    if (value === ESCALATE_ON_ACTED) {
      kept.push(value);
    } else if (ESCALATE_ON_IGNORED.has(value)) {
      notes.push(
        `${where}.escalateOn: "${value}" has no effect and is ignored; rate limits and errors are handled by the fallback chain`,
      );
    } else {
      problems.push(
        `${where}.escalateOn: "${value}" is not a known value (use "${ESCALATE_ON_ACTED}")`,
      );
    }
  }
  if (rule.escalateOn) {
    rule.escalateOn = kept;
  }
  if (kept.length > 0 && !rule.escalateTo) {
    problems.push(`${where}: escalateOn is set but escalateTo is not`);
  }
}

/**
 * Read and check the policy file (Task 112). A file that cannot be applied
 * is never applied in part, and the reasons are returned so that the
 * caller can say them: before, a mistyped or wrong-version file switched
 * the policy off without a word.
 */
export function readPolicyFile(
  path: string = policyFilePath(),
): PolicyFileResult {
  const result: PolicyFileResult = {
    policy: null,
    missing: false,
    problems: [],
    notes: [],
  };
  if (!existsSync(path)) {
    result.missing = true;
    return result;
  }
  let parsed: unknown;
  try {
    parsed = yamlLoad(readFileSync(path, 'utf8'));
  } catch (err) {
    result.problems.push(
      `${path} is not valid YAML: ${String((err as Error).message).split('\n')[0]}`,
    );
    return result;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    result.problems.push(
      `${path} does not hold a policy (a mapping is expected)`,
    );
    return result;
  }
  const version = (parsed as { version?: unknown }).version;
  if (version !== POLICY_VERSION) {
    result.problems.push(
      `${path} has version ${JSON.stringify(version) ?? 'none'}; this aipp reads version ${POLICY_VERSION}`,
    );
    return result;
  }
  const checked = policySchema.safeParse(parsed);
  if (!checked.success) {
    for (const issue of checked.error.issues) {
      const where = issue.path.join('.');
      result.problems.push(`${where || path}: ${issue.message}`);
    }
    return result;
  }
  const policy = checked.data as RoutingPolicy & {
    agents?: Record<string, AgentPolicy & { escalateOn?: string[] }>;
  };
  for (const [name, task] of Object.entries(policy.tasks ?? {})) {
    checkEscalation(
      `tasks.${name}`,
      task as { escalateOn?: string[]; escalateTo?: string },
      result.problems,
      result.notes,
    );
  }
  for (const [name, agent] of Object.entries(policy.agents ?? {})) {
    const where = `agents.${name}`;
    checkEscalation(
      where,
      agent as { escalateOn?: string[]; escalateTo?: string },
      result.problems,
      result.notes,
    );
    for (const field of AGENT_FIELDS_IGNORED) {
      if (agent[field] !== undefined) {
        result.notes.push(`${where}.${field} has no effect and is ignored`);
      }
    }
    for (const [taskName, task] of Object.entries(agent.tasks ?? {})) {
      checkEscalation(
        `${where}.tasks.${taskName}`,
        task as { escalateOn?: string[]; escalateTo?: string },
        result.problems,
        result.notes,
      );
    }
  }
  if (result.problems.length === 0) {
    result.policy = policy;
  }
  return result;
}

/**
 * The policy to apply, or null when the file is missing or not usable. Use
 * {@link readPolicyFile} where the reasons can be shown.
 */
export function loadPolicyFile(
  path: string = policyFilePath(),
): RoutingPolicy | null {
  return readPolicyFile(path).policy;
}

function resolveEscalation(
  rule: TaskPolicy,
  complexity: Complexity,
): string | null {
  if (
    rule.escalateTo &&
    rule.escalateOn?.includes('complexity_high') &&
    complexity === 'complex'
  ) {
    return rule.escalateTo;
  }
  return null;
}

function resolveAgentEscalation(
  agent: AgentPolicy,
  complexity: Complexity,
): string | null {
  if (
    agent.escalateTo &&
    agent.escalateOn?.includes('complexity_high') &&
    complexity === 'complex'
  ) {
    return agent.escalateTo;
  }
  return null;
}

/**
 * Resolve which model a request should use under the policy. Priority:
 * 1. agent.tasks[taskType] override, 2. global tasks[taskType] rule,
 * 3. agent-level rule, 4. pass-through (returns `candidateModel`).
 */
export function resolvePolicy(
  policy: RoutingPolicy,
  agentFingerprint: string | undefined,
  agentName: string | undefined,
  taskType: string,
  complexity: Complexity,
  candidateModel: string,
): PolicyResolution {
  const emptyPolicy = !policy.agents && !policy.tasks;

  let matchedName: string | null = null;
  let matched: AgentPolicy | null = null;
  if (policy.agents) {
    for (const [name, agent] of Object.entries(policy.agents)) {
      if (
        agent.fingerprint &&
        agentFingerprint &&
        agent.fingerprint === agentFingerprint
      ) {
        matchedName = name;
        matched = agent;
        break;
      }
    }
    if (!matched && agentName && policy.agents[agentName]) {
      matchedName = agentName;
      matched = policy.agents[agentName];
    }
  }

  // 1. Agent-task override.
  const agentTask = matched?.tasks?.[taskType];
  if (agentTask) {
    const model =
      resolveEscalation(agentTask, complexity) ?? agentTask.preferred;
    return {
      model,
      resolvedBy: 'agent_task_override',
      neverDowngrade: agentTask.neverDowngrade === true,
      reason: `Agent "${matchedName}" task override for "${taskType}": ${model}`,
      candidateModel,
    };
  }

  // 2. Global task rule.
  const taskRule = policy.tasks?.[taskType];
  if (taskRule) {
    const model = resolveEscalation(taskRule, complexity) ?? taskRule.preferred;
    return {
      model,
      resolvedBy: 'task_rule',
      neverDowngrade: taskRule.neverDowngrade === true,
      reason: `Task rule for "${taskType}": ${model}`,
      candidateModel,
    };
  }

  // 3. Agent-level rule.
  if (matched) {
    const model =
      resolveAgentEscalation(matched, complexity) ?? matched.preferred;
    return {
      model,
      resolvedBy: 'agent_rule',
      neverDowngrade: matched.neverDowngrade === true,
      reason: `Agent rule for "${matchedName}": ${model}`,
      candidateModel,
    };
  }

  // 4. Pass-through.
  return {
    model: candidateModel,
    resolvedBy: emptyPolicy ? 'default_routing' : 'complexity_routing',
    neverDowngrade: false,
    reason: 'No policy rule matched; using the routed model',
    candidateModel,
  };
}

/** One record replayed by the simulation tool. */
export interface ReplayRecord {
  agentName?: string;
  agentFingerprint?: string;
  taskType: string;
  complexity: Complexity;
  candidateModel: string;
}

/** A single would-be routing change from a replay. */
export interface ReplayChange {
  from: string;
  to: string;
  resolvedBy: ResolvedBy;
  reason: string;
}

/** The summary of a policy replay over historical records. */
export interface ReplaySummary {
  total: number;
  changed: number;
  unchanged: number;
  changes: ReplayChange[];
}

/**
 * Replay a candidate policy over historical records and report which routing
 * decisions it would have changed. Pure and side-effect free (FR-ROUTE-016).
 */
export function replayPolicy(
  records: ReplayRecord[],
  policy: RoutingPolicy,
): ReplaySummary {
  const changes: ReplayChange[] = [];
  for (const record of records) {
    const resolution = resolvePolicy(
      policy,
      record.agentFingerprint,
      record.agentName,
      record.taskType,
      record.complexity,
      record.candidateModel,
    );
    if (resolution.model !== record.candidateModel) {
      changes.push({
        from: record.candidateModel,
        to: resolution.model,
        resolvedBy: resolution.resolvedBy,
        reason: resolution.reason,
      });
    }
  }
  return {
    total: records.length,
    changed: changes.length,
    unchanged: records.length - changes.length,
    changes,
  };
}
