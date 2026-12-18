import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config.js';
import { ManticoreFileDocuments, fileChunkTable, shortFileTable } from '../../src/integrations/search-index/file-documents.js';
import { planFileContent, fileChunkMaxChars, shortFileMaxChars } from '../../src/modules/file-documents/content.js';
import { digest } from '../../src/lib/crypto.js';
import { env } from '../helpers.js';

const url='http://localhost:9308',token='a'.repeat(64);
const document={id:'document',user_id:'user'};
afterEach(()=>vi.unstubAllGlobals());

it('uses separate optional service credentials and refuses partial configuration',()=>{
  const settings=loadConfig('api-server',{...env,MANTICORE_URL:url,MANTICORE_TOKEN:token});
  expect(settings.manticore).toEqual({url,token});
  expect(()=>loadConfig('api-server',{...env,MANTICORE_URL:url})).toThrow('MANTICORE_CONFIG');
  expect(()=>loadConfig('api-server',{...env,MANTICORE_TOKEN:token})).toThrow('MANTICORE_CONFIG');
  expect(()=>loadConfig('api-server',{...env,MANTICORE_URL:'http://admin:test@localhost',MANTICORE_TOKEN:token})).toThrow('MANTICORE_URL');
});

it('preserves the source, semantic boundaries, whitespace and UTF-16 offsets at the 2,000-character limit',async()=>{
  const first='# 货物交付\r\n'+ '甲'.repeat(1990) + '😀交货。\r\n\r\n';
  const second='## 验收\n'+'首批合格。'.repeat(10)+'\n\n'+'尾款测试。'.repeat(8)+'\n';
  const source=' \r\n'+first+second+' \n';
  const plan=await planFileContent(source);
  let cursor=0,recovered='';
  for(const chunk of plan.chunks){
    expect(Array.from(chunk.content).length).toBeLessThanOrEqual(fileChunkMaxChars);
    expect(chunk.content).toBe(source.slice(chunk.start,chunk.end));
    expect(chunk.coreStart).toBe(cursor);
    recovered+=source.slice(chunk.coreStart,chunk.coreEnd);
    cursor=chunk.coreEnd;
    expect(digest(chunk.content)).toBe(chunk.contentHash);
  }
  expect(recovered).toBe(source);
  expect(plan.sourceLength).toBe(source.length);
  expect(plan.charCount).toBe(Array.from(source).length);
  expect(plan.summary).toContain('货物交付');
  expect(plan.summary).toContain('验收');
  expect(plan.summary).toContain('['+source.indexOf('## 验收')+', '+source.length+')');
  expect(plan.summary).toContain('尾款测试');
});

it('only writes a complete body row at or below the short-document threshold',async()=>{
  const calls:Array<{table:string;created:number}>=[], requests:object[][]=[];
  const send=vi.fn(async(_url:string,init:RequestInit)=>{
    const entries=String(init.body).trim().split('\n').map(line=>JSON.parse(line));
    requests.push(entries);
    const table=entries[0].delete?.table??entries[0].insert?.table;
    const created=entries.filter(entry=>entry.insert).length;
    calls.push({table,created});
    return Response.json({errors:false,skipped_lines:0,items:[{bulk:{table,status:200,created}}]});
  });
  vi.stubGlobal('fetch',send);
  const index=new ManticoreFileDocuments({url,token});
  const text='甲'.repeat(shortFileMaxChars);
  await index.replace(document,text,await planFileContent(text));
  expect(calls.some(call=>call.table===shortFileTable&&call.created===1)).toBe(true);
  expect(calls.filter(call=>call.table===fileChunkTable).reduce((sum,call)=>sum+call.created,0)).toBeGreaterThan(1);
  calls.length=0;
  const long=text+'乙';
  await index.replace(document,long,await planFileContent(long));
  expect(calls.some(call=>call.table===shortFileTable&&call.created>0)).toBe(false);
  expect(new Headers(send.mock.calls[0]![1].headers).get('authorization')).toBe('Bearer '+token);
});

it('rejects incomplete acknowledgements before any subsequent publication',async()=>{
 const index=new ManticoreFileDocuments({url,token});
 const text='完整文件';
 const sender=vi.fn().mockResolvedValueOnce(Response.json({errors:false,skipped_lines:0,items:[
  {bulk:{status:200,table:fileChunkTable,created:1}},
 ]}));
 vi.stubGlobal('fetch',sender);
 await expect(index.replace(document,text,await planFileContent(text))).rejects.toThrow('FILE_DOCUMENT_STORE_RESPONSE_INVALID');
 expect(sender).toHaveBeenCalledTimes(1);
});
