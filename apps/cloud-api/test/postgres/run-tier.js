#!/usr/bin/env node
/**
 * Runs the real-Postgres tier with `--experimental-vm-modules`.
 *
 * WHY A RUNNER AND NOT JUST AN ENV VAR IN THE SCRIPT: the flag has to be in
 * NODE_OPTIONS before the process starts, and `NODE_OPTIONS=... jest` in an npm
 * script is a Unix-ism — on Windows npm runs scripts through cmd.exe, which
 * reads that as a command named "NODE_OPTIONS=...". The alternative is a
 * cross-env dependency for one variable; this is four lines and no dependency.
 *
 * WHY THE FLAG AT ALL: PGlite loads its WASM build through a dynamic import(),
 * and Jest's CJS test environment refuses one without this flag, failing with
 * ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING_FLAG from inside the harness rather
 * than from anything a spec did. It is harmless on the CI path, where
 * DATABASE_URL is set and PGlite is never constructed.
 */
const { spawnSync } = require('node:child_process');
const { join } = require('node:path');

const result = spawnSync(
  process.execPath,
  [join(__dirname, '..', '..', 'node_modules', 'jest', 'bin', 'jest.js'), ...process.argv.slice(2)],
  {
    cwd: join(__dirname, '..', '..'),
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --experimental-vm-modules`.trim(),
    },
  }
);

process.exit(result.status ?? 1);
