/**
 * The names the tool policy is asked about (Task 142).
 *
 * The policy names tools. A request can offer the model something to act
 * with that is no plain named function: a custom tool, a shell, a legacy
 * `functions` entry, or an MCP server the provider connects to. Each gets a
 * name here, so that none passes only because the policy was never asked.
 */

import { CLIENT_TOOL_TYPES } from '../protocols/openai-responses/index.js';

/** The name of an entry that carries nothing to name it by. */
export const UNNAMED_TOOL = 'unnamed';

type Json = Record<string, unknown>;

const object = (value: unknown): Json =>
  typeof value === 'object' && value !== null ? (value as Json) : {};

const named = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

/** An MCP server's policy name. */
const mcpName = (name: unknown): string => `mcp:${named(name) ?? UNNAMED_TOOL}`;

/**
 * The policy name of one tool: its own name, `mcp:<server>` for the tools of
 * an MCP server, else its type (`local_shell`).
 */
export function toolPolicyName(tool: unknown): string {
  const t = object(tool);
  if (t.type === 'mcp_toolset') {
    return mcpName(t.mcp_server_name);
  }
  return (
    named(object(t.function).name) ??
    named(object(t.custom).name) ??
    named(t.name) ??
    named(t.type) ??
    UNNAMED_TOOL
  );
}

/** The request fields that offer tools, and how their entries are named. */
const FIELDS: ReadonlyArray<[string, (entry: unknown) => string]> = [
  ['tools', toolPolicyName],
  ['functions', toolPolicyName],
  ['mcp_servers', (server) => mcpName(object(server).name)],
];

/**
 * Whether an entry is ruled on elsewhere: a tool OpenAI hosts passes only
 * when `protocols.openaiResponses.allowedHostedTools` lists it.
 */
function isHosted(entry: unknown, responses: boolean): boolean {
  const { type } = object(entry);
  return (
    responses && type !== 'function' && !CLIENT_TOOL_TYPES.has(String(type))
  );
}

/** Every policy name in a request body, each once. */
export function requestedToolNames(raw: unknown, responses = false): string[] {
  const names = new Set<string>();
  for (const [field, nameOf] of FIELDS) {
    const entries = object(raw)[field];
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (!isHosted(entry, responses)) {
        names.add(nameOf(entry));
      }
    }
  }
  return [...names];
}

/** Take the entries the policy did not allow out of a request body. */
export function stripDenied(
  raw: unknown,
  allowed: ReadonlySet<string>,
  responses = false,
): void {
  const body = object(raw);
  for (const [field, nameOf] of FIELDS) {
    const entries = body[field];
    if (Array.isArray(entries)) {
      body[field] = entries.filter(
        (entry) => isHosted(entry, responses) || allowed.has(nameOf(entry)),
      );
    }
  }
}
