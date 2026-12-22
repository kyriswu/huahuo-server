import Fastify from 'fastify';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../../src/config/config.js';
import type { AdminScope } from '../../../src/modules/admin/service.js';
import { DomainError } from '../../../src/lib/domain-error.js';
import { diagnosticSettings, readerRole, type DiagnosticSettings } from '../../../src/modules/diagnostics/config.js';
import { DiagnosticService } from '../../../src/modules/diagnostics/service.js';
import { registerDiagnosticRoutes } from '../../../src/modules/diagnostics/routes.js';
import type { BusinessReader, Candidate, RegisteredLog } from '../../../src/modules/diagnostics/database.js';
import { LokiReader } from '../../../src/modules/diagnostics/loki.js';
import type { DiagnosticComposer, Finding } from '../../../src/modules/diagnostics/remote.js';
import { firstUser, secondUser, testDate, zip, logText } from '../../support/diagnostic-archive.js';

const logId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const resourceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const taskId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const key = 'diagnostics-local-unit-signing-secret-0123456789';
const settings: DiagnosticSettings = { environment:'test',databaseUrl:`postgresql://${readerRole}:fixture@127.0.0.1:5432/test`,
  harnessOrigin:'http://127.0.0.1:4120',lokiOrigin:'http://127.0.0.1:3100',signingKey:key };
const appConfig = { role:'admin',appEnv:'test',databaseUrl:'postgresql://runtime:fixture@127.0.0.1:5432/test',
  storageDriver:'aliyun-oss',storageAliyunOss:{bucket:'fixture'} } as AppConfig;
const scope: AdminScope = { adminId: firstUser, sessionId: logId, username:'fixture-agent', role:'operator', canReadClientLogs:true };

const result = { confidence:'confirmed' as const,title:'已核对',explanation:'已读取',customerReply:'示例',nextStep:'核对' };
function candidate(extra: Partial<Candidate> = {}): Candidate {
  return {id:resourceId,taskId:null,assetId:null,resourceId,at:new Date(testDate+'T02:00:00Z'),
    updatedAt:new Date(testDate+'T02:00:01Z'),state:'ready',errorCode:null,traceId:null,resource:'linked-ready',
    bytes:1024,acceptedAt:null,finishedAt:null,logState:null,linked:true,...extra};
}
function fixture() {
  const file = zip([{name:'part-1.jsonl',data:logText()}]);
  const log: RegisteredLog = {logId,userId:firstUser,logDate:testDate,resourceId,bucket:'fixture',version:'oss-version:fixture',size:file.length};
  const registeredLog = vi.fn(async id => id===logId ? log : undefined);
  const candidates = vi.fn<BusinessReader['candidates']>(async () => ({items:[candidate()],truncated:false}));
  const read = vi.fn(async () => Readable.from([file]));
  const monitor = { related:vi.fn(async () => ({state:'no-match' as const,evidence:[]})) };
  const findings: Finding[]=[];
  const composer: DiagnosticComposer = {
    plan:async input=>({scenario:input.previous==='unknown'?'upload':input.previous,focus:input.question==='重试'?'action':'status'}),
    report:async input=>{findings.push(input.finding);return result},
  };
  const service = new DiagnosticService(settings,appConfig,{registeredLog,candidates},{read},composer,monitor);
  return {service,registeredLog,candidates,read,findings,monitor,file};
}

describe('diagnostic authorization and isolation', () => {
  it('requires separate credentials and the current test database target', () => {
    const env = {DIAGNOSTICS_ENABLED:'true',DIAGNOSTICS_DATABASE_URL:settings.databaseUrl,
      DIAGNOSTICS_HARNESS_ORIGIN:settings.harnessOrigin,DIAGNOSTICS_LOKI_ORIGIN:settings.lokiOrigin,DIAGNOSTICS_SIGNING_KEY:key};
    expect(diagnosticSettings(appConfig,env)).toMatchObject({environment:'test'});
    expect(()=>diagnosticSettings(appConfig,{...env,DIAGNOSTICS_DATABASE_URL:appConfig.databaseUrl})).toThrow(/DATABASE_SCOPE/);
    expect(()=>diagnosticSettings(appConfig,{...env,DIAGNOSTICS_DATABASE_URL:settings.databaseUrl.replace('/test','/production')})).toThrow(/DATABASE_SCOPE/);
    expect(()=>diagnosticSettings({...appConfig,appEnv:'production'},env)).toThrow(/ENVIRONMENT_DISABLED/);
  });

  it('requires explicit target confirmation without a trusted correlation and scopes choice to session/log', async () => {
    const {service,candidates,findings,read,monitor} = fixture();
    const signal=AbortSignal.timeout(3000);
    const first = await service.turn(scope,{logId,question:'上传成功了吗'},signal);
    expect(findings.at(-1)).toBe('choose-target');
    expect(first.engineering).toBeUndefined();
    expect(candidates.mock.calls[0]?.[0]).toBe(firstUser);
    expect(read).toHaveBeenCalledWith(resourceId,undefined,'oss-version:fixture',signal);
    const id=first.choices[0]!.id;
    const other=await service.turn({...scope,sessionId:secondUser},{logId,question:'核对',previous:'upload',choice:id},signal);
    expect(other.selectedChoice).toBeUndefined();
    expect(monitor.related).not.toHaveBeenCalled();
    const confirmed=await service.turn(scope,{logId,question:'核对',previous:'upload',choice:id},signal);
    expect(findings.at(-1)).toBe('upload-ready');
    expect(confirmed.selectedChoice).toBe(id);
    expect(monitor.related).toHaveBeenCalledTimes(1);
    expect(confirmed.engineering).toBeUndefined();
    const action=await service.turn(scope,{logId,question:'重试',previous:'upload',choice:id},signal);
    expect(findings.at(-1)).toBe('read-only');
    expect(action.sources.database).toBe('not-requested');
    expect(monitor.related).toHaveBeenCalledTimes(1);
  });

  it('does not use a manually attached userId or trace to query any database or Loki',async ()=>{
    const {service,candidates,registeredLog,monitor,file,findings}=fixture();
    const signal=AbortSignal.timeout(3000);
    const attached=await service.attach(scope,file,signal);
    const response=await service.turn(scope,{attachmentId:attached.attachmentId,question:'上传成功了吗'},signal);
    expect(response.sources.database).toBe('not-requested');
    expect(findings.at(-1)).toBe('local-only');
    expect(candidates).not.toHaveBeenCalled();
    expect(registeredLog).not.toHaveBeenCalled();
    expect(monitor.related).not.toHaveBeenCalled();
    await expect(service.turn({...scope,sessionId:secondUser},{attachmentId:attached.attachmentId,question:'查询'},signal)).rejects.toMatchObject({statusCode:404});
  });

  it('rejects revoked/anonymous access and missing CSRF before reading archive or exposing results',async ()=>{
    const {service,read}=fixture();
    const app=Fastify();
    app.setErrorHandler((error, req, reply) => {
      const status = error instanceof DomainError ? error.statusCode : 500;
      reply.code(status).send({success:false,error:{code:error instanceof DomainError?error.code:'INTERNAL_ERROR',
        message:'failure',userMessageKey:'fixture',retryable:false},traceId:req.id});
    });
    let authorized=true, checks=0, revokeAfterFirst=false;
    const scopes=new WeakMap<object,AdminScope>();
    registerDiagnosticRoutes(app,{
      auth:async req=>{
        if(req.headers.authorization!=='fixture') throw new DomainError(401,'ADMIN_UNAUTHORIZED');
        if(revokeAfterFirst && ++checks>1) authorized=false;
        scopes.set(req,{...scope,canReadClientLogs:authorized});
      },
      csrf:async req=>{ if(req.headers['x-csrf-token']!=='ok')throw new DomainError(403,'CSRF_INVALID'); },
      scope:req=>scopes.get(req)!,
    },appConfig,service);
    const request = (headers:Record<string,string>)=>app.inject({method:'POST',url:'/admin/api/v1/diagnostics/turn',headers,payload:{logId,question:'上传'}});
    try {
      expect((await request({})).statusCode).toBe(401);
      expect((await request({authorization:'fixture'})).statusCode).toBe(403);
      authorized=false;
      expect((await request({authorization:'fixture','x-csrf-token':'ok'})).statusCode).toBe(403);
      expect(read).not.toHaveBeenCalled();
      authorized=true; revokeAfterFirst=true;
      expect((await request({authorization:'fixture','x-csrf-token':'ok'})).statusCode).toBe(403);
    } finally { await app.close(); }
  });

  it('queries only the DB-owned task ID and test environment in Loki, rechecking returned stream and log identity',async ()=>{
    const selected=candidate({id:taskId,taskId,traceId:'trace-owned',at:new Date(Date.now()-30000),updatedAt:new Date()});
    const nanos=String(BigInt(Date.now()-10000)*1_000_000n);
    const stream=(env:string,rawEnv:string,id:string,trace:string)=>{
      return {stream:{env,service:'huahuo-server',role:'worker'},values:[[nanos,JSON.stringify({
        env:rawEnv,service:'huahuo-server',role:'worker',taskId:id,traceId:trace,event:'task.step.started',msg:'DO NOT RETURN RAW CONTENT',
      })]]};
    };
    const fetcher=vi.fn(async()=>Response.json({status:'success',data:{resultType:'streams',result:[
      stream('test','test',taskId,'trace-owned'),stream('prod','prod',taskId,'trace-owned'),
      stream('test','prod',taskId,'trace-owned'),stream('test','test',resourceId,'trace-owned'),
      stream('test','test',taskId,'trace-other'),
    ]}}));
    const reader=new LokiReader(settings,fetcher as unknown as typeof fetch);
    const response=await reader.related(selected,AbortSignal.timeout(3000));
    expect(response.state).toBe('matched');expect(response.evidence).toHaveLength(1);
    expect(JSON.stringify(response)).not.toContain('DO NOT RETURN');
    const [url,request]=fetcher.mock.calls[0] as unknown as [URL,RequestInit];
    expect(url.pathname).toBe('/loki/api/v1/query_range');
    expect(url.searchParams.get('query')).toContain('env="test"');
    expect(url.searchParams.get('query')).toContain(`taskId="${taskId}"`);
    expect(request.method).toBe('GET');expect(request.redirect).toBe('error');
  });
});
