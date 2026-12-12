/**
 * The committed config JSON Schema (Task 77) matches the zod schema, and it
 * describes the per-provider limits and subscription settings.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  configJsonSchema,
  configJsonSchemaText,
} from '../../src/config/json-schema.js';
import { configSchema } from '../../src/config/schema.js';

const committed = join(__dirname, '..', '..', 'assets', 'config.schema.json');

describe('config JSON Schema', () => {
  it('is committed and current (run: aipp config schema)', () => {
    expect(readFileSync(committed, 'utf8').replace(/\r\n/g, '\n')).toBe(
      configJsonSchemaText(),
    );
  });

  it('describes provider limits and subscriptions', () => {
    const text = JSON.stringify(configJsonSchema());
    for (const key of [
      'budgetUsd',
      'rpm',
      'tpm',
      'alertThresholds',
      'softLimit',
      'dotenv',
    ]) {
      expect(text, key).toContain(`"${key}"`);
    }
    expect(text).toContain('"1mo"');
  });

  it('lets config.json name its schema and rejects a mistyped limit', () => {
    expect(
      configSchema.safeParse({ $schema: './config.schema.json' }).success,
    ).toBe(true);
    const ok = configSchema.parse({
      providers: { zai: { limits: { budgetUsd: 20 } } },
      subscriptions: { claude: { softLimit: 0.7 } },
    });
    expect(ok.providers.zai).toMatchObject({
      limits: { budgetUsd: 20, period: '1mo', alertThresholds: [50, 80, 95] },
    });
    expect(
      configSchema.safeParse({
        providers: { zai: { limits: { budgetUSD: 20 } } },
      }).success,
    ).toBe(false);
    expect(
      configSchema.safeParse({ subscriptions: { gemini: {} } }).success,
    ).toBe(false);
  });
});
