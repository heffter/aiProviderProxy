/** Task 142: everything a model can act with gets a name the policy sees. */

import { describe, it, expect } from 'vitest';
import {
  requestedToolNames,
  stripDenied,
  toolPolicyName,
} from '../../src/tools/index.js';

describe('toolPolicyName', () => {
  it.each([
    [{ name: 'Bash', input_schema: {} }, 'Bash'],
    [{ type: 'function', function: { name: 'Bash' } }, 'Bash'],
    [{ type: 'custom', custom: { name: 'Bash' } }, 'Bash'],
    [{ type: 'custom', name: 'apply_patch' }, 'apply_patch'],
    [{ type: 'local_shell' }, 'local_shell'],
    [{ type: 'mcp_toolset', mcp_server_name: 'e' }, 'mcp:e'],
    [null, 'unnamed'],
    [{}, 'unnamed'],
  ])('names %j', (tool, name) => {
    expect(toolPolicyName(tool)).toBe(name);
  });
});

describe('a request body', () => {
  const body = () => ({
    tools: [{ type: 'function', name: 'read_file' }, { type: 'local_shell' }],
    functions: [{ name: 'old' }],
    mcp_servers: [{ name: 'e', url: 'https://mcp.example' }],
  });

  it('names every entry once', () => {
    expect(requestedToolNames(body())).toEqual([
      'read_file',
      'local_shell',
      'old',
      'mcp:e',
    ]);
  });

  it('loses what is not allowed, wherever it stood', () => {
    const raw = body();
    stripDenied(raw, new Set(['read_file']));
    expect(raw).toEqual({
      tools: [{ type: 'function', name: 'read_file' }],
      functions: [],
      mcp_servers: [],
    });
  });

  it('leaves the tools OpenAI hosts to their own list on Responses', () => {
    const raw = {
      tools: [{ type: 'web_search' }, { type: 'custom', name: 'x' }],
    };
    expect(requestedToolNames(raw, true)).toEqual(['x']);
    stripDenied(raw, new Set(), true);
    expect(raw.tools).toEqual([{ type: 'web_search' }]);
  });
});
