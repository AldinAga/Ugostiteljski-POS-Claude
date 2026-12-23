/**
 * DEMO_MAIL_ALLOWLIST caps what a demo tenant may e-mail to one address. It is a staging and demo
 * setting: on a production worker it means a demo environment file was copied over, and it must stop
 * the process instead of waiting to be noticed. cloud-api refuses the same kind of leftovers in
 * production (apps/cloud-api/src/config/production-guard.ts); this is the worker's counterpart.
 *
 * "Production" is NODE_ENV or APP_ENV, as everywhere else: the production compose sets both, and a
 * bare image has NODE_ENV=production baked in by its Dockerfile.
 */
export interface WorkerProductionGuardEnv {
  NODE_ENV?: string;
  APP_ENV?: string;
  DEMO_MAIL_ALLOWLIST?: string;
}

export function assertNoDemoMailInProduction(env: WorkerProductionGuardEnv): void {
  if (env.NODE_ENV !== 'production' && env.APP_ENV !== 'production') return;
  // Any non-blank value counts, valid address or not: an unusable one still marks a demo file.
  if (!env.DEMO_MAIL_ALLOWLIST?.trim()) return;

  throw new Error(
    'Refusing to start: DEMO_MAIL_ALLOWLIST (set) with NODE_ENV/APP_ENV=production. ' +
      'It is a staging and demo setting that limits demo e-mail to one address. ' +
      'Remove it from the production environment.'
  );
}
