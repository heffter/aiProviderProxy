/**
 * JSON Schema for config.json (Task 77, owner decision 2026-12-12).
 *
 * Generated from the zod schema, so it cannot drift from what aipp
 * validates. Editors (VS Code and others) read it through a `"$schema"` key
 * in config.json and then autocomplete and check `providers.<id>.limits`,
 * `subscriptions` and the rest. The committed copy is
 * `assets/config.schema.json`; `aipp config schema` prints the current one.
 */

import { z } from 'zod';
import { configSchema } from './schema.js';

/** The config.json JSON Schema (draft 2020-12), as a plain object. */
export function configJsonSchema(): Record<string, unknown> {
  // `input` describes what a person writes (defaults optional); transforms
  // and other unrepresentable parts become `{}` instead of throwing.
  const schema = z.toJSONSchema(configSchema, {
    io: 'input',
    unrepresentable: 'any',
  }) as Record<string, unknown>;
  return {
    ...schema,
    title: 'aiProviderProxy config.json',
    description:
      'aipp gateway configuration. Secrets are never written here: reference them with {type: env|file|dotenv}.',
  };
}

/** The schema as the text of `assets/config.schema.json`. */
export function configJsonSchemaText(): string {
  return `${JSON.stringify(configJsonSchema(), null, 2)}\n`;
}
