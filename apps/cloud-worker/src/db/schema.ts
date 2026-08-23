/**
 * Single source of truth for the database schema.
 *
 * The worker deliberately does NOT redeclare `notification_deliveries` /
 * `push_tokens` — it re-exports cloud-api's drizzle schema so that a column
 * rename or an enum change in
 * apps/cloud-api/src/database/schema/index.ts is a compile error here rather
 * than a silent write of the wrong shape.
 *
 * The import goes through cloud-api's *built* output rather than its source
 * because cloud-worker compiles with `rootDir: ./src`; reaching into another
 * app's `src/` would break the emit layout.
 *
 * DEPLOYMENT/CI CAVEAT (verified, not assumed): turbo's `build` task declares
 * `dependsOn: ["^build"]`, so `turbo build` does build cloud-api first. But
 * turbo's `typecheck` task declares `dependsOn: ["^typecheck"]`, NOT
 * `^build` — so on a clean checkout `turbo typecheck` can run here before
 * apps/cloud-api/dist exists and will fail to resolve this import. Either run
 * `turbo build` first, or change the root turbo.json `typecheck` task to
 * `dependsOn: ["^build"]` (that file is outside this app's ownership, so it
 * is flagged here rather than edited).
 */
export * from '@ugostiteljski-pos/cloud-api/dist/database/schema/index.js';
