import { parentLinkPreflight } from '../modules/parent-link/parent-link.preflight';

/**
 * Run on the server with the production env loaded, before the first deploy as a child:
 *   ts-node -r tsconfig-paths/register src/scripts/parent-link-preflight.ts
 * Reads the environment only; contacts nothing and prints no token.
 */
const result = parentLinkPreflight(process.env);
if (result.ok) {
  console.log('parent-link preflight: OK');
} else {
  console.error('parent-link preflight: NOT READY');
  for (const p of result.problems) console.error(` - ${p}`);
  process.exitCode = 1;
}
