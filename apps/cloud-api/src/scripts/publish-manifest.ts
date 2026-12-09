/**
 * Publish the POS module manifest to Centralni admin.
 *
 * WHY: Centralni admin only knows which modules the POS has (and can show their On/Off switches)
 * after the POS tells it. The manifest is built from @pos/module-registry, so this is a plain
 * "run after a release that changes modules" step:
 *
 *   CENTRAL_ADMIN_URL=https://... CENTRAL_ADMIN_PUBLISHER_TOKEN=pk_... \
 *     pnpm --filter cloud-api publish:manifest      (after `pnpm --filter cloud-api build`)
 *
 * The version is this package's version; Centralni admin accepts only a strictly higher one, so
 * bump apps/cloud-api/package.json before publishing a changed module set. A 409 saying the
 * version is already there is reported as such and is NOT a failure (re-running is harmless);
 * every other problem exits non-zero and says what went wrong. The token is never printed.
 */
import { buildPosManifest } from '@pos/module-registry';

export interface PublishDeps {
  env: Record<string, string | undefined>;
  fetchFn: typeof fetch;
  version: string;
  log: (message: string) => void;
}

/** 409 codes meaning "Centralni admin already has this version (or a newer one)". */
const ALREADY_PUBLISHED = new Set(['manifest_version_exists', 'manifest_version_not_newer']);

/** Returns the process exit code; never throws. */
export async function publishManifest(deps: PublishDeps): Promise<number> {
  const { env, fetchFn, version, log } = deps;
  const baseUrl = env.CENTRAL_ADMIN_URL?.trim();
  const token = env.CENTRAL_ADMIN_PUBLISHER_TOKEN?.trim();
  if (!baseUrl || !token) {
    log('Greška: CENTRAL_ADMIN_URL i CENTRAL_ADMIN_PUBLISHER_TOKEN moraju biti postavljeni.');
    return 1;
  }

  const url = `${baseUrl.replace(/\/+$/, '')}/v1/products/pos/manifests`;
  // Scrub the token from anything echoed back (error messages from fetch can embed headers).
  const scrub = (text: string) => text.split(token).join('[token]');

  let response: Response;
  try {
    response = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(buildPosManifest(version)),
    });
  } catch (err) {
    log(scrub(`Neuspešno: Centralni admin nije dostupan (${(err as Error).message}).`));
    return 1;
  }

  let code: string | undefined;
  if (!response.ok) {
    try {
      const body = (await response.json()) as { error?: unknown; code?: unknown };
      const raw = body?.error ?? body?.code;
      code = typeof raw === 'string' ? raw : undefined;
    } catch {
      code = undefined;
    }
  }

  if (response.ok) {
    log(`Manifest verzije ${version} je objavljen u Centralnom adminu.`);
    return 0;
  }
  if (response.status === 409 && code && ALREADY_PUBLISHED.has(code)) {
    log(`Manifest verzije ${version} je već objavljeno (${code}); ništa nije promenjeno.`);
    return 0;
  }
  log(
    scrub(
      `Neuspešno: Centralni admin je odgovorio sa ${response.status}${code ? ` (${code})` : ''}.`
    )
  );
  return 1;
}

async function main(): Promise<number> {
  // package.json sits two levels above both src/scripts and dist/scripts.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { version } = require('../../package.json') as { version: string };
  return publishManifest({
    env: process.env,
    fetchFn: fetch,
    version,
    log: (m) => console.log(m),
  });
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`Neuspešno: ${(err as Error).message}`);
      process.exit(1);
    }
  );
}
