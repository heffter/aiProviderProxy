/**
 * Where aipp keeps its configuration and state.
 *
 * Apart from the loader on purpose: these two functions need nothing but
 * the environment, and a command that must start fast (`aipp statusline`,
 * Task 116) can find the home directory without loading the configuration
 * schema, which takes about a second to build.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { HOME_DIR_NAME } from '../identity.js';

/** The config home directory (`AIPP_HOME` or `~/.aiproviderproxy`). */
export function configHome(): string {
  return process.env.AIPP_HOME || join(homedir(), HOME_DIR_NAME);
}

/** The config file path (`AIPP_CONFIG_PATH` or `<home>/config.json`). */
export function configPath(): string {
  return process.env.AIPP_CONFIG_PATH || join(configHome(), 'config.json');
}
