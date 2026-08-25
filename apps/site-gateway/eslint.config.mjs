import js from '@eslint/js';
import tseslint from 'typescript-eslint';

// This package declared a `lint` script long before it had a config, so
// `eslint src --ext .ts` exited 2 ("couldn't find a configuration file") on
// every run. Turbo reported that as a failure, but a config error and a lint
// failure are indistinguishable in the CI log, so the gate looked broken
// rather than red-for-a-reason. Same shape as kds-web/pos-web's flat config.
export default tseslint.config(js.configs.recommended, ...tseslint.configs.recommended, {
  ignores: ['dist/**', 'node_modules/**', 'data/**', '*.config.ts', '*.config.mjs'],
  rules: {
    // TypeScript reports undefined identifiers at compile time; the base rule
    // is not TS-aware and flags node globals.
    'no-undef': 'off',
    '@typescript-eslint/no-explicit-any': 'off',
    // A leading underscore is the codebase-wide marker for "deliberately
    // unused" (see apps/cloud-api/eslint.config.mjs for the same block).
    '@typescript-eslint/no-unused-vars': [
      'error',
      {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
        ignoreRestSiblings: true,
      },
    ],
  },
});
