import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { success } from '../../contracts/envelope.js';
import { Id, Strict } from '../identity/schemas.js';
import { DomainError } from '../identity/store.js';
import type { ChatAgentTurns } from './agent-turns.js';
import { maxMaterialChars } from './model.js';

const ref={threadId:Id,runId:Id};
const materialFields={prompt:Type.String({minLength:1,maxLength:maxMaterialChars*2}),
  attachments:Type.Array(Type.Object({resourceId:Id,sourceMessageId:Type.Optional(Id)},Strict),{minItems:1,maxItems:9}),
  assetReference:Type.Optional(Type.Object({contentAssetId:Id,sourceMessageId:Type.Optional(Id)},Strict))};
const submit=Type.Object({...ref,...materialFields},Strict);
const status=Type.Object({threadId:Id,runId:Type.Optional(Id)},Strict);
const claim=Type.Object({...ref,dispatchId:Type.Optional(Id),request:Type.Optional(Type.Object(materialFields,Strict))},Strict);
const cancel=Type.Object(ref,Strict);
const config={internalApi:{auth:'trusted-scope',runtimeSettings:true}} as const;

export function registerInternalChatAgentTurnRoutes(app:FastifyInstance,service:ChatAgentTurns) {
  app.post<{Body:Static<typeof submit>}>('/chat/agent-turns/submit',{config,schema:{body:submit}},async(req,reply)=>{
    if(!req.authScope)throw new DomainError(401,'UNAUTHORIZED');
    const result=await service.submit(req.authScope,req.body);
    return reply.code(202).send(success(result,req.id));
  });
  app.post<{Body:Static<typeof status>}>('/chat/agent-turns/status',{config,schema:{body:status}},async req=>{
    if(!req.authScope)throw new DomainError(401,'UNAUTHORIZED');
    return success(await service.status(req.authScope,req.body),req.id);
  });
  app.post<{Body:Static<typeof claim>}>('/chat/agent-turns/claim',{config,schema:{body:claim}},async req=>{
    if(!req.authScope)throw new DomainError(401,'UNAUTHORIZED');
    return success(await service.claim(req.authScope,req.body),req.id);
  });
  app.post<{Body:Static<typeof cancel>}>('/chat/agent-turns/cancel',{config,schema:{body:cancel}},async req=>{
    if(!req.authScope)throw new DomainError(401,'UNAUTHORIZED');
    return success(await service.cancel(req.authScope,req.body),req.id);
  });
}
