/**
 * Root ESLint config (legacy .eslintrc format, ESLint 8.x).
 *
 * Most packages/apps in this monorepo run a bare `eslint src/` (or similar)
 * lint script with no local config and no `--ext` flag. Without a resolvable
 * config, ESLint 8 falls back to its default file extensions (.js only),
 * so a directory containing only .ts/.tsx files matches nothing and CLI
 * reports "No files matching the pattern ... were found" -- this was
 * misread as a per-package bug because turbo's parallel `lint` pipeline
 * aborts on the first failure and reports a different package each run,
 * depending on scheduling order. Every workspace package running plain
 * TypeScript through a bare `eslint <dir>/` script hit the exact same
 * failure; only packages that already passed `--ext` explicitly (or ship
 * their own eslintrc, e.g. packages/ui-mobile) were unaffected.
 *
 * This root config gives every package without its own eslintrc a real,
 * resolvable TypeScript-aware configuration once their lint scripts are
 * updated to pass `--ext .ts,.tsx` (see individual package.json changes).
 * Packages that already set their own `"root": true` config (ui-mobile)
 * are unaffected by this file per ESLint's cascading resolution rules.
 */
module.exports = {
  root: true,
  parser: '@typescript-eslint/parser',
  plugins: ['@typescript-eslint'],
  extends: ['eslint:recommended', 'plugin:@typescript-eslint/recommended'],
  parserOptions: {
    ecmaVersion: 2022,
    sourceType: 'module',
  },
  env: {
    es2022: true,
    node: true,
  },
  rules: {
    '@typescript-eslint/no-explicit-any': 'off',
    // Plugin v8 (hoisted for this root config) crashes under ESLint 8 on this rule (allowShortCircuit); off until the packages move to ESLint 9.
    '@typescript-eslint/no-unused-expressions': 'off',
    '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
  },
  ignorePatterns: ['dist/', 'node_modules/', '.next/', 'coverage/'],
};
