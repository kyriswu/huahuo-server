import { Readable } from 'node:stream';
import { AliyunOssStorageAdapter } from '../../src/integrations/object-storage/aliyun-oss.js';
import { backfillDefaultOriginals } from '../../src/modules/default-content-assets/backfill.js';
import { beforeAll,afterAll,describe,it,expect,vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { ContentAssetService } from '../../src/modules/content-assets/service.js';
import { ContentAssetIndexService } from '../../src/modules/ingestion/service.js';
import { ManticoreFileDocuments } from '../../src/integrations/search-index/file-documents.js';
import { transaction } from '../../src/modules/identity/store.js';
import type { DefaultAssetTemplate } from '../../src/modules/default-content-assets/model.js';
import type { FastifyInstance } from 'fastify';
import { loadTestConfig as loadConfig } from '../sms-fixture.js';
import { migrate } from '../../src/db/migrate.js';
import { createDependencies, poolFor } from '../../src/plugins/dependencies.js';
import { digest } from '../../src/lib/crypto.js';
import * as appCrypto from '../../src/lib/crypto.js';
import { buildApiServer } from '../../src/apps/api-server.js';
import { buildAdminServer } from '../../src/apps/admin.js';
import { AdminService } from '../../src/modules/admin/service.js';
import { hashPassword, mac } from '../../src/modules/identity/crypto.js';
import * as identityCrypto from '../../src/modules/identity/crypto.js';
import { IdentityService } from '../../src/modules/identity/service.js';
import { OtpStore } from '../../src/modules/identity/otp-store.js';
import { BearerCache } from '../../src/modules/identity/bearer-cache.js';
import { fixtureAccessToken, insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';
import { SendSmsResponse, SendSmsResponseBody } from '@alicloud/dysmsapi20170525';
import { AliyunSmsService, type AliyunSmsSdk } from '../../src/integrations/aliyun-sms.js';
import { AuthMessageError, AuthMessages } from '../../src/integrations/auth-messages.js';
import { AliyunSmsProvider, AuthSmsProvider } from '../../src/integrations/sms.js';
import { loadAliyunOtpConfig } from '../../src/config/sms.js';
import { smsEnv, recordingSms } from '../sms-fixture.js';
const migrationUrl=process.env.TEST_DATABASE_MIGRATION_URL;
if(!migrationUrl||!/^huahuo_test_[a-z0-9_]+$/.test(new URL(migrationUrl).pathname.slice(1)))throw new Error('ISOLATED_TEST_DATABASE_REQUIRED');
const secret='test-app-secret-'.repeat(4),adminSecret='test-admin-secret-'.repeat(4);
const common={...process.env,STORAGE_DRIVER:'local',APP_ENV:'test',LOG_LEVEL:'silent',APP_TOKEN_SECRET:secret,ADMIN_SESSION_SECRET:adminSecret,APP_PUBLIC_BASE_URL:'http://localhost:3000',ADMIN_PUBLIC_BASE_URL:'http://localhost:3001'};
// Exercise live ticket isolation with an injected transport and an isolated database.
const apiConfig={...loadConfig('api-server',{...common,...testJwtEnv,DATABASE_URL:process.env.TEST_DATABASE_API_URL,HUAHUO_STUDIO_AUTH_ENABLED:'true'}),smsAliyun:loadAliyunOtpConfig(smsEnv)};
const limitsPrefix=apiConfig.queuePrefix+':auth:limits:';
const adminConfig=loadConfig('admin',{...common,APP_ENV:'development',ADMIN_LAN_HOST:'192.168.1.5',DATABASE_URL:process.env.TEST_DATABASE_ADMIN_URL});
const testOss = { endpoint: 'https://oss-cn-beijing.aliyuncs.com', region: 'oss-cn-beijing', bucket: 'fixture-originals',
 accessKeyId: 'fixture', accessKeySecret: 'fixture', secure: true, timeoutMs: 1000, maxBytes: 8388608 };
const root=poolFor(loadConfig('migrate',{DATABASE_URL:migrationUrl}));
const adminPool=poolFor(adminConfig);
let api:FastifyInstance,admin:FastifyInstance;
let dependencies: ReturnType<typeof createDependencies>;
const transport=recordingSms();
let next=100;
interface Session {accessToken:string;refreshToken:string;user:{userId:string};workspace:{workspaceId:string};}
const remote=()=>`127.1.${Math.floor(next/250)}.${next++%250+1}`;
// Simulate gateway admission for client-facing identity scenarios. The backend
// receives only the authenticated scope, while JWT revocation/rotation is tested
// through the actual auth subrequest endpoint on every protected external request.
const send=async(app:FastifyInstance,url:string,payload?:object,headers:Record<string,string>={},method='POST',ip=remote())=>{
 if(app===api && headers.authorization && url.startsWith('/api/v1/') && !['/api/v1/auth/login','/api/v1/auth/refresh','/api/v1/auth/sms-code'].includes(url)){
  const admission=await app.inject({url:'/internal/v1/gateway/auth',headers:{authorization:headers.authorization},remoteAddress:ip});
  if(admission.statusCode!==204)return admission;
  headers={...headers};delete headers.authorization;
  for(const name of ['x-huahuo-user-id','x-huahuo-session-id','x-huahuo-auth-method'])headers[name]=String(admission.headers[name]);
 }
 return app.inject({method:method as 'POST',url,payload,headers,remoteAddress:ip});
};
const auth=(s:Pick<Session, 'accessToken'>)=>({authorization:'Bearer '+s.accessToken});
function otpKeys(phone:string) {
 const base=apiConfig.queuePrefix+':auth:otp:'+mac(secret,identityCrypto.normalizePhone(phone));
 return {active:base+':active',cooldown:base+':cooldown',sequence:base+':sequence',receipt:(key:string)=>base+':receipt:'+mac(secret,key)};
}
const skipCooldown=(phone:string)=>dependencies.bearerCache!.del(otpKeys(phone).cooldown);
const nextPhone=()=>'1380000'+String(next++).padStart(4,'0');
async function ticket(phone=nextPhone()){const r=await send(api,'/api/v1/auth/sms-code',{phone,purpose:'sign_in'});expect(r.statusCode).toBe(200);const data=r.json().data;expect(data).toMatchObject({providerMode:'live'});expect(data).not.toHaveProperty('testCode');return {phone,...data,code:transport.codeFor(data.smsRequestId)};}
function loginBody(t:{phone:string;smsRequestId:string;code:string},device='fixture-device') {return {phone:t.phone,smsRequestId:t.smsRequestId,smsCode:t.code,clientType:'app' as const,clientId:device,agreementAccepted:true,agreementVersion:'2026-08-20',privacyVersion:'2026-08-20',clientVersion:'p02-fixture',timeZone:'Asia/Shanghai'};}
async function deviceLoginBody(phone:string, clientId:string) {
 await skipCooldown(phone);
 return loginBody(await ticket(phone),clientId);
}
type LoginBody = Omit<ReturnType<typeof loginBody>, 'clientType'> & { clientType: 'app' | 'web' };
async function login(body?:LoginBody):Promise<Session>{const r=await send(api,'/api/v1/auth/login',body??loginBody(await ticket()));expect(r.statusCode).toBe(200);return r.json().data;}
beforeAll(async () => {
 await migrate(loadConfig('migrate', { DATABASE_URL: migrationUrl }));
 dependencies = createDependencies(apiConfig);
 api = await buildApiServer({ config: {...apiConfig,storageAliyunOss:testOss}, sms: transport.sms, dependencies });
 admin = await buildAdminServer({ config: {...adminConfig,storageAliyunOss:testOss} });
 // Redis can be up while the Bearer cache's own connection is still opening.
 await vi.waitFor(async () => {
  expect(await dependencies.bearerCache!.ping()).toBe('PONG');
 }, { timeout: 5000 });
}, 20000);
afterAll(async()=>{await api?.close();await admin?.close();await root.end();await adminPool.end();});
describe('P02 real PG identity and scope',()=>{
 const webBearerKey = (access: string) => `${apiConfig.queuePrefix}:auth:bearer:web:v1:${apiConfig.jwt.keyId}:${digest(access)}`;
 const admit = (session: Pick<Session, 'accessToken'>) => send(api, '/internal/v1/gateway/auth', undefined, auth(session), 'GET');
 const refresh = (session: Pick<Session, 'refreshToken'>) => send(api, '/api/v1/auth/refresh', { refreshToken: session.refreshToken });
 const replacementChallenge = 'Bearer error="invalid_token", reason="AUTH_SESSION_REPLACED"';
 function expectReplaced(response: Awaited<ReturnType<typeof send>>) {
  expect(response.statusCode).toBe(401);
  expect(response.headers['www-authenticate']).toBe(replacementChallenge);
  expect(response.json().error.code).toBe('AUTH_SESSION_REPLACED');
 }
 function expectOrdinaryDenial(response: Awaited<ReturnType<typeof send>>) {
  expect(response.statusCode).toBe(401);
  expect(response.headers['www-authenticate']).not.toBe(replacementChallenge);
  expect(response.json().error.code).not.toBe('AUTH_SESSION_REPLACED');
 }
 it('caches a verified Web Bearer session in Redis and skips PostgreSQL on the next admission', async () => {
  const session = await login({...loginBody(await ticket()), clientType:'web'}), redis = dependencies.bearerCache!;
  const key = webBearerKey(session.accessToken);
  expect(await redis.get(key)).toBeNull();
  const query = vi.spyOn(dependencies.pool!, 'query');
  const isAdmission = (sql: unknown) => typeof sql === 'object' && sql !== null &&
    'name' in sql && sql.name === 'identity_access_admission';
  const remember=vi.spyOn(BearerCache.prototype,'remember');
  try {
   const first = await admit(session), repeated = await admit(session);
   expect([first.statusCode, repeated.statusCode]).toEqual([204, 204]);
   expect(first.headers['x-trace-id']).not.toEqual(repeated.headers['x-trace-id']);
   expect(remember).toHaveBeenCalledTimes(1);
   const [, , checkedAt, sessionExpiresAt]=remember.mock.calls[0]!;
   const expiresAt=Math.min(checkedAt+15_000,sessionExpiresAt);
   expect(JSON.parse((await redis.get(key))!)).toEqual({
    userId: session.user.userId, sessionId: first.headers['x-huahuo-session-id'], expiresAt,
   });
   // The admission and Redis PXAT share an absolute timestamp. Redis PTTL may
   // briefly exceed 15 seconds when the Redis and application wall clocks differ.
   expect(await redis.pexpiretime(key)).toBe(expiresAt);
   expect(await redis.pttl(key)).toBeGreaterThan(0);
   expect(query.mock.calls.filter(([sql]) => isAdmission(sql))).toHaveLength(1);
   await redis.del(key);
   expect((await admit(session)).statusCode).toBe(204);
   expect(query.mock.calls.filter(([sql]) => isAdmission(sql))).toHaveLength(2);
  } finally { remember.mockRestore();query.mockRestore(); }
 });
 it('replaces the cache on refresh and invalidates it before logout completes', async () => {
  const session = await login({...loginBody(await ticket()), clientType:'web'}), redis = dependencies.bearerCache!;
  expect((await admit(session)).statusCode).toBe(204);
  const response = await send(api, '/api/v1/auth/refresh', { refreshToken: session.refreshToken });
  expect(response.statusCode).toBe(200);
  const pair = response.json().data;
  expect(await redis.get(webBearerKey(session.accessToken))).toBe('!');
  expect(JSON.parse((await redis.get(webBearerKey(pair.accessToken)))!).userId).toBe(session.user.userId);
  expect((await admit(session)).statusCode).toBe(401);
  expect((await send(api, '/api/v1/auth/logout', undefined, auth(pair))).statusCode).toBe(200);
  expect(await redis.get(webBearerKey(pair.accessToken))).toBe('!');
  expect((await admit(pair)).statusCode).toBe(401);
 });
 it('invalidates a populated cache when PostgreSQL commits an account suspension', async () => {
  const session = await login({...loginBody(await ticket()), clientType:'web'}), redis = dependencies.bearerCache!;
  expect((await admit(session)).statusCode).toBe(204);
  const key = webBearerKey(session.accessToken);
  const client = await root.connect();
  try {
   await client.query('BEGIN');
   await client.query("UPDATE users SET status='suspended' WHERE id=$1", [session.user.userId]);
   expect(JSON.parse((await redis.get(key))!).userId).toBe(session.user.userId);
   await client.query('COMMIT');
  } finally { await client.query('ROLLBACK'); client.release(); }
  await vi.waitFor(async () => expect(await redis.get(key)).toBe('!'));
  expect((await admit(session)).statusCode).toBe(401);
 });
 it.each(['access-expired','session-expired','revoked','missing','wrong-user','suspended'] as const)('rejects direct logout with a %s session without revoking other sessions',async state=>{
  const userId=await insertFixtureUser(root),sessionId=randomUUID(),otherSessionId=randomUUID();
  await insertFixtureSession(root,userId,otherSessionId,'other-active-client');
  if(state!=='missing')await insertFixtureSession(root,state==='wrong-user'?await insertFixtureUser(root):userId,sessionId,'invalid-client');
  if(state==='access-expired')await root.query("UPDATE user_sessions SET access_expires_at=now()-interval '1 second' WHERE id=$1",[sessionId]);
  if(state==='session-expired')await root.query("UPDATE user_sessions SET access_expires_at=now()-interval '2 seconds',expires_at=now()-interval '1 second' WHERE id=$1",[sessionId]);
  if(state==='revoked')await root.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1',[sessionId]);
  if(state==='suspended')await root.query("UPDATE users SET status='suspended' WHERE id=$1",[userId]);
  const headers={'x-huahuo-user-id':userId,'x-huahuo-session-id':sessionId,'x-huahuo-auth-method':'bearer'};
  for(const path of ['me/profile','recorder-bindings','recorder-bindings/status?deviceId=card','news/domains','news/tags']){
   const response=await api.inject({url:'/api/v1/'+path,headers});
   expect(response.statusCode).toBe(401);
   expect(response.json().error.code).toBe('AUTH_SESSION_EXPIRED');
  }
  for(const action of ['logout','logout-all']){
   const response=await api.inject({method:'POST',url:`/api/v1/auth/${action}`,headers});
   expect(response.statusCode).toBe(401);
   expect(response.json().error.code).toBe('AUTH_SESSION_EXPIRED');
  }
  expect((await root.query('SELECT revoked_at FROM user_sessions WHERE id=$1',[otherSessionId])).rows[0].revoked_at).toBeNull();
  expect((await root.query("SELECT count(*)::int n FROM user_audit_events WHERE user_id=$1 AND action IN ('auth.logout','auth.logout_all')",[userId])).rows[0].n).toBe(0);
 });
 it('serializes concurrent direct logout-all calls and preserves other users',async()=>{
  const userId=await insertFixtureUser(root),otherUser=await insertFixtureUser(root),sessions=[randomUUID(),randomUUID()];
  for(const sessionId of sessions)await insertFixtureSession(root,userId,sessionId,sessionId);
  const otherSessionId=randomUUID();await insertFixtureSession(root,otherUser,otherSessionId);
  const responses=await Promise.all(sessions.map(sessionId=>api.inject({method:'POST',url:'/api/v1/auth/logout-all',headers:{'x-huahuo-user-id':userId,'x-huahuo-session-id':sessionId,'x-huahuo-auth-method':'bearer'}})));
  expect(responses.map(response=>response.statusCode).sort()).toEqual([200,401]);
  expect((await root.query('SELECT count(*)::int n FROM user_sessions WHERE user_id=$1 AND revoked_at IS NOT NULL',[userId])).rows[0].n).toBe(2);
  expect((await root.query('SELECT revoked_at FROM user_sessions WHERE id=$1',[otherSessionId])).rows[0].revoked_at).toBeNull();
  expect((await root.query("SELECT count(*)::int n FROM user_audit_events WHERE user_id=$1 AND action='auth.logout_all'",[userId])).rows[0].n).toBe(1);
 });
 it('refreshes Studio cookies once under concurrency and honors logout/account suspension on the next admission',async()=>{
  const s=await login();
  await root.query("UPDATE user_sessions SET access_expires_at=now()-interval '1 second' WHERE user_id=$1",[s.user.userId]);
  const headers={'x-forwarded-method':'GET','x-forwarded-uri':'/agent/api/agents/huox',cookie:`huahuo-studio-access=${s.accessToken}; huahuo-studio-refresh=${s.refreshToken}`};
  const admissions=await Promise.all(Array.from({length:4},()=>send(api,'/internal/v1/gateway/auth',undefined,headers,'GET')));
  expect(admissions.map(r=>r.statusCode)).toEqual([204,204,204,204]);
  expect((await root.query('SELECT count(*)::int n FROM refresh_tokens t JOIN user_sessions s ON s.id=t.session_id WHERE s.user_id=$1',[s.user.userId])).rows[0].n).toBe(2);
  const admission=admissions[0]!;
  expect(admission.headers['x-huahuo-auth-method']).toBe('cookie');
  expect(admission.headers['set-cookie']).toBeUndefined();
  const refreshed=['x-huahuo-studio-access-cookie','x-huahuo-studio-refresh-cookie'].map(name=>String(admission.headers[name]).split(';')[0]).join('; ');
  const businessHeaders=Object.fromEntries(['x-huahuo-user-id','x-huahuo-session-id','x-huahuo-auth-method'].map(name=>[name,String(admission.headers[name])]));
  expect((await api.inject({url:'/api/v1/me/status',headers:businessHeaders})).statusCode).toBe(200);
  expect((await send(api,'/internal/v1/gateway/logout',undefined,{origin:apiConfig.gatewayStudio.origin,cookie:refreshed})).statusCode).toBe(200);
  const repeatedLogout=await send(api,'/internal/v1/gateway/logout',undefined,{origin:apiConfig.gatewayStudio.origin,cookie:refreshed});
  expect(repeatedLogout.statusCode).toBe(200);
  expect(repeatedLogout.headers['set-cookie']).toHaveLength(2);
  expect((repeatedLogout.headers['set-cookie'] as string[]).every(cookie=>cookie.includes('Max-Age=0'))).toBe(true);
  expect((await send(api,'/internal/v1/gateway/auth',undefined,headers,'GET')).statusCode).toBe(401);
  expect((await api.inject({url:'/api/v1/me/status',headers:businessHeaders})).statusCode).toBe(401);
  const suspended=await login();
  await root.query("UPDATE users SET status='suspended' WHERE id=$1",[suspended.user.userId]);
  const blocked=await send(api,'/internal/v1/gateway/auth',undefined,{...headers,cookie:`huahuo-studio-access=${suspended.accessToken}; huahuo-studio-refresh=${suspended.refreshToken}`},'GET');
  expect(blocked.statusCode).toBe(401);
 });
 it('authenticates gateway admission with the same JWT and active user/session checks',async()=>{
  const path='/internal/v1/gateway/auth';
  expect((await send(api,path,undefined,{},'GET')).statusCode).toBe(401);
  expect((await send(api,path,undefined,{authorization:'Bearer fake.jwt.signature'},'GET')).statusCode).toBe(401);
  const s=await login();
  const allowed=await send(api,path,undefined,auth(s),'GET');
  expect(allowed.statusCode).toBe(204);expect(allowed.body).toBe('');
  expect(allowed.headers['x-huahuo-user-id']).toBe(s.user.userId);expect(allowed.headers['x-huahuo-auth-method']).toBe('bearer');
  expect(allowed.headers['x-huahuo-session-id']).toMatch(/^[a-f0-9-]{36}$/);
  await send(api,'/api/v1/auth/logout',undefined,auth(s));
  expect((await send(api,path,undefined,auth(s),'GET')).statusCode).toBe(401);
  const suspended=await login();
  await root.query("UPDATE users SET status='suspended' WHERE id=$1",[suspended.user.userId]);
  expect((await send(api,path,undefined,auth(suspended),'GET')).statusCode).toBe(401);
 });
 it('publishes the Server JWT verification key through JWKS',async()=>{
  const r=await send(api,'/.well-known/jwks.json',undefined,{},'GET');
  expect(r.statusCode).toBe(200);
  expect(r.json().keys).toHaveLength(1);
  expect(r.json().keys[0]).toMatchObject({alg:'EdDSA',use:'sig',key_ops:['verify'],crv:'Ed25519'});
 });
 it('App login/status/profile response has real required consumer fields',async()=>{
  const s=await login();expect(s.workspace.workspaceId).toMatch(/^[a-f0-9-]{36}$/);
  const r=await send(api,'/api/v1/me/status',undefined,auth(s),'GET');expect(r.statusCode).toBe(200);
  expect(r.json().data.user.phoneMasked).toMatch(/^\d{3}\*{4}\d{4}$/);expect(r.json().data.workspace.status).toBe('ready');
  expect(r.json().data).not.toHaveProperty('basicPositioningCompleted');
  const p=await send(api,'/api/v1/me/profile',undefined,auth(s),'GET');expect(p.json().data.profile.displayName).toBe('花火用户');
  const tokens=await root.query('SELECT access_hash FROM user_sessions WHERE user_id=$1',[s.user.userId]);expect(tokens.rows[0].access_hash===s.accessToken).toBe(false);
  expect((await root.query('SELECT count(*)::int n FROM user_agreement_acceptances WHERE user_id=$1',[s.user.userId])).rows[0].n).toBe(1);
 });
 it('OTP expiry, wrong phone, wrong purpose, attempt limit and repeat consume are rejected',async()=>{
  const t=await ticket();expect((await send(api,'/api/v1/auth/sms-code',{phone:t.phone,purpose:'reset-password'})).statusCode).toBe(400);
  const wrong={...loginBody(t),smsCode:t.code==='000000'?'111111':'000000'};
  for(let n=0;n<5;n++)expect((await send(api,'/api/v1/auth/login',wrong)).statusCode).toBe(401);
  expect((await send(api,'/api/v1/auth/login',loginBody(t))).statusCode).toBe(429);
  const expired=await ticket();await dependencies.bearerCache!.pexpire(otpKeys(expired.phone).active,0);
  expect((await send(api,'/api/v1/auth/login',loginBody(expired))).statusCode).toBe(401);
  const valid=await ticket();expect((await send(api,'/api/v1/auth/login',{...loginBody(valid),phone:'13900009999'})).statusCode).toBe(401);
  expect((await send(api,'/api/v1/auth/login',loginBody(valid))).statusCode).toBe(200);
  expect((await send(api,'/api/v1/auth/login',loginBody(valid))).statusCode).toBe(401);
 });
 it('shares OTP failures across resends and IPs, blocks new sends and unlocks on expiry',async()=>{
  const first=await ticket(),phone=first.phone,redis=dependencies.bearerCache!;
  const key=limitsPrefix+'otp:'+mac(secret,'+86'+phone);
  const wrong=(body:LoginBody)=>send(api,'/api/v1/auth/login',{...body,phone:'+86'+phone,smsCode:body.smsCode==='000000'?'111111':'000000'});
  expect((await wrong(loginBody(first))).statusCode).toBe(401);
  const second=await deviceLoginBody(phone,'retry');
  const attempts=await Promise.all(Array.from({length:6},()=>wrong(second)));
  expect(attempts.map(r=>r.statusCode).sort()).toEqual([401,401,401,401,429,429]);
  expect(await redis.get(key)).toBe('5');
  expect(await redis.ttl(key)).toBeGreaterThan(290);
  const until=await redis.pexpiretime(key);
  const blocked=await send(api,'/api/v1/auth/login',second);
  expect(blocked.json().error.code).toBe('SMS_CODE_ATTEMPTS_EXCEEDED');
  expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(290);
  await skipCooldown(phone);
  const count=transport.messages.size;
  const denied=await send(api,'/api/v1/auth/sms-code',{phone,purpose:'sign_in'});
  expect(denied.statusCode).toBe(429);
  expect(denied.json().error.code).toBe('SMS_RATE_LIMITED');
  expect(Number(denied.headers['retry-after'])).toBeGreaterThan(290);
  expect(transport.messages.size).toBe(count);
  expect(await redis.pexpiretime(key)).toBe(until);
  await redis.pexpire(key,1);
  await vi.waitFor(async()=>expect(await redis.get(key)).toBeNull());
  const third=loginBody(await ticket(phone));
  expect((await wrong(third)).statusCode).toBe(401);
  expect((await send(api,'/api/v1/auth/login',third)).statusCode).toBe(200);
  expect(await redis.get(key)).toBeNull();
 });
 it('atomically caps concurrent sends by IP without spending the denied phone budget',async()=>{
  const ip=remote(),redis=dependencies.bearerCache!,ipKey=limitsPrefix+'sms-ip:'+mac(secret,ip);
  const request=(phone:string)=>send(api,'/api/v1/auth/sms-code',{phone,purpose:'sign_in'},{},'POST',ip);
  const phones=Array.from({length:21},nextPhone);
  const responses=await Promise.all(phones.map(request));
  expect(responses.filter(r=>r.statusCode===200)).toHaveLength(20);
  const rejected=responses.findIndex(r=>r.statusCode===429);
  expect(rejected).toBeGreaterThanOrEqual(0);
  expect(await redis.get(ipKey)).toBe('20');
  expect(await redis.ttl(ipKey)).toBeGreaterThan(3580);
  const denied=phones[rejected]!,phoneKey=limitsPrefix+'sms-day:'+mac(secret,'+86'+denied);
  expect(await redis.get(phoneKey)).toBeNull();
  await redis.del(ipKey);
  await redis.set(phoneKey,'10','EX',86400);
  expect((await request(denied)).statusCode).toBe(429);
  expect(await redis.get(ipKey)).toBeNull();
 });
 it('limits login before verification and fails closed when Redis commands fail',async()=>{
  const redis=dependencies.bearerCache!,ip=remote(),body=loginBody(await ticket());
  const ipKey=limitsPrefix+'login:'+mac(secret,ip);
  await redis.set(ipKey,'59','EX',75);
  const until=await redis.pexpiretime(ipKey);
  const attempt=()=>send(api,'/api/v1/auth/login',{...body,smsRequestId:randomUUID()},{},'POST',ip);
  expect((await attempt()).statusCode).toBe(401);
  expect((await attempt()).statusCode).toBe(429);
  expect(await redis.pexpiretime(ipKey)).toBe(until);
  const count=transport.messages.size;
  // Wrong-type keys make the real Redis script fail without disconnecting unrelated tests.
  const phone=nextPhone();
  const invalid=[limitsPrefix+'sms-day:'+mac(secret,'+86'+phone),limitsPrefix+'otp:'+mac(secret,'+86'+body.phone)];
  for(const key of invalid)await redis.lpush(key,'wrong-type');
  try {
   for(const reply of [await send(api,'/api/v1/auth/sms-code',{phone,purpose:'sign_in'}),await send(api,'/api/v1/auth/login',body)]){
    expect(reply.statusCode).toBe(503);
    expect(reply.json().error).toMatchObject({code:'DEPENDENCY_NOT_READY',retryable:true});
   }
   expect(transport.messages.size).toBe(count);
  } finally {await redis.del(...invalid);}
  expect((await send(api,'/api/v1/auth/login',body)).statusCode).toBe(200);
 });
 it('OTP concurrency consumes once; login idempotency replays only its own transaction',async()=>{
  const t=await ticket();const responses=await Promise.all([send(api,'/api/v1/auth/login',loginBody(t)),send(api,'/api/v1/auth/login',loginBody(t))]);
  expect(responses.map(r=>r.statusCode).sort()).toEqual([200,401]);
  const u=await ticket(),key=randomUUID(),headers={'x-idempotency-key':key};
  const first=await send(api,'/api/v1/auth/login',loginBody(u),headers),second=await send(api,'/api/v1/auth/login',loginBody(u),headers);
  expect([first.statusCode,second.statusCode]).toEqual([200,200]);expect(first.json().data.accessToken===second.json().data.accessToken).toBe(true);
  const changed=await send(api,'/api/v1/auth/login',loginBody(u,'different-device'),headers);expect(changed.statusCode).toBe(409);
  const s=first.json().data;expect((await root.query('SELECT count(*)::int n FROM workspaces WHERE user_id=$1',[s.user.userId])).rows[0].n).toBe(1);
  const persisted=await root.query('SELECT response_cipher FROM api_idempotency WHERE key=$1',[key]);expect(persisted.rows[0].response_cipher.includes(s.refreshToken)).toBe(false);
 });
 it('App and Web login share one user and default workspace while current logout preserves the other client',async()=>{
  const t=await ticket(),first=await send(api,'/api/v1/auth/login',loginBody(t,'device-a'));
  const second=await send(api,'/api/v1/auth/login',{...await deviceLoginBody(t.phone,'browser-b'),clientType:'web'});
  expect(second.statusCode).toBe(200);const a=first.json().data,b=second.json().data;
  expect(a.user.userId).toBe(b.user.userId);
  expect((await root.query('SELECT client_type FROM user_sessions WHERE user_id=$1 ORDER BY client_type',[a.user.userId])).rows.map(row=>row.client_type)).toEqual(['app','web']);
  expect((await root.query('SELECT accepted_via FROM user_agreement_acceptances WHERE user_id=$1 ORDER BY accepted_via',[a.user.userId])).rows.map(row=>row.accepted_via)).toEqual(['app','web']);
  expect(a.workspace.workspaceId).toBe(b.workspace.workspaceId);
  expect((await send(api,'/api/v1/auth/logout',undefined,auth(a))).statusCode).toBe(200);
  expect((await send(api,'/api/v1/me/status',undefined,auth(a),'GET')).statusCode).toBe(401);
  expect((await send(api,'/api/v1/me/status',undefined,auth(b),'GET')).statusCode).toBe(200);
  expect((await send(api,'/api/v1/auth/logout-all',undefined,auth(b))).statusCode).toBe(200);
  expect((await send(api,'/api/v1/auth/refresh',{refreshToken:b.refreshToken})).statusCode).toBe(401);
 });
 it('admits the new App, marks only replaced devices, and ignores stale admissions from the previous release',async()=>{
  const phone=nextPhone();
  const initial=await login(await deviceLoginBody(phone,'old-phone'));
  const rotated=await refresh(initial);
  expect(rotated.statusCode).toBe(200);
  const old: Session={...initial,...rotated.json().data};
  const web=await login({...await deviceLoginBody(phone,'old-phone'),clientType:'web'});
  const oldAdmission=await admit(old);
  expect(oldAdmission.statusCode).toBe(204);
  expect(await dependencies.bearerCache!.get(webBearerKey(old.accessToken))).toBeNull();
  const nextDevice=await deviceLoginBody(phone,'new-phone');
  const wrongCode=nextDevice.smsCode==='000000'?'111111':'000000';
  expectOrdinaryDenial(await send(api,'/api/v1/auth/login',{...nextDevice,smsCode:wrongCode}));
  expect((await admit(old)).statusCode).toBe(204);

  const headers={'x-idempotency-key':randomUUID()};
  const signed=await send(api,'/api/v1/auth/login',nextDevice,headers);
  expect(signed.statusCode).toBe(200);
  const current: Session=signed.json().data;
  const retry=await send(api,'/api/v1/auth/login',nextDevice,headers);
  expect(retry.statusCode).toBe(200);
  expect(retry.json().data.accessToken).toBe(current.accessToken);

  // Simulate a node still holding the previous version's positive cache entry.
  const oldKey=`${apiConfig.queuePrefix}:auth:bearer:v1:${apiConfig.jwt.keyId}:${digest(old.accessToken)}`;
  await dependencies.bearerCache!.set(oldKey,JSON.stringify({
   userId:old.user.userId,sessionId:oldAdmission.headers['x-huahuo-session-id'],expiresAt:Date.now()+15_000,
  }),'PX',15_000);
  expectReplaced(await admit(old));
  expectReplaced(await refresh(old));
  expect((await admit(current)).statusCode).toBe(204);
  expect((await admit(web)).statusCode).toBe(204);

  const sameDevice = await login(await deviceLoginBody(phone,'new-phone'));
  expectOrdinaryDenial(await admit(current));
  expectOrdinaryDenial(await refresh(current));
  const staleRetry=await send(api,'/api/v1/auth/login',nextDevice,headers);
  expect(staleRetry.statusCode).toBe(409);
  expect(staleRetry.json().error.code).toBe('LOGIN_REPLAY_EXPIRED');
  expect((await send(api,'/api/v1/auth/logout',undefined,auth(sameDevice))).statusCode).toBe(200);
  expectOrdinaryDenial(await admit(sameDevice));
  expect((await admit(web)).statusCode).toBe(204);
 });
 it('only the newest SMS ticket can replace the App session when two devices log in concurrently',async()=>{
  const phone=nextPhone();
  const original=await login(await deviceLoginBody(phone,'original'));
  const b=await deviceLoginBody(phone,'B'), c=await deviceLoginBody(phone,'C');
  const [superseded,current]=await Promise.all([send(api,'/api/v1/auth/login',b),login(c)]);
  expect(superseded.statusCode).toBe(401);
  expect(superseded.json().error.code).toBe('SMS_CODE_EXPIRED');
  expect((await admit(current)).statusCode).toBe(204);
  expect((await refresh(current)).statusCode).toBe(200);
  expectReplaced(await admit(original));
  expectReplaced(await refresh(original));
  expect((await root.query("SELECT count(*)::integer AS active FROM user_sessions WHERE user_id=$1 AND client_type='app' AND revoked_at IS NULL",[original.user.userId])).rows[0].active).toBe(1);
 });
 it('replaces renewable legacy App sessions, including a known expired access JWT, while keeping ordinary failures distinct',async()=>{
  const phone=nextPhone(), original=await login(await deviceLoginBody(phone,'A')), userId=original.user.userId;
  const jti=randomUUID(), expiredAccess=await fixtureAccessToken(userId,jti,-10);
  await root.query("UPDATE user_sessions SET access_jti=$2,access_hash=$3,access_expires_at=now()-interval '10 seconds' WHERE access_hash=$1",
   [digest(original.accessToken),jti,digest(expiredAccess)]);
  expectOrdinaryDenial(await admit({accessToken:expiredAccess}));
  const oldB={accessToken:await insertFixtureSession(root,userId,randomUUID(),'B')};
  const oldC={accessToken:await insertFixtureSession(root,userId,randomUUID(),'C')};
  const newC=await login(await deviceLoginBody(phone,'C'));
  expectReplaced(await admit({accessToken:expiredAccess}));
  expectReplaced(await refresh(original));
  expectReplaced(await admit(oldB));
  expectOrdinaryDenial(await admit(oldC));
  expectOrdinaryDenial(await admit({accessToken:await fixtureAccessToken(userId,randomUUID(),-10)}));
  expectOrdinaryDenial(await admit({accessToken:'not.a.jwt'}));
  expect((await admit(newC)).statusCode).toBe(204);
 });
 it('refresh rotates, rejects old access, and reuse revokes the current family',async()=>{
  const s=await login();const r=await send(api,'/api/v1/auth/refresh',{refreshToken:s.refreshToken});expect(r.statusCode).toBe(200);const pair=r.json().data;
  expect(pair.rotated).toBe(true);expect(pair.refreshToken===s.refreshToken).toBe(false);
  expect((await send(api,'/api/v1/me/status',undefined,auth(s),'GET')).statusCode).toBe(401);
  expect((await send(api,'/api/v1/me/status',undefined,{authorization:'Bearer '+pair.accessToken},'GET')).statusCode).toBe(200);
  expect((await send(api,'/api/v1/auth/refresh',{refreshToken:s.refreshToken})).statusCode).toBe(401);
  expect((await send(api,'/api/v1/auth/refresh',{refreshToken:pair.refreshToken})).statusCode).toBe(401);
  expect((await send(api,'/api/v1/me/status',undefined,{authorization:'Bearer '+pair.accessToken},'GET')).statusCode).toBe(401);
 });
 it('atomically consumes a Refresh Token once under concurrent requests and revokes the reused session',async()=>{
  const s=await login();
  const responses=await Promise.all([
   send(api,'/api/v1/auth/refresh',{refreshToken:s.refreshToken}),
   send(api,'/api/v1/auth/refresh',{refreshToken:s.refreshToken}),
  ]);
  expect(responses.map(response=>response.statusCode).sort()).toEqual([200,401]);
  const pair=responses.find(response=>response.statusCode===200)!.json().data;
  expect((await root.query('SELECT count(*)::int n FROM refresh_tokens t JOIN user_sessions s ON s.id=t.session_id WHERE s.user_id=$1',[s.user.userId])).rows[0].n).toBe(2);
  expect((await root.query('SELECT revoked_at IS NOT NULL AS revoked FROM user_sessions WHERE user_id=$1',[s.user.userId])).rows[0].revoked).toBe(true);
  expect((await root.query("SELECT count(*)::int n FROM user_audit_events WHERE user_id=$1 AND action='auth.refresh_reuse'",[s.user.userId])).rows[0].n).toBe(1);
  expect((await send(api,'/api/v1/me/status',undefined,{authorization:'Bearer '+pair.accessToken},'GET')).statusCode).toBe(401);
  expect((await send(api,'/api/v1/auth/refresh',{refreshToken:pair.refreshToken})).statusCode).toBe(401);
 });
 it('expired access can refresh until absolute refresh expiry; malformed cross-audience tokens rejected',async()=>{
  const s=await login();await root.query("UPDATE user_sessions SET created_at=now()-interval '2 seconds',access_expires_at=now()-interval '1 second' WHERE user_id=$1",[s.user.userId]);
  expect((await send(api,'/api/v1/me/status',undefined,auth(s),'GET')).statusCode).toBe(401);
  expect((await send(api,'/api/v1/auth/refresh',{refreshToken:s.refreshToken})).statusCode).toBe(200);
  const e=await login();await root.query("UPDATE user_sessions SET created_at=now()-interval '3 seconds',access_expires_at=now()-interval '2 seconds',expires_at=now()-interval '1 second' WHERE user_id=$1",[e.user.userId]);
  expect((await send(api,'/api/v1/auth/refresh',{refreshToken:e.refreshToken})).statusCode).toBe(401);
  expect((await send(api,'/api/v1/me/status',undefined,{authorization:'Bearer admin_'+s.accessToken.slice(4)},'GET')).statusCode).toBe(401);
 });
 it('rejects valid tokens after their account or session relation disappears',async()=>{
  const account=await login();
  await root.query('DELETE FROM users WHERE id=$1',[account.user.userId]);
  expect((await send(api,'/api/v1/me/status',undefined,auth(account),'GET')).statusCode).toBe(401);
  expect((await send(api,'/api/v1/auth/refresh',{refreshToken:account.refreshToken})).statusCode).toBe(401);
  const session=await login();
  await root.query('DELETE FROM user_sessions WHERE user_id=$1',[session.user.userId]);
  expect((await send(api,'/api/v1/auth/refresh',{refreshToken:session.refreshToken})).statusCode).toBe(401);
 });
 it('two users cannot read or mutate each other; forged identity header/body is ineffective',async()=>{
  const a=await login(),b=await login(),path='/api/v1/workspaces/'+b.workspace.workspaceId;
  expect((await send(api,path,undefined,{...auth(a),'x-user-id':b.user.userId},'GET')).statusCode).toBe(404);
  expect((await send(api,path,{displayName:'tamper'},{...auth(a),'x-idempotency-key':randomUUID(),'if-match':'fake'},'PATCH')).statusCode).toBe(404);
  const draft={mode:'business',stepIndex:1,answers:{productDescription:'fixture'},deferred:true,expectedVersion:0};
  expect((await send(api,path+'/onboarding-draft',draft,{...auth(a),'x-idempotency-key':randomUUID()},'PATCH')).statusCode).toBe(404);
  expect((await send(api,'/api/v1/me/profile',{displayName:'Name',userId:b.user.userId},{...auth(a),'x-idempotency-key':randomUUID()},'PATCH')).statusCode).toBe(400);
  expect((await send(api,'/api/v1/me/profile',{displayName:'Name',avatarResourceId:randomUUID()},{...auth(a),'x-idempotency-key':randomUUID()},'PATCH')).statusCode).toBe(409);
 });
 it('workspaces create/switch/ETag/idempotency; default cannot be disabled',async()=>{
  const s=await login(),key=randomUUID(),h={...auth(s),'x-idempotency-key':key};
  const create=await send(api,'/api/v1/workspaces',{displayName:'第二空间',setAsDefault:false},h);expect(create.statusCode).toBe(200);
  const w=create.json().data;expect(w.contentCursor).toBe('0');expect(w.bootstrapReceiptId).toMatch(/^[a-f0-9-]{36}$/);
  const replay=await send(api,'/api/v1/workspaces',{displayName:'第二空间',setAsDefault:false},h);expect(replay.json().data.workspaceId).toBe(w.workspaceId);
  const path='/api/v1/workspaces/'+w.workspaceId;
  const sw=await send(api,path+'/set-default',undefined,{...auth(s),'x-idempotency-key':randomUUID(),'if-match':w.etag});expect(sw.statusCode).toBe(200);
  expect((await send(api,'/api/v1/me/status',undefined,auth(s),'GET')).json().data.workspace.workspaceId).toBe(w.workspaceId);
  expect((await send(api,path,{displayName:'stale'},{...auth(s),'x-idempotency-key':randomUUID(),'if-match':w.etag},'PATCH')).statusCode).toBe(412);
  expect((await send(api,path+'/disable',undefined,{...auth(s),'x-idempotency-key':randomUUID(),'if-match':sw.json().data.etag})).statusCode).toBe(409);
 });
 it('profile/timezone and draft persist with revisions; positioning does not invent AI completion',async()=>{
  const s=await login(),h=()=>({...auth(s),'x-idempotency-key':randomUUID()});
  expect((await send(api,'/api/v1/me/profile',{displayName:'测试创作者'},h(),'PATCH')).statusCode).toBe(200);
  expect((await send(api,'/api/v1/me/timezone',{timeZone:'Asia/Shanghai'},h(),'PUT')).statusCode).toBe(200);
  expect((await send(api,'/api/v1/me/timezone',{timeZone:'Invalid/Zone'},h(),'PUT')).statusCode).toBe(400);
  const path='/api/v1/workspaces/'+s.workspace.workspaceId+'/onboarding-draft';
  const input={mode:'business',stepIndex:1,answers:{productDescription:'产品'},deferred:true,expectedVersion:0};
  const saved=await send(api,path,input,h(),'PATCH');expect(saved.statusCode).toBe(200);expect(saved.json().data.version).toBe(1);expect(saved.json().data.deferredAt).not.toBeNull();
  expect((await send(api,path,input,h(),'PATCH')).statusCode).toBe(409);
  expect((await send(api,path,undefined,auth(s),'GET')).json().data.answers.productDescription).toBe('产品');
  const p=await send(api,'/api/v1/onboarding/creative-positioning',{name:'科技写作',industry:'科技',accountGoal:'知识分享',commonExpressions:[]},h());expect(p.statusCode).toBe(200);expect(p.json().data.onboardingCompleted).toBe(false);
  expect((await send(api,'/api/v1/creative-positionings',undefined,auth(s),'GET')).json().data.items[0].creativePositioningId).toBe(p.json().data.creativePositioning.creativePositioningId);
  const profile=(await send(api,'/api/v1/workspaces/current/profile',undefined,auth(s),'GET')).json().data;
  expect(profile.creativePositioning.creativePositioningId).toBe(p.json().data.creativePositioning.creativePositioningId);
  expect(Object.keys(profile).sort()).toEqual(['creativePositioning','workspaceId']);
  expect(profile.creativePositioning).not.toHaveProperty('contentLineId');
 });
 it('SMS sending is rate limited atomically and same-key retries reuse a receipt',async()=>{
  const phone='1390000'+String(next++).padStart(4,'0'),key=randomUUID(),h={'x-idempotency-key':key};
  const responses=await Promise.all([send(api,'/api/v1/auth/sms-code',{phone,purpose:'sign_in'},h),send(api,'/api/v1/auth/sms-code',{phone,purpose:'sign_in'},h)]);
  expect(responses.some(r=>r.statusCode===200)).toBe(true);
  const again=await send(api,'/api/v1/auth/sms-code',{phone,purpose:'sign_in'},h);expect(again.statusCode).toBe(200);
  expect((await send(api,'/api/v1/auth/sms-code',{phone,purpose:'sign_in'})).statusCode).toBe(429);
 });
 it('releases the SMS cooldown on successful login and keeps both sending quotas after logout',async()=>{
  const phone=nextPhone(),ip=remote(),headers={'x-idempotency-key':randomUUID()};
  const request=(h:Record<string,string>={})=>send(api,'/api/v1/auth/sms-code',{phone,purpose:'sign_in'},h,'POST',ip);
  const first=await request(headers);
  expect(first.statusCode).toBe(200);
  const {smsRequestId}=first.json().data;
  const body=loginBody({phone,smsRequestId,code:transport.codeFor(smsRequestId)});
  const wrong={...body,smsCode:body.smsCode==='000000'?'111111':'000000'};
  expect((await send(api,'/api/v1/auth/login',wrong)).statusCode).toBe(401);
  expect((await request()).statusCode).toBe(429);

  const session=await login(body);
  const count=transport.messages.size;
  expect((await request(headers)).json().data).toMatchObject({smsRequestId,cooldownSeconds:0});
  expect(transport.messages.size).toBe(count);
  expect((await send(api,'/api/v1/auth/logout',undefined,auth(session))).statusCode).toBe(200);
  const second=await request({'x-idempotency-key':randomUUID()});
  expect(second.statusCode).toBe(200);
  expect(second.json().data.smsRequestId).not.toBe(smsRequestId);
  expect(second.json().data.cooldownSeconds).toBeGreaterThan(0);
  expect((await request()).statusCode).toBe(429);
  expect(transport.messages.size).toBe(count+1);
  const keys=['sms-day:'+mac(secret,'+86'+phone),'sms-ip:'+mac(secret,ip)].map(key=>limitsPrefix+key);
  expect((await dependencies.bearerCache!.mget(...keys)).map(Number)).toEqual([2,2]);
 });
 it('consumes only once and keeps the cooldown if the account transaction rolls back',async()=>{
  const phone=nextPhone(),session=await login(loginBody(await ticket(phone)));
  const body=loginBody(await ticket(phone));
  await root.query("UPDATE users SET status='suspended' WHERE id=$1",[session.user.userId]);
  const denied=await send(api,'/api/v1/auth/login',body);
  expect(denied.statusCode).toBe(403);
  expect(denied.json().error.code).toBe('AUTH_ACCOUNT_DISABLED');
  expect((await send(api,'/api/v1/auth/login',body)).json().error.code).toBe('SMS_CODE_EXPIRED');
  expect((await send(api,'/api/v1/auth/sms-code',{phone,purpose:'sign_in'})).statusCode).toBe(429);
 });
 it('rejects stale same-key retries without sending or extending the receipt TTL',async()=>{
  const phone=nextPhone(),key=randomUUID(),redis=dependencies.bearerCache!,keys=otpKeys(phone);
  const request=()=>send(api,'/api/v1/auth/sms-code',{phone,purpose:'sign_in'},{'x-idempotency-key':key});
  const first=await request();
  expect(first.statusCode).toBe(200);
  const count=transport.messages.size,receipt=keys.receipt(key),until=await redis.pexpiretime(receipt);
  await redis.del(keys.cooldown,keys.active);
  await redis.hset(receipt,'expires','1');
  const replay=await request();
  expect(replay.statusCode).toBe(409);
  expect(replay.json().error.code).toBe('IDEMPOTENCY_KEY_EXPIRED');
  expect(transport.messages.size).toBe(count);
  expect(await redis.pexpiretime(receipt)).toBe(until);
 });
 it('reports the remaining cooldown without charging phone or IP quota, including concurrent retries',async()=>{
  const phone=nextPhone(),ip=remote(),headers={'x-idempotency-key':randomUUID()};
  const request=(h:Record<string,string>={})=>send(api,'/api/v1/auth/sms-code',{phone,purpose:'sign_in'},h,'POST',ip);
  const first=await request(headers);
  expect(first.statusCode).toBe(200);
  const {smsRequestId}=first.json().data;
  const count=transport.messages.size;
  await dependencies.bearerCache!.pexpire(otpKeys(phone).cooldown,19800);
  const [one,two,replay]=await Promise.all([request(),request({'x-idempotency-key':randomUUID()}),request(headers)]);
  for(const denied of [one,two]){
   expect(denied.statusCode).toBe(429);
   expect(denied.json().error.code).toBe('SMS_RATE_LIMITED');
   expect(Number(denied.headers['retry-after'])).toBeGreaterThanOrEqual(19);
   expect(Number(denied.headers['retry-after'])).toBeLessThanOrEqual(20);
  }
  expect(replay.statusCode).toBe(200);
  expect(replay.json().data.smsRequestId).toBe(smsRequestId);
  expect([19,20]).toContain(replay.json().data.cooldownSeconds);
  const keys=['sms-day:'+mac(secret,'+86'+phone),'sms-ip:'+mac(secret,ip)].map(key=>limitsPrefix+key);
  const hits=async()=> (await dependencies.bearerCache!.mget(...keys)).map(Number);
  expect(await hits()).toEqual([1,1]);
  await skipCooldown(phone);
  expect((await request(headers)).json().data).toMatchObject({smsRequestId,cooldownSeconds:0});
  expect(transport.messages.size).toBe(count);
  const retries=await Promise.all([request(),request()]);
  expect(retries.map(r=>r.statusCode).sort()).toEqual([200,429]);
  expect(await hits()).toEqual([2,2]);
  expect(transport.messages.size).toBe(count+1);
  const expiredReplay=await request(headers);
  expect(expiredReplay.statusCode).toBe(409);
  expect(expiredReplay.json().error.code).toBe('IDEMPOTENCY_KEY_EXPIRED');
 });
 it.each(['rejected','unknown'] as const)('keeps the last sent ticket usable after a %s resend',async outcome=>{
  const prior=await ticket(),ip=remote();
  const failure=new IdentityService(poolFor(apiConfig),apiConfig,{limitCache:dependencies.cache,sms:{send:async()=>{throw new AuthMessageError(outcome);}}});
  try{
   await skipCooldown(prior.phone);
   await expect(failure.sendCode({phone:prior.phone,purpose:'sign_in'},ip)).rejects.toMatchObject({code:'SMS_PROVIDER_FAILED'});
   expect((await send(api,'/api/v1/auth/login',loginBody(prior))).statusCode).toBe(200);
   expect((await send(api,'/api/v1/auth/sms-code',{phone:prior.phone,purpose:'sign_in'})).statusCode).toBe(429);
  }finally{await failure.pool.end();}
 });
 it('cannot reactivate a superseded pending request when the older send completes last',async()=>{
  const phone=nextPhone(),ip=remote();
  let older!:ReturnType<typeof loginBody>,newer!:ReturnType<typeof loginBody>;
  const slow=new IdentityService(poolFor(apiConfig),apiConfig,{limitCache:dependencies.cache,sms:{async send(message){
   older=loginBody({phone,smsRequestId:message.requestId,code:message.code});
   // Let a second request complete while this provider call is still outstanding.
   newer=await deviceLoginBody(phone,'other-device');
  }}});
  try{
   await expect(slow.sendCode({phone,purpose:'sign_in'},ip)).rejects.toMatchObject({statusCode:409,code:'SMS_CODE_EXPIRED'});
   const expired=await send(api,'/api/v1/auth/login',older);
   expect(expired.json().error.code).toBe('SMS_CODE_EXPIRED');
   expect((await send(api,'/api/v1/auth/login',newer)).statusCode).toBe(200);
  }finally{await slow.pool.end();}
 });
 it.each(['ordered','late','consumed','failed','legacy'] as const)(
  'orders OTP confirmations with identical millisecond deadlines (%s)',async scenario=>{
   const redis=dependencies.bearerCache!,phone=nextPhone(),keys=otpKeys(phone);
   const store=new OtpStore(dependencies.cache,apiConfig.queuePrefix);
   const phoneHash=mac(secret,identityCrypto.normalizePhone(phone)),ipHash=mac(secret,remote());
   const request=(key:string)=>({id:randomUUID(),phoneHash,keyHash:mac(secret,key),mode:'live' as const});
   const firstKey=randomUUID(),secondKey=randomUUID(),first=request(firstKey),second=request(secondKey);
   await store.reserve(first,ipHash);
   await expect(store.reserve(request(firstKey),ipHash)).rejects.toMatchObject({code:'SMS_DELIVERY_NOT_CONFIRMED'});
   await expect(store.reserve(request(secondKey),ipHash)).rejects.toMatchObject({code:'SMS_RATE_LIMITED'});
   await skipCooldown(phone);
   await store.reserve(second,ipHash);
   // Force the tie independently of Redis speed or host scheduling. Only shorten the later deadline.
   const deadline=await redis.hget(keys.receipt(firstKey),'expires');
   await redis.hset(keys.receipt(secondKey),'expires',deadline!);
   expect(await redis.get(keys.sequence)).toBe('2');
   expect(await redis.ttl(keys.sequence)).toBeGreaterThan(290);
   expect(await redis.ttl(keys.sequence)).toBeLessThanOrEqual(300);
   if(scenario==='legacy') await redis.hdel(keys.receipt(firstKey),'sequence');
   if(scenario==='ordered' || scenario==='failed') await store.finish(first,'first-hash');
   if(scenario==='failed'){
    await store.finish(second,null);
    await expect(store.consume(first,'first-hash')).resolves.toBeUndefined();
    return;
   }
   await store.finish(second,'second-hash');
   if(scenario==='consumed') await store.consume(second,'second-hash');
   if(scenario!=='ordered') await expect(store.finish(first,'first-hash')).rejects.toMatchObject({statusCode:409,code:'SMS_CODE_EXPIRED'});
   await expect(store.reserve(request(firstKey),ipHash)).rejects.toMatchObject({statusCode:409,code:'IDEMPOTENCY_KEY_EXPIRED'});
   await expect(store.reserve(request(secondKey),ipHash)).resolves.toMatchObject({smsRequestId:second.id});
   expect(await redis.get(keys.sequence)).toBe('2');
   expect(await redis.hget(keys.active,'id')).toBe(second.id);
   await expect(store.consume(first,'first-hash')).rejects.toMatchObject({statusCode:401,code:'SMS_CODE_EXPIRED'});
   if(scenario!=='consumed') await store.consume(second,'second-hash');
   await expect(store.consume(second,'second-hash')).rejects.toMatchObject({statusCode:401,code:'SMS_CODE_EXPIRED'});
  });
 it('provider failures do not create usable OTP and missing configuration never claims success',async()=>{
  const bad=new IdentityService(poolFor(apiConfig),apiConfig,{limitCache:dependencies.cache,sms:{send:async()=>{throw new Error('private-provider-key');}}});
  const phone='13999990001',key=randomUUID();
  try{await expect(bad.sendCode({phone,purpose:'sign_in'},remote(),key)).rejects.toMatchObject({code:'SMS_PROVIDER_FAILED'});
   expect(await dependencies.bearerCache!.hget(otpKeys(phone).receipt(key),'state')).toBe('failed');
   expect(await dependencies.bearerCache!.exists(otpKeys(phone).active)).toBe(0);
  }finally{await bad.pool.end();}
  const unconfigured=new IdentityService(root,{...apiConfig,smsAliyun:undefined},{limitCache:dependencies.cache});
  await expect(unconfigured.sendCode({phone:'13999990199',purpose:'sign_in'},remote())).rejects.toMatchObject({code:'SMS_PROVIDER_FAILED'});
 });
 it('rejects simulated receipts and codes without resending',async()=>{
  const phone='13999990005',key=randomUUID(),headers={'x-idempotency-key':key};
  const sent=await send(api,'/api/v1/auth/sms-code',{phone,purpose:'sign_in'},headers);
  expect(sent.statusCode).toBe(200);
  const ticket=sent.json().data,code=transport.codeFor(ticket.smsRequestId),count=transport.messages.size;
  const keys=otpKeys(phone);
  await dependencies.bearerCache!.hset(keys.receipt(key),'mode','mock');
  await dependencies.bearerCache!.hset(keys.active,'mode','mock');
  const replay=await send(api,'/api/v1/auth/sms-code',{phone,purpose:'sign_in'},headers);
  expect(replay.statusCode).toBe(409);expect(replay.json().error.code).toBe('SMS_DELIVERY_NOT_CONFIRMED');
  const login=await send(api,'/api/v1/auth/login',loginBody({phone,smsRequestId:ticket.smsRequestId,code}));
  expect(login.statusCode).toBe(401);expect(login.json().error.code).toBe('SMS_CODE_EXPIRED');
  expect(transport.messages.size).toBe(count);
 });
 it('uses the designated code for the normalized phone without bypassing live delivery or ticket checks',async()=>{
  // Map a synthetic number to the configured digest so fixtures never contain the real number.
  const phone=nextPhone(),normalized='+86'+phone,originalDigest=appCrypto.digest;
  const phoneDigest=vi.spyOn(appCrypto,'digest').mockImplementation(input=>input===normalized
   ? '36e534dd3c1ccd5ded1a0748325badc07f571cf80b096a5dc810308f32262834' : originalDigest(input));
  const random=vi.spyOn(identityCrypto,'otpCode').mockReturnValue('004321');
  const sdkSend=vi.fn<AliyunSmsSdk['sendSmsWithOptions']>().mockResolvedValue(new SendSmsResponse({
   statusCode:200,body:new SendSmsResponseBody({code:'OK',bizId:'123^fixture',requestId:randomUUID()})}));
  const sms=new AliyunSmsProvider(apiConfig.smsAliyun,new AliyunSmsService(apiConfig.smsAliyun,{
   sendSmsWithOptions:sdkSend,querySendDetailsWithOptions:vi.fn()}));
  const service=new IdentityService(poolFor(apiConfig),{...apiConfig,appEnv:'production'},{limitCache:dependencies.cache,sms});
  try{
   const first=await service.sendCode({phone,purpose:'sign_in'},remote());
   expect(first.providerMode).toBe('live');
   expect(JSON.parse(sdkSend.mock.calls[0]![0].templateParam!).code).toBe('888888');
   await expect(service.sendCode({phone:normalized,purpose:'sign_in'},remote())).rejects.toMatchObject({code:'SMS_RATE_LIMITED'});
   expect(sdkSend).toHaveBeenCalledTimes(1);
   await skipCooldown(phone);
   const resent=await service.sendCode({phone:normalized,purpose:'sign_in'},remote());
   expect(resent.smsRequestId).not.toBe(first.smsRequestId);
   expect(JSON.parse(sdkSend.mock.calls[1]![0].templateParam!).code).toBe('888888');
   const verify=(smsRequestId:string,code:string)=>service.login(loginBody({phone,smsRequestId,code}),remote(),randomUUID());
   await expect(verify(first.smsRequestId,'888888')).rejects.toMatchObject({code:'SMS_CODE_EXPIRED'});
   await expect(verify(resent.smsRequestId,'004321')).rejects.toMatchObject({code:'SMS_CODE_INVALID'});
   await expect(verify(resent.smsRequestId,'888888')).resolves.toMatchObject({firstLogin:true});
   await expect(verify(resent.smsRequestId,'888888')).rejects.toMatchObject({code:'SMS_CODE_EXPIRED'});
   expect(random).not.toHaveBeenCalled();
   const other=nextPhone();
   const ordinary=await service.sendCode({phone:other,purpose:'sign_in'},remote());
   expect(JSON.parse(sdkSend.mock.calls[2]![0].templateParam!).code).toBe('004321');
   await expect(service.login(loginBody({phone:other,smsRequestId:ordinary.smsRequestId,code:'888888'}),remote(),randomUUID()))
    .rejects.toMatchObject({code:'SMS_CODE_INVALID'});
  }finally{random.mockRestore();phoneDigest.mockRestore();await service.pool.end();}
 });
 it('keeps random generation in development and for ordinary live tickets',async()=>{
  const random=vi.spyOn(identityCrypto,'otpCode').mockReturnValue('004321');
  const capture=recordingSms();
  try{
   for(const [appEnv,phone] of [['development','13999990981'],['production','13999990982']] as const){
    const config={...apiConfig,appEnv,smsAliyun:appEnv==='production'?apiConfig.smsAliyun:undefined};
    const service=new IdentityService(root,config,{limitCache:dependencies.cache,sms:capture.sms});
    const receipt=await service.sendCode({phone,purpose:'sign_in'},remote());
    expect(capture.codeFor(receipt.smsRequestId)).toBe('004321');
   }
   expect(random).toHaveBeenCalledTimes(2);
  }finally{random.mockRestore();}
 });
 it('sends the same test OTP to valid phones and isolates login and replays from live mode',async()=>{
  const phone='13999990006';
  const messageUrl=`https://auth.hzkeyouxiang.cn/hooks/v1/huahuo-server/${'k'.repeat(43)}/elon/messages`;
  const config=loadConfig('api-server',{
   ...common,DATABASE_URL:process.env.TEST_DATABASE_API_URL,
   HUAHUO_MESSAGE_URL:messageUrl,
  });
  const fetchMessages=vi.fn<typeof fetch>().mockImplementation(async()=>Response.json({deliveryId:'wh_fixture'}));
  const authMessages=config.smsAuth!;
  const sms=new AuthSmsProvider(authMessages,new AuthMessages(authMessages.messageUrl,fetchMessages));
  const testApi=await buildApiServer({config,sms});
  const sendPath='/api/v1/auth/sms-code',loginPath='/api/v1/auth/login';
  const sendHeaders={'x-idempotency-key':randomUUID()},loginHeaders={'x-idempotency-key':randomUUID()};
  const payload={phone,purpose:'sign_in'};
  try{
   const sent=await send(testApi,sendPath,payload,sendHeaders);
   expect(sent.statusCode).toBe(200);
   const ticket=sent.json().data;
   expect(ticket).toEqual({smsRequestId:expect.any(String),cooldownSeconds:60,providerMode:'mock'});
   const messagePayload=JSON.parse(String(fetchMessages.mock.calls[0]?.[1]?.body));
   expect(messagePayload).toMatchObject({text:expect.stringContaining('环境：test')});
   expect(messagePayload.text).toContain('手机号：139****0006');
   expect(messagePayload.text).not.toContain(phone);
   const code=(messagePayload.text as string).match(/^验证码：(\d{6})$/mu)?.[1];
   if (!code) throw new Error('Missing OTP in the Auth fixture payload');
   expect(code).toBe('888888');
   const otp=await dependencies.bearerCache!.hgetall(otpKeys(phone).active);
   expect(otp).toMatchObject({id:ticket.smsRequestId,mode:'mock',hash:mac(secret,`${ticket.smsRequestId}:${code}`)});

   const replay=await send(testApi,sendPath,payload,sendHeaders);
   expect(replay.statusCode).toBe(200);
   expect(replay.json().data).toEqual(ticket);
   const liveReceipt=await send(api,sendPath,payload,sendHeaders);
   expect(liveReceipt.statusCode).toBe(409);
   expect(liveReceipt.json().error.code).toBe('SMS_DELIVERY_NOT_CONFIRMED');

   const loginPayload=loginBody({phone,smsRequestId:ticket.smsRequestId,code});
   const liveLogin=await send(api,loginPath,loginPayload,loginHeaders);
   expect(liveLogin.statusCode).toBe(401);
   expect(liveLogin.json().error.code).toBe('SMS_CODE_EXPIRED');
   const signedIn=await send(testApi,loginPath,loginPayload,loginHeaders);
   expect(signedIn.statusCode).toBe(200);
   expect(signedIn.json().data.user.userId).toEqual(expect.any(String));
   const loginReplay=await send(testApi,loginPath,loginPayload,loginHeaders);
   expect(loginReplay.statusCode).toBe(200);
   expect(loginReplay.json().data.accessToken).toBe(signedIn.json().data.accessToken);
   const liveLoginReplay=await send(api,loginPath,loginPayload,loginHeaders);
   expect(liveLoginReplay.statusCode).toBe(401);
   expect(liveLoginReplay.json().error.code).toBe('SMS_CODE_EXPIRED');
   expect(fetchMessages).toHaveBeenCalledTimes(1);
   expect((await send(testApi,loginPath,loginPayload)).statusCode).toBe(401);
   const secondPhone='+8613999990987';
   const second=await send(testApi,sendPath,{...payload,phone:secondPhone});
   expect(second.statusCode).toBe(200);
   const secondLogin=loginBody({phone:secondPhone,smsRequestId:second.json().data.smsRequestId,code});
   expect((await send(testApi,loginPath,{...secondLogin,phone})).statusCode).toBe(401);
   expect((await send(testApi,loginPath,{...secondLogin,smsCode:'001235'})).statusCode).toBe(401);
   await skipCooldown(secondPhone);
   const resent=await send(testApi,sendPath,{...payload,phone:secondPhone.slice(3)});
   expect(resent.statusCode).toBe(200);
   expect(resent.json().data.smsRequestId).not.toBe(secondLogin.smsRequestId);
   const superseded=await send(testApi,loginPath,secondLogin);
   expect(superseded.statusCode).toBe(401);
   expect(superseded.json().error.code).toBe('SMS_CODE_EXPIRED');
   const accepted=await send(testApi,loginPath,{...secondLogin,smsRequestId:resent.json().data.smsRequestId});
   expect(accepted.statusCode).toBe(200);
   expect(accepted.json().data.user.userId).not.toBe(signedIn.json().data.user.userId);
  }finally{await testApi.close();}
 });
 it('keeps only a short-lived live OTP hash and never resends on replay (mock SDK, real Redis)',async()=>{
  const config=apiConfig;
  const sdkSend=vi.fn<AliyunSmsSdk['sendSmsWithOptions']>().mockResolvedValue(new SendSmsResponse({
   statusCode:200,body:new SendSmsResponseBody({code:'OK',bizId:'123^456',requestId:randomUUID()})}));
  const sms=new AliyunSmsProvider(config.smsAliyun!,new AliyunSmsService(config.smsAliyun!,{
   sendSmsWithOptions:sdkSend,querySendDetailsWithOptions:vi.fn<AliyunSmsSdk['querySendDetailsWithOptions']>()}));
  const service=new IdentityService(poolFor(config),config,{limitCache:dependencies.cache,sms});
  const phone='13999990003',key=randomUUID(),ip=remote();
  try{
   const ticket=await service.sendCode({phone,purpose:'sign_in'},ip,key);
   expect(ticket).toMatchObject({providerMode:'live',cooldownSeconds:60});
   expect(ticket).not.toHaveProperty('testCode');
   expect(await service.sendCode({phone,purpose:'sign_in'},ip,key)).toEqual(ticket);
   expect(sdkSend).toHaveBeenCalledTimes(1);
   const code=(JSON.parse(sdkSend.mock.calls[0]![0].templateParam!) as {code:string}).code;
   expect(code).toMatch(/^\d{6}$/);
   const redis=dependencies.bearerCache!,keys=otpKeys(phone);
   const active=await redis.hgetall(keys.active);
   expect(active).toEqual({id:ticket.smsRequestId,mode:'live',hash:mac(secret,ticket.smsRequestId+':'+code),expires:expect.any(String),sequence:'1'});
   expect(await redis.ttl(keys.active)).toBeGreaterThan(290);
   expect(await redis.ttl(keys.active)).toBeLessThanOrEqual(300);
   expect(await redis.hgetall(keys.receipt(key))).toEqual({id:ticket.smsRequestId,state:'sent',mode:'live',expires:active.expires,sequence:active.sequence});
   expect(await redis.ttl(keys.receipt(key))).toBeGreaterThan(86390);
   const session=await service.login(loginBody({phone,smsRequestId:ticket.smsRequestId,code}),ip,randomUUID());
   expect(session.user.userId).toMatch(/^[a-f0-9-]{36}$/);
   expect(await redis.hget(keys.active,'hash')).toBeNull();
   expect(await redis.exists(keys.cooldown)).toBe(0);
  }finally{await service.pool.end();}
 });
 it('an unconfirmed Auth receipt stays pending and cannot be replayed or used to log in (real Redis)',async()=>{
  const config=loadConfig('api-server',{...common,DATABASE_URL:process.env.TEST_DATABASE_API_URL,
   HUAHUO_MESSAGE_URL:`https://auth.hzkeyouxiang.cn/hooks/v1/huahuo-server/${'k'.repeat(43)}/elon/messages`});
  const request=vi.fn<typeof fetch>().mockResolvedValue(Response.json({error:{code:'DELIVERY_UNCONFIRMED'}},{status:409}));
  const sms=new AuthSmsProvider(config.smsAuth!,new AuthMessages(config.smsAuth!.messageUrl,request));
  const service=new IdentityService(poolFor(config),config,{limitCache:dependencies.cache,sms});
  const phone='13999990007',key=randomUUID(),ip=remote();
  try{
   await expect(service.sendCode({phone,purpose:'sign_in'},ip,key)).rejects.toMatchObject({code:'SMS_PROVIDER_FAILED'});
   const row=await dependencies.bearerCache!.hgetall(otpKeys(phone).receipt(key));
   expect(row).toMatchObject({state:'pending',mode:'mock'});
   await expect(service.sendCode({phone,purpose:'sign_in'},ip,key)).rejects.toMatchObject({code:'SMS_DELIVERY_NOT_CONFIRMED'});
   await expect(service.sendCode({phone,purpose:'sign_in'},ip)).rejects.toMatchObject({code:'SMS_RATE_LIMITED'});
   const body=JSON.parse(String(request.mock.calls[0]![1]!.body));
   const code=body.text.match(/^验证码：(\d{6})$/mu)?.[1];expect(code).toBeDefined();
   await expect(service.login(loginBody({phone,smsRequestId:row.id!,code}),ip,randomUUID())).rejects.toMatchObject({code:'SMS_CODE_EXPIRED'});
   expect(request).toHaveBeenCalledOnce();
  }finally{await service.pool.end();}
 });
 it('an ambiguous SDK timeout stays pending and cannot be replayed or used to log in (real Redis)',async()=>{
  const config=apiConfig;
  const sdkSend=vi.fn<AliyunSmsSdk['sendSmsWithOptions']>().mockRejectedValue(Object.assign(new Error('private signed request'),{code:'ETIMEDOUT'}));
  const sms=new AliyunSmsProvider(config.smsAliyun!,new AliyunSmsService(config.smsAliyun!,{
   sendSmsWithOptions:sdkSend,querySendDetailsWithOptions:vi.fn<AliyunSmsSdk['querySendDetailsWithOptions']>()}));
  const service=new IdentityService(poolFor(config),config,{limitCache:dependencies.cache,sms});
  const phone='13999990004',key=randomUUID(),ip=remote();
  try{
   await expect(service.sendCode({phone,purpose:'sign_in'},ip,key)).rejects.toMatchObject({code:'SMS_PROVIDER_FAILED'});
   const row=await dependencies.bearerCache!.hgetall(otpKeys(phone).receipt(key));
   expect(row.state).toBe('pending');
   await expect(service.sendCode({phone,purpose:'sign_in'},ip,key)).rejects.toMatchObject({code:'SMS_DELIVERY_NOT_CONFIRMED'});
   await expect(service.sendCode({phone,purpose:'sign_in'},ip)).rejects.toMatchObject({code:'SMS_RATE_LIMITED'});
   const code=(JSON.parse(sdkSend.mock.calls[0]![0].templateParam!) as {code:string}).code;
   await expect(service.login(loginBody({phone,smsRequestId:row.id!,code}),ip,randomUUID())).rejects.toMatchObject({code:'SMS_CODE_EXPIRED'});
   expect(sdkSend).toHaveBeenCalledTimes(1);
  }finally{await service.pool.end();}
 });
});
describe('independent admin identity, CSRF and RBAC',()=>{
 const password='fixture-random-admin-password-12345';let adminId:string;
 beforeAll(async()=>{const result=await new AdminService(adminPool,adminSecret).bootstrap('p02admin',password);adminId=result.adminId;});
 async function adminLogin(username='p02admin',pw=password){return send(admin,'/admin/api/v1/login',{username,password:pw},{origin:'http://localhost:3001'});}
 function adminHeaders(r:Awaited<ReturnType<typeof adminLogin>>){return {cookie:String(r.headers['set-cookie']).split(';')[0]!,origin:'http://localhost:3001','x-csrf-token':r.json().data.csrfToken};}
 it('admin manages multiple default asset types and copies only enabled templates for each new user',async()=>{
  const path='/admin/api/v1/default-content-assets';
  const headers=adminHeaders(await adminLogin());
  const readTemplates=async()=>{const response=await send(admin,path,undefined,headers,'GET');expect(response.statusCode).toBe(200);return response.json().data.items as DefaultAssetTemplate[];};
  const list=async(s:Session)=>{const response=await send(api,'/api/v1/content-assets',undefined,auth(s),'GET');expect(response.statusCode).toBe(200);return response.json().data.items as Array<{contentAssetId:string;title:string;assetKind:string;contentStatus:string;etag:string}>;};
  const created:DefaultAssetTemplate[]=[];
  const saveVersion=async(template:DefaultAssetTemplate, changes:Partial<Pick<DefaultAssetTemplate,'title'|'contentMarkdown'|'enabled'>>)=>{
   const response=await send(admin,`${path}/${template.id}`,{title:template.title,assetKind:template.assetKind,contentMarkdown:template.contentMarkdown,
    ...(template.sourceUrl?{sourceUrl:template.sourceUrl}:{}),enabled:template.enabled,...changes,versionId:template.versionId},headers,'PUT');
   expect(response.statusCode).toBe(200);
   const saved=response.json().data as DefaultAssetTemplate;
   const at=created.findIndex(item=>item.id===template.id);if(at>=0)created[at]=saved;
   return saved;
  };
  const before=await readTemplates();
  const welcome=before.find(item=>item.id==='6cb8fd81-fc2d-4c2c-82e0-4c97352eac3b')!;
  expect(welcome).toMatchObject({assetKind:'file',enabled:true});
  expect(welcome.contentMarkdown.match(/https:\/\/r1mn4zjib7v\.feishu\.cn/g)).toHaveLength(7);
  const originalTicket=await ticket();
  const existing=await login(loginBody(originalTicket));
  const [firstWelcome]=await list(existing);
  expect(firstWelcome).toMatchObject({title:welcome.title,assetKind:'file',contentStatus:'ready'});
  const detail=await send(api,`/api/v1/content-assets/${firstWelcome!.contentAssetId}`,undefined,auth(existing),'GET');
  expect(detail.statusCode).toBe(200);
  const data=detail.json().data;
  expect(data.content).toMatchObject({format:'markdown',text:welcome.contentMarkdown});
  expect((await root.query("SELECT content_markdown,shared_default_version_id FROM content_asset_parts WHERE content_asset_id=$1 AND part='raw'",[firstWelcome!.contentAssetId])).rows[0]).toEqual({content_markdown:'',shared_default_version_id:welcome.versionId});
  const resource=data.resourceRefs.find((ref:{usage:string})=>ref.usage==='original');
  expect(resource).toMatchObject({mimeType:'text/markdown'});
  const playback=await send(api,`/api/v1/media/resources/${resource.resourceId}/playback`,undefined,auth(existing),'GET');
  expect(playback.statusCode).toBe(200);
  const fileUrl=new URL(playback.json().data.url);
  // A previous Admin may still insert while the new worker and API roll out.
  const legacy = await adminPool.query(`INSERT INTO default_content_asset_files(id,file_name,mime_type,file_bytes)
   VALUES(gen_random_uuid(),'legacy.md','text/markdown',$1) RETURNING size_bytes,content_sha256`,[Buffer.from('legacy')]);
  expect(legacy.rows[0]).toEqual({size_bytes:6,content_sha256:digest('legacy')});
  const objects = new Map<string,Buffer>();
  const store = new AliyunOssStorageAdapter(testOss);
  const put = vi.spyOn(AliyunOssStorageAdapter.prototype,'putBuffer').mockImplementation(async(key,bytes,_mime,_disposition,immutable)=>{
   expect(immutable).toBe(true);
   if(objects.has(key)) throw Object.assign(new Error(),{code:'FileAlreadyExists'});
   objects.set(key,Buffer.from(bytes));
  });
  const read = vi.spyOn(AliyunOssStorageAdapter.prototype,'read').mockImplementation(async(key,range)=>{
   const bytes=objects.get(key)!;
   return Readable.from([range ? bytes.subarray(range.start,range.end+1) : bytes]);
  });
  read.mockResolvedValueOnce(Readable.from([Buffer.from('corrupt')]));
  await expect(backfillDefaultOriginals(root,store)).rejects.toThrow('DEFAULT_ORIGINAL_');
  expect((await api.inject({url:fileUrl.pathname+fileUrl.search})).body).toBe(welcome.contentMarkdown);
  expect((await backfillDefaultOriginals(root,store)).migrated).toBeGreaterThan(0);
  expect(await backfillDefaultOriginals(root,store)).toEqual({migrated:0,resources:0});
  expect((await root.query('SELECT count(*) FROM default_content_asset_files WHERE file_bytes IS NOT NULL')).rows[0].count).toBe('0');
  const download=await api.inject({url:fileUrl.pathname+fileUrl.search});
  expect(download.statusCode).toBe(200);expect(download.body).toBe(welcome.contentMarkdown);
  const partial=await api.inject({url:fileUrl.pathname+fileUrl.search,headers:{range:'bytes=0-9'}});
  expect(partial.statusCode).toBe(206);
  expect(partial.rawPayload).toEqual(Buffer.from(welcome.contentMarkdown).subarray(0,10));
  expect((await api.inject({url:fileUrl.pathname+fileUrl.search,headers:{range:'bytes=999999-'}})).statusCode).toBe(416);
  fileUrl.searchParams.set('signature','0'.repeat(64));
  expect((await api.inject({url:fileUrl.pathname+fileUrl.search})).statusCode).toBe(403);
  expect((await root.query('SELECT storage_used_bytes FROM users WHERE id=$1',[existing.user.userId])).rows[0].storage_used_bytes).toBe('0');
  const add=async(input:object)=>{
   const response=await send(admin,path,input,headers);
   expect(response.statusCode).toBe(200);
   const saved=response.json().data as DefaultAssetTemplate;
   created.push(saved);return saved;
  };
  try {
   expect((await send(admin,path,undefined,{},'GET')).statusCode).toBe(401);
   expect((await send(admin,path,{title:'blocked',assetKind:'creative',contentMarkdown:'text',enabled:true},{cookie:headers.cookie,origin:headers.origin})).statusCode).toBe(403);
   expect((await send(admin,path,{title:'bad link',assetKind:'link',contentMarkdown:'',enabled:true,sourceUrl:'javascript:alert(1)'},headers)).statusCode).toBe(400);
   const creative=await add({title:'创作指引',assetKind:'creative',contentMarkdown:'## 创作指引',enabled:true});
   const link=await add({title:'帮助链接',assetKind:'link',contentMarkdown:'帮助正文',sourceUrl:'https://example.com/help',enabled:true});
   const image=await add({title:'示例图片',assetKind:'image',contentMarkdown:'图片说明',enabled:true,media:{fileName:'sample.png',mimeType:'image/png',base64:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+tm3kAAAAASUVORK5CYII='}});
   const wav=Buffer.from('524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000','hex');
   await add({title:'示例音频',assetKind:'audio',contentMarkdown:'录音正文',enabled:true,media:{fileName:'sample.wav',mimeType:'audio/wav',base64:wav.toString('base64')}});
   const disabled=await add({title:'停用文档',assetKind:'file',contentMarkdown:'未启用',enabled:false});
   // Saving metadata without a new upload keeps the current media. Stale revisions are rejected.
   const edit={title:'新版示例图片',assetKind:'image',contentMarkdown:'图片说明',enabled:true,versionId:image.versionId};
   const editResponse=await send(admin,`${path}/${image.id}`,edit,headers,'PUT');
   expect(editResponse.statusCode).toBe(200);
   const edited=editResponse.json().data as DefaultAssetTemplate;
   expect(edited.media).toEqual(image.media);created[created.findIndex(item=>item.id===image.id)]=edited;
   expect((await send(admin,`${path}/${image.id}`,edit,headers,'PUT')).statusCode).toBe(409);
   expect((await readTemplates()).find(item=>item.id===disabled.id)?.enabled).toBe(false);
   const imageHistory=await send(admin,`${path}/${image.id}/versions`,undefined,headers,'GET');
   expect(imageHistory.json().data.items.map((item:DefaultAssetTemplate)=>item.versionId)).toEqual([edited.versionId,image.versionId]);
   await expect(adminPool.query('DELETE FROM default_content_asset_versions WHERE id=$1',[image.versionId])).rejects.toThrow();
   await expect(adminPool.query("UPDATE default_content_asset_versions SET title='mutated' WHERE id=$1",[image.versionId])).rejects.toThrow();
   const newlyRegistered=await login();
   const assets=await list(newlyRegistered);
   expect(assets.map(item=>item.title).sort()).toEqual([welcome.title,creative.title,link.title,edited.title,'示例音频'].sort());
   expect(assets.every(item=>item.contentStatus==='ready')).toBe(true);
   const creativeId=assets.find(item=>item.title===creative.title)!.contentAssetId;
   const nextCreative=await saveVersion(creative,{contentMarkdown:'## 新版创作指引'});
   expect(nextCreative.versionId).not.toBe(creative.versionId);
   const oldDetail=await send(api,`/api/v1/content-assets/${creativeId}`,undefined,auth(newlyRegistered),'GET');
   expect(oldDetail.json().data.content.text).toBe(creative.contentMarkdown);
   const later=await login();const laterAssets=await list(later);
   const laterCreative=laterAssets.find(item=>item.title===creative.title)!;
   const laterDetail=await send(api,`/api/v1/content-assets/${laterCreative.contentAssetId}`,undefined,auth(later),'GET');
   expect(laterDetail.json().data.content.text).toBe(nextCreative.contentMarkdown);
   expect((await root.query("SELECT content_markdown,shared_default_version_id FROM content_asset_parts WHERE content_asset_id=$1 AND part='raw'",[laterCreative.contentAssetId])).rows[0]).toEqual({content_markdown:'',shared_default_version_id:nextCreative.versionId});

   expect(assets.find(item=>item.title===welcome.title)?.contentAssetId).not.toBe(firstWelcome!.contentAssetId);
   expect((await send(api,`/api/v1/content-assets/${firstWelcome!.contentAssetId}`,undefined,auth(newlyRegistered),'GET')).statusCode).toBe(404);
   const linked=assets.find(item=>item.title===link.title)!;
   expect((await send(api,`/api/v1/content-assets/${linked.contentAssetId}`,undefined,auth(newlyRegistered),'GET')).json().data.content.sourceUrl).toBe('https://example.com/help');
   const seededMedia=(await root.query(`SELECT a.asset_kind,r.resource_id,r.mime_type,r.reference_count,r.default_asset_file_id FROM content_assets a
     JOIN content_asset_resource_refs ref ON ref.content_asset_id=a.content_asset_id AND ref.usage='original'
     JOIN resources r ON r.resource_id=ref.resource_id AND r.user_id=a.user_id WHERE a.user_id=$1 ORDER BY a.asset_kind`,[newlyRegistered.user.userId])).rows;
   expect(seededMedia.map(row=>row.asset_kind)).toEqual(['audio','file','image']);
   expect(seededMedia.every(row=>row.reference_count==='1')).toBe(true);
   const audio=seededMedia.find(row=>row.asset_kind==='audio')!;
   const stored = (await root.query('SELECT file_bytes,oss_key,oss_bucket FROM default_content_asset_files WHERE id=$1',[audio.default_asset_file_id])).rows[0];
   expect(stored).toMatchObject({file_bytes:null,oss_bucket:testOss.bucket});
   expect(objects.get(stored.oss_key)).toEqual(wav);
   const seededFile=seededMedia.find(row=>row.asset_kind==='file')!;
   expect(seededFile.resource_id).not.toBe(resource.resourceId);
   expect(seededFile.default_asset_file_id).toBe((await root.query('SELECT default_asset_file_id FROM resources WHERE resource_id=$1',[resource.resourceId])).rows[0].default_asset_file_id);
   const initialState=(await root.query(`SELECT count(*)::int AS count FROM content_assets WHERE user_id=$1 AND default_asset_unedited`,[newlyRegistered.user.userId])).rows[0];
   expect(initialState.count).toBe(5);
   expect((await root.query('SELECT count(*)::int AS count FROM tasks WHERE user_id=$1',[newlyRegistered.user.userId])).rows[0].count).toBe(0);
   expect((await root.query('SELECT count(*)::int AS count FROM file_documents WHERE user_id=$1',[newlyRegistered.user.userId])).rows[0].count).toBe(0);
   const admitted=await api.inject({url:'/internal/v1/gateway/auth',headers:auth(newlyRegistered)});
   const scope={userId:newlyRegistered.user.userId,sessionId:String(admitted.headers['x-huahuo-session-id']),traceId:randomUUID()};
   const indexConfig={...apiConfig,kb:{...apiConfig.kb,contentAssetEnabled:true},rag:{...apiConfig.rag,providerMode:'mock' as const}};
   const userPool=poolFor(indexConfig);
   try {
    const asset=assets.find(item=>item.title===creative.title)!;
    const index=new ContentAssetIndexService(userPool,indexConfig),service=new ContentAssetService(userPool,secret,indexConfig);
    // Even an explicit background schedule sees an unedited default as ineligible.
    await transaction(userPool,tx=>index.scheduleOwned(tx,scope,asset.contentAssetId));
    expect((await root.query('SELECT count(*)::int AS count FROM kb_content_asset_hybrid_builds WHERE user_id=$1',[scope.userId])).rows[0].count).toBe(0);
    const renamed=await service.updateContentAsset(scope,asset.contentAssetId,{title:'我的创作指引'},asset.etag,randomUUID());
    expect((await root.query('SELECT default_asset_unedited FROM content_assets WHERE content_asset_id=$1',[asset.contentAssetId])).rows[0].default_asset_unedited).toBe(true);
    await service.updateContentAsset(scope,asset.contentAssetId,{parts:{raw:'我的创作内容'}},renamed.etag,randomUUID());
    expect((await root.query('SELECT default_asset_unedited FROM content_assets WHERE content_asset_id=$1',[asset.contentAssetId])).rows[0].default_asset_unedited).toBe(false);
    expect((await root.query("SELECT content_markdown,shared_default_version_id FROM content_asset_parts WHERE content_asset_id=$1 AND part='raw'",[asset.contentAssetId])).rows[0]).toEqual({content_markdown:'我的创作内容',shared_default_version_id:null});
    expect((await root.query('SELECT count(*)::int AS count FROM kb_content_asset_hybrid_builds WHERE user_id=$1 AND source_id=$2',[scope.userId,asset.contentAssetId])).rows[0].count).toBe(1);
    const document=assets.find(item=>item.title===welcome.title)!;
    const text='## 我的欢迎文档\n编辑后的正文';
    // The ordinary document-edit flow stores its raw body in Manticore only after an actual change.
    const replace=vi.spyOn(ManticoreFileDocuments.prototype,'replace').mockResolvedValue(undefined);
    const range=vi.spyOn(ManticoreFileDocuments.prototype,'range').mockResolvedValue(text);
    try {
     const files=new ContentAssetService(userPool,secret,{...indexConfig,manticore:{url:'http://127.0.0.1:1',token:'a'.repeat(64)}});
     const unchanged=await files.getContentAsset(scope,document.contentAssetId);
     expect(unchanged.parts.raw?.contentMarkdown).toBe(welcome.contentMarkdown);
     expect(replace).not.toHaveBeenCalled();expect(range).not.toHaveBeenCalled();
     const editedDocument=await files.updateContentAsset(scope,document.contentAssetId,{parts:{raw:text}},document.etag,randomUUID());
     expect(editedDocument.parts.raw?.contentMarkdown).toBe(text);
     expect(replace).toHaveBeenCalledTimes(1);
     const persisted=(await root.query(`SELECT a.default_asset_unedited,p.file_document_id,p.content_markdown FROM content_assets a
      JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id AND p.part='raw' WHERE a.content_asset_id=$1`,[document.contentAssetId])).rows[0];
     expect(persisted).toMatchObject({default_asset_unedited:false,content_markdown:''});
     expect(persisted.file_document_id).toBeTruthy();
    } finally {replace.mockRestore();range.mockRestore();}

   } finally { await userPool.end(); }
   const original=await login(await deviceLoginBody(originalTicket.phone,'another-device'));
   expect((await list(original)).map(item=>item.contentAssetId)).toEqual([firstWelcome!.contentAssetId]);
   await saveVersion(nextCreative,{enabled:false});
   expect((await list(newlyRegistered)).some(item=>item.title==='我的创作指引')).toBe(true);
   await send(api,`/api/v1/content-assets/${firstWelcome!.contentAssetId}`,{},{...auth(original),'if-match':firstWelcome!.etag,'x-idempotency-key':randomUUID()},'DELETE').then(response=>expect(response.statusCode).toBe(200));
   const relogin=await login(await deviceLoginBody(originalTicket.phone,'returning-device'));
   expect(await list(relogin)).toEqual([]);
  } finally {
   for(const item of created.filter(item=>item.enabled)) await saveVersion(item,{enabled:false});
   put.mockRestore();read.mockRestore();
  }
 });
 it('bootstrap is one-time; normal App token has no admin authority',async()=>{
  await expect(new AdminService(adminPool,adminSecret).bootstrap('secondadmin',password)).rejects.toMatchObject({code:'ADMIN_ALREADY_BOOTSTRAPPED'});
  const s=await login();expect((await send(admin,'/admin/api/v1/me',undefined,auth(s),'GET')).statusCode).toBe(401);
  expect((await send(api,'/admin/api/v1/me',undefined,auth(s),'GET')).statusCode).toBe(404);
 });
 it('cookie session/CSRF/Origin/logout work and no default password exists',async()=>{
  expect((await send(admin,'/admin/api/v1/login',{username:'p02admin',password})).statusCode).toBe(403);
  const r=await adminLogin();expect(r.statusCode).toBe(200);const h=adminHeaders(r);expect(String(r.headers['set-cookie'])).toContain('HttpOnly; SameSite=Strict; Path=/admin');
  expect((await send(admin,'/admin/api/v1/me',undefined,{cookie:h.cookie},'GET')).statusCode).toBe(200);
  expect((await send(admin,'/admin/api/v1/logout',undefined,{cookie:h.cookie,origin:h.origin})).statusCode).toBe(403);
  expect((await send(admin,'/admin/api/v1/logout',undefined,{...h,origin:'https://evil.invalid'})).statusCode).toBe(403);
  expect((await send(admin,'/admin/api/v1/logout',undefined,h)).statusCode).toBe(200);
  expect((await send(admin,'/admin/api/v1/me',undefined,{cookie:h.cookie},'GET')).statusCode).toBe(401);
 });
 it('accepts the configured LAN origin for login and CSRF-protected logout', async () => {
  const origin = 'http://192.168.1.5:3001';
  const payload = { username: 'p02admin', password };
  for (const other of ['http://192.168.1.6:3001', 'http://192.168.1.5:3002']) {
    expect((await send(admin, '/admin/api/v1/login', payload, { origin: other })).statusCode).toBe(403);
  }
  const login = await send(admin, '/admin/api/v1/login', payload, { origin });
  expect(login.statusCode).toBe(200);
  const headers = { ...adminHeaders(login), origin };
  expect((await send(admin, '/admin/api/v1/logout', undefined, { cookie: headers.cookie, origin })).statusCode).toBe(403);
  expect((await send(admin, '/admin/api/v1/logout', undefined, headers)).statusCode).toBe(200);
 });
 it('operator cannot revoke; superadmin/CLI revoke with append-only audit',async()=>{
  const operatorId=randomUUID();await root.query("INSERT INTO admin_users(id,username,password_hash,role) VALUES($1,'operator',$2,'operator')",[operatorId,await hashPassword(password)]);
  const op=await adminLogin('operator');expect(op.statusCode).toBe(200);
  expect((await send(admin,`/admin/api/v1/sessions/${adminId}/revoke`,{reason:'fixture'},adminHeaders(op))).statusCode).toBe(403);
  const su=await adminLogin();expect(su.statusCode).toBe(200);
  const revoke=await send(admin,`/admin/api/v1/sessions/${operatorId}/revoke`,{reason:'fixture revoke'},adminHeaders(su));expect(revoke.statusCode).toBe(200);
  expect((await send(admin,'/admin/api/v1/me',undefined,{cookie:adminHeaders(op).cookie},'GET')).statusCode).toBe(401);
  await new AdminService(adminPool,adminSecret).revokeCli('p02admin','test CLI revoke');
  expect((await send(admin,'/admin/api/v1/me',undefined,{cookie:adminHeaders(su).cookie},'GET')).statusCode).toBe(401);
  await expect(adminPool.query('DELETE FROM admin_audit_events')).rejects.toThrow();
  const r=await root.query("SELECT count(*)::int n FROM admin_audit_events WHERE action='admin.revoke_sessions'");expect(r.rows[0].n).toBe(1);
 });
 it('clears consecutive admin failures on success and never spends username quota on success',async()=>{
  const redis=dependencies.bearerCache!,key=limitsPrefix+'admin-user:'+mac(adminSecret,'p02admin');
  expect((await adminLogin('P02ADMIN','wrong-password')).statusCode).toBe(401);
  expect(await redis.get(key)).toBe('1');
  expect(await redis.ttl(key)).toBeGreaterThan(890);
  for(let i=0;i<6;i++)expect((await adminLogin()).statusCode).toBe(200);
  expect(await redis.get(key)).toBeNull();
 });
 it('keeps the admin IP cap and denies password login on a Redis failure',async()=>{
  const redis=dependencies.bearerCache!,ip=remote(),key=limitsPrefix+'admin-ip:'+mac(adminSecret,ip);
  const request=()=>send(admin,'/admin/api/v1/login',{username:'p02admin',password},{origin:'http://localhost:3001'},'POST',ip);
  await redis.set(key,'30','EX',900);
  expect((await request()).json().error.code).toBe('ADMIN_RATE_LIMITED');
  await redis.del(key);
  await redis.lpush(key,'wrong-type');
  try{
   const denied=await request();
   expect(denied.statusCode).toBe(503);
   expect(denied.json().error.code).toBe('DEPENDENCY_NOT_READY');
  }finally{await redis.del(key);}
 });
 it('unknown account login attempts are bounded too',async()=>{
  const attempts=await Promise.all(Array.from({length:7},()=>adminLogin('missingadmin','wrong-password')));
  expect(attempts.map(r=>r.statusCode).sort()).toEqual([401,401,401,401,401,429,429]);
  expect((await adminLogin('missingadmin','wrong-password')).statusCode).toBe(429);
 });
 it('runtime DB grants prevent App role reading admin identities and vice versa',async()=>{
  const apiPool=poolFor(apiConfig);try{await expect(apiPool.query('SELECT * FROM admin_users')).rejects.toThrow();await expect(adminPool.query('SELECT * FROM user_sessions')).rejects.toThrow();}finally{await apiPool.end();}
 });
});
