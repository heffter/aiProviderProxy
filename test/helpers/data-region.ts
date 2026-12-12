/**
 * Test opt-in for China-hosted providers (Task 69). Gateway fixtures that use
 * Z.ai or DeepSeek as a convenient translated upstream call this so the
 * per-project data-region rule (cn refused by default) does not hide the
 * behaviour they test. Region enforcement itself is tested in
 * test/routing/data-region.test.ts and test/gateway/data-region.test.ts.
 */
import type { Config } from '../../src/config/index.js';

/** Return `config` with `cn` added to the default allowed regions. */
export function allowChinaHosted(config: Config): Config {
  const regions = config.routing.dataRegion.default;
  if (!regions.includes('cn')) {
    config.routing.dataRegion.default = [...regions, 'cn'];
  }
  return config;
}
