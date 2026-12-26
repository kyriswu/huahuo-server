import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import type { Redis } from 'ioredis';
import { DomainError } from '../../lib/domain-error.js';
import type { AdminScope } from '../admin/service.js';
import type { RegisteredLog } from './database.js';
import type { LogSummary } from './archive.js';

const pack = promisify(gzip),
  unpack = promisify(gunzip);
export const retention = 12 * 3600;
type Owner = Pick<AdminScope, 'adminId' | 'sessionId'>;
interface StoredLog {
  kind: 'log';
  summary: Omit<LogSummary, 'chunks'>;
  text: string;
  registered?: RegisteredLog;
}
interface StoredImage {
  kind: 'image';
  mime: 'image/png' | 'image/jpeg';
  data: string;
}
type Stored = StoredLog | StoredImage;
function imageSize(bytes: Buffer, png: boolean) {
  if (png && bytes.length >= 24 && bytes.toString('ascii', 12, 16) === 'IHDR')
    return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  if (!png) {
    for (let offset = 2; offset + 8 < bytes.length; ) {
      if (bytes[offset++] !== 255) break;
      while (bytes[offset] === 255) offset++;
      const marker = bytes[offset++];
      if (marker === undefined || marker === 0xda || marker === 0xd9 || offset + 2 > bytes.length) break;
      const length = bytes.readUInt16BE(offset);
      if (length < 2 || offset + length > bytes.length) break;
      if (
        [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) &&
        length >= 8
      )
        return [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)];
      offset += length;
    }
  }
  throw new DomainError(400, 'DIAGNOSTICS_ARCHIVE_INVALID');
}
export class Attachments {
  constructor(
    private readonly redis: Redis,
    private readonly prefix: string,
  ) {}
  private key(scope: Owner) {
    return this.prefix + ':attachments:' + scope.adminId + ':' + scope.sessionId;
  }
  private async save(scope: Owner, item: Stored) {
    const buffer = await pack(JSON.stringify(item));
    if (buffer.length > 16 * 1024 * 1024) throw new DomainError(413, 'DIAGNOSTICS_ARCHIVE_LIMIT');
    const attachmentId = randomUUID(),
      key = this.key(scope);
    const result = await this.redis.eval(
      [
        "redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',ARGV[1])",
        "if redis.call('ZCARD',KEYS[1])>=24 then return 0 end",
        "redis.call('SET',KEYS[2],ARGV[4],'EX',ARGV[3])",
        "redis.call('ZADD',KEYS[1],ARGV[2],KEYS[2]); redis.call('EXPIRE',KEYS[1],ARGV[3]); return 1",
      ].join('\n'),
      2,
      key,
      key + ':' + attachmentId,
      Date.now(),
      Date.now() + retention * 1000,
      retention,
      buffer,
    );
    if (!result) throw new DomainError(429, 'DIAGNOSTICS_BUSY');
    return { attachmentId };
  }
  log(scope: Owner, value: LogSummary, registered?: RegisteredLog) {
    const { chunks, ...summary } = value;
    return this.save(scope, { kind: 'log', summary, text: Buffer.concat(chunks).toString(), registered });
  }
  image(scope: Owner, bytes: Buffer) {
    const png = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    if (!png && !jpeg) throw new DomainError(400, 'DIAGNOSTICS_ARCHIVE_INVALID');
    if (bytes.length > 2_200_000) throw new DomainError(413, 'DIAGNOSTICS_ARCHIVE_LIMIT');
    const [width, height] = imageSize(bytes, png) as [number, number];
    if (!width || !height || width * height > 20_000_000) throw new DomainError(413, 'DIAGNOSTICS_ARCHIVE_LIMIT');
    return this.save(scope, {
      kind: 'image',
      mime: png ? 'image/png' : 'image/jpeg',
      data: bytes.toString('base64'),
    });
  }
  async read(scope: Owner, id: string) {
    const buffer = await this.redis.getBuffer(this.key(scope) + ':' + id);
    if (!buffer) throw new DomainError(404, 'DIAGNOSTICS_ATTACHMENT_EXPIRED');
    const item = JSON.parse((await unpack(buffer, { maxOutputLength: 280 * 1024 * 1024 })).toString()) as Stored;
    if (item.kind === 'image') return item;
    // Split only at record boundaries, preserving the archive reader's cooperative scan.
    const chunks: Buffer[] = [];
    let from = 0;
    while (from < item.text.length) {
      const at = item.text.indexOf('\n', from + 65536),
        end = at < 0 ? item.text.length : at + 1;
      chunks.push(Buffer.from(item.text.slice(from, end)));
      from = end;
    }
    return { kind: 'log' as const, summary: { ...item.summary, chunks }, registered: item.registered };
  }
}
