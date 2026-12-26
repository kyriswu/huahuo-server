// Run with scripts/.chat-verification.mjs --mastra-fixture=<directory containing the Agent's pinned packages>.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { removeHuoxThread, verifyHuoxReply } from '../../src/modules/chat/agent.ts';

const db = new URL(process.env.TEST_DATABASE_MIGRATION_URL);
assert.equal(db.hostname,'127.0.0.1');
assert.match(db.pathname,/^\/huahuo_test_[a-f0-9]+$/u);
const fixture = createRequire(join(process.argv[2], 'package.json'));
const load = async name => import(pathToFileURL(fixture.resolve(name)).href);
const {PostgresStore} = await load('@mastra/pg');
const {Memory} = await load('@mastra/memory');
const {Mastra} = await load('@mastra/core/mastra');
const {Agent} = await load('@mastra/core/agent');
const {RequestContext} = await load('@mastra/core/request-context');
const {DELETE_THREAD_ROUTE,GET_THREAD_BY_ID_ROUTE,LIST_MESSAGES_ROUTE} = await load('@mastra/server/handlers/memory');
const storage = new PostgresStore({id:'history',connectionString:db.href,schemaName:'chat_memory_fixture'});
const memory = new Memory({storage,options:{workingMemory:{enabled:true,scope:'resource'}}});
const agent = new Agent({id:'huox',name:'HuoX',instructions:'fixture',model:'openai/gpt-4o-mini',memory});
const mastra = new Mastra({agents:{huox:agent},storage,logger:false});
const server = createServer(async (req,res) => {
  const url = new URL(req.url,'http://localhost');
  const threadId = url.pathname.split('/')[4];
  const history = url.pathname.endsWith('/messages');
  assert.equal(url.pathname,'/api/memory/threads/'+threadId+(history?'/messages':''));
  assert.equal(url.searchParams.get('agentId'),'huox');
  const requestContext = new RequestContext();
  requestContext.set('mastra__resourceId',req.headers['x-huahuo-user-id']);
  try {
    const route = history ? LIST_MESSAGES_ROUTE : req.method === 'GET' ? GET_THREAD_BY_ID_ROUTE : DELETE_THREAD_ROUTE;
    const query = history ? route.queryParamSchema.parse(Object.fromEntries(url.searchParams)) : {};
    const result = await route.handler({mastra,agentId:'huox',threadId,requestContext,...query});
    res.end(JSON.stringify(result));
  } catch (e) {
    res.writeHead(e.status ?? 500).end(e.res ? await e.res.text() : JSON.stringify({error:e.message}));
  }
});

try {
  await storage.init();
  const domain = await storage.getStore('memory');
  const userId=randomUUID(), target=randomUUID(), other=randomUUID(), now=new Date();
  const workingMemory='用户希望被称为小林';
  await domain.saveResource({resource:{id:userId,workingMemory,createdAt:now,updatedAt:now}});
  for (const threadId of [target,other]) {
    await domain.saveThread({thread:{id:threadId,resourceId:userId,title:'chat',createdAt:now,updatedAt:now}});
    await domain.saveMessages({messages:[{id:randomUUID(),threadId,resourceId:userId,role:'user',createdAt:now,
      content:{format:2,parts:[{type:'text',text:'history'}]}}]});
  }
  const original=await domain.getResourceById({resourceId:userId});
  assert.equal(original.workingMemory,workingMemory);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  const scope={userId,sessionId:randomUUID(),traceId:randomUUID()};
  const replies=['early-answer','middle-answer','latest-answer'];
  await domain.saveMessages({messages:replies.map((id,i)=>({
    id,threadId:target,resourceId:userId,role:'assistant',createdAt:new Date(now.getTime()+1000*(i+1)),
    content:{format:2,parts:[{type:'text',text:id}]},
  }))});
  await verifyHuoxReply(origin,scope,target,'middle-answer');
  await assert.rejects(verifyHuoxReply(origin,scope,other,'middle-answer'),{code:'CHAT_REPLY_NOT_FOUND'});
  await assert.rejects(verifyHuoxReply(origin,{...scope,userId:randomUUID()},target,'middle-answer'),{code:'CHAT_REPLY_NOT_FOUND'});
  console.log('Mastra native history + PostgreSQL: included earlier assistant reply, rejected wrong thread and user.');
  await removeHuoxThread(origin,scope,target);
  await removeHuoxThread(origin,scope,target);
  assert.equal(await domain.getThreadById({threadId:target}),null);
  assert.equal((await domain.listMessages({threadId:target})).messages.length,0);
  assert.equal((await domain.listMessages({threadId:other})).messages.length,1);
  assert.equal((await domain.getThreadById({threadId:other})).id,other);
  assert.equal(await memory.getWorkingMemory({threadId:other,resourceId:userId}),workingMemory);
  assert.deepEqual(await domain.getResourceById({resourceId:userId}),original);
  console.log('Mastra native GET/DELETE handlers + PostgreSQL: deleted only the target thread and messages; user working memory and sibling thread verified.');
} finally {
  server.closeAllConnections();
  server.close();
  await storage.close();
}
