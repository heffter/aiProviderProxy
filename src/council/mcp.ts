/**
 * `aipp mcp`: a stdio MCP server with one tool, `council` (Task 74.3).
 *
 * Claude Code or Codex starts it as a local MCP server and calls `council`
 * for a plan, a review or a hard question; the answer comes back as the tool
 * result (the server-tool pattern of the plan, section 5). The council itself
 * runs inside the gateway (`POST /api/council`), so this process only relays.
 *
 * MCP's stdio transport is newline-delimited JSON-RPC 2.0. The few methods a
 * tool server needs (initialize, ping, tools/list, tools/call) are handled
 * here directly rather than through the MCP SDK, which would add a dependency
 * tree for about a hundred lines of protocol. Logs go to stderr only: stdout
 * carries protocol messages.
 */

import { LOCAL_KEY_HEADER } from '../clients/local-keys.js';
import { createLocalFetch } from '../net/local-fetch.js';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { CouncilResult } from './core.js';

/** Protocol revisions this server speaks; the first is preferred. */
export const MCP_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

/** The `council` tool as `tools/list` describes it. */
export const COUNCIL_TOOL = {
  name: 'council',
  title: 'LLM council',
  description:
    'Ask a council of models one hard, self-contained question: a plan, a ' +
    'design or code review, an architecture choice, a tricky bug. Several ' +
    'answers are written, ranked by judges from another model family, and ' +
    'synthesized into one. Slow (a minute or more) and paid per call, with a ' +
    'hard cost cap; do not use it for routine steps. Put all needed context ' +
    'in the question: the council sees nothing else.',
  inputSchema: {
    type: 'object',
    properties: {
      question: {
        type: 'string',
        description: 'The full question, with all context the council needs.',
      },
      project: {
        type: 'string',
        description:
          'Project name for data-region rules; defaults to AIPP_PROJECT.',
      },
      maxCostUsd: {
        type: 'number',
        description: 'A lower cost cap for this call, USD.',
      },
    },
    required: ['question'],
    additionalProperties: false,
  },
} as const;

/** Arguments of a `council` call, as relayed to the gateway. */
export interface CouncilToolArgs {
  question: string;
  project?: string;
  maxCostUsd?: number;
}

/** What a tool call gives back: text the model reads. */
export interface McpToolResult {
  text: string;
  /** True when the text is a failure message, not an answer. */
  isError: boolean;
}

/** Thrown by a tool for arguments it cannot use; the message is sent back. */
export class McpInvalidArguments extends Error {}

/** A tool served beside the council (Task 117). */
export interface McpTool {
  /** The tool as `tools/list` describes it. */
  definition: {
    name: string;
    title: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations?: Record<string, unknown>;
  };
  /**
   * Run the tool.
   * @throws {McpInvalidArguments} for arguments it cannot use.
   */
  call(args: unknown): Promise<McpToolResult>;
}

/** What the server needs: a way to run the council. */
export interface McpServerDeps {
  /** Resolves to the council's result, or rejects with a readable message. */
  council: (args: CouncilToolArgs) => Promise<CouncilResult>;
  version: string;
  /** Default project when the call names none (AIPP_PROJECT). */
  defaultProject?: string;
  /** Further tools, listed after the council in this order (Task 117). */
  tools?: readonly McpTool[];
}

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: unknown;
  params?: unknown;
}

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

function reply(id: JsonRpcId, result: unknown): string {
  return JSON.stringify({ jsonrpc: '2.0', id, result });
}

function fail(id: JsonRpcId, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } });
}

/** A short footer for the tool result: how the answer was made, and cost. */
export function councilFooter(r: CouncilResult): string {
  const how =
    r.source === 'chairman'
      ? 'synthesized by the chairman'
      : 'top-ranked answer';
  const agreement =
    r.agreement !== undefined
      ? `, judge agreement ${r.agreement.toFixed(2)}`
      : '';
  const cap = r.stoppedBy === 'cap' ? ', stopped early at the cost cap' : '';
  return (
    `[council: ${r.candidates.length} answers, ${r.rounds} round(s)` +
    `${agreement}, ${how}${cap}; $${r.costUsd.toFixed(4)}]`
  );
}

function toolArgs(
  raw: unknown,
  defaultProject: string | undefined,
): CouncilToolArgs | string {
  if (typeof raw !== 'object' || raw === null) {
    return 'arguments must be an object';
  }
  const a = raw as Record<string, unknown>;
  if (typeof a.question !== 'string' || a.question.trim() === '') {
    return 'question must be a non-empty string';
  }
  if (a.project !== undefined && typeof a.project !== 'string') {
    return 'project must be a string';
  }
  if (
    a.maxCostUsd !== undefined &&
    (typeof a.maxCostUsd !== 'number' || !(a.maxCostUsd > 0))
  ) {
    return 'maxCostUsd must be a positive number';
  }
  const project = (a.project as string | undefined) ?? defaultProject;
  return {
    question: a.question,
    ...(project ? { project } : {}),
    ...(a.maxCostUsd !== undefined
      ? { maxCostUsd: a.maxCostUsd as number }
      : {}),
  };
}

/**
 * Handle one JSON-RPC message; resolves to the response line, or undefined
 * for a notification (no `id`), which gets no response.
 */
export async function handleMcpMessage(
  line: string,
  deps: McpServerDeps,
): Promise<string | undefined> {
  let msg: JsonRpcRequest;
  try {
    msg = JSON.parse(line) as JsonRpcRequest;
  } catch {
    return fail(null, PARSE_ERROR, 'parse error');
  }
  if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) {
    return fail(null, INVALID_REQUEST, 'invalid request');
  }
  const isNotification = !('id' in msg);
  const id = msg.id ?? null;
  if (typeof msg.method !== 'string') {
    return isNotification
      ? undefined
      : fail(id, INVALID_REQUEST, 'invalid request');
  }
  if (isNotification) {
    // notifications/initialized, notifications/cancelled: nothing to answer.
    return undefined;
  }
  const params = (msg.params ?? {}) as Record<string, unknown>;
  switch (msg.method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      const version = (MCP_PROTOCOL_VERSIONS as readonly unknown[]).includes(
        asked,
      )
        ? (asked as string)
        : MCP_PROTOCOL_VERSIONS[0];
      return reply(id, {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'aiproviderproxy', version: deps.version },
      });
    }
    case 'ping':
      return reply(id, {});
    case 'tools/list':
      return reply(id, {
        tools: [COUNCIL_TOOL, ...(deps.tools ?? []).map((t) => t.definition)],
      });
    case 'tools/call': {
      const extra = (deps.tools ?? []).find(
        (t) => t.definition.name === params.name,
      );
      if (extra) {
        try {
          const result = await extra.call(params.arguments ?? {});
          return reply(id, {
            content: [{ type: 'text', text: result.text }],
            isError: result.isError,
          });
        } catch (err) {
          if (err instanceof McpInvalidArguments) {
            return fail(id, INVALID_PARAMS, err.message);
          }
          // As for the council: a failed call is a result the model reads.
          return reply(id, {
            content: [
              {
                type: 'text',
                text: `${extra.definition.name} failed: ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
            isError: true,
          });
        }
      }
      if (params.name !== COUNCIL_TOOL.name) {
        return fail(id, INVALID_PARAMS, `unknown tool: ${String(params.name)}`);
      }
      const args = toolArgs(params.arguments, deps.defaultProject);
      if (typeof args === 'string') {
        return fail(id, INVALID_PARAMS, args);
      }
      try {
        const result = await deps.council(args);
        return reply(id, {
          content: [
            {
              type: 'text',
              text: `${result.answer}\n\n${councilFooter(result)}`,
            },
          ],
          isError: false,
        });
      } catch (err) {
        // A failed call is a tool result the model can read, not a protocol
        // error.
        return reply(id, {
          content: [
            {
              type: 'text',
              text: `council failed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        });
      }
    }
    default:
      return fail(id, METHOD_NOT_FOUND, `method not found: ${msg.method}`);
  }
}

/**
 * Serve MCP over a pair of streams until the input ends. Calls run
 * concurrently; each response is written as one line when it is ready.
 */
export async function serveMcp(
  input: Readable,
  output: Writable,
  deps: McpServerDeps,
): Promise<void> {
  const pending = new Set<Promise<void>>();
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') {
      continue;
    }
    const task = handleMcpMessage(line, deps).then((out) => {
      if (out !== undefined) {
        output.write(`${out}\n`);
      }
    });
    pending.add(task);
    void task.finally(() => pending.delete(task));
  }
  await Promise.all(pending);
}

/** A council call relayed to the gateway's `POST /api/council`. */
export function gatewayCouncil(options: {
  baseUrl: string;
  token?: string;
  /** A local key, for a gateway that requires one. */
  localKey?: string;
  fetchImpl?: typeof fetch;
}): (args: CouncilToolArgs) => Promise<CouncilResult> {
  const doFetch = options.fetchImpl ?? createLocalFetch();
  return async (args) => {
    const res = await doFetch(`${options.baseUrl}/api/council`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(options.token ? { 'x-aipp-token': options.token } : {}),
        ...(options.localKey ? { [LOCAL_KEY_HEADER]: options.localKey } : {}),
      },
      body: JSON.stringify(args),
    });
    const text = await res.text();
    if (!res.ok) {
      let message = text;
      try {
        message = (JSON.parse(text) as { error?: string }).error ?? text;
      } catch {
        // not JSON: keep the text
      }
      throw new Error(`gateway answered HTTP ${res.status}: ${message}`);
    }
    return JSON.parse(text) as CouncilResult;
  };
}
