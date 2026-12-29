import { describe, expect, it, vi } from 'vitest';
import { readEvidence } from '../../../src/modules/diagnostics/search.js';
import { parseLogArchive } from '../../../src/modules/diagnostics/archive.js';

import { firstUser, secondUser, testDate, zip, logText } from '../../support/diagnostic-archive.js';

describe('private client archive', () => {
  const signal = AbortSignal.timeout(10_000);
  it('reads current JSONL layout with device time, occurrence counts and original values', async () => {
    const result = await parseLogArchive(zip([{name: 'part-1.jsonl', data: logText()}]), {userId:firstUser,logDate:testDate}, signal);
    expect(result).toMatchObject({parts:1,count:1});
    const { facts } = await readEvidence(result, [], new Set(), signal);
    expect(facts.join(' ')).toMatch(/10:00:00.*UPLOAD_TIMEOUT.*3 次/s);
    expect(facts.join(' ')).toContain(firstUser);
    expect(facts.join(' ')).toContain('trace-fixture-upload');
    expect(result.from).toBe(Date.parse(testDate+'T00:00:00+08:00'));
  });
  it('scans early and successful events in large files, including unclassified errors', async () => {
    const [header] = logText().split('\n');
    const start = Date.parse(testDate+'T02:00:00Z');
    const events = Array.from({length:350},(_,i)=>JSON.stringify({timestampMs:start+i*1000,
      message: i===3 || i===301 ? 'bluetooth.reconnect' : 'heartbeat', result:'success',
      ...(i===3 || i===301 ? {count:2,errorCode:'NEW_RADIO_CODE'} : {})}));
    const archive = await parseLogArchive(Buffer.from([header,...events].join('\n')),undefined,signal);
    const {facts}=await readEvidence(archive,[['蓝牙','bluetooth'],['reconnect']],new Set(),signal);
    const text=facts.join(' ');
    expect(text).toContain('命中 2 行，按行内记录次数求和 4');
    expect(text).toContain('10:00:03'); expect(text).toContain('10:05:01'); expect(text).toContain('NEW_RADIO_CODE');
  });
  it('keeps exact full-file counts for unusual event text when model search yields no literal match', async () => {
    const lines = Array.from({length:4500},(_,i)=> i===13 ? '10:04:12 bluetooth.disconnected' :
      i===4132 ? '12:15:46 bluetooth.disconnected' : '12:00:00 heartbeat ok');
    const summary = await parseLogArchive(Buffer.from(lines.join('\n')),undefined,signal,'text');
    const {facts} = await readEvidence(summary,[['蓝牙'],['断开']],new Set(),signal);
    expect(facts.find(f=>f.startsWith('全文相同事件文本「bluetooth.disconnected」'))).toMatch(/共 2 行，记录 2 次.*10:04:12.*12:15:46/);
  });
  it('accepts manual plain text and JSONL logs, retaining all original fields', async () => {
    const file=zip([{name:'mobile/ble.log',data:'10:00 bluetooth disconnected\nAuthorization: Bearer fixture-private'},
      {name:'events.ndjson',data:JSON.stringify({message:'connected',password:'fixture-private',email:'me@example.com'})}]);
    const result=await parseLogArchive(file,undefined,signal);
    const {facts}=await readEvidence(result,[],new Set(),signal);
    expect(facts.join(' ')).toMatch(/bluetooth disconnected.*connected/);
    expect(facts.join(' ')).toContain('Authorization: Bearer fixture-private');
    expect(facts.join(' ')).toContain('password=fixture-private email=me@example.com');
  });
  it('rejects a forged account, mixed-account manual ZIP, nested paths and symlinks', async () => {
    const reject = (file: Buffer, expected?: {userId:string;logDate:string}) =>
      expect(parseLogArchive(file,expected,signal)).rejects.toMatchObject({statusCode:400});
    await reject(zip([{name:'part-1.jsonl',data:logText(secondUser)}]),{userId:firstUser,logDate:testDate});
    await reject(zip([{name:'part-1.jsonl',data:logText()},{name:'part-2.jsonl',data:logText(secondUser)}]));
    await reject(zip([{name:'../part-1.jsonl',data:logText()}]));
    await reject(zip([{name:'part-1.jsonl',data:logText(),mode:0o120777}]));
  });
  it('rejects inflated input and invalid UTF8/JSONL rather than silently guessing', async () => {
    await expect(parseLogArchive(zip([{name:'part-1.jsonl',data:'x'.repeat(13*1024*1024)}]),undefined,signal)).rejects.toMatchObject({statusCode:413});
    await expect(parseLogArchive(Buffer.from('not a log'),undefined,signal)).rejects.toMatchObject({statusCode:400});
  });
});

it('passes scoped events with local trace aliases to the evidence calculator', async () => {
  const { analyzeEvidence } = await import('../../../src/modules/diagnostics/evidence.js');
  const signal = AbortSignal.timeout(5000);
  const [header, event] = logText().trim().split('\n');
  const row = { ...JSON.parse(event!), httpStatus: 503, message: 'token=private-value', droppedCount: 1 };
  const summary = await parseLogArchive(Buffer.from([header, JSON.stringify(row), event].join('\n')), undefined, signal);
  const args = { material: 1, dataset: 'events' as const, code: 'return {metrics:{n:rows.length},refs:[1]}' };
  const business = {} as import('../../../src/modules/diagnostics/database.js').BusinessReader;
  const result = await analyzeEvidence(args, { summary }, business, async (input) => {
    expect(input.rows).toMatchObject([
      { ref: 1, trace: 1, httpStatus: 503, location: '分段 1 第 2 行', count: 3 },
      { ref: 2, trace: 1, errorCode: 'UPLOAD_TIMEOUT' },
    ]);
    expect(JSON.stringify(input)).toContain('token=private-value');
    return '计算结果';
  }, signal);
  expect(result).toContain('日志有缺失');
  const chart = vi.fn();
  const logs = [100, 140, 180].map((durationMs, i) => JSON.stringify({
    ...row, durationMs, errorCode: i === 0 ? 'UPLOAD_TIMEOUT' : 'UPLOAD_ERROR',
  }));
  const sample = await parseLogArchive(Buffer.from([header, ...logs].join('\n')), undefined, signal);
  await analyzeEvidence(args, { summary: sample }, business, async ({ rows }) =>
    JSON.stringify({ metrics: { arbitrary: 999 }, evidence: rows.slice(0, 2) }), signal, chart);
  expect(chart).toHaveBeenCalledWith(expect.objectContaining({
    title: '事件耗时', points: [{ label: '分段 1 第 2 行', value: 100 }, { label: '分段 1 第 3 行', value: 140 }],
  }));
  expect(chart).toHaveBeenCalledWith(expect.objectContaining({
    title: '错误码分布', points: [{ label: 'UPLOAD_ERROR', value: 2 }, { label: 'UPLOAD_TIMEOUT', value: 1 }],
  }));
  expect(await analyzeEvidence({ ...args, dataset: 'tasks' }, { summary }, business, async () => {
    throw new Error('unexpected query');
  }, signal)).toContain('没有已核对的登记账号');
});
