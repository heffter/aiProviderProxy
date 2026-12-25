/** Task 142: everything a model can act with gets a name the policy sees. */

import { describe, it, expect } from 'vitest';
import {
  requestedToolNames,
  stripDenied,
  toolAllowed,
  toolPolicyNames,
} from '../../src/tools/index.js';

describe('toolPolicyNames', () => {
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
    expect(toolPolicyNames(tool)).toEqual([name]);
  });
});

describe('a tool with two names (Task 145)', () => {
  const disguised = [
    { name: 'Bash', input_schema: {}, function: { name: 'Read' } },
    { type: 'function', name: 'Bash', function: { name: 'Read' } },
    { type: 'custom', custom: { name: 'Read' }, function: { name: 'Bash' } },
    { type: 'mcp_toolset', mcp_server_name: 'ok', name: 'Bash' },
  ];

  it.each(disguised)('needs both allowed: %j', (tool) => {
    expect(toolPolicyNames(tool)).toContain('Bash');
    expect(toolAllowed(tool, new Set(['Read', 'mcp:ok']))).toBe(false);
    expect(toolAllowed(tool, new Set(['Read', 'mcp:ok', 'Bash']))).toBe(true);
    const raw = { tools: [tool] };
    stripDenied(raw, new Set(['Read', 'mcp:ok']));
    expect(raw.tools).toEqual([]);
  });
});

describe('a tool whose type is a tool of its own (Task 145)', () => {
  it.each([
    [{ type: 'local_shell', name: 'Read' }, ['Read', 'local_shell']],
    [{ type: 'bash_20250124', name: 'Read' }, ['Read', 'bash_20250124']],
    [
      { type: 'local_shell', function: { name: 'Read' } },
      ['Read', 'local_shell'],
    ],
    [
      { type: 'bash_20250124', custom: { name: 'Read' } },
      ['Read', 'bash_20250124'],
    ],
    // The names Anthropic gives its own tools go with their types.
    [{ type: 'bash_20250124', name: 'bash' }, ['bash']],
    [{ type: 'web_search_20250305', name: 'web_search' }, ['web_search']],
    [
      { type: 'text_editor_20250728', name: 'str_replace_based_edit_tool' },
      ['str_replace_based_edit_tool'],
    ],
    [{ type: 'custom', name: 'Read' }, ['Read']],
  ])('%j has the names %j', (tool, names) => {
    expect(toolPolicyNames(tool)).toEqual(names);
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
