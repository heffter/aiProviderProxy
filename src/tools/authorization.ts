/**
 * Tool authorization (epic AIPP-6, subtask 6.6; FR-TOOLS-008).
 *
 * Deny-by-default tool routing with named scope packs, ported from the legacy
 * ToolRouter (src/tool-router.ts) but reshaped into a pure, injectable core with
 * no singletons, filesystem access, or rate-limit/schema machinery -- those are
 * separate concerns. This module owns only the authorization decision so it can
 * be shared by the Anthropic Messages surface (this epic) and the OpenAI and
 * passthrough surfaces (AIPP-7, AIPP-8).
 *
 * Authorization order (highest priority last wins):
 *   1. deny all (default when enabled)
 *   2. active packs: the tools they name, then, for a tool no active pack
 *      names, `allow` when an active pack's `defaultPolicy` is `allow`
 *   3. agent-level tool overrides
 *   4. explicit deny list (always wins)
 *
 * Which packs and which agent entry apply is decided by the gateway's
 * configuration (Task 112): `activePacks` and `agent`, the entry for the
 * client surface the request came in on, or the entry for the local key it
 * presented (Task 137). The `X-Task-Type` and
 * `X-Agent-Id` request headers are read only when `trustClientHeaders` is
 * set, because a header is written by the client the policy restricts.
 *
 * Tool names are compared without regard to case, and a pack entry may end
 * in `*` (`mcp__github__*`).
 *
 * EXPERIMENTAL. This layer limits which tools a request may offer the
 * model. It is not a sandbox: it cannot see what a tool does, and it
 * knows the client only by its local key, or by the surface it uses when
 * it presented none.
 */

/** Effective per-tool policy after resolution. */
export type ToolPolicy = 'allow' | 'deny';

/** A single tool entry within a pack. `inherit` defers to the pack default. */
export interface ToolEntry {
  name: string;
  policy: 'allow' | 'deny' | 'inherit';
  requiresConfirmation?: boolean;
}

/** A named tool pack: an allow/deny set with a default for unlisted tools. */
export interface ToolPack {
  name: string;
  description: string;
  tools: ToolEntry[];
  /** Policy applied to tools not listed in this pack. */
  defaultPolicy: ToolPolicy;
  version: string;
  /** True for the built-in packs. */
  builtIn?: boolean;
}

/** Per-agent pack additions/removals and explicit tool overrides. */
export interface AgentAuthConfig {
  allowPacks: string[];
  denyPacks: string[];
  toolOverrides: Record<string, ToolPolicy>;
}

/** The resolved authorization context for a single request. */
export interface ToolAuthContext {
  sessionId: string;
  agentId?: string;
  taskType?: string;
  activePacks: string[];
  denyList: string[];
  requestedTools: string[];
}

/** The outcome of evaluating requested tools against the active policy. */
export interface ToolAuthResult {
  /** Tools allowed by the active packs / overrides. */
  allowed: string[];
  /** Tools denied (not in any active pack, or explicitly denied). */
  denied: string[];
  /** Sanitized comma-separated denied list, safe for an HTTP response header. */
  deniedHeader: string;
  /** Allowed tools that require user confirmation before being called. */
  requireConfirmation: string[];
}

/** The client surfaces a request can come in on. */
export type ToolSurface =
  'anthropic_messages' | 'openai_responses' | 'openai_chat';

/** Which packs and agent entry apply to requests of one kind. */
export interface ToolSelection {
  /** Names of the packs that are active. */
  packs?: string[];
  /** Key of the `agents` entry that applies. */
  agent?: string;
}

/** Construction config for {@link ToolAuthorizer}. */
export interface ToolAuthorizerConfig {
  enabled: boolean;
  /** Packs active for every request, unless its surface has its own list. */
  activePacks?: string[];
  /** The `agents` entry that applies, unless the surface names another. */
  agent?: string;
  /** A selection per client surface; replaces the two fields above for it. */
  surfaces?: Partial<Record<ToolSurface, ToolSelection>>;
  /**
   * A selection per local-key label (Task 137); goes before the surface's.
   * The request headers have no say for a key listed here.
   */
  clients?: Record<string, ToolSelection>;
  /**
   * Also read `X-Task-Type` (a pack) and `X-Agent-Id` (an agent entry)
   * from the request. Off by default: the client would choose its own
   * policy.
   */
  trustClientHeaders?: boolean;
  /** Custom packs; overlay (and may override) the built-ins by name. */
  packs?: ToolPack[];
  /** Agent auth configs keyed by agent id. */
  agents?: Record<string, AgentAuthConfig>;
  /** Global explicit deny list; always wins. */
  denyList?: string[];
}

const allowed = (name: string): ToolEntry => ({ name, policy: 'allow' });

/**
 * The file and shell tools Claude Code offers the model, by the names it
 * sends. `Read` and `Grep` are in this repository's recorded requests;
 * the others are the client's documented tool names, including two
 * (`MultiEdit`, `TodoWrite`) that only older versions send. The legacy
 * names in the `code` pack (`bash`, `str_replace_editor`) are Anthropic's
 * own tool types, which Claude Code does not use; with those alone the
 * pack refused every Claude Code request.
 */
const CLAUDE_CODE_TOOLS = [
  'Bash',
  'Read',
  'Edit',
  'MultiEdit',
  'Write',
  'NotebookEdit',
  'Glob',
  'Grep',
  'TodoWrite',
] as const;

/**
 * The same for Codex. `apply_patch` is in the recorded requests; `shell`
 * and `update_plan` are from the client's published tool definitions and
 * have not been seen in a request here.
 */
const CODEX_TOOLS = ['shell', 'apply_patch', 'update_plan'] as const;

/**
 * The built-in packs. A client's tools that are not listed here (an MCP
 * server's, a newer client's) are added with a custom pack.
 */
export const BUILTIN_PACKS: readonly ToolPack[] = [
  {
    name: 'code',
    description:
      'Coding tools: editor, shell, and file I/O for code-generation agents',
    version: '1.0.0',
    defaultPolicy: 'deny',
    builtIn: true,
    tools: [
      { name: 'str_replace_editor', policy: 'allow' },
      { name: 'bash', policy: 'allow' },
      { name: 'read_file', policy: 'allow' },
      { name: 'write_file', policy: 'allow' },
      { name: 'list_directory', policy: 'allow' },
      ...CLAUDE_CODE_TOOLS.map(allowed),
      ...CODEX_TOOLS.map(allowed),
    ],
  },
  {
    name: 'read-only',
    description: 'Reading and searching files; nothing that writes or runs',
    version: '1.0.0',
    defaultPolicy: 'deny',
    builtIn: true,
    tools: ['read_file', 'list_directory', 'Read', 'Glob', 'Grep'].map(allowed),
  },
  {
    name: 'search',
    description: 'Web retrieval tools',
    version: '1.0.0',
    defaultPolicy: 'deny',
    builtIn: true,
    // Compared without regard to case, so these cover Claude Code's
    // WebSearch and WebFetch too.
    tools: [
      { name: 'web_search', policy: 'allow' },
      { name: 'web_fetch', policy: 'allow' },
      { name: 'WebSearch', policy: 'allow' },
      { name: 'WebFetch', policy: 'allow' },
    ],
  },
  {
    name: 'file-ops',
    description: 'File system tools: read/write/list allowed, delete denied',
    version: '1.0.0',
    defaultPolicy: 'deny',
    builtIn: true,
    tools: [
      { name: 'read_file', policy: 'allow' },
      { name: 'write_file', policy: 'allow' },
      { name: 'list_directory', policy: 'allow' },
      { name: 'delete_file', policy: 'deny' },
    ],
  },
];

/**
 * Whether a pack entry's name stands for `tool`: equal without regard to
 * case, or, when the entry ends in `*`, a prefix of it.
 */
export function toolNameMatches(entryName: string, tool: string): boolean {
  const entry = entryName.toLowerCase();
  const name = tool.toLowerCase();
  return entry.endsWith('*')
    ? name.startsWith(entry.slice(0, -1))
    : entry === name;
}

/** Strip anything outside printable ASCII to keep tool names header-safe. */
function sanitizeForHeader(name: string): string {
  return name.replace(/[^\x20-\x7e]/g, '');
}

/**
 * Deny-by-default tool authorizer. Pure and injectable: all packs and agent
 * config are supplied at construction; there is no global state.
 */
export class ToolAuthorizer {
  private readonly enabled: boolean;
  private readonly packs: Map<string, ToolPack> = new Map();
  private readonly agents: Record<string, AgentAuthConfig>;
  private readonly denyList: readonly string[];
  private readonly selection: ToolSelection;
  private readonly surfaces: Partial<Record<ToolSurface, ToolSelection>>;
  private readonly clients: Map<string, ToolSelection>;
  private readonly trustClientHeaders: boolean;

  constructor(config: ToolAuthorizerConfig) {
    this.enabled = config.enabled;
    this.selection = {
      packs: config.activePacks ?? [],
      ...(config.agent ? { agent: config.agent } : {}),
    };
    this.surfaces = config.surfaces ?? {};
    this.clients = new Map(Object.entries(config.clients ?? {}));
    this.trustClientHeaders = config.trustClientHeaders === true;
    this.agents = config.agents ?? {};
    this.denyList = config.denyList ?? [];
    for (const pack of BUILTIN_PACKS) {
      this.packs.set(pack.name, pack);
    }
    // Custom packs overlay built-ins by name; they are never marked built-in.
    for (const pack of config.packs ?? []) {
      this.packs.set(pack.name, { ...pack, builtIn: false });
    }
  }

  /** True when enforcement is active; when false, all tools are allowed. */
  get isEnabled(): boolean {
    return this.enabled;
  }

  /** List every known pack (built-in + custom). */
  listPacks(): ToolPack[] {
    return [...this.packs.values()];
  }

  /**
   * Whether the request headers take part in choosing the policy: never for
   * a local key with an entry of its own.
   */
  readsClientHeaders(client?: string): boolean {
    return (
      this.trustClientHeaders &&
      !(client !== undefined && this.clients.has(client))
    );
  }

  /**
   * The packs and agent entry the configuration gives a request: those of
   * its local key's entry, else of its surface's, else the general
   * selection, field by field.
   * @param client The label of the local key the request presented.
   */
  selectionFor(
    surface?: ToolSurface,
    client?: string,
  ): Required<Pick<ToolSelection, 'packs'>> & ToolSelection {
    const key = client !== undefined ? this.clients.get(client) : undefined;
    const own = surface ? this.surfaces[surface] : undefined;
    const agent = key?.agent ?? own?.agent ?? this.selection.agent;
    return {
      packs: key?.packs ?? own?.packs ?? this.selection.packs ?? [],
      ...(agent ? { agent } : {}),
    };
  }

  /**
   * What in the configuration cannot work as written: a selected pack or
   * agent that does not exist, and enforcement with nothing selected.
   */
  configProblems(): string[] {
    if (!this.enabled) {
      return [];
    }
    const problems: string[] = [];
    const selections: Array<[string, ToolSelection]> = [
      ['tools', this.selection],
      ...Object.entries(this.surfaces).map(
        ([surface, selection]): [string, ToolSelection] => [
          `tools.surfaces.${surface}`,
          selection ?? {},
        ],
      ),
      ...[...this.clients].map(
        ([label, selection]): [string, ToolSelection] => [
          `tools.clients.${label}`,
          selection,
        ],
      ),
    ];
    for (const [where, selection] of selections) {
      for (const pack of selection.packs ?? []) {
        if (!this.packs.has(pack)) {
          problems.push(`${where}: there is no tool pack "${pack}"`);
        }
      }
      if (selection.agent && !this.agents[selection.agent]) {
        problems.push(
          `${where}: there is no tools.agents entry "${selection.agent}"`,
        );
      }
    }
    const surfaces: ToolSurface[] = [
      'anthropic_messages',
      'openai_responses',
      'openai_chat',
    ];
    const empty = surfaces.filter((surface) => {
      const selection = this.selectionFor(surface);
      const agent = selection.agent ? this.agents[selection.agent] : undefined;
      return (
        selection.packs.filter((p) => this.packs.has(p)).length === 0 &&
        (agent?.allowPacks ?? []).length === 0 &&
        Object.values(agent?.toolOverrides ?? {}).every((p) => p !== 'allow')
      );
    });
    if (empty.length > 0 && !this.trustClientHeaders) {
      problems.push(
        `tools.enabled is on but no tool is allowed on ${empty.join(', ')}: every request there that offers tools is refused (set tools.activePacks)`,
      );
    }
    return problems;
  }

  /**
   * Determine which packs are active for a request.
   *
   * @param taskType A pack name, or `custom:{name}`, added to the
   *   configured packs. The gateway passes the `X-Task-Type` header here
   *   only when `trustClientHeaders` is set.
   * @param agentId The `agents` entry that applies; it may add or remove
   *   packs.
   * @param configured The packs the configuration selects.
   */
  resolveActivePacks(
    taskType?: string,
    agentId?: string,
    configured: readonly string[] = [],
  ): string[] {
    const active: string[] = configured.filter((p) => this.packs.has(p));
    if (taskType) {
      const name = taskType.startsWith('custom:')
        ? taskType.slice('custom:'.length).trim()
        : taskType;
      if (name && this.packs.has(name) && !active.includes(name)) {
        active.push(name);
      }
    }
    const agentCfg = agentId ? this.agents[agentId] : undefined;
    if (agentCfg) {
      for (const p of agentCfg.allowPacks) {
        if (this.packs.has(p) && !active.includes(p)) {
          active.push(p);
        }
      }
      for (const p of agentCfg.denyPacks) {
        const idx = active.indexOf(p);
        if (idx !== -1) {
          active.splice(idx, 1);
        }
      }
    }
    return active;
  }

  /** Evaluate the requested tools against the active policy. */
  checkTools(ctx: ToolAuthContext): ToolAuthResult {
    if (!this.enabled) {
      return {
        allowed: [...ctx.requestedTools],
        denied: [],
        deniedHeader: '',
        requireConfirmation: [],
      };
    }
    const policies = this.resolveEffectivePolicies(
      ctx.activePacks,
      ctx.agentId,
      ctx.denyList,
    );
    const allowed: string[] = [];
    const denied: string[] = [];
    const requireConfirmation: string[] = [];
    for (const tool of ctx.requestedTools) {
      if (policies(tool) === 'allow') {
        allowed.push(tool);
        if (this.findToolEntry(tool, ctx.activePacks)?.requiresConfirmation) {
          requireConfirmation.push(tool);
        }
      } else {
        denied.push(tool);
      }
    }
    return {
      allowed,
      denied,
      deniedHeader: denied.map(sanitizeForHeader).join(', '),
      requireConfirmation,
    };
  }

  /**
   * The effective policy as a function of the tool name. Later rules win:
   * the first active pack that names the tool; for a tool none names,
   * `allow` when an active pack's default is `allow`; the agent's
   * overrides; the deny lists.
   */
  private resolveEffectivePolicies(
    activePacks: string[],
    agentId: string | undefined,
    denyList: string[],
  ): (tool: string) => ToolPolicy {
    const packs = activePacks
      .map((name) => this.packs.get(name))
      .filter((pack): pack is ToolPack => pack !== undefined);
    // A pack that allows what it does not list makes the selection
    // allow-by-default (Task 112: before, the setting had no effect).
    const fallback: ToolPolicy = packs.some((p) => p.defaultPolicy === 'allow')
      ? 'allow'
      : 'deny';
    const overrides = Object.entries(
      (agentId ? this.agents[agentId] : undefined)?.toolOverrides ?? {},
    );
    const denied = [...this.denyList, ...denyList];
    return (tool: string): ToolPolicy => {
      if (denied.some((name) => toolNameMatches(name, tool))) {
        return 'deny';
      }
      const override = overrides.find(([name]) => toolNameMatches(name, tool));
      if (override) {
        return override[1];
      }
      for (const pack of packs) {
        const entry = pack.tools.find((e) => toolNameMatches(e.name, tool));
        if (entry) {
          return entry.policy === 'inherit' ? pack.defaultPolicy : entry.policy;
        }
      }
      return fallback;
    };
  }

  private findToolEntry(
    toolName: string,
    activePacks: string[],
  ): ToolEntry | undefined {
    for (const packName of activePacks) {
      const entry = this.packs
        .get(packName)
        ?.tools.find((t) => toolNameMatches(t.name, toolName));
      if (entry) return entry;
    }
    return undefined;
  }
}

/** A single header value, taking the first if multiple were sent. */
function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const raw = headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value?.trim() || undefined;
}

/**
 * Build a {@link ToolAuthContext} for a request: the packs and agent entry
 * the configuration selects for its local key or surface, and, only when the
 * authorizer is set to trust them and the key has no entry, the `X-Task-Type` and `X-Agent-Id` headers.
 */
export function extractToolContext(
  headers: Record<string, string | string[] | undefined>,
  sessionId: string,
  requestedTools: string[],
  authorizer: ToolAuthorizer,
  surface?: ToolSurface,
  client?: string,
): ToolAuthContext {
  const selection = authorizer.selectionFor(surface, client);
  const fromClient = authorizer.readsClientHeaders(client);
  const taskType = fromClient ? headerValue(headers, 'x-task-type') : undefined;
  const agentId =
    (fromClient ? headerValue(headers, 'x-agent-id') : undefined) ??
    selection.agent;
  return {
    sessionId,
    agentId,
    taskType,
    activePacks: authorizer.resolveActivePacks(
      taskType,
      agentId,
      selection.packs,
    ),
    denyList: [],
    requestedTools,
  };
}

/** What the caller should do with a request after authorization. */
export type ToolEnforcementAction = 'allow' | 'strip' | 'reject';

/** A tool-authorization enforcement decision for one request. */
export interface ToolEnforcementDecision {
  /** `allow`: forward unchanged; `strip`: drop denied tools; `reject`: 403. */
  action: ToolEnforcementAction;
  result: ToolAuthResult;
}

/**
 * The shared enforcement decision used by every protocol surface: evaluate the
 * requested tools and classify the outcome. `reject` when every requested tool
 * is denied, `strip` when some are, `allow` when none are.
 */
export function decideToolEnforcement(
  authorizer: ToolAuthorizer,
  headers: Record<string, string | string[] | undefined>,
  sessionId: string,
  requestedTools: string[],
  surface?: ToolSurface,
  client?: string,
): ToolEnforcementDecision {
  const ctx = extractToolContext(
    headers,
    sessionId,
    requestedTools,
    authorizer,
    surface,
    client,
  );
  const result = authorizer.checkTools(ctx);
  if (result.denied.length === 0) {
    return { action: 'allow', result };
  }
  if (result.allowed.length === 0) {
    return { action: 'reject', result };
  }
  return { action: 'strip', result };
}
