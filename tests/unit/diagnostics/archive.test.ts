import { describe, expect, it } from 'vitest';
import { parseLogArchive } from '../../../src/modules/diagnostics/archive.js';

import { firstUser, secondUser, testDate, zip, logText } from '../../support/diagnostic-archive.js';

describe('private client archive', () => {
  const signal = AbortSignal.timeout(10_000);
  it('reads current JSONL layout without retaining user content or phone data', async () => {
    const result = await parseLogArchive(zip([{name: 'part-1.jsonl', data: logText()}]), {userId:firstUser,logDate:testDate}, signal);
    expect(result).toMatchObject({parts:1,count:1,clues:['upload'],events:[{issue:'upload-timeout',part:1,line:2,count:3}]});
    expect(JSON.stringify(result)).not.toMatch(/任意用户|138\*\*\*\*1234|11111111-1111/);
    expect(result.from).toBe(Date.parse(testDate+'T00:00:00+08:00'));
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
