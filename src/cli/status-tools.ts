/**
 * The status tools `aipp mcp` serves beside the council (Task 117), so an
 * agent can look at its headroom before it starts a long job:
 *
 * - `quota_status`: the budget and the subscription windows with their
 *   forecast, as `aipp quota status` prints them.
 * - `budget_status`: booked spend and open liability, as
 *   `aipp budget status` prints them.
 * - `route_explain`: where a request for a model would go and why, as
 *   `aipp policy explain` prints it.
 *
 * Each tool runs the command of that name inside this process and hands
 * back what it printed, so a tool and its command cannot disagree. All
 * three only read: the configuration and the files in the data directory.
 * They send nothing to a provider, cost nothing, and work while the
 * gateway is stopped. None of them returns request content.
 */

import {
  McpInvalidArguments,
  type McpTool,
  type McpToolResult,
} from '../council/mcp.js';
import { cmdBudget, cmdQuota } from './commands/budget.js';
import { cmdPolicyExplain } from './commands/policy.js';
import type { CliIO } from './shared.js';

/** No arguments, and none accepted. */
const NO_ARGUMENTS = {
  type: 'object',
  properties: {},
  additionalProperties: false,
} as const;

/** What every status tool is: it reads local state and nothing else. */
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/** The surfaces `route_explain` knows, as `aipp policy explain` names them. */
export const EXPLAIN_SURFACES = ['messages', 'responses', 'chat'] as const;

/** The longest model name and prompt `route_explain` takes. */
export const MAX_MODEL_CHARS = 200;
export const MAX_EXPLAIN_PROMPT_CHARS = 20_000;

export const QUOTA_STATUS_TOOL = {
  name: 'quota_status',
  title: 'Quota status',
  description:
    'How much headroom is left: the subscription windows (percent used, ' +
    'time to reset, and whether a window is projected to run out) and the ' +
    'spend budget (booked, open liability, headroom). Read-only, free and ' +
    'fast. Check it before a long job.',
  inputSchema: NO_ARGUMENTS,
  annotations: READ_ONLY,
} as const;

export const BUDGET_STATUS_TOOL = {
  name: 'budget_status',
  title: 'Budget status',
  description:
    'Spend booked and still open against the budget for this hour, today ' +
    'and this month, and the open reservations. Read-only, free and fast.',
  inputSchema: NO_ARGUMENTS,
  annotations: READ_ONLY,
} as const;

export const ROUTE_EXPLAIN_TOOL = {
  name: 'route_explain',
  title: 'Explain a route',
  description:
    'Where a request for a model would be sent and why: the provider and ' +
    'model chosen, the fallbacks, what was excluded, and the budget ' +
    'admission. Nothing is sent to a provider. Read-only, free and fast.',
  inputSchema: {
    type: 'object',
    properties: {
      model: {
        type: 'string',
        description: 'The model or alias a client would ask for.',
      },
      surface: {
        type: 'string',
        enum: [...EXPLAIN_SURFACES],
        description:
          'The API the client speaks: messages (Anthropic, the default), ' +
          'responses or chat (OpenAI).',
      },
      prompt: {
        type: 'string',
        description:
          'A sample of the request text, for routing that depends on ' +
          'difficulty. Optional.',
      },
    },
    required: ['model'],
    additionalProperties: false,
  },
  annotations: READ_ONLY,
} as const;

/**
 * Run a command and hand back what it printed. A command that printed a
 * report gives that report, whatever its exit code (`aipp quota status`
 * exits 1 while a call is unresolved, and the report says which). A
 * command that printed only errors gives those, marked as a failure.
 */
async function captured(
  run: (io: CliIO) => number | Promise<number>,
): Promise<McpToolResult> {
  const out: string[] = [];
  const err: string[] = [];
  await run({ out: (line) => out.push(line), err: (line) => err.push(line) });
  return out.length > 0
    ? { text: out.join('\n'), isError: false }
    : { text: err.join('\n') || 'no output', isError: true };
}

/** Reject anything but an object with only the named keys. */
function argumentsObject(
  raw: unknown,
  allowed: readonly string[],
): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new McpInvalidArguments('arguments must be an object');
  }
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      throw new McpInvalidArguments(`unknown argument: ${key}`);
    }
  }
  return raw as Record<string, unknown>;
}

/** The checked arguments of a `route_explain` call. */
export function explainArguments(raw: unknown): {
  model: string;
  surface: (typeof EXPLAIN_SURFACES)[number];
  prompt?: string;
} {
  const a = argumentsObject(raw, ['model', 'surface', 'prompt']);
  const model = typeof a.model === 'string' ? a.model.trim() : '';
  // A name is handed to the command as an argument: it must not read as
  // an option, and no real model name starts with a dash.
  if (model === '' || model.length > MAX_MODEL_CHARS || model.startsWith('-')) {
    throw new McpInvalidArguments(
      `model must be a model name of at most ${MAX_MODEL_CHARS} characters`,
    );
  }
  const surface = a.surface ?? 'messages';
  if (!(EXPLAIN_SURFACES as readonly unknown[]).includes(surface)) {
    throw new McpInvalidArguments(
      `surface must be one of: ${EXPLAIN_SURFACES.join(', ')}`,
    );
  }
  if (
    a.prompt !== undefined &&
    (typeof a.prompt !== 'string' || a.prompt.length > MAX_EXPLAIN_PROMPT_CHARS)
  ) {
    throw new McpInvalidArguments(
      `prompt must be text of at most ${MAX_EXPLAIN_PROMPT_CHARS} characters`,
    );
  }
  return {
    model,
    surface: surface as (typeof EXPLAIN_SURFACES)[number],
    ...(typeof a.prompt === 'string' && a.prompt !== ''
      ? { prompt: a.prompt }
      : {}),
  };
}

/**
 * The status tools for a configuration file.
 *
 * @param file The configuration file the commands read.
 */
export function statusTools(file: string): McpTool[] {
  return [
    {
      definition: QUOTA_STATUS_TOOL,
      call: (raw) => {
        argumentsObject(raw, []);
        return captured((io) => cmdQuota(['status'], io, file));
      },
    },
    {
      definition: BUDGET_STATUS_TOOL,
      call: (raw) => {
        argumentsObject(raw, []);
        return captured((io) => cmdBudget(['status'], io));
      },
    },
    {
      definition: ROUTE_EXPLAIN_TOOL,
      call: (raw) => {
        const { model, surface, prompt } = explainArguments(raw);
        return captured((io) =>
          cmdPolicyExplain(
            [
              'explain',
              model,
              '--surface',
              surface,
              ...(prompt !== undefined ? ['--prompt', prompt] : []),
            ],
            io,
            file,
          ),
        );
      },
    },
  ];
}
