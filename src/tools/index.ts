/**
 * Tool authorization surface (epic AIPP-6, subtask 6.6). Shared by the
 * Anthropic Messages, OpenAI, and passthrough surfaces (AIPP-7, AIPP-8).
 */

export * from './authorization.js';
export * from './requested-names.js';

/** Identifies this module within the target skeleton. */
export const MODULE_NAME = 'tools';
