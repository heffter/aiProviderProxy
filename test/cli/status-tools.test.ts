/** The read-only status tools of `aipp mcp` (Task 117). */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  COUNCIL_TOOL,
  handleMcpMessage,
  McpInvalidArguments,
  type McpServerDeps,
  type McpTool,
} from '../../src/council/mcp.js';
import {
  BUDGET_STATUS_TOOL,
  explainArguments,
  MAX_EXPLAIN_PROMPT_CHARS,
  MAX_MODEL_CHARS,
  QUOTA_STATUS_TOOL,
  ROUTE_EXPLAIN_TOOL,
  statusTools,
} from '../../src/cli/status-tools.js';
import { runCli } from '../../src/cli/cli.js';
import { dataFile } from '../../src/ops/trackers/paths.js';

const rpc = (id: number, method: string, params?: unknown) =>
  JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });

const parse = (line: string | undefined) =>
  JSON.parse(line ?? 'null') as {
    id: number | null;
    result?: {
      tools?: Array<{ name: string }>;
      content?: Array<{ type: string; text: string }>;
      isError?: boolean;
    };
    error?: { code: number; message: string };
  };

describe('further tools in the MCP server', () => {
  const tool = (name: string, call: McpTool['call']): McpTool => ({
    definition: {
      name,
      title: name,
      description: name,
      inputSchema: { type: 'object' },
    },
    call,
  });
  const deps = (tools: McpTool[]): McpServerDeps => ({
    version: '9.9.9',
    council: () => Promise.reject(new Error('the council was not asked')),
    tools,
  });

  it('lists them after the council, in order', async () => {
    const d = deps([
      tool('b', () => Promise.resolve({ text: '', isError: false })),
      tool('a', () => Promise.resolve({ text: '', isError: false })),
    ]);
    const res = parse(await handleMcpMessage(rpc(1, 'tools/list'), d));
    expect(res.result?.tools?.map((t) => t.name)).toEqual([
      'council',
      'b',
      'a',
    ]);
    expect(res.result?.tools?.[0]).toEqual(COUNCIL_TOOL);
  });

  it('calls the named tool with its arguments and returns its text', async () => {
    const seen: unknown[] = [];
    const d = deps([
      tool('echo', (args) => {
        seen.push(args);
        return Promise.resolve({ text: 'pong', isError: false });
      }),
    ]);
    const res = parse(
      await handleMcpMessage(
        rpc(2, 'tools/call', { name: 'echo', arguments: { a: 1 } }),
        d,
      ),
    );
    expect(seen).toEqual([{ a: 1 }]);
    expect(res.result).toEqual({
      content: [{ type: 'text', text: 'pong' }],
      isError: false,
    });
  });

  it('passes on a failure the tool reports', async () => {
    const d = deps([
      tool('t', () => Promise.resolve({ text: 'error: no', isError: true })),
    ]);
    const res = parse(
      await handleMcpMessage(rpc(3, 'tools/call', { name: 't' }), d),
    );
    expect(res.result?.isError).toBe(true);
    expect(res.result?.content?.[0].text).toBe('error: no');
  });

  it('answers unusable arguments with a protocol error', async () => {
    const d = deps([
      tool('t', () => {
        throw new McpInvalidArguments('unknown argument: x');
      }),
    ]);
    const res = parse(
      await handleMcpMessage(rpc(4, 'tools/call', { name: 't' }), d),
    );
    expect(res.error).toEqual({ code: -32602, message: 'unknown argument: x' });
  });

  it('turns a tool that breaks into a result the model can read', async () => {
    const d = deps([tool('t', () => Promise.reject(new Error('disk gone')))]);
    const res = parse(
      await handleMcpMessage(rpc(5, 'tools/call', { name: 't' }), d),
    );
    expect(res.result).toEqual({
      content: [{ type: 'text', text: 't failed: disk gone' }],
      isError: true,
    });
  });

  it('still refuses a tool nobody has', async () => {
    const res = parse(
      await handleMcpMessage(rpc(6, 'tools/call', { name: 'nope' }), deps([])),
    );
    expect(res.error?.code).toBe(-32602);
    expect(res.error?.message).toBe('unknown tool: nope');
  });
});

describe('explainArguments', () => {
  it('takes a model, with messages as the surface', () => {
    expect(explainArguments({ model: ' claude-sonnet-4-5 ' })).toEqual({
      model: 'claude-sonnet-4-5',
      surface: 'messages',
    });
    expect(
      explainArguments({ model: 'gpt-4o', surface: 'chat', prompt: 'hi' }),
    ).toEqual({ model: 'gpt-4o', surface: 'chat', prompt: 'hi' });
  });

  it('refuses what it cannot use', () => {
    const bad: unknown[] = [
      null,
      'x',
      [],
      {},
      { model: '' },
      { model: 7 },
      { model: '--body' },
      { model: '-x' },
      { model: 'x'.repeat(MAX_MODEL_CHARS + 1) },
      { model: 'm', surface: 'smtp' },
      { model: 'm', prompt: 5 },
      { model: 'm', prompt: 'p'.repeat(MAX_EXPLAIN_PROMPT_CHARS + 1) },
      { model: 'm', body: 'C:/secret.json' },
      { model: 'm', header: 'x=y' },
    ];
    for (const raw of bad) {
      expect(() => explainArguments(raw), JSON.stringify(raw)).toThrow(
        McpInvalidArguments,
      );
    }
    expect(() =>
      explainArguments({ model: 'x'.repeat(MAX_MODEL_CHARS) }),
    ).not.toThrow();
  });
});

describe('the status tools', () => {
  let dir: string;
  let file: string;
  const saved: Record<string, string | undefined> = {};
  const byName = (name: string) => {
    const tool = statusTools(file).find((t) => t.definition.name === name);
    if (!tool) {
      throw new Error(`no tool ${name}`);
    }
    return tool;
  };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aipp-status-tools-'));
    file = join(dir, 'config.json');
    for (const k of ['AIPP_HOME', 'AIPP_CONFIG_PATH', 'ANTHROPIC_API_KEY']) {
      saved[k] = process.env[k];
    }
    process.env.AIPP_HOME = dir;
    delete process.env.AIPP_CONFIG_PATH;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-test';
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('a status tool used the network'))),
    );
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  it('are three, described as read-only, with closed argument lists', () => {
    const tools = statusTools(file);
    expect(tools.map((t) => t.definition)).toEqual([
      QUOTA_STATUS_TOOL,
      BUDGET_STATUS_TOOL,
      ROUTE_EXPLAIN_TOOL,
    ]);
    for (const { definition } of tools) {
      expect(definition.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      });
      expect(definition.inputSchema.additionalProperties).toBe(false);
      expect(definition.description.length).toBeLessThan(320);
    }
    expect(ROUTE_EXPLAIN_TOOL.inputSchema.required).toEqual(['model']);
    // No way to name a file or a header.
    expect(Object.keys(ROUTE_EXPLAIN_TOOL.inputSchema.properties)).toEqual([
      'model',
      'surface',
      'prompt',
    ]);
  });

  it('quota_status gives the budget and the windows with their forecast', async () => {
    const now = Date.now();
    const windows = dataFile('subscription-windows.json');
    mkdirSync(dirname(windows), { recursive: true });
    writeFileSync(
      windows,
      JSON.stringify({
        snapshots: [
          {
            account: 'abcdef0123456789',
            observedAt: now,
            status: 'allowed',
            windows: [
              {
                window: '7d',
                utilization: 0.91,
                resetsAt: now + 3 * 86_400_000,
              },
            ],
          },
        ],
        fired: [],
      }),
    );
    const result = await byName('quota_status').call({});
    expect(result.isError).toBe(false);
    expect(result.text).toContain('headroom');
    expect(result.text).toContain('Subscription windows:');
    expect(result.text).toMatch(/7d {4}91% .*runs out in about 16h \d+m/);
    // The account is shown by the start of its fingerprint only.
    expect(result.text).not.toContain('abcdef0123456789');
  });

  it('budget_status gives booked spend and open liability', async () => {
    const result = await byName('budget_status').call({});
    expect(result.isError).toBe(false);
    expect(result.text).toContain('today: booked $0.0000');
    expect(result.text).toContain('open reservations: 0');
  });

  it('route_explain says where a model would go', async () => {
    const result = await byName('route_explain').call({
      model: 'claude-sonnet-4-5',
    });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('anthropic');
    expect(result.text).toContain('claude-sonnet-4-5');
  });

  it('route_explain reports a model it does not know as a failure', async () => {
    const result = await byName('route_explain').call({
      model: 'no-such-model',
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('unknown model "no-such-model"');
  });

  it('report a configuration that does not load as a failure', async () => {
    writeFileSync(file, '{ not json');
    for (const [name, args] of [
      ['quota_status', {}],
      ['route_explain', { model: 'claude-sonnet-4-5' }],
    ] as const) {
      const result = await byName(name).call(args);
      expect(result.isError, name).toBe(true);
      expect(result.text, name).toContain('error:');
    }
  });

  it('take no arguments they do not know', async () => {
    for (const name of ['quota_status', 'budget_status']) {
      expect(() => byName(name).call({ verbose: true }), name).toThrow(
        McpInvalidArguments,
      );
    }
    expect(() => byName('route_explain').call({ model: '--body' })).toThrow(
      McpInvalidArguments,
    );
  });

  it('use no network and write nothing', async () => {
    await byName('quota_status').call({});
    await byName('budget_status').call({});
    await byName('route_explain').call({ model: 'claude-sonnet-4-5' });
    expect(fetch).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([]);
    expect(existsSync(dataFile('budget.db'))).toBe(false);
  });

  it('are served by aipp mcp beside the council', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on('data', (c: Buffer) => chunks.push(c.toString()));
    input.end(
      `${rpc(1, 'tools/list')}\n${rpc(2, 'tools/call', { name: 'budget_status', arguments: {} })}\n`,
    );
    const code = await runCli(['mcp'], {
      io: { out: () => undefined, err: () => undefined },
      configFile: file,
      mcp: {
        input,
        output,
        env: {} as NodeJS.ProcessEnv,
        fetchImpl: (() =>
          Promise.reject(new Error('the gateway was asked'))) as typeof fetch,
      },
    });
    expect(code).toBe(0);
    const answers = chunks
      .join('')
      .split('\n')
      .filter(Boolean)
      .map((l) => parse(l));
    const list = answers.find((a) => a.id === 1);
    expect(list?.result?.tools?.map((t) => t.name)).toEqual([
      'council',
      'quota_status',
      'budget_status',
      'route_explain',
    ]);
    const call = answers.find((a) => a.id === 2);
    expect(call?.result?.isError).toBe(false);
    expect(call?.result?.content?.[0].text).toContain('today: booked');
  });
});
