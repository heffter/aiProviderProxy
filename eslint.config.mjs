// ESLint flat config (epic AIPP-2, subtask 2.2).
//
// Zero-warning policy for all source and test code. Every directory under
// src/ is listed below; a new one must be added here and to
// tsconfig.gates.json (Task 96).

import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      'coverage/**',
      // Claude Code agent worktrees are separate checkouts with their own builds.
      '.claude/**',
    ],
  },
  {
    files: [
      'src/gateway/**/*.ts',
      'src/protocols/**/*.ts',
      'src/providers/**/*.ts',
      'src/models/**/*.ts',
      'src/lifecycle/**/*.ts',
      'src/routing/**/*.ts',
      'src/integrations/**/*.ts',
      'src/ops/**/*.ts',
      'src/config/**/*.ts',
      'src/cli/**/*.ts',
      'src/tools/**/*.ts',
      'src/net/**/*.ts',
      'src/runtime/**/*.ts',
      'src/council/**/*.ts',
      'src/proxy/**/*.ts',
      'src/identity.ts',
      'src/index.ts',
      'src/fixtures/**/*.ts',
      'test/**/*.ts',
    ],
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    rules: {
      // TypeScript resolves identifiers; no-undef would false-flag Node/DOM globals.
      'no-undef': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      // Route secret-bearing values through src/config/redact.ts (subtask 2.4).
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'CallExpression[callee.object.name="JSON"][callee.property.name="stringify"][arguments.0.name=/^(config|headers|credential|credentials)$/]',
          message:
            'Do not JSON.stringify config/headers/credentials directly; use safeStringify from src/config/redact.ts.',
        },
      ],
    },
  },
  {
    // The redaction utility and its tests legitimately handle raw secret shapes.
    files: ['src/config/redact.ts', 'test/config/**/*.ts'],
    rules: { 'no-restricted-syntax': 'off' },
  },
  prettier,
);
