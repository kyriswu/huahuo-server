import type { Socket } from 'node:net';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Value } from '@sinclair/typebox/value';
import type { TSchema } from '@sinclair/typebox';
import { success } from '../../../contracts/envelope.js';
import { withRequestCancellation } from '../../../http/request-cancellation.js';
import { DomainError } from '../../../lib/domain-error.js';
import type { WorldCitation } from '../read.js';
import { worldCitationBody, worldSearchBody, type WorldPrincipal, type WorldSearchInput } from './contracts.js';
import { allowedPlatforms } from './policy.js';
import type { WorldSearchService } from './service.js';

// The deployment authenticates the connection and grants a platform scope specifically for world reads.
export type VerifyWorldWorkload = (socket: Socket) => Promise<WorldPrincipal | undefined>;
export const worldPaths = {search:'/world/search',read:'/world/citations/read'} as const;

export function registerWorldSearchRoutes(app: FastifyInstance, service: Pick<WorldSearchService,'search'|'readCitation'>,
  verify: VerifyWorldWorkload) {
  const identities = new WeakMap<FastifyRequest,WorldPrincipal>();
  const config = {internalApi:{auth:'workload' as const, authorize:async (request:FastifyRequest) => {
    const principal = await verify(request.raw.socket);
    if (!principal) throw new DomainError(403,'FORBIDDEN');
    identities.set(request,{workload:principal.workload,platforms:allowedPlatforms(principal),allowJev:principal.allowJev===true});
  }}};

  function route<T>(path:string, body:TSchema, run:(who:WorldPrincipal, input:T, signal:AbortSignal)=>Promise<unknown>) {
    app.post(path,{
      config, bodyLimit:8*1024, schema:{body},
      // Keep Fastify's default coercion and removal of additional fields out of this strict contract.
      validatorCompiler:()=> (input:unknown) => Value.Check(body,input) ?
        {value:input} : {error:new DomainError(400,'WORLD_SEARCH_INVALID')},
    }, async (request,reply) => {
      const principal = identities.get(request);
      if (!principal) throw new DomainError(403,'FORBIDDEN');
      if (Object.keys(request.query as object).length) throw new DomainError(400,'WORLD_SEARCH_INVALID');
      return withRequestCancellation(reply,async signal =>
        success(await run(principal,request.body as T,signal),request.id));
    });
  }
  route<WorldSearchInput>(worldPaths.search,worldSearchBody,(who,input,signal)=>service.search(who,input,signal));
  route<WorldCitation>(worldPaths.read,worldCitationBody,(who,input,signal)=>service.readCitation(who,input,signal));
}
