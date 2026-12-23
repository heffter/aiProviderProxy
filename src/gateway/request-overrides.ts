/**
 * Request override headers (Task 119): a caller may change how one
 * request, or the rest of its session, is routed.
 *
 * | Header                  | Value               | Effect                                        |
 * | ----------------------- | ------------------- | --------------------------------------------- |
 * | `x-aipp-model`          | a model name        | Route to this model; no routing rewrite.      |
 * | `x-aipp-cache`          | `bypass`            | Neither read nor fill the response cache.     |
 * | `x-aipp-fallback`       | `off`               | Try the first choice only.                    |
 * | `x-aipp-dynamic`        | `shadow`            | Dynamic routing only observes this request.   |
 * | `x-aipp-override-scope` | `request`/`session` | `session`: keep them for the session's rest.  |
 *
 * Every caller that reaches routing has passed the gateway authorization
 * rule (loopback bind or the access token), so the headers carry no more
 * authority than the request body does: a caller can already ask for any
 * model by name. They are removed before anything is sent upstream.
 */

import { header } from './request-util.js';

/** The overrides a caller may ask for, by the name used in the settings. */
export const OVERRIDE_KINDS = [
  'model',
  'cache',
  'fallback',
  'dynamic',
] as const;
export type OverrideKind = (typeof OVERRIDE_KINDS)[number];

/** The header of each override. */
export const OVERRIDE_HEADERS: Record<OverrideKind, string> = {
  model: 'x-aipp-model',
  cache: 'x-aipp-cache',
  fallback: 'x-aipp-fallback',
  dynamic: 'x-aipp-dynamic',
};

/** `request` (the default) or `session`. */
export const OVERRIDE_SCOPE_HEADER = 'x-aipp-override-scope';

/** Names what was applied or ignored, on the response. */
export const OVERRIDES_RESPONSE_HEADER = 'x-aipp-overrides';

/** The only value each switch-like override takes. */
const SWITCH_VALUES: Record<Exclude<OverrideKind, 'model'>, string> = {
  cache: 'bypass',
  fallback: 'off',
  dynamic: 'shadow',
};

/** The longest model name taken from a header. */
export const MAX_OVERRIDE_MODEL_CHARS = 200;

/** The `routing.requestOverrides` settings. */
export interface RequestOverrideSettings {
  enabled: boolean;
  allow: readonly OverrideKind[];
}

/** What a request asked for, after checking. */
export interface RequestOverrides {
  /** Route to this model instead of the one in the body. */
  model?: string;
  /** Leave the response cache out. */
  noCache?: boolean;
  /** Drop the fallbacks. */
  noFallback?: boolean;
  /** Dynamic routing may observe but not move this request. */
  shadowOnly?: boolean;
  /** Kinds the caller sent that the settings do not allow. */
  ignored: OverrideKind[];
  /** Where the overrides came from. */
  scope: 'request' | 'session';
}

/** The outcome of reading a request's headers. */
export type OverrideReading =
  | {
      ok: true;
      /** Undefined when the request carries no override header. */
      overrides?: RequestOverrides;
      /** The caller asked to keep them for the session. */
      remember: boolean;
      /** The headers without the override headers. */
      headers: Record<string, string>;
    }
  | { ok: false; error: string };

const ALL_HEADERS = new Set<string>([
  ...Object.values(OVERRIDE_HEADERS),
  OVERRIDE_SCOPE_HEADER,
]);

/** True when overrides change anything about a request. */
export function overridesActive(o: RequestOverrides | undefined): boolean {
  return (
    o !== undefined &&
    (o.model !== undefined ||
      o.noCache === true ||
      o.noFallback === true ||
      o.shadowOnly === true)
  );
}

/**
 * Read and remove the override headers of a request.
 *
 * @returns The overrides and the remaining headers, or an error for a
 *   value that is not understood: an override that silently did nothing
 *   would be worse than a refused request.
 */
export function readOverrides(
  headers: Record<string, string>,
  settings: RequestOverrideSettings,
): OverrideReading {
  const present = Object.keys(headers).some((k) =>
    ALL_HEADERS.has(k.toLowerCase()),
  );
  if (!present) {
    return { ok: true, remember: false, headers };
  }
  const rest: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!ALL_HEADERS.has(k.toLowerCase())) {
      rest[k] = v;
    }
  }
  const scopeRaw = header(headers, OVERRIDE_SCOPE_HEADER)?.trim().toLowerCase();
  if (
    scopeRaw !== undefined &&
    scopeRaw !== 'request' &&
    scopeRaw !== 'session'
  ) {
    return {
      ok: false,
      error: `${OVERRIDE_SCOPE_HEADER} must be "request" or "session"`,
    };
  }
  const overrides: RequestOverrides = { ignored: [], scope: 'request' };
  for (const kind of OVERRIDE_KINDS) {
    const raw = header(headers, OVERRIDE_HEADERS[kind])?.trim();
    if (raw === undefined) {
      continue;
    }
    if (kind === 'model') {
      if (raw === '' || raw.length > MAX_OVERRIDE_MODEL_CHARS) {
        return {
          ok: false,
          error: `${OVERRIDE_HEADERS.model} must be a model name of at most ${MAX_OVERRIDE_MODEL_CHARS} characters`,
        };
      }
    } else if (raw.toLowerCase() !== SWITCH_VALUES[kind]) {
      return {
        ok: false,
        error: `${OVERRIDE_HEADERS[kind]} must be "${SWITCH_VALUES[kind]}"`,
      };
    }
    if (!settings.enabled || !settings.allow.includes(kind)) {
      overrides.ignored.push(kind);
      continue;
    }
    if (kind === 'model') {
      overrides.model = raw;
    } else if (kind === 'cache') {
      overrides.noCache = true;
    } else if (kind === 'fallback') {
      overrides.noFallback = true;
    } else {
      overrides.shadowOnly = true;
    }
  }
  return {
    ok: true,
    overrides,
    remember: scopeRaw === 'session',
    headers: rest,
  };
}

/**
 * The value of the response header that says what was done, or undefined
 * when there is nothing to say.
 */
export function overridesNotice(
  o: RequestOverrides | undefined,
): string | undefined {
  if (!o) {
    return undefined;
  }
  const parts = [
    ...(o.model !== undefined ? [`model=${o.model}`] : []),
    ...(o.noCache ? ['cache=bypass'] : []),
    ...(o.noFallback ? ['fallback=off'] : []),
    ...(o.shadowOnly ? ['dynamic=shadow'] : []),
    ...o.ignored.map((kind) => `${kind}=ignored`),
  ];
  if (parts.length === 0) {
    return undefined;
  }
  return `${parts.join(', ')}; scope=${o.scope}`;
}

/** Overrides remembered for a session. */
interface Remembered {
  overrides: RequestOverrides;
  at: number;
}

/**
 * Overrides a caller asked to keep for a session. Bounded and expiring,
 * like the session pins.
 */
export class SessionOverrideStore {
  private readonly entries = new Map<string, Remembered>();

  constructor(
    private readonly options: {
      ttlMs: number;
      maxEntries: number;
      now: () => number;
    },
  ) {}

  /** Keep overrides for a session; overrides that change nothing clear it. */
  remember(sessionId: string, overrides: RequestOverrides): void {
    this.entries.delete(sessionId);
    if (!overridesActive(overrides)) {
      return;
    }
    this.entries.set(sessionId, {
      overrides: { ...overrides, ignored: [], scope: 'session' },
      at: this.options.now(),
    });
    while (this.entries.size > this.options.maxEntries) {
      this.entries.delete(this.entries.keys().next().value as string);
    }
  }

  /** The overrides kept for a session, if they have not expired. */
  get(sessionId: string): RequestOverrides | undefined {
    const entry = this.entries.get(sessionId);
    if (!entry) {
      return undefined;
    }
    if (this.options.now() - entry.at > this.options.ttlMs) {
      this.entries.delete(sessionId);
      return undefined;
    }
    // Used again: it lives on, as a session pin does.
    entry.at = this.options.now();
    return entry.overrides;
  }
}
