/**
 * `aipp mcp` (Task 74.3): the stdio MCP server and its relay to the gateway.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PassThrough } from 'node:stream';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  COUNCIL_TOOL,
  councilFooter,
  gatewayCouncil,
  handleMcpMessage,
  serveMcp,
  type CouncilToolArgs,
  type McpServerDeps,
} from '../../src/council/mcp.js';
import type { CouncilResult } from '../../src/council/core.js';
import { runCli } from '../../src/cli/cli.js';

const RESULT: CouncilResult = {
  answer: 'Shard by tenant id.',
  source: 'chairman',
  rounds: 1,
  agreement: 1,
  candidates: [
    { id: 0, model: 'm', meanRank: 1, rankings: 1 },
    { id: 1, model: 'm', meanRank: 2, rankings: 1 },
  ],
  stages: [],
  costUsd: 0.1234,
};

function deps(overrides: Partial<McpServerDeps> = {}) {
  const calls: CouncilToolArgs[] = [];
  const d: McpServerDeps = {
    version: '9.9.9',
    council: async (args) => {
      calls.push(args);
      return RESULT;
    },
    ...overrides,
  };
  return { d, calls };
}

const rpc = (id: number, method: string, params?: unknown) =>
  JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });

const parse = (line: string | undefined) =>
  JSON.parse(line ?? 'null') as {
    id: number | null;
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  };

describe('MCP messages', () => {
  it('negotiates the protocol version', async () => {
    const { d } = deps();
    const known = parse(
      await handleMcpMessage(
        rpc(1, 'initialize', { protocolVersion: '2025-03-26' }),
        d,
      ),
    );
    expect(known.result).toMatchObject({
      protocolVersion: '2025-03-26',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'aiproviderproxy', version: '9.9.9' },
    });
    const unknown = parse(
      await handleMcpMessage(
        rpc(2, 'initialize', { protocolVersion: '1999-01-01' }),
        d,
      ),
    );
    expect(unknown.result?.protocolVersion).toBe('2025-11-25');
  });

  it('lists the council tool', async () => {
    const { d } = deps();
    const res = parse(await handleMcpMessage(rpc(3, 'tools/list'), d));
    expect(res.result).toEqual({ tools: [COUNCIL_TOOL] });
    expect(COUNCIL_TOOL.inputSchema.required).toEqual(['question']);
  });

  it('answers a council call with the answer and a footer', async () => {
    const { d, calls } = deps({ defaultProject: 'aipp' });
    const res = parse(
      await handleMcpMessage(
        rpc(4, 'tools/call', {
          name: 'council',
          arguments: { question: 'How to shard?', maxCostUsd: 0.5 },
        }),
        d,
      ),
    );
    expect(calls).toEqual([
      { question: 'How to shard?', project: 'aipp', maxCostUsd: 0.5 },
    ]);
    expect(res.result?.isError).toBe(false);
    const text = (res.result?.content as Array<{ text: string }>)[0].text;
    expect(text).toContain('Shard by tenant id.');
    expect(text).toContain(
      '[council: 2 answers, 1 round(s), judge agreement 1.00',
    );
    expect(text).toContain('$0.1234]');
  });

  it('a call naming its project overrides the default', async () => {
    const { d, calls } = deps({ defaultProject: 'aipp' });
    await handleMcpMessage(
      rpc(5, 'tools/call', {
        name: 'council',
        arguments: { question: 'Q', project: 'other' },
      }),
      d,
    );
    expect(calls[0].project).toBe('other');
  });

  it('reports a failed council as a tool error the model can read', async () => {
    const { d } = deps({
      council: async () => {
        throw new Error('gateway answered HTTP 403: the council is off');
      },
    });
    const res = parse(
      await handleMcpMessage(
        rpc(6, 'tools/call', { name: 'council', arguments: { question: 'Q' } }),
        d,
      ),
    );
    expect(res.result?.isError).toBe(true);
    expect(JSON.stringify(res.result)).toContain('the council is off');
  });

  it('rejects bad calls with JSON-RPC errors', async () => {
    const { d, calls } = deps();
    const cases: Array<[string, number]> = [
      ['{not json', -32700],
      ['[1,2]', -32600],
      [rpc(7, 'resources/list'), -32601],
      [rpc(8, 'tools/call', { name: 'other', arguments: {} }), -32602],
      [
        rpc(9, 'tools/call', { name: 'council', arguments: { question: '' } }),
        -32602,
      ],
      [
        rpc(10, 'tools/call', {
          name: 'council',
          arguments: { question: 'Q', maxCostUsd: -1 },
        }),
        -32602,
      ],
    ];
    for (const [line, code] of cases) {
      expect(parse(await handleMcpMessage(line, d)).error?.code, line).toBe(
        code,
      );
    }
    expect(calls).toHaveLength(0);
  });

  it('answers ping and ignores notifications', async () => {
    const { d } = deps();
    expect(parse(await handleMcpMessage(rpc(11, 'ping'), d)).result).toEqual(
      {},
    );
    expect(
      await handleMcpMessage(
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        d,
      ),
    ).toBeUndefined();
  });

  it('footer says when the cap stopped the council', () => {
    expect(
      councilFooter({ ...RESULT, source: 'top-ranked', stoppedBy: 'cap' }),
    ).toContain('top-ranked answer, stopped early at the cost cap');
  });
});

describe('stdio serving', () => {
  it('serves newline-delimited JSON-RPC until the input ends', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on('data', (c: Buffer) => chunks.push(c.toString()));
    const { d } = deps();
    const done = serveMcp(input, output, d);
    input.write(`${rpc(1, 'initialize', {})}\n`);
    input.write('\n');
    input.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
    );
    input.write(`${rpc(2, 'tools/list')}\r\n`);
    input.end(
      `${rpc(3, 'tools/call', { name: 'council', arguments: { question: 'Q' } })}\n`,
    );
    await done;
    const lines = chunks
      .join('')
      .trim()
      .split('\n')
      .map((l) => parse(l));
    expect(lines.map((l) => l.id).sort()).toEqual([1, 2, 3]);
  });
});

describe('gateway relay', () => {
  it('posts to /api/council with the gateway token', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const council = gatewayCouncil({
      baseUrl: 'http://127.0.0.1:4100',
      token: 'gw-token',
      fetchImpl: (async (url: string, init: RequestInit) => {
        seen.push({ url, init });
        return new Response(JSON.stringify(RESULT), { status: 200 });
      }) as typeof fetch,
    });
    expect(await council({ question: 'Q', project: 'p' })).toEqual(RESULT);
    expect(seen[0].url).toBe('http://127.0.0.1:4100/api/council');
    expect(
      (seen[0].init.headers as Record<string, string>)['x-aipp-token'],
    ).toBe('gw-token');
    expect(JSON.parse(seen[0].init.body as string)).toEqual({
      question: 'Q',
      project: 'p',
    });
  });

  it('turns a gateway error into a readable message', async () => {
    const council = gatewayCouncil({
      baseUrl: 'http://x',
      fetchImpl: (async () =>
        new Response(JSON.stringify({ error: 'the council is off' }), {
          status: 403,
        })) as typeof fetch,
    });
    await expect(council({ question: 'Q' })).rejects.toThrow(
      'gateway answered HTTP 403: the council is off',
    );
  });
});

describe('aipp mcp', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'aipp-mcp-'));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('relays tool calls to the configured gateway port', async () => {
    mkdirSync(join(root, 'aipp'), { recursive: true });
    const configFile = join(root, 'aipp', 'config.json');
    writeFileSync(configFile, JSON.stringify({ server: { port: 4555 } }));
    const urls: string[] = [];
    const bodies: unknown[] = [];
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on('data', (c: Buffer) => chunks.push(c.toString()));
    input.end(
      `${rpc(1, 'tools/call', { name: 'council', arguments: { question: 'Q' } })}\n`,
    );
    const code = await runCli(['mcp'], {
      io: { out: () => undefined, err: () => undefined },
      configFile,
      mcp: {
        input,
        output,
        env: { AIPP_PROJECT: 'aipp' } as NodeJS.ProcessEnv,
        fetchImpl: (async (url: string, init: RequestInit) => {
          urls.push(url);
          bodies.push(JSON.parse(init.body as string));
          return new Response(JSON.stringify(RESULT), { status: 200 });
        }) as typeof fetch,
      },
    });
    expect(code).toBe(0);
    expect(urls).toEqual(['http://127.0.0.1:4555/api/council']);
    expect(bodies).toEqual([{ question: 'Q', project: 'aipp' }]);
    expect(chunks.join('')).toContain('Shard by tenant id.');
  });
});
