import type { FastifyInstance } from 'fastify';

export const PUBLIC_API_PREFIX = '/api/v1/public';
declare module 'fastify' { interface FastifyContextConfig { publicApi?: true } }

/** Anonymous APIs expose shared public data and never require a user scope.
 * The host ingress admits this prefix without its user-auth subrequest. */
export function registerPublicApi(app: FastifyInstance, routes: (publicApi: FastifyInstance) => void) {
  void app.register(async publicApi => {
    publicApi.addHook('onRoute', route => {
      route.config = { ...route.config, publicApi: true };
      route.schema = { ...route.schema, security: [] };
    });
    routes(publicApi);
  }, { prefix: PUBLIC_API_PREFIX });
}
