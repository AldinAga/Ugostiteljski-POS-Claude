// kds-web has no @playwright/test dependency of its own (adding one touches pnpm-lock). The runner
// is pos-web's; this loads the same copy so spec and runner share one instance.
// shortcut: reaches into a sibling workspace, replace with a devDependency once the lockfile may change.
// Fallback: a fresh worktree has no pos-web/node_modules, so use the root pnpm store copy.
import { createRequire } from 'node:module';
import type * as PW from '@playwright/test';

const req = createRequire(import.meta.url);
const load = (): typeof PW => {
  try {
    return req('../../pos-web/node_modules/@playwright/test') as typeof PW;
  } catch {
    return req(
      '../../../node_modules/.pnpm/@playwright+test@1.62.1/node_modules/@playwright/test'
    ) as typeof PW;
  }
};
const pw = load();
export const { test, expect, defineConfig, devices } = pw;
