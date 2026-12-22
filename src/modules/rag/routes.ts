import type { FastifyInstance, FastifyRequest } from 'fastify';
import { readTrustedScope } from '../identity/trusted-scope.js';
import type { RagQueryService } from './query-service.js';
import { createRagQueryRoute } from './query-routes.js';

export function registerRagRoutes(app: FastifyInstance, queryService: RagQueryService) {
  const guard = async (request: FastifyRequest) => {
    request.authScope = readTrustedScope(request.headers, request.id);
  };
  const { route, handler } = createRagQueryRoute(queryService, guard);
  app.post('/api/v1/rag/query', route, handler);
  app.post('/api/v1/kb/content-assets/query', route, handler);
}
