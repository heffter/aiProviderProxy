/**
 * The one place CLI options are read (Task 114).
 *
 * Commands used to read their options each in their own way: six hand-written
 * loops and some thirty index lookups. There are two kinds of command, and
 * this module has one reader for each:
 *
 * - **Strict** commands refuse anything they do not know and print their
 *   usage line. They use {@link parseOptions}.
 * - **Lenient** commands look for the options they know and ignore the
 *   rest. They use {@link flagValue} and {@link hasFlag}.
 *
 * Which command is which was not changed when the readers were unified:
 * making a lenient command strict would refuse command lines that work
 * today.
 */

/**
 * Value of a `--flag value` option in an argv slice: the token after the
 * first occurrence of the flag, or undefined when the flag is absent or
 * last.
 */
export function flagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

/** Whether a flag occurs anywhere in an argv slice. */
export function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

/**
 * Decides whether the token after a value option is acceptable. It is
 * called with undefined when the option is the last token. Returning false
 * makes the whole argument list a usage error.
 */
export type ValueCheck = (raw: string | undefined) => boolean;

/** Accepts any value, but not a missing one. */
export const present: ValueCheck = (raw) => raw !== undefined;

/** What a strict command accepts. */
export interface OptionSpec {
  /**
   * Options that take the next token as their value, with the check that
   * token must pass. The token is taken whatever it looks like, so a value
   * may start with `--`.
   */
  values?: Readonly<Record<string, ValueCheck>>;
  /** Options without a value. */
  flags?: readonly string[];
  /** How many arguments that are not options are accepted. Default 0. */
  positionals?: number;
}

/** The arguments of a strict command, once accepted. */
export interface ParsedOptions {
  /**
   * Every value given for a value option, in order. An option that was
   * last on the line, and whose check allows that, is listed with no
   * values.
   */
  values: Readonly<Record<string, readonly string[]>>;
  /** The flags that were given. */
  flags: ReadonlySet<string>;
  /** The arguments that are not options, in order. */
  positionals: readonly string[];
}

/** The last value given for an option, or undefined. */
export function lastValue(
  parsed: ParsedOptions,
  option: string,
): string | undefined {
  return parsed.values[option]?.at(-1);
}

/**
 * Read the arguments of a strict command from left to right.
 *
 * Returns undefined, meaning "print the usage line", when a token starts
 * with `--` and is not in the spec, when a value fails its check, or when
 * there are more positional arguments than the spec allows. A token with a
 * single dash is not an option: it counts as a positional argument.
 */
export function parseOptions(
  args: readonly string[],
  spec: OptionSpec,
): ParsedOptions | undefined {
  const values: Record<string, string[]> = {};
  const flags = new Set<string>();
  const positionals: string[] = [];
  const allowed = spec.positionals ?? 0;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const check = spec.values?.[token];
    if (check && Object.hasOwn(spec.values ?? {}, token)) {
      i += 1;
      const raw = i < args.length ? args[i] : undefined;
      if (!check(raw)) {
        return undefined;
      }
      const list = (values[token] ??= []);
      if (raw !== undefined) {
        list.push(raw);
      }
    } else if (spec.flags?.includes(token)) {
      flags.add(token);
    } else if (!token.startsWith('--') && positionals.length < allowed) {
      positionals.push(token);
    } else {
      return undefined;
    }
  }
  return { values, flags, positionals };
}
