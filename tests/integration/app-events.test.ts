import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { fixtureAccessToken, insertFixtureSession, insertFixtureUser, fixtureScopeHeaders, testJwtEnv } from './jwt-fixture.js';
import { advanceContentCursor } from '../../src/modules/content-assets/content-cursor.js';
import { publishAppEvent } from '../../src/modules/app-events/publish.js';
import { finalizeBusinessFailureTx } from '../../src/modules/tasks/business-finalization.js';
import { event, type TaskRow } from '../../src/modules/tasks/model.js';
import { transaction } from '../../src/modules/identity/store.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
if (!migrationUrl || !new URL(migrationUrl).pathname.startsWith('/huahuo_test_')) throw new Error('ISOLATED_TEST_DB_REQUIRED');
const migrator = loadTestConfig('migrate',{DATABASE_URL:migrationUrl});
const config = loadTestConfig('api-server',{...process.env,...testJwtEnv,APP_ENV:'test', DATABASE_URL:process.env.TEST_DATABASE_API_URL,
  APP_TOKEN_SECRET:'app-events-integration-secret-for-test', APP_PUBLIC_BASE_URL:'https://events.test',LOG_LEVEL:'silent'});
const db = poolFor(migrator);
beforeAll(async () => { await migrate(migrator); });
afterAll(async () => { await db.end(); });

it('fans out committed changes across API instances and closes only revoked sessions', async () => {
  const apps = await Promise.all([buildApiServer({config}),buildApiServer({config})]);
  const clients = new AbortController();
  try {
    const [first,second] = await Promise.all(apps.map(async app =>
      await app.listen({port:0,host:'127.0.0.1'}) + '/api/v1/app-events'));
    const user = await insertFixtureUser(db), other = await insertFixtureUser(db);
    const phone = randomUUID(), browser = randomUUID();
    const a = fixtureScopeHeaders(await insertFixtureSession(db,user,phone));
    const b = fixtureScopeHeaders(await insertFixtureSession(db,user,browser,'web'));
    await db.query("UPDATE user_sessions SET client_type='web' WHERE id=$1",[browser]);
    const c = fixtureScopeHeaders(await insertFixtureSession(db,other));
    const signal = AbortSignal.any([clients.signal,AbortSignal.timeout(8000)]);
    expect((await fetch(first!,{signal})).status).toBe(401);
    expect((await fetch(first!+'?userId='+other,{headers:a,signal})).status).toBe(400);
    async function open(url:string,headers:Record<string,string>){
      const response=await fetch(url,{headers,signal});
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      expect(response.headers.get('x-accel-buffering')).toBe('no');
      const reader=response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let rest='';
      const next=async()=>{
        while(!rest.includes('\n\n')){
          const chunk=await reader.read();
          if(chunk.done)return 'closed';
          rest+=chunk.value;
        }
        const end=rest.indexOf('\n\n'),frame=rest.slice(0,end);
        rest=rest.slice(end+2);
        return frame;
      };
      expect(await next()).toBe('event: ready\ndata: {"v":1}');
      return next;
    }
    const [ios,web,tab,unrelated]=await Promise.all([open(first!,a),open(second!,b),open(first!,b),open(second!,c)]);
    const write=async(fail=false)=>transaction(db,async tx=>{
      await advanceContentCursor(tx,user,'content_asset',randomUUID(),'created',false,randomUUID(),1,null,null);
      if(fail)throw new Error('rollback');
    });
    await expect(write(true)).rejects.toThrow('rollback');
    await write();
    const changed='event: assets.changed\ndata: {"v":1}';
    expect(await Promise.all([ios(),web(),tab()])).toEqual([changed,changed,changed]);
    // Recording a task transition alone must not publish an application event.
    await transaction(db,async tx=>{
      const taskId=randomUUID();
      await tx.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,input_id)
        VALUES($1,$2,'file-document.parse','extraction','failed',$3,$1)`,[taskId,user,randomUUID()]);
      await event(tx,taskId);
    });
    // Domain producers can explicitly invalidate all their caller's current reads.
    await transaction(db,async tx=>{
      await publishAppEvent(tx,user,'resync');
      await publishAppEvent(tx,user,'resync');
    });
    const resync='event: resync\ndata: {"v":1}';
    expect(await Promise.all([ios(),web(),tab()])).toEqual([resync,resync,resync]);
    // The asset domain explicitly publishes progress even when a failed parse wrote no asset.
    await transaction(db,async tx=>{
      const taskId=randomUUID();
      const {rows:[task]}=await tx.query<TaskRow>(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,input_id)
        VALUES($1,$2,'file-document.parse','extraction','queued',$3,$1) RETURNING *`,[taskId,user,randomUUID()]);
      await finalizeBusinessFailureTx(tx,task!,{state:'failed',errorCode:'DOCUMENT_PARSE_FAILED',retryable:false});
    });
    expect(await Promise.all([ios(),web(),tab()])).toEqual([changed,changed,changed]);
    // The public stream is strictly typed. Unknown internal payloads never reach a client.
    await db.query("SELECT pg_notify('app_events',$1)",[user+':unexpected']);
    await db.query('UPDATE user_sessions SET revoked_at=now() WHERE id=$1',[phone]);
    expect(await ios()).toBe('closed');
    expect((await fetch(first!,{headers:a,signal})).status).toBe(401);
    await write();
    expect(await Promise.all([web(),tab()])).toEqual([changed,changed]);
    await db.query('UPDATE user_sessions SET revoked_at=now() WHERE user_id=$1',[user]);
    expect(await Promise.all([web(),tab()])).toEqual(['closed','closed']);
    const short= randomUUID();
    const temporary=fixtureScopeHeaders(await insertFixtureSession(db,user,short));
    await db.query("UPDATE user_sessions SET access_expires_at=now()+interval '0.8 seconds' WHERE id=$1",[short]);
    const expiring=await open(first!,temporary);
    expect(await expiring()).toBe('closed');
    await apps[1].lifecycle.drain();
    expect(await unrelated()).toBe('closed');
  } finally {
    clients.abort();
    await Promise.all(apps.map(app=>app.close()));
  }
},16000);

it('admits the gateway-verified access grant and releases the instance connection budget on rotation', async () => {
  const app = await buildApiServer({config:{...config,appEventsMaxConnections:1}});
  const clients = new AbortController();
  const signal = AbortSignal.any([clients.signal,AbortSignal.timeout(8000)]);
  try {
    const base=await app.listen({port:0,host:'127.0.0.1'});
    const url=base+'/api/v1/app-events';
    const user=await insertFixtureUser(db), session=randomUUID();
    const bearer=await insertFixtureSession(db,user,session);
    const admit=async(token:string)=>{
      const response=await fetch(base+'/internal/v1/gateway/auth',{signal,headers:{
        authorization:'Bearer '+token,'x-forwarded-method':'GET','x-forwarded-uri':'/api/v1/app-events',
      }});
      expect(response.status).toBe(204);
      return Object.fromEntries(['x-huahuo-user-id','x-huahuo-session-id','x-huahuo-access-jti','x-huahuo-auth-method'].map(key=>[key,response.headers.get(key)!]));
    };
    const old=await admit(bearer);
    const {['x-huahuo-access-jti']:oldGrant,...missingGrant}=old;
    expect(oldGrant).toBe(session);
    expect((await fetch(url,{signal,headers:missingGrant})).status).toBe(401);
    const connection=await fetch(url,{signal,headers:old});
    expect(connection.status).toBe(200);
    const reader=connection.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain('event: ready');
    const saturated=await fetch(url,{signal,headers:old});
    expect(saturated.status).toBe(503);
    expect(Number(saturated.headers.get('retry-after'))).toBeGreaterThanOrEqual(5);
    await saturated.body?.cancel();

    const grant=randomUUID(), rotated=await fixtureAccessToken(user,grant);
    await db.query('UPDATE user_sessions SET access_jti=$2,access_hash=$3 WHERE id=$1',
      [session,grant,createHash('sha256').update(rotated).digest('hex')]);
    expect((await reader.read()).done).toBe(true);
    // The old gateway authorization cannot register against the newer session grant.
    expect((await fetch(url,{signal,headers:old})).status).toBe(401);
    const current=await admit(rotated);
    expect(current['x-huahuo-session-id']).toBe(session);
    expect(current['x-huahuo-access-jti']).toBe(grant);
    const reopened=await fetch(url,{signal,headers:current});
    expect(reopened.status).toBe(200);
    await reopened.body?.cancel();
  } finally { clients.abort(); await app.close(); }
},12000);
