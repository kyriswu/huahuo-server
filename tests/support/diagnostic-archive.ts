import { crc32, deflateRawSync } from 'node:zlib';

export const firstUser = '11111111-1111-4111-8111-111111111111';
export const secondUser = '22222222-2222-4222-8222-222222222222';
export const testDate = '2026-12-22';

export function zip(parts: { name: string; data: string; mode?: number }[]) {
  const bodies: Buffer[] = [], directories: Buffer[] = [];
  let offset = 0;
  for (const part of parts) {
    const name = Buffer.from(part.name), raw = Buffer.from(part.data), packed = deflateRawSync(raw);
    const local = Buffer.alloc(30), directory = Buffer.alloc(46), crc = crc32(raw);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20,4); local.writeUInt16LE(8,8);
    local.writeUInt32LE(crc,14); local.writeUInt32LE(packed.length,18); local.writeUInt32LE(raw.length,22); local.writeUInt16LE(name.length,26);
    directory.writeUInt32LE(0x02014b50); directory.writeUInt16LE(0x314,4); directory.writeUInt16LE(20,6);
    directory.writeUInt16LE(8,10); directory.writeUInt32LE(crc,16); directory.writeUInt32LE(packed.length,20);
    directory.writeUInt32LE(raw.length,24); directory.writeUInt16LE(name.length,28);
    directory.writeUInt32LE(((part.mode ?? 0o100644) << 16) >>> 0,38); directory.writeUInt32LE(offset,42);
    bodies.push(local,name,packed); directories.push(directory,name); offset += local.length+name.length+packed.length;
  }
  const central = Buffer.concat(directories), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(parts.length,8); end.writeUInt16LE(parts.length,10);
  end.writeUInt32LE(central.length,12); end.writeUInt32LE(offset,16);
  return Buffer.concat([...bodies,central,end]);
}

export function logText(userId = firstUser, error = 'UPLOAD_TIMEOUT') {
  return [
    { schemaVersion: 1, date: testDate, utcOffsetMinutes: 480, userId, phoneMasked: '138****1234' },
    { timestampMs: Date.parse(testDate + 'T10:00:00+08:00'), time: '2026-12-22 10:00:00.000', message: '任意用户文本不要传递\nupload.complete', source: '后台·文件上传', level: 'error', errorCode: error, traceId: 'trace-fixture-upload', count: 3 },
  ].map(row => JSON.stringify(row)).join('\n')+'\n';
}
