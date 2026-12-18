/**
 * Demo seed ima poznate lozinke i PIN-ove (seed-credentials.ts) pa nikad ne sme da se izvrsi
 * nad produkcijom. Greska je glasna: bacanje zavrsava proces sa exit != 0 u seed.ts i
 * demo-tenant.ts, a remote-deploy.sh radi pod `set -e`, pa deploy staje. Nema tihog preskakanja.
 */
export function assertDemoSeedAllowed(script: string, env: NodeJS.ProcessEnv = process.env): void {
  const production = env.APP_ENV === 'production' || env.NODE_ENV === 'production';
  if (!production) return;
  throw new Error(
    `[${script}] odbijeno: demo seed upisuje poznate lozinke i PIN-ove i ne sme da radi kad je ` +
      `APP_ENV=production (ili NODE_ENV=production). Nista nije upisano u bazu.`
  );
}
