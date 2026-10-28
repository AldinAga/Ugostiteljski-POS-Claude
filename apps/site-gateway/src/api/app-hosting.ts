/**
 * Serves the till (pos-web) and the kitchen screen (kds-web) from the gateway's own LAN origin.
 *
 * WHY: a terminal on the restaurant LAN must keep working with the internet down, and the only
 * thing it can rely on is the box in the back office. Both apps are built with a base path
 * (`/kasa/`, `/kuhinja/`) when VITE_SERVED_BY_GATEWAY=1, so one gateway can host both on one
 * origin without their assets colliding.
 *
 * AUTH: the files are public by design (they are the same bundle anyone can download from the
 * cloud, and carry no data); the exemption lives in core/device-auth.ts and covers GET only.
 */

import fs from 'node:fs';
import fastifyStatic from '@fastify/static';
import helmet from '@fastify/helmet';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Logger } from '../core/logger.js';

export interface AppHostingOptions {
  /** Directory of the pos-web build; unset or missing means /kasa/ is not served. */
  posDist?: string;
  /** Directory of the kds-web build; unset or missing means /kuhinja/ is not served. */
  kdsDist?: string;
  logger: Logger;
}

export const POS_PREFIX = '/kasa';
export const KDS_PREFIX = '/kuhinja';

/**
 * Helmet's stock CSP minus `upgrade-insecure-requests`. That directive makes a browser rewrite
 * every subresource request to https, and the gateway is plain http on a LAN address with no
 * certificate: the page would load and then none of its scripts would. Everything else stays at
 * helmet's defaults (script-src 'self', no inline script, no object embeds).
 *
 * Menu photos are stored as root-relative paths (`/menu/<file>`) but served under the app
 * prefix (`/kasa/menu/<file>`); the till rewrites them (appAssetUrl in pos-web), because the
 * root is behind the device auth. 'self' covers the image ORIGIN only, not that path.
 * `data:` is helmet's own default for inlined icons.
 */
export function appContentSecurityPolicy(): Record<string, Iterable<string> | null> {
  const directives: Record<string, Iterable<string> | null> = {
    // The plugin carries helmet's own contentSecurityPolicy at runtime; its typings omit it.
    ...(
      helmet as unknown as {
        contentSecurityPolicy: { getDefaultDirectives(): Record<string, Iterable<string>> };
      }
    ).contentSecurityPolicy.getDefaultDirectives(),
  };
  directives['upgrade-insecure-requests'] = null;
  return directives;
}

/**
 * Options for the gateway-wide helmet registration in main.ts. The pages outside the app
 * prefixes (the root chooser, /admin, /setup) are the same plain-http LAN origin, so they need
 * the same CSP: with upgrade-insecure-requests the chooser's /kasa/pairing link was rewritten to
 * https and a new device never reached its waiting screen.
 */
export function gatewayHelmetOptions() {
  return { global: true, contentSecurityPolicy: { directives: appContentSecurityPolicy() } };
}

function hasFileExtension(urlPath: string): boolean {
  const last = urlPath.split('?')[0]!.split('/').pop() ?? '';
  return /\.[a-z0-9]+$/i.test(last);
}

async function hostApp(
  gateway: FastifyInstance,
  prefix: string,
  dist: string | undefined,
  label: string,
  logger: Logger
): Promise<void> {
  if (!dist || !fs.existsSync(`${dist}/index.html`)) {
    // Never pretend to serve an app that is not there: a 404 plus this line is the honest state.
    logger.warn(
      { dist: dist ?? null },
      `${prefix}/ is not served: no ${label} build found (set the dist directory env var)`
    );
    return;
  }

  gateway.get(prefix, async (_request, reply) => reply.redirect(`${prefix}/`, 302));

  await gateway.register(
    async (scope) => {
      scope.addHook('onRequest', async (_request, reply: FastifyReply) => {
        await reply.helmet({
          contentSecurityPolicy: { useDefaults: false, directives: appContentSecurityPolicy() },
        });
      });

      await scope.register(fastifyStatic, { root: dist, prefix: '/', wildcard: true });

      // Client-side routes (/kasa/orders/12) have no file: answer with the shell so a reload or a
      // bookmark works. A missing FILE (has an extension) stays a real 404, otherwise a stale
      // asset hash would come back as HTML and fail as a baffling script syntax error.
      scope.setNotFoundHandler((request, reply) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          return reply.status(404).send({
            error: { code: 'NOT_FOUND', message: 'Ruta ne postoji' },
          });
        }
        if (hasFileExtension(request.url)) {
          return reply.status(404).send({
            error: { code: 'NOT_FOUND', message: 'Datoteka ne postoji' },
          });
        }
        return reply.sendFile('index.html');
      });
    },
    { prefix }
  );
}

export async function registerAppHosting(
  gateway: FastifyInstance,
  options: AppHostingOptions
): Promise<void> {
  await hostApp(gateway, POS_PREFIX, options.posDist, 'pos-web', options.logger);
  await hostApp(gateway, KDS_PREFIX, options.kdsDist, 'kds-web', options.logger);
}
