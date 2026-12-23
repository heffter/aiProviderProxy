/**
 * A client's JSON Schema in the form Anthropic's structured output takes
 * (Task 125).
 *
 * Anthropic refuses a schema outright (HTTP 400) for keywords other vendors
 * accept, so a schema cannot be passed on as it is: a request that worked
 * without its output format would fail with it. Three outcomes:
 *
 * - Written. An object that says nothing about extra properties is closed
 *   (`additionalProperties: false`), which Anthropic requires. Every answer
 *   to the closed schema is an answer to the client's.
 * - Written, `relaxed`: a constraint on a value (a range, a length, a
 *   pattern) was left out. The answer has the right shape, but the client's
 *   own validation may still refuse a value.
 * - Not writable (`undefined`): the shape itself cannot be expressed. A
 *   schema that means something else is worse than none, so the caller
 *   drops the format and declares it.
 *
 * Rules: platform.claude.com, "Structured outputs", schema rules
 * (read 2026-12-23).
 */

/** Says nothing about which answers are valid; left out silently. */
const METADATA = new Set(['$schema', '$id', '$comment', 'examples']);

/** Constrain a value, not the shape; left out and reported. */
const CONSTRAINTS = new Set([
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'minLength',
  'maxLength',
  'pattern',
  'format',
  'minItems',
  'maxItems',
  'uniqueItems',
]);

/** Written as they are. */
const PLAIN = new Set(['type', 'title', 'description', 'default', 'required']);

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isScalar = (value: unknown): boolean =>
  value === null || ['string', 'number', 'boolean'].includes(typeof value);

/** Thrown inside the walk: the shape cannot be expressed. */
class Unwritable extends Error {}

interface Walk {
  relaxed: boolean;
  /** The definitions each definition refers to, to find recursion. */
  refs: Map<string, Set<string>>;
  /** The definition being read; empty at the root. */
  within: string;
}

const LOCAL_REF = /^#\/(?:\$defs|definitions)\/[^/]+$/;

function mapSchemas(
  value: unknown,
  each: (item: Json, key: string) => Json,
): Json {
  if (!isObject(value)) {
    throw new Unwritable();
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (!isObject(item)) {
        throw new Unwritable();
      }
      return [key, each(item, key)];
    }),
  );
}

function writeKeyword(
  key: string,
  value: unknown,
  schema: Json,
  walk: Walk,
): unknown {
  switch (key) {
    case 'properties':
      return mapSchemas(value, (item) => write(item, walk));
    case '$defs':
    case 'definitions': {
      const outer = walk.within;
      const defs = mapSchemas(value, (item, name) => {
        walk.within = `#/${key}/${name}`;
        return write(item, walk);
      });
      walk.within = outer;
      return defs;
    }
    case 'items':
      if (isObject(value)) {
        return write(value, walk);
      }
      break;
    case 'enum':
      if (Array.isArray(value) && value.every(isScalar)) {
        return value;
      }
      break;
    case 'const':
      if (isScalar(value)) {
        return value;
      }
      break;
    case 'anyOf':
      // Beside `type` or `properties` it is refused.
      if (
        Array.isArray(value) &&
        value.every(isObject) &&
        schema.type === undefined &&
        schema.properties === undefined
      ) {
        return value.map((item) => write(item, walk));
      }
      break;
    case '$ref':
      if (typeof value === 'string' && LOCAL_REF.test(value)) {
        const from = walk.refs.get(walk.within) ?? new Set<string>();
        walk.refs.set(walk.within, from.add(value));
        return value;
      }
      break;
  }
  // `oneOf`, `not`, `allOf`, `if`, a vendor's own keyword, ...
  throw new Unwritable();
}

function write(schema: Json, walk: Walk): Json {
  const out: Json = {};
  for (const [key, value] of Object.entries(schema)) {
    if (
      value === undefined ||
      METADATA.has(key) ||
      key === 'additionalProperties'
    ) {
      continue;
    }
    if (CONSTRAINTS.has(key)) {
      walk.relaxed = true;
    } else if (PLAIN.has(key)) {
      out[key] = value;
    } else {
      out[key] = writeKeyword(key, value, schema, walk);
    }
  }
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  const extra = schema.additionalProperties;
  if (types.includes('object') || schema.properties !== undefined) {
    // An object used as a map (its keys are data) or left open altogether
    // could only be answered empty once closed.
    if (
      isObject(extra) ||
      (schema.properties === undefined && extra !== false)
    ) {
      throw new Unwritable();
    }
    out.additionalProperties = false;
  }
  return out;
}

/** Whether a definition leads back to itself. */
function recursive(refs: Walk['refs']): boolean {
  const done = new Set<string>();
  const open = new Set<string>();
  const visit = (name: string): boolean => {
    if (open.has(name)) {
      return true;
    }
    if (done.has(name)) {
      return false;
    }
    open.add(name);
    const found = [...(refs.get(name) ?? [])].some(visit);
    open.delete(name);
    done.add(name);
    return found;
  };
  return [...refs.keys()].some(visit);
}

/**
 * Rewrite `schema` for Anthropic.
 * @returns The schema and whether constraints were left out, or undefined
 *   when its shape cannot be expressed there.
 */
export function anthropicSchema(
  schema: unknown,
): { schema: Json; relaxed: boolean } | undefined {
  if (!isObject(schema)) {
    return undefined;
  }
  const walk: Walk = { relaxed: false, refs: new Map(), within: '' };
  try {
    const written = write(schema, walk);
    return recursive(walk.refs)
      ? undefined
      : { schema: written, relaxed: walk.relaxed };
  } catch (err) {
    if (err instanceof Unwritable) {
      return undefined;
    }
    throw err;
  }
}
