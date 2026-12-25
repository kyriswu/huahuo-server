import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';
import { fromBufferPromise } from 'yauzl';
import { DomainError } from '../../lib/domain-error.js';
import { appFields, environmentFields, fields, redact } from './log-text.js';

export const maxArchiveBytes = 64 * 1024 * 1024;
const maxExpanded = 64 * 1024 * 1024;
const maxPart = 12 * 1024 * 1024;
const maxEntries = 128;
const maxLines = 250_000;

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const tracePattern = /^[A-Za-z0-9._:-]{6,96}$/;
// Nginx request IDs and the Server's generated UUIDs are safe exact-match keys.
export const httpTracePattern = /^(?:[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/;
export interface LogIdentity { userId: string; logDate: string }
export interface LogSummary {
  from: number; to: number; parts: number; count: number; dropped: boolean;
  identity?: LogIdentity; metadata: string[]; chunks: Buffer[]; byteLength: number;
}
// Each UTF-8 chunk contains whole JSONL rows. Trace IDs are local join keys only.
export type LogRow = [location: string, time: string, text: string, count: number, trace: string, event?: object];

function eventFields(row: Record<string, unknown>) {
  const event: Record<string, string | number> = {};
  for (const key of ['source', 'type', 'level', 'message', 'result', 'errorCode']) {
    const value = row[key];
    if (typeof value === 'string') event[key] = redact(value);
  }
  for (const key of ['timestampMs', 'lastTimestampMs', 'durationMs', 'retryCount', 'httpStatus']) {
    const value = row[key];
    if (safeInteger(value) && value >= 0) event[key] = value;
  }
  return event;
}

function invalid() { return new DomainError(400, 'DIAGNOSTICS_ARCHIVE_INVALID'); }
function unsafeSize() { return new DomainError(413, 'DIAGNOSTICS_ARCHIVE_LIMIT'); }
function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}
function safeInteger(value: unknown): value is number { return typeof value === 'number' && Number.isSafeInteger(value); }
function dateStart(date: unknown) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw invalid();
  const value = Date.parse(date + 'T00:00:00Z');
  if (!Number.isFinite(value) || new Date(value).toISOString().slice(0, 10) !== date) throw invalid();
  return value;
}
function header(value: unknown, expected?: LogIdentity) {
  const row = record(value);
  if (row.schemaVersion !== 1 || typeof row.userId !== 'string' || !uuid.test(row.userId) ||
      !safeInteger(row.utcOffsetMinutes) || Math.abs(row.utcOffsetMinutes) > 14 * 60 ||
      (expected && (row.userId.toLowerCase() !== expected.userId.toLowerCase() || row.date !== expected.logDate)))
    throw invalid();
  const from = dateStart(row.date) - row.utcOffsetMinutes * 60_000;
  return { from, to: from + 86_400_000, userId: row.userId.toLowerCase(), date: String(row.date), offset: row.utcOffsetMinutes,
    session: typeof row.sessionId === 'string' && /^[a-f0-9]{32}$/.test(row.sessionId) ? row.sessionId : undefined };
}

export async function downloadLogBytes(source: Readable, expected: number, signal: AbortSignal) {
  if (!safeInteger(expected) || expected < 1 || expected > maxArchiveBytes) {
    source.destroy(); throw unsafeSize();
  }
  // Allocate exactly once, based on the size of the registered OSS object.
  signal.throwIfAborted();
  const buffer = Buffer.allocUnsafe(expected);
  let length = 0;
  const abort = () => source.destroy(new Error('DIAGNOSTICS_CANCELLED'));
  signal.addEventListener('abort', abort, { once: true });
  try {
    for await (const chunk of source) {
      signal.throwIfAborted();
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (length + data.length > expected) throw invalid();
      data.copy(buffer, length); length += data.length;
    }
    if (length !== expected) throw invalid();
    return buffer;
  } finally {
    signal.removeEventListener('abort', abort);
    source.destroy();
  }
}

function localTime(ms: number, offset: number) {
  const clock = new Date(ms + offset * 60_000).toISOString().slice(0, 23).replace('T', ' ');
  const minutes = Math.abs(offset);
  return clock + ' UTC' + (offset < 0 ? '-' : '+') + String(Math.floor(minutes / 60)).padStart(2,'0') + ':' + String(minutes % 60).padStart(2,'0');
}

export async function parseLogArchive(bytes: Buffer, expected: LogIdentity | undefined, signal: AbortSignal,
  format: 'jsonl' | 'text' = 'jsonl'): Promise<LogSummary> {
  if (!bytes.length || bytes.length > maxArchiveBytes) throw unsafeSize();
  const result: LogSummary = { from: 0, to: 0, parts: 0, count: 0, dropped: false, metadata: [], chunks: [], byteLength: 0 };
  let total = 0, batch = '';
  let identity = expected;
  const traceAliases = new Map<string, number>();
  const flush = () => {
    if (!batch) return;
    const chunk = Buffer.from(batch);
    result.byteLength += chunk.length;
    if (result.byteLength > 80 * 1024 * 1024) throw unsafeSize();
    result.chunks.push(chunk);
    batch = '';
  };
  // Local equality is sufficient for counting. Only the separate, verified
  // trace field can be used for a business or Loki lookup.
  function eventFor(row: Record<string, unknown>) {
    if (result.count >= 1000) return undefined;
    const event = eventFields(row);
    const trace = row.traceId;
    if (typeof trace === 'string' && tracePattern.test(trace)) {
      if (!traceAliases.has(trace)) traceAliases.set(trace, traceAliases.size + 1);
      event.trace = traceAliases.get(trace)!;
    }
    return event;
  }
  function append(row: LogRow) {
    if (++result.count > maxLines) throw unsafeSize();
    batch += JSON.stringify(row) + '\n';
    if (batch.length >= 32_768) flush();
  }

  async function readPart(stream: Readable, part: number, kind: 'app' | 'jsonl' | 'text', declaredCrc?: number) {
    let carry = '', lineNo = 0, crc = 0, partBytes = 0, inPrivateKey = false;
    let current: ReturnType<typeof header> | undefined;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    function line(text: string) {
      signal.throwIfAborted();
      if (text.length > 8192 || ++lineNo > maxLines + 1) throw unsafeSize();
      const location = '分段 ' + part + ' 第 ' + lineNo + ' 行';
      if (kind === 'text') {
        if (!text.trim()) return;
        if (text.includes('\0')) throw invalid();
        if (/-----BEGIN .*PRIVATE KEY-----/.test(text)) inPrivateKey = true;
        if (inPrivateKey) {
          if (/-----END .*PRIVATE KEY-----/.test(text)) inPrivateKey = false;
          return;
        }
        append([location, '', redact(text), 1, '']);
        return;
      }
      const row = record(JSON.parse(text));
      if (lineNo === 1 && (kind === 'app' || Object.hasOwn(row, 'schemaVersion') && Object.hasOwn(row, 'utcOffsetMinutes'))) {
        current = header(row, identity);
        identity ??= { userId: current.userId, logDate: current.date };
        result.identity = identity;
        result.from = result.from ? Math.min(result.from, current.from) : current.from;
        result.to = Math.max(result.to, current.to);
        const info = '日期 ' + current.date + '，UTC 偏移分钟 ' + current.offset + ' ' + fields(row, environmentFields);
        if (!result.metadata.includes(info)) result.metadata.push(info);
        return;
      }
      if (!current) {
        append([location, '', fields(row), 1, '', eventFor(row)]);
        return;
      }
      if (!safeInteger(row.timestampMs) || row.timestampMs < current.from || row.timestampMs >= current.to ||
          typeof row.message !== 'string' || row.message.length > 1024) throw invalid();
      if (safeInteger(row.droppedCount) && row.droppedCount > 0) result.dropped = true;
      const count = safeInteger(row.count) && row.count > 0 ? row.count : 1;
      let time = localTime(row.timestampMs, current.offset);
      if (safeInteger(row.lastTimestampMs) && row.lastTimestampMs >= row.timestampMs && row.lastTimestampMs < current.to)
        time += ' 至 ' + localTime(row.lastTimestampMs, current.offset);
      let trace = '';
      if (typeof row.traceId === 'string') {
        const httpFailure = safeInteger(row.httpStatus) && row.httpStatus >= 400 && row.httpStatus <= 599;
        if (expected ? tracePattern.test(row.traceId) : httpFailure && httpTracePattern.test(row.traceId)) trace = row.traceId;
      }
      const event = eventFor(row);
      if (event && !time.includes(' 至 ')) delete event.lastTimestampMs;
      append([location, time, fields(row, appFields), count, trace, event]);
    }
    const abort = () => stream.destroy(new Error('DIAGNOSTICS_CANCELLED'));
    signal.addEventListener('abort', abort, { once: true });
    try {
      for await (const chunk of stream) {
        signal.throwIfAborted();
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += data.length; partBytes += data.length;
        if (total > maxExpanded || partBytes > maxPart) throw unsafeSize();
        crc = crc32(data, crc);
        const segments = (carry + decoder.decode(data, { stream: true })).split('\n');
        carry = segments.pop()!;
        if (carry.length > 8192) throw unsafeSize();
        for (const text of segments) line(text.endsWith('\r') ? text.slice(0, -1) : text);
      }
      carry += decoder.decode();
      if (carry) line(carry);
      if (declaredCrc !== undefined && crc !== declaredCrc) throw invalid();
      result.parts++;
    } finally {
      signal.removeEventListener('abort', abort);
      stream.destroy();
    }
  }

  try {
    signal.throwIfAborted();
    if (bytes.length >= 4 && [0x04034b50, 0x06054b50].includes(bytes.readUInt32LE(0))) {
      const zip = await fromBufferPromise(bytes, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true });
      const names = new Set<string>();
      try {
        if (zip.entryCount < 1 || zip.entryCount > maxEntries) throw unsafeSize();
        for await (const entry of zip.eachEntry()) {
          const name = entry.fileName;
          const part = /^part-([1-9]\d{0,3})\.jsonl$/.exec(name);
          const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
          const directory = name.endsWith('/');
          if (names.has(name) || name.split('/').some(s => s === '..' || s === '.') || entry.isEncrypted() ||
              (mode !== 0 && mode !== (directory ? 0o040000 : 0o100000)) || ![0, 8].includes(entry.compressionMethod)) throw invalid();
          names.add(name);
          if (expected && !part) throw invalid();
          if (directory) continue;
          if (entry.uncompressedSize > maxPart || total + entry.uncompressedSize > maxExpanded) throw unsafeSize();
          const kind = part ? 'app' : /\.(?:jsonl|ndjson)$/i.test(name) ? 'jsonl' : /\.(?:log|txt)$/i.test(name) ? 'text' : undefined;
          if (!kind) { result.dropped = true; continue; }
          await readPart(await zip.openReadStreamPromise(entry), part ? Number(part[1]) : names.size, kind, entry.crc32);
        }
      } finally { zip.close(); }
    } else if (!expected) await readPart(Readable.from([bytes]), 1, format);
    else throw invalid();
    flush();
    if (!result.parts || !result.count || result.to - result.from > 48 * 60 * 60_000) throw invalid();
    return result;
  } catch (error) {
    if (error instanceof DomainError) throw error;
    if (signal.aborted) throw new DomainError(503, 'DIAGNOSTICS_CANCELLED');
    throw invalid();
  }
}
