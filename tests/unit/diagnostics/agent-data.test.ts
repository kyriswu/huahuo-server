import { describe, it, expect, vi } from 'vitest';
import { readMetadata } from '../../../src/modules/diagnostics/metadata.js';
import { conversationUrls, redact, redactConversation } from '../../../src/modules/diagnostics/log-text.js';
import { parseImage } from '../../../src/modules/diagnostics/agent-protocol.js';
import { InvestigationTools } from '../../../src/modules/diagnostics/agent-tools.js';
import type { DiagnosticService } from '../../../src/modules/diagnostics/service.js';
import { CodeIndex, type CodePins } from '../../../src/modules/diagnostics/code-index.js';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { Readable } from 'node:stream';
import type { InvestigationSource } from '../../../src/contracts/investigation.js';
import type { AdminScope } from '../../../src/modules/admin/service.js';
import type pg from 'pg';
describe('readable investigation metadata', () => {
  const scope = { user: 'fixture', from: 1, to: 60000, logDate: '2026-12-22' };
  function pool() {
    const columns = [
      ['user_id', 'uuid'],
      ['created_at', 'timestamptz'],
      ['state', 'text'],
      ['body', 'text'],
    ];
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        rows: columns.map(([column_name, typname]) => ({ table_name: 'jobs', column_name, typname })),
      })
      .mockResolvedValue({ rows: [{ total: '3' }] });
    return { query, client: { query } as unknown as Pick<pg.PoolClient, 'query'> };
  }
  it('discovers granted metadata, binds user and date, and keeps filter values out of SQL', async () => {
    const options = { table: '', columns: [], filters: [], count: false },
      one = pool();
    expect(await readMetadata(one.client, options)).toContain('jobs(created_at, state)');
    const two = pool(),
      value = "failed' OR true";
    expect(
      await readMetadata(
        two.client,
        { ...options, table: 'jobs', filters: [{ column: 'state', value }], count: true },
        scope,
      ),
    ).toContain('3 条');
    const [sql, params] = two.query.mock.calls[1]!;
    expect(sql).toContain('"user_id"=$1');
    expect(sql).not.toContain(value);
    expect(params).toEqual(['fixture', new Date(1), new Date(60000), value]);
    for (const columns of [['body'], ['state;select']]) {
      const db = pool();
      await readMetadata(db.client, { ...options, table: 'jobs', columns }, scope);
      expect(db.query).toHaveBeenCalledTimes(1);
    }
  });
  it('keeps repository paths readable while removing private absolute paths', () => {
    expect(redact('lib/features/home/data/repository.dart:42')).toBe('lib/features/home/data/repository.dart:42');
    expect(redact('本机 /Users/example/home/data/log.txt')).not.toContain('example');
  });
});

it('resolves a screenshot or local log to the uniquely matching registered context', async () => {
  const hint = { idPrefix: 'abcdef12', date: '2026-12-22' };
  const scope = {
    adminId: 'admin',
    sessionId: 'session',
    role: 'operator',
    username: 'fixture',
    canReadClientLogs: true,
  } as AdminScope;
  const signal = AbortSignal.timeout(5000);
  const record = {
    logId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    logDate: hint.date,
  };
  const summary = {
    from: 1,
    to: 60000,
    parts: 1,
    count: 1,
    dropped: false,
    metadata: [],
    byteLength: 100,
    identity: {
      userId: 'abcdef12-1111-4111-8111-111111111111',
      logDate: hint.date,
    },
    chunks: [Buffer.from(JSON.stringify(['分段 1 第 2 行', '10:00', 'message=HTTP 400', 1, '']) + '\n')],
  };
  const lookup = vi.fn().mockResolvedValue([record]);
  const material = vi.fn().mockResolvedValue({ summary });
  const service = {
    business: { registeredByHint: lookup },
    material,
    attachments: {
      read: async () => ({ kind: 'image', mime: 'image/png', data: 'fixture' }),
    },
  } as unknown as DiagnosticService;
  const agent = new InvestigationTools(service, {} as CodeIndex, {
    async image() {
      return { observation: 'HTTP 400 ' + hint.idPrefix, logHint: hint };
    },
    async step() {
      throw Error('unexpected model step');
    },
  });
  const sources: InvestigationSource[] = [
    {
      kind: 'image',
      id: '11111111-1111-4111-8111-111111111111',
      name: 'screenshot.png',
    },
  ];
  const call = {
    tool: 'searchFile' as const,
    args: { material: 1, groups: [] },
  };
  const result = await agent.execute(call, scope, sources, '帮我查', signal);
  expect(result).toContain('第 2 个附件');
  expect(result).toContain('message=HTTP 400');
  expect(result).not.toContain(hint.idPrefix);
  expect(sources[1]).toEqual({
    kind: 'log',
    id: record.logId,
    name: 'logs-2026-12-22.zip',
  });
  expect(lookup).toHaveBeenCalledWith(hint, signal);
  await agent.execute(call, scope, sources, '帮我查', signal);
  expect(sources).toHaveLength(2);
  lookup.mockResolvedValue([record, { ...record, logId: 'another' }]);
  material.mockClear();
  const uncertain = sources.slice(0, 1);
  expect(await agent.execute(call, scope, uncertain, '帮我查', signal)).toContain('未唯一匹配');
  expect(material).not.toHaveBeenCalled();
  expect(uncertain).toHaveLength(1);
  lookup.mockResolvedValue([record]);
  const local: InvestigationSource[] = [
    {
      kind: 'file',
      id: '22222222-2222-4222-8222-222222222222',
      name: 'local.zip',
    },
  ];
  expect(await agent.execute(call, scope, local, '帮我查', signal)).toContain('第 2 个附件');
  expect(lookup).toHaveBeenLastCalledWith({ idPrefix: summary.identity.userId, date: hint.date }, signal);
  expect(local[1]?.kind).toBe('log');
  expect(parseImage({ observation: '旧响应' })).toEqual({
    observation: '旧响应',
  });
  expect(parseImage({ observation: '已读', logHint: hint })).toEqual({
    observation: '已读',
    logHint: hint,
  });
  expect(() => parseImage({ observation: '已读', logHint: { ...hint, idPrefix: 'abc%' } })).toThrow();
});

it('pins a private CodeGraph revision, follows relations and reads earlier snapshots only on request',async()=>{
  const repository='kyriswu/huahuo-server',branch='test';
  const objects=new Map<string,Buffer>(),prefix='diagnostics/catalog/server/';
  const create=(revision:string,body:string)=>{
    const packed=gzipSync(JSON.stringify({
      format:2,name:'server',repository,branch,revision,
      files:[['src/main.ts',body]],
      graph:{nodes:[['function','start','start','src/main.ts',1,1],['function','check','check','src/main.ts',2,2]],
        edges:[[0,1,'calls',1]]},
    }));
    const digest=createHash('sha256').update(packed).digest('hex');
    objects.set(prefix+digest+'.gz',packed);
    return {format:2,name:'server',repository,branch,revision,digest,indexedAt:'2026-12-22T10:00:00Z'};
  };
  const before=create('a'.repeat(40),'function start(){check();}\nfunction check(){return "old";}');
  const after=create('b'.repeat(40),'function start(){check();}\nfunction check(){return "new";}');
  const set=(v:object)=>objects.set(prefix+'latest.json',Buffer.from(JSON.stringify(v)));
  set(before);
  const reads:string[]=[];
  const index=new CodeIndex({read:async key=>{
    reads.push(key);
    const item=objects.get(key);if(!item)throw Error('not found');
    return Readable.from([item]);
  }});
  const pins:CodePins={};
  const graph=await index.explore('server','start','','callees',pins);
  expect(graph).toContain('调用→ src/main.ts:2 function check');
  set({...after,previous:{revision:before.revision,digest:before.digest,indexedAt:before.indexedAt}});
  expect(await index.read('server','src/main.ts',2,pins)).toContain('"old"');
  const fresh:CodePins={};
  expect(await index.read('server','src/main.ts',2,fresh)).toContain('"new"');
  expect(await index.read('server','src/main.ts',2,fresh,undefined,'previous')).toContain('"old"');
  const global=await index.search('all','check','',0);
  expect(global).toContain('server@bbbbbbbbbbbb');
  expect(reads.some(key=>key.includes('/app/'))).toBe(false);
  expect(reads.some(key=>key.includes('/harness/'))).toBe(false);
});

it('keeps public conversation links while suppressing sensitive URLs and unverified citations', () => {
  const publicUrl = 'https://example.com/docs?q=HTTP+400';
  expect(redactConversation('帮我看 ' + publicUrl + '。')).toContain(publicUrl);
  const question = 'https://test-api.hzkeyouxiang.cn/admin https://example.com?token=private https://user:pw@example.com/path';
  expect(redactConversation(question)).not.toContain('https://');
  expect(redact('日志 URL=' + publicUrl)).not.toContain(publicUrl);
  const allowed = new Set(conversationUrls('公开资料：' + publicUrl));
  const answer = redactConversation('[官方文档](' + publicUrl + ') 和 https://example.com/unknown',allowed);
  expect(answer).toContain('[官方文档](' + publicUrl + ')');
  expect(answer).not.toContain('https://example.com/unknown');
});

it('dispatches public reads through Harness and keeps private records out of the request', async () => {
  const web = vi.fn().mockResolvedValue('公开来源 https://example.com/docs，文档提到 HTTP 400。');
  const model = { web, step:vi.fn(), image:vi.fn() };
  const tools = new InvestigationTools({} as DiagnosticService,{} as CodeIndex,model);
  const scope = {} as AdminScope, signal = AbortSignal.timeout(3000);
  expect(await tools.execute({tool:'onlineSearch',args:{query:'HTTP 400 RFC',count:3}},scope,[],'',signal)).toContain('https://example.com/docs');
  await tools.execute({tool:'onlineSearch',args:{query:'token=fixture',count:2}},scope,[],'',signal);
  await tools.execute({tool:'urlFetch',args:{url:'https://example.com/?token=fixture',offset:0}},scope,[],'',signal);
  expect(web).toHaveBeenCalledTimes(1);
});

it('ranks real API entry points and implementation files above docs and incidental references', async () => {
  const repository='kyriswu/huahuo-server',branch='test',revision='c'.repeat(40);
  const files=[
    ['docs/api.md',Array.from({length:40},(_,i)=>'link note '+i).join('\n')],
    ['src/modules/admin/routes.ts',Array.from({length:40},(_,i)=>'const link'+i+' = status;').join('\n')],
    ['src/modules/content-assets/routes.ts', "app.post('/api/v1/link-extractions', handler);"],
    ['src/modules/content-assets/link-import.ts', 'export function submitLink(input) { return input; }'],
  ];
  const pack=gzipSync(JSON.stringify({format:2,name:'server',repository,branch,revision,files,graph:{nodes:[],edges:[]}}));
  const digest=createHash('sha256').update(pack).digest('hex');
  const manifest=Buffer.from(JSON.stringify({format:2,name:'server',repository,branch,revision,digest,indexedAt:'2026-12-22T10:00:00Z'}));
  const index=new CodeIndex({read:async key=>Readable.from([key.endsWith('latest.json')?manifest:pack])});
  const result=await index.search('server','link','',0);
  expect(result.split('\n').slice(1,4).join('\n')).toContain('/api/v1/link-extractions');
  expect(result.split('\n').slice(1,5).join('\n')).toContain('link-import.ts');
});
