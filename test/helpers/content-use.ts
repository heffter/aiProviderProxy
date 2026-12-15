/**
 * Test opt-in for the content-use guard (Task 80). Gateway fixtures that use
 * Z.ai, DeepSeek, Google, Together or another provider without a built-in
 * `no-training` record as a convenient upstream call this, so the guard
 * (unknown and training are refused) does not hide the behaviour they test.
 * The guard itself is tested in test/routing/content-use.test.ts and
 * test/gateway/content-use.test.ts.
 */
import type { Config } from '../../src/config/index.js';

/**
 * Return `config` with a wildcard `no-training` record, which makes every
 * provider and account dispatchable as far as content use is concerned.
 */
export function attestNoTraining(config: Config): Config {
  config.routing.contentUse = [
    ...config.routing.contentUse,
    {
      provider: '*',
      account: '*',
      use: 'no-training',
      evidence: 'test fixture: content-use guard tested separately',
    },
  ];
  return config;
}
