/**
 * Task 112: the tool policy is chosen by the gateway's configuration, a
 * pack's `defaultPolicy` counts, and the built-in packs know the names
 * real clients send.
 */

import { describe, it, expect } from 'vitest';
import {
  ToolAuthorizer,
  decideToolEnforcement,
  extractToolContext,
  toolNameMatches,
  type ToolAuthorizerConfig,
  type ToolPack,
} from '../../src/tools/authorization.js';
import { configSchema } from '../../src/config/schema.js';

const authz = (over: Partial<ToolAuthorizerConfig> = {}) =>
  new ToolAuthorizer({ enabled: true, ...over });

const decide = (
  authorizer: ToolAuthorizer,
  tools: string[],
  headers: Record<string, string> = {},
  surface?: 'anthropic_messages' | 'openai_responses' | 'openai_chat',
) => decideToolEnforcement(authorizer, headers, 's', tools, surface);

describe('who chooses the policy', () => {
  it('does not let the request choose its pack or agent', () => {
    const a = authz({
      agents: {
        admin: { allowPacks: ['code'], denyPacks: [], toolOverrides: {} },
      },
    });
    const d = decide(a, ['Bash'], {
      'x-task-type': 'code',
      'x-agent-id': 'admin',
    });
    expect(d.action).toBe('reject');
    const ctx = extractToolContext(
      { 'x-task-type': 'code', 'x-agent-id': 'admin' },
      's',
      ['Bash'],
      a,
    );
    expect(ctx).toMatchObject({ activePacks: [], taskType: undefined });
    expect(ctx.agentId).toBeUndefined();
  });

  it('uses the packs the configuration makes active', () => {
    const a = authz({ activePacks: ['code'] });
    expect(decide(a, ['Bash', 'Edit']).action).toBe('allow');
    const mixed = decide(a, ['Bash', 'WebSearch']);
    expect(mixed.action).toBe('strip');
    expect(mixed.result.denied).toEqual(['WebSearch']);
  });

  it('uses a surface entry in place of the general selection', () => {
    const a = authz({
      activePacks: ['code'],
      surfaces: {
        openai_chat: { packs: ['search'] },
        openai_responses: { packs: [] },
      },
    });
    expect(decide(a, ['Bash'], {}, 'anthropic_messages').action).toBe('allow');
    expect(decide(a, ['Bash'], {}, 'openai_chat').action).toBe('reject');
    expect(decide(a, ['web_search'], {}, 'openai_chat').action).toBe('allow');
    expect(decide(a, ['Bash'], {}, 'openai_responses').action).toBe('reject');
  });

  it('applies the agent entry the configuration names', () => {
    const agents = {
      careful: {
        allowPacks: ['search'],
        denyPacks: [],
        toolOverrides: { Bash: 'deny' as const, Deploy: 'allow' as const },
      },
    };
    const a = authz({ activePacks: ['code'], agent: 'careful', agents });
    const d = decide(a, ['Bash', 'Edit', 'WebFetch', 'Deploy']);
    expect(d.result.allowed).toEqual(['Edit', 'WebFetch', 'Deploy']);
    expect(d.result.denied).toEqual(['Bash']);
    // A surface may name another agent entry, or keep the general one.
    const perSurface = authz({
      activePacks: ['code'],
      agents,
      surfaces: { openai_chat: { agent: 'careful' } },
    });
    expect(decide(perSurface, ['Bash'], {}, 'openai_chat').action).toBe(
      'reject',
    );
    expect(decide(perSurface, ['Bash'], {}, 'anthropic_messages').action).toBe(
      'allow',
    );
  });

  it('adds the header pack to the configured ones when headers are trusted', () => {
    const a = authz({ activePacks: ['code'], trustClientHeaders: true });
    const d = decide(a, ['Bash', 'web_search'], { 'x-task-type': 'search' });
    expect(d.action).toBe('allow');
    expect(a.readsClientHeaders()).toBe(true);
    expect(authz().readsClientHeaders()).toBe(false);
  });

  it('puts the entry of a local key first, field by field (Task 137)', () => {
    const agents = {
      careful: {
        allowPacks: [],
        denyPacks: [],
        toolOverrides: { Bash: 'deny' as const },
      },
    };
    const a = authz({
      activePacks: ['code'],
      agents,
      surfaces: { openai_chat: { packs: ['code', 'search'] } },
      clients: {
        script: { packs: ['search'] },
        nothing: { packs: [] },
        reviewer: { agent: 'careful' },
      },
    });
    const allowed = (client: string | undefined, tools: string[]) =>
      decideToolEnforcement(a, {}, 's', tools, 'openai_chat', client).result
        .allowed;
    const tools = ['Bash', 'Edit', 'web_search'];
    expect(allowed('script', tools)).toEqual(['web_search']);
    expect(allowed('nothing', tools)).toEqual([]);
    // Only the agent entry is the key's own; the packs are the surface's.
    expect(allowed('reviewer', tools)).toEqual(['Edit', 'web_search']);
    // No key, or a key without an entry: the surface decides.
    expect(allowed(undefined, tools)).toEqual(tools);
    expect(allowed('other', tools)).toEqual(tools);
    expect(allowed('constructor', tools)).toEqual(tools);
  });

  it('reads no header of a client whose key has an entry (Task 137)', () => {
    const a = authz({
      trustClientHeaders: true,
      agents: {
        all: {
          allowPacks: ['code'],
          denyPacks: [],
          toolOverrides: { Bash: 'allow' as const },
        },
      },
      clients: { script: { packs: ['search'] } },
    });
    const headers = { 'x-task-type': 'code', 'x-agent-id': 'all' };
    const act = (client?: string) =>
      decideToolEnforcement(a, headers, 's', ['Bash'], undefined, client)
        .action;
    expect(act('script')).toBe('reject');
    expect(act('other')).toBe('allow');
    expect(act()).toBe('allow');
  });

  it('reports a key entry that names what does not exist (Task 137)', () => {
    expect(
      authz({
        activePacks: ['code'],
        clients: { script: { packs: ['none'], agent: 'nobody' } },
      }).configProblems(),
    ).toEqual([
      'tools.clients.script: there is no tool pack "none"',
      'tools.clients.script: there is no tools.agents entry "nobody"',
    ]);
  });
});

describe('tool names', () => {
  it('compares without regard to case and understands a trailing star', () => {
    expect(toolNameMatches('bash', 'Bash')).toBe(true);
    expect(toolNameMatches('WebSearch', 'websearch')).toBe(true);
    expect(toolNameMatches('bash', 'bash2')).toBe(false);
    expect(toolNameMatches('mcp__github__*', 'mcp__github__create_issue')).toBe(
      true,
    );
    expect(toolNameMatches('mcp__github__*', 'mcp__gitlab__x')).toBe(false);
    expect(toolNameMatches('*', 'anything')).toBe(true);
  });

  it('allows what Claude Code and Codex send in the code pack', () => {
    const a = authz({ activePacks: ['code'] });
    const claudeCode = [
      'Bash',
      'Read',
      'Edit',
      'MultiEdit',
      'Write',
      'NotebookEdit',
      'Glob',
      'Grep',
      'TodoWrite',
    ];
    expect(decide(a, claudeCode).result.denied).toEqual([]);
    expect(
      decide(a, ['shell', 'apply_patch', 'update_plan']).result.denied,
    ).toEqual([]);
    // Web access is a pack of its own.
    expect(decide(a, ['WebSearch', 'WebFetch']).action).toBe('reject');
    expect(
      decide(authz({ activePacks: ['search'] }), ['WebSearch', 'WebFetch'])
        .action,
    ).toBe('allow');
  });

  it('keeps writing and running out of the read-only pack', () => {
    const d = decide(authz({ activePacks: ['read-only'] }), [
      'Read',
      'Grep',
      'Glob',
      'Edit',
      'Bash',
    ]);
    expect(d.result.allowed).toEqual(['Read', 'Grep', 'Glob']);
    expect(d.result.denied).toEqual(['Edit', 'Bash']);
  });

  it('matches a custom pack entry with a star', () => {
    const pack: ToolPack = {
      name: 'github',
      description: 'GitHub MCP tools',
      version: '1',
      defaultPolicy: 'deny',
      tools: [{ name: 'mcp__github__*', policy: 'allow' }],
    };
    const a = authz({ packs: [pack], activePacks: ['github'] });
    expect(
      decide(a, ['mcp__github__list_prs', 'mcp__slack__post']).result,
    ).toMatchObject({
      allowed: ['mcp__github__list_prs'],
      denied: ['mcp__slack__post'],
    });
  });
});

describe('a pack that allows what it does not list', () => {
  const open: ToolPack = {
    name: 'open',
    description: 'Everything but the shell',
    version: '1',
    defaultPolicy: 'allow',
    tools: [
      { name: 'Bash', policy: 'deny' },
      { name: 'Edit', policy: 'inherit' },
    ],
  };

  it('allows an unlisted tool and still denies the listed one', () => {
    const a = authz({ packs: [open], activePacks: ['open'] });
    const d = decide(a, ['SomethingNew', 'Bash', 'Edit']);
    expect(d.result.allowed).toEqual(['SomethingNew', 'Edit']);
    expect(d.result.denied).toEqual(['Bash']);
  });

  it('does not allow an unlisted tool when every active pack denies by default', () => {
    const closed: ToolPack = { ...open, name: 'closed', defaultPolicy: 'deny' };
    const a = authz({ packs: [closed], activePacks: ['closed'] });
    expect(decide(a, ['SomethingNew', 'Edit']).action).toBe('reject');
  });

  it('never overrides the deny list', () => {
    const a = authz({
      packs: [open],
      activePacks: ['open'],
      denyList: ['mcp__*', 'somethingnew'],
    });
    const d = decide(a, ['SomethingNew', 'mcp__x__y', 'Other']);
    expect(d.result.allowed).toEqual(['Other']);
  });
});

describe('configProblems', () => {
  it('says nothing when enforcement is off or the selection can work', () => {
    expect(new ToolAuthorizer({ enabled: false }).configProblems()).toEqual([]);
    expect(authz({ activePacks: ['code'] }).configProblems()).toEqual([]);
  });

  it('names a pack and an agent entry that do not exist', () => {
    const problems = authz({
      activePacks: ['code', 'cod'],
      agent: 'nobody',
      surfaces: { openai_chat: { packs: ['serch'] } },
    }).configProblems();
    expect(problems).toContain('tools: there is no tool pack "cod"');
    expect(problems).toContain(
      'tools: there is no tools.agents entry "nobody"',
    );
    expect(problems).toContain(
      'tools.surfaces.openai_chat: there is no tool pack "serch"',
    );
  });

  it('says where every request with tools would be refused', () => {
    expect(authz().configProblems()).toEqual([
      'tools.enabled is on but no tool is allowed on anthropic_messages, openai_responses, openai_chat: every request there that offers tools is refused (set tools.activePacks)',
    ]);
    expect(
      authz({
        activePacks: ['code'],
        surfaces: { openai_chat: { packs: [] } },
      }).configProblems(),
    ).toEqual([
      'tools.enabled is on but no tool is allowed on openai_chat: every request there that offers tools is refused (set tools.activePacks)',
    ]);
    // With trusted headers a request may bring its own pack.
    expect(authz({ trustClientHeaders: true }).configProblems()).toEqual([]);
  });
});

describe('the tools config', () => {
  it('defaults to no pack and untrusted headers', () => {
    const tools = configSchema.parse({}).tools;
    expect(tools).toMatchObject({
      enabled: false,
      activePacks: [],
      trustClientHeaders: false,
      surfaces: {},
    });
  });

  it('refuses a surface it does not know', () => {
    expect(
      configSchema.safeParse({
        tools: { surfaces: { gemini: { packs: ['code'] } } },
      }).success,
    ).toBe(false);
    expect(
      configSchema.safeParse({
        tools: { surfaces: { openai_chat: { packs: ['code'] } } },
      }).success,
    ).toBe(true);
  });
});
