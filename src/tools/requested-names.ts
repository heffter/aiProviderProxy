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

/** Types that only say how a tool is described, not what it does. */
const PLAIN_TYPES: ReadonlySet<unknown> = new Set([
  'function',
  'custom',
  'mcp_toolset',
]);

/**
 * The type of a tool whose name does not go with it, else undefined. A tool
 * Anthropic defines has a dated type and a fixed name: `bash_20250124` is
 * `bash`, and the text editor is `str_replace_editor` or
 * `str_replace_based_edit_tool`.
 */
function hiddenType(tool: Json): string | undefined {
  const type = named(tool.type);
  const name = named(tool.name);
  if (type === undefined || name === undefined || PLAIN_TYPES.has(type)) {
    return undefined;
  }
  const kind = type.replace(/_\d{8}$/, '');
  return kind === name ||
    (kind === 'text_editor' && name.startsWith('str_replace_'))
    ? undefined
    : type;
}

/**
 * The policy names of one tool: every name it carries, `mcp:<server>` for the
 * tools of an MCP server, else its type (`local_shell`).
 *
 * All of them, not the one its surface reads (Task 145): the formats keep the
 * name in different places, and a tool that is `Bash` in one and `Read` in
 * another would be ruled on as the harmless one and offered as the other. The
 * same goes for a type that is a tool of its own, such as `local_shell`. An
 * ordinary tool has a single name.
 */
export function toolPolicyNames(tool: unknown): string[] {
  const t = object(tool);
  const names = [
    t.type === 'mcp_toolset' ? mcpName(t.mcp_server_name) : undefined,
    named(object(t.function).name),
    named(object(t.custom).name),
    named(t.name),
    hiddenType(t),
  ].filter((name) => name !== undefined);
  return names.length > 0
    ? [...new Set(names)]
    : [named(t.type) ?? UNNAMED_TOOL];
}

/** Whether the policy allowed a tool under every name it carries. */
export function toolAllowed(
  tool: unknown,
  allowed: ReadonlySet<string>,
): boolean {
  return toolPolicyNames(tool).every((name) => allowed.has(name));
}

/** The request fields that offer tools, and how their entries are named. */
const FIELDS: ReadonlyArray<[string, (entry: unknown) => string[]]> = [
  ['tools', toolPolicyNames],
  ['functions', toolPolicyNames],
  ['mcp_servers', (server) => [mcpName(object(server).name)]],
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
  for (const [field, namesOf] of FIELDS) {
    const entries = object(raw)[field];
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (!isHosted(entry, responses)) {
        namesOf(entry).forEach((name) => names.add(name));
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
  for (const [field, namesOf] of FIELDS) {
    const entries = body[field];
    if (Array.isArray(entries)) {
      body[field] = entries.filter(
        (entry) =>
          isHosted(entry, responses) ||
          namesOf(entry).every((name) => allowed.has(name)),
      );
    }
  }
}
