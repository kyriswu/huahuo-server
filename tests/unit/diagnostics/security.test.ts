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
import { InvestigationTools } from '../../../src/modules/diagnostics/agent-tools.js';
import type { CodeIndex } from '../../../src/modules/diagnostics/code-index.js';
import type { DiagnosticComposer, ChatInput } from '../../../src/modules/diagnostics/remote.js';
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
  const registeredCopies = vi.fn<BusinessReader['registeredCopies']>(async () => []);
  const tasksByTrace = vi.fn<BusinessReader['tasksByTrace']>(async () => []);
  const byUserTrace = vi.fn(async () => ({state:'no-match' as const,evidence:[]}));
  const chat = vi.fn<(input: ChatInput) => Promise<string>>().mockResolvedValue('日志里有三次上传超时，具体原因不清楚。');
  const composer: DiagnosticComposer = { search: async () => [], chat };
  const service = new DiagnosticService(settings,appConfig,{registeredLog,registeredCopies,tasksByTrace,candidates},
    {read},composer,{...monitor,byUserTrace});
  return {service,registeredLog,registeredCopies,tasksByTrace,candidates,read,chat,monitor,byUserTrace,file,log};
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

  it('answers any question for either authorized role without candidate menus or a role-specific report', async () => {
    const {service,candidates,read,monitor,chat,tasksByTrace} = fixture();
    const signal=AbortSignal.timeout(5000);
    const first = await service.turn(scope,{logId,question:'上传成功了吗'},signal);
    expect(first.choices).toEqual([]); expect(first.engineering).toBeUndefined();
    expect(chat.mock.calls[0]![0].facts.join(' ')).toContain('无法把其中某条');
    expect(candidates.mock.calls[0]?.[0]).toBe(firstUser);
    expect(read).toHaveBeenCalledWith(resourceId,undefined,'oss-version:fixture',signal);
    expect(monitor.related).not.toHaveBeenCalled();
    const next = await service.turn({...scope,role:'superadmin'}, {logId,question:'蓝牙重连了吗',
      history:[{question:'上传成功了吗',answer:first.answer}]},signal);
    expect(next.answer).toBe(first.answer); expect(next.engineering).toBeUndefined();
    expect(chat.mock.lastCall?.[0].question).toBe('蓝牙重连了吗');
    expect(chat.mock.lastCall?.[0].history).toHaveLength(1);
    expect(tasksByTrace).toHaveBeenCalledWith(firstUser,expect.any(Number),expect.any(Number),['trace-fixture-upload'],signal);
    expect(JSON.stringify(chat.mock.calls)).toContain('trace-fixture-upload');
    expect(JSON.stringify(chat.mock.calls)).toContain(firstUser);
  });

  it('automatically follows a registered trace into DB and Loki, and can narrow records by a supplied time', async () => {
    const {service,candidates,monitor,chat}=fixture();
    candidates.mockResolvedValueOnce({items:[candidate({traceId:'trace-fixture-upload'})],truncated:false});
    await service.turn(scope,{logId,question:'文件上传成功了吗'},AbortSignal.timeout(4000));
    expect(monitor.related).toHaveBeenCalledTimes(1);
    expect(chat.mock.lastCall?.[0].facts.join(' ')).toContain('已核对原文件');
    candidates.mockResolvedValueOnce({items:[candidate(),candidate({at:new Date(testDate+'T06:00:00Z')})],truncated:false});
    await service.turn(scope,{logId,question:'上午10:00上传的那条呢'},AbortSignal.timeout(4000));
    expect(monitor.related).toHaveBeenCalledTimes(2);
    expect(chat.mock.lastCall?.[0].facts.join(' ')).toContain('缺少追踪号确认');
  });

  it('a local attachment only gains account scope after a byte-identical comparison with registered OSS',async ()=>{
    const {service,candidates,registeredCopies,registeredLog,tasksByTrace,monitor,byUserTrace,read,file,log}=fixture();
    const signal=AbortSignal.timeout(4000);
    registeredCopies.mockResolvedValue([log]);
    const other = Buffer.from(file); other[50] = other[50]! ^ 1;
    read.mockResolvedValueOnce(Readable.from([other]));
    const unverified=await service.attach(scope,file,signal);
    await service.turn(scope,{...unverified,question:'上传成功了吗'},signal);
    expect(candidates).not.toHaveBeenCalled();expect(registeredLog).not.toHaveBeenCalled();
    expect(tasksByTrace).not.toHaveBeenCalled();expect(monitor.related).not.toHaveBeenCalled();expect(byUserTrace).not.toHaveBeenCalled();
    await expect(service.turn({...scope,sessionId:secondUser},{...unverified,question:'查询'},signal)).rejects.toMatchObject({statusCode:404});
    const verified=await service.attach(scope,file,signal);
    await service.turn(scope,{...verified,question:'上传成功了吗'},signal);
    expect(candidates).toHaveBeenCalledTimes(1);expect(registeredLog).toHaveBeenCalledTimes(2);
    registeredLog.mockResolvedValueOnce(undefined);
    await expect(service.turn(scope,{...verified,question:'后来呢'},signal)).rejects.toMatchObject({statusCode:404});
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

  it('can follow a non-task trace across test services and verifies the account in every returned line',async ()=>{
    const now=Date.now(), trace='trace-login-fixture';
    const stream=(userId:string,env:string)=>({stream:{env,service:'identity',role:'api'},
      values:[[String(BigInt(now)*1_000_000n),JSON.stringify({userId,traceId:trace,env,service:'identity',role:'api',
        event:'login.step.finished',statusCode:200,msg:'private body'})]]});
    const fetcher=vi.fn(async()=>Response.json({status:'success',data:{resultType:'streams',result:[
      stream(firstUser,'test'),stream(secondUser,'test'),stream(firstUser,'prod') ]}}));
    const reader=new LokiReader(settings,fetcher as unknown as typeof fetch);
    const result=await reader.byUserTrace(firstUser,trace,now-10000,now+1000,AbortSignal.timeout(2000));
    expect(result.evidence).toHaveLength(1);expect(result.evidence[0]!.summary).toContain('statusCode=200');
    expect(JSON.stringify(result)).toContain('private body');
    expect(JSON.stringify(result)).not.toContain(secondUser);
    const [url]=fetcher.mock.calls[0] as unknown as [URL,RequestInit];
    expect(url.searchParams.get('query')).toContain('userId="'+firstUser+'"');
  });

  it('matches an uploaded App 401 to its gateway log before an account is available', async () => {
    const now = Date.now(), trace = '0e2cee2a310947169ee681957c23575e';
    const date = new Date(now).toISOString().slice(0, 10);
    const log = [
      { schemaVersion: 1, userId: firstUser, date, utcOffsetMinutes: 0 },
      { timestampMs: now, message: '实时连接失败', errorCode: 'UNAUTHORIZED', httpStatus: 401, traceId: trace },
    ].map(row => JSON.stringify(row)).join('\n');
    const labels = { env: 'test', service: 'huahuo-server', role: 'api-server' };
    const row = { ...labels, traceId: trace, event: 'http.server.completed', statusCode: 401,
      route: '/internal/v1/gateway/auth', msg: 'private backend content' };
    const at = String(BigInt(now) * 1_000_000n);
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ status: 'success', data: {
      resultType: 'streams', result: [
        { stream: labels, values: [row, { ...row, statusCode: 204 }, { ...row, traceId: resourceId },
          { ...row, event: 'private.record' }].map(item => [at, JSON.stringify(item)]) },
        { stream: { ...labels, env: 'prod' }, values: [[at, JSON.stringify({ ...row, env: 'prod' })]] },
      ],
    } }));
    const tasksByTrace = vi.fn<BusinessReader['tasksByTrace']>(async () => []);
    const service = new DiagnosticService(settings, appConfig, {
      registeredCopies: async () => [], registeredLog: async () => undefined, tasksByTrace,
      candidates: async () => ({ items: [], truncated: false }),
    }, { read: async () => { throw Error('unexpected object read'); } },
    { search: async () => [], chat: async () => 'fixture' }, new LokiReader(settings, fetcher));
    const tools = new InvestigationTools(service, {} as CodeIndex, {
      image: async () => { throw Error('unexpected image read'); },
      step: async () => { throw Error('unexpected model call'); },
    });
    const signal = AbortSignal.timeout(5000);
    const attached = await service.attach(scope, zip([{ name: 'part-1.jsonl', data: log }]), signal);
    const result = await tools.execute({ tool: 'readServiceLogs', args: { material: 1, terms: ['401'] } }, scope,
      [{ kind: 'file', id: attached.attachmentId, name: 'test-log.zip' }], '查一下这条 401', signal);
    expect(result.split('\n')).toHaveLength(2);
    expect(result).toContain('网关鉴权返回 HTTP 401');
    expect(result).not.toContain('private backend content');
    expect(result).toContain(trace);
    expect(tasksByTrace).not.toHaveBeenCalled();
    const [url, init] = fetcher.mock.calls[0]!;
    const query = new URL(String(url)).searchParams.get('query');
    expect(query).toContain('env="test"');
    expect(query).toContain('traceId="' + trace + '"');
    expect(query).toContain('statusCode >= 400');
    expect(init?.method).toBe('GET');
  });

  it('queries only the DB-owned task ID and test environment in Loki, rechecking returned stream and log identity',async ()=>{
    const selected=candidate({id:taskId,taskId,traceId:'trace-owned',at:new Date(Date.now()-30000),updatedAt:new Date()});
    const nanos=String(BigInt(Date.now()-10000)*1_000_000n);
    const stream=(env:string,rawEnv:string,id:string,trace:string)=>{
      return {stream:{env,service:'huahuo-server',role:'worker'},values:[[nanos,JSON.stringify({
        env:rawEnv,service:'huahuo-server',role:'worker',taskId:id,traceId:trace,event:'task.step.error',stage:'document_write_back',retryAttempt:1,resumeCount:3,msg:'DO NOT RETURN RAW CONTENT',
        err:{type:'ManagedExtractionError',code:'DOCUMENT_EXTRACTION_UNKNOWN',cause:{type:'TypeError',message:'DO NOT RETURN PROVIDER TEXT',cause:{type:'Error',code:'ECONNREFUSED'}}},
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
    expect(response.evidence[0]?.summary).toContain('stage=document_write_back');
    expect(response.evidence[0]?.summary).toContain('retryAttempt=1');
    expect(response.evidence[0]?.summary).toContain('code=ECONNREFUSED');
    expect(JSON.stringify(response)).not.toContain('DO NOT RETURN');
    const [url,request]=fetcher.mock.calls[0] as unknown as [URL,RequestInit];
    expect(url.pathname).toBe('/loki/api/v1/query_range');
    expect(url.searchParams.get('query')).toContain('env="test"');
    expect(url.searchParams.get('query')).toContain(`taskId="${taskId}"`);
    expect(request.method).toBe('GET');expect(request.redirect).toBe('error');
  });
});
