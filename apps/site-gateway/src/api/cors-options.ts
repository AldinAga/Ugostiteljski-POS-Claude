import type { FastifyCorsOptions } from '@fastify/cors';

/**
 * Options for the gateway-wide CORS registration in main.ts. `methods` is spelled out because
 * @fastify/cors 11 narrowed its default to the CORS-safelisted methods (GET, HEAD, POST): without
 * this a browser preflight for PUT, PATCH or DELETE from the web apps would be refused.
 */
export function gatewayCorsOptions(origins: string[]): FastifyCorsOptions {
  return {
    origin: origins,
    credentials: true,
    methods: 'GET,HEAD,PUT,PATCH,POST,DELETE',
  };
}
