import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';
import { fromBufferPromise } from 'yauzl';
import { DomainError } from '../../lib/domain-error.js';
import type { ClientIssue, Clue } from './remote.js';

export const maxArchiveBytes = 64 * 1024 * 1024;
const maxExpanded = 64 * 1024 * 1024;
const maxPart = 12 * 1024 * 1024;
const maxEntries = 128;
const maxLines = 250_000;
const maxClues = 64;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const tracePattern = /^[A-Za-z0-9._:-]{6,96}$/;
const knownErrors = new Set([
  'UPLOAD_TIMEOUT', 'NETWORK_TIMEOUT', 'NETWORK_UNAVAILABLE', 'UPLOAD_NETWORK_UNAVAILABLE',
  'UPLOAD_UNAVAILABLE', 'UPLOAD_NOT_READY', 'UPLOAD_NOT_FOUND', 'UPLOAD_BUSY', 'UPLOAD_INVALID_RESPONSE',
  'UPLOAD_PART_MISSING', 'UPLOAD_AUTHORIZATION_EXPIRED', 'UPLOAD_TOKEN_EXPIRED',
  'FILE_READ_FAILED', 'FILE_SIZE_CHANGED', 'audio_file_missing', 'audio_size_mismatch',
  'MICROPHONE_PERMISSION_DENIED', 'CAPTURE_PERMISSION_DENIED', 'CAPTURE_START_TIMEOUT',
  'RECORDING_START_FAILED', 'CAPTURE_START_FAILED', 'CAPTURE_EMPTY', 'CAPTURE_INTERRUPTED',
  'RECORDING_FILE_MISSING', 'AUTH_SESSION_EXPIRED', 'AUTH_SESSION_REPLACED',
  'FUNASR_COMPUTE_TIMEOUT', 'FUNASR_TASK_TIMEOUT', 'FUNASR_RESULT_MISSING',
  'DOCUMENT_PARSER_QUEUE_TIMEOUT', 'DOCUMENT_PARSER_STARTUP_TIMEOUT', 'DOCUMENT_EXTRACTION_TIMEOUT',
  'DOCUMENT_SOURCE_RESOURCE_UNAVAILABLE', 'DOCUMENT_EXTRACTION_SOURCE_CHANGED', 'SERVICE_UNAVAILABLE',
]);
export interface LogIdentity { userId: string; logDate: string }
export interface ClientEvent {
  at: number; part: number; line: number; clue?: Clue; issue: ClientIssue;
  code?: string; trace?: string; count: number; lastAt?: number;
}
export interface LogSummary {
  from: number; to: number; parts: number; count: number;
  truncated: boolean; clues: Clue[]; events: ClientEvent[];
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
  return { from, to: from + 86_400_000, userId: row.userId.toLowerCase(), date: String(row.date),
    session: typeof row.sessionId === 'string' && /^[a-f0-9]{32}$/.test(row.sessionId) ? row.sessionId : undefined };
}

function classify(row: Record<string, unknown>): { clue?: Clue; issue: ClientIssue } {
  const code = typeof row.errorCode === 'string' && knownErrors.has(row.errorCode) ? row.errorCode : undefined;
  // The App emits a canonical final event name for failure messages. Free-form
  // message text, labels and all environment metadata are deliberately excluded.
  const action = typeof row.message === 'string' ? row.message.split('\n').at(-1) ?? '' : '';
  const source = row.source;
  if (code === 'MICROPHONE_PERMISSION_DENIED' || (action === 'recording.permission_denied' && code !== 'CAPTURE_PERMISSION_DENIED'))
    return { clue: 'microphone', issue: 'microphone-denied' };
  let clue: Clue | undefined;
  if (/^upload\.[A-Za-z]+$/.test(action) || code?.startsWith('UPLOAD_') || source === '后台·文件上传') clue = 'upload';
  else if (action === 'asset_import.file' || action === 'reader.load_document' || source === '文档预览页' || code?.startsWith('DOCUMENT_')) clue = 'document';
  else if (action === 'asset_import.audio' || /^recording\./.test(action) || /^record_card\./.test(action) || code?.startsWith('FUNASR_')) clue = 'transcription';
  if (code === 'UPLOAD_TIMEOUT' || (clue === 'upload' && code === 'NETWORK_TIMEOUT')) return { clue: 'upload', issue: 'upload-timeout' };
  if (code === 'NETWORK_TIMEOUT' || code === 'NETWORK_UNAVAILABLE' || code === 'UPLOAD_NETWORK_UNAVAILABLE')
    return { clue, issue: 'network-error' };
  return { clue, issue: row.level === 'error' || row.level === 'warning' || code ? 'other-error' : 'none' };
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

export async function parseLogArchive(bytes: Buffer, expected: LogIdentity | undefined, signal: AbortSignal): Promise<LogSummary> {
  if (bytes.length < 4 || bytes.length > maxArchiveBytes) throw unsafeSize();
  const result: LogSummary = { from: Infinity, to: -Infinity, parts: 0, count: 0, truncated: false, clues: [], events: [] };
  let total = 0;
  const allClues = new Set<Clue>();
  const grouped = new Map<string, ClientEvent>();
  let identity = expected;
  const remember = (event: ClientEvent, group?: string) => {
    if (event.clue) allClues.add(event.clue);
    if (event.issue === 'none' && !event.trace) return;
    const sorted = result.events;
    const previous = group ? grouped.get(group) : undefined;
    if (previous) {
      previous.count = Math.min(1_000_000,previous.count + event.count);
      previous.lastAt = Math.max(previous.lastAt ?? previous.at,event.lastAt ?? event.at);
      return;
    }
    sorted.push(event);
    if (group) grouped.set(group,event);
    // Preserve the most recent diagnostic events instead of filling the
    // model context with an entire day's low-value records.
    if (sorted.length > maxClues) {
      sorted.sort((a, b) => (b.lastAt ?? b.at) - (a.lastAt ?? a.at));
      const expired = sorted.pop();
      for (const [key, value] of grouped) if (value === expired) grouped.delete(key);
      result.truncated = true;
    }
  };

  async function readPart(stream: Readable, part: number, declaredCrc?: number) {
    let carry = '', lineNo = 0, crc = 0, partBytes = 0;
    let current: ReturnType<typeof header> | undefined;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    function line(text: string) {
      signal.throwIfAborted();
      if (!text.trim() || text.length > 8192 || ++lineNo > maxLines + 1) throw invalid();
      const row: unknown = JSON.parse(text);
      if (lineNo === 1) {
        const parsed = header(row, identity);
        identity ??= {userId: parsed.userId, logDate: parsed.date};
        current = parsed;
        result.from = Math.min(result.from, current.from);
        result.to = Math.max(result.to, current.to);
        return;
      }
      if (++result.count > maxLines) throw unsafeSize();
      const item = record(row);
      if (!current || !safeInteger(item.timestampMs) || item.timestampMs < current.from || item.timestampMs >= current.to ||
          typeof item.message !== 'string' || item.message.length > 1024) throw invalid();
      if (safeInteger(item.droppedCount) && item.droppedCount > 0) result.truncated = true;
      if (item.result === 'success') return;
      const lastAt = safeInteger(item.lastTimestampMs) && item.lastTimestampMs >= item.timestampMs && item.lastTimestampMs < current.to
        ? item.lastTimestampMs : undefined;
      const count = safeInteger(item.count) && item.count > 0 ? Math.min(item.count, 1_000_000) : 1;
      const code = typeof item.errorCode === 'string' && knownErrors.has(item.errorCode) ? item.errorCode : undefined;
      const trace = typeof item.traceId === 'string' && tracePattern.test(item.traceId) ? item.traceId : undefined;
      const classification = classify(item);
      const group = current.session && safeInteger(item.operationId) && item.operationId >= 0
        ? JSON.stringify([current.session,item.operationId,classification.clue,classification.issue,code,trace])
        : undefined;
      remember({ at: item.timestampMs, part, line: lineNo, ...classification, code, trace, count, lastAt },group);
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
        if (carry.length > 8192) throw invalid();
        for (const text of segments) line(text.endsWith('\r') ? text.slice(0, -1) : text);
      }
      carry += decoder.decode();
      if (carry) line(carry);
      if (lineNo < 1 || (declaredCrc !== undefined && crc !== declaredCrc)) throw invalid();
      result.parts++;
    } finally {
      signal.removeEventListener('abort', abort);
      stream.destroy();
    }
  }

  try {
    if (bytes.readUInt32LE(0) === 0x04034b50 || bytes.readUInt32LE(0) === 0x06054b50) {
      const zip = await fromBufferPromise(bytes, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true });
      const names = new Set<string>();
      try {
        if (zip.entryCount < 1 || zip.entryCount > maxEntries) throw unsafeSize();
        for await (const entry of zip.eachEntry()) {
          signal.throwIfAborted();
          const name = /^part-([1-9]\d{0,3})\.jsonl$/.exec(entry.fileName);
          const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
          if (!name || names.has(entry.fileName) || (mode !== 0 && mode !== 0o100000) || entry.isEncrypted() ||
              ![0, 8].includes(entry.compressionMethod)) throw invalid();
          if (entry.uncompressedSize > maxPart || total + entry.uncompressedSize > maxExpanded) throw unsafeSize();
          names.add(entry.fileName);
          await readPart(await zip.openReadStreamPromise(entry), Number(name[1]), entry.crc32);
        }
      } finally { zip.close(); }
    } else if (!expected) {
      await readPart(Readable.from([bytes]), 1);
    } else throw invalid();
    if (!result.parts || !result.count || result.to - result.from > 48 * 60 * 60_000) throw invalid();
    result.events.sort((a, b) => (b.lastAt ?? b.at) - (a.lastAt ?? a.at));
    result.clues = Array.from(allClues);
    return result;
  } catch (error) {
    if (error instanceof DomainError) throw error;
    if (signal.aborted) throw new DomainError(503, 'DIAGNOSTICS_CANCELLED');
    throw invalid();
  }
}
