// kds-web has no @playwright/test dependency of its own (adding one touches pnpm-lock). The runner
// is pos-web's; this loads the same copy so spec and runner share one instance.
// shortcut: reaches into a sibling workspace, replace with a devDependency once the lockfile may change.
import { createRequire } from 'node:module';
import type * as PW from '@playwright/test';

const pw = createRequire(import.meta.url)(
  '../../pos-web/node_modules/@playwright/test'
) as typeof PW;
export const { test, expect, defineConfig, devices } = pw;
