import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      'coverage/**',
      'coverage-e2e/**',
      '*.config.*',
      'test/jest-e2e.json',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.ts'],
    rules: {
      // TypeScript already reports undefined identifiers at compile time;
      // ESLint's no-undef is not TS-aware and would flag jest/node globals.
      'no-undef': 'off',
      // Common pragmatic relaxations for NestJS module code.
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/explicit-function-return-type': 'off',
      '@typescript-eslint/explicit-module-boundary-types': 'off',
      '@typescript-eslint/interface-name-prefix': 'off',
      // Express type augmentation (declare global { namespace Express ... })
      // is the only supported way to extend the Request interface; the rule
      // still flags runtime `namespace` usage.
      '@typescript-eslint/no-namespace': ['error', { allowDeclarations: true }],
      // A leading underscore is this codebase's existing marker for "deliberately
      // unused" -- it is already used for signature-shaped params in the in-memory
      // drizzle test stores (_projection, _table, _cols) and for interface methods
      // that ignore an argument (_job, _body). Without these patterns the rule
      // flags the convention itself, which pushes people to delete the parameter
      // and change the signature, or to reach for a blanket disable.
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
          // `const { secret, ...rest } = obj` is the idiomatic way to build an
          // object WITHOUT a field; the omitted binding is the point, not a slip.
          ignoreRestSiblings: true,
        },
      ],
    },
  }
);
