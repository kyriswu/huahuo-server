import { addAbortSignal, type Readable } from 'node:stream';
import { Worker } from 'node:worker_threads';
import type { AppConfig } from '../../config/config.js';
import { DOCUMENT_CANONICAL_MAX_BYTES } from '../../config/document-extraction.js';
import { configuredDocumentAck } from '../../config/processing-nodes.js';
import { inputImages } from '../../lib/markdown-images.js';

type File = { fileName: string; mimeType: string };
type Format = 'pdf' | 'text';
export type DocumentProbe =
  | { reason: 'extracted'; pages: string[] }
  | { reason: 'busy' | 'size_limit' | 'content_limit' | 'page_limit' | 'pdf_layout' | 'pdf_objects' | 'pdf_empty' |
      'pdf_read' | 'storage_read' | 'timeout' | 'text_encoding' | 'embedded_content' | 'office_invalid' | 'office_unknown'; pageCount?: number };

const maxBytes = 2 * 1024 * 1024;
let active = 0;

export function lightweightFormat({ fileName, mimeType }: File): Format | undefined {
  const mime = mimeType.toLowerCase().split(';')[0]?.trim();
  if (mime === 'application/pdf' || (mime === 'application/octet-stream' && /\.pdf$/iu.test(fileName))) return 'pdf';
  if ((mime === 'text/plain' && /\.txt$/iu.test(fileName)) ||
      (['text/plain', 'text/markdown', 'text/x-markdown'].includes(mime ?? '') && /\.(?:md|markdown)$/iu.test(fileName)))
    return 'text';
}

export function initialDocumentQueue(config: AppConfig, file?: File, sizeBytes?: number) {
  // Known complex or external sources can request compute immediately. The
  // managed Worker registers other files once the lightweight read declines.
  if (file && lightweightFormat(file) && (sizeBytes === undefined || sizeBytes <= maxBytes)) return undefined;
  return configuredDocumentAck(config.processingNodes)?.queueId;
}

async function inspectPdf(data: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<DocumentProbe> {
  const entry = import.meta.url.endsWith('.ts') ? './lightweight-pdf-worker.ts' : './lightweight-pdf-worker.js';
  const worker = new Worker(new URL(entry, import.meta.url), {
    workerData: data,
    transferList: [data.buffer],
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
  });
  try {
    return await new Promise<DocumentProbe>(resolve => {
      const aborted = () => resolve({ reason: 'timeout' });
      signal.addEventListener('abort', aborted, { once: true });
      worker.once('message', resolve);
      worker.once('error', () => resolve({ reason: 'pdf_read' }));
      worker.once('exit', () => {
        signal.removeEventListener('abort', aborted);
        resolve({ reason: 'pdf_read' });
      });
      if (signal.aborted) aborted();
    });
  } finally {
    await worker.terminate();
  }
}

/** Check the mandatory OPC package metadata without decompressing untrusted entries.
 * Only a fully read, ordinary single-disk ZIP directory proves an absent part.
 * ZIP64, unusual archive layouts and incomplete reads remain inconclusive.
 */
function missingOfficeMetadata(bytes: Buffer): boolean {
  const minimum = Math.max(0, bytes.length - 22 - 0xffff);
  for (let end = bytes.length - 22; end >= minimum; end--) {
    if (bytes.readUInt32LE(end) !== 0x06054b50 || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length) continue;
    const entries = bytes.readUInt16LE(end + 10);
    const directorySize = bytes.readUInt32LE(end + 12);
    let offset = bytes.readUInt32LE(end + 16);
    if (bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6) || bytes.readUInt16LE(end + 8) !== entries ||
        entries === 0xffff || offset + directorySize !== end) return false;
    let types = false, relationships = false;
    for (let index = 0; index < entries; index++) {
      if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50 || bytes.readUInt16LE(offset + 34) !== 0) return false;
      const nameLength = bytes.readUInt16LE(offset + 28);
      const next = offset + 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
      if (next > end) return false;
      const name = bytes.toString('latin1', offset + 46, offset + 46 + nameLength).toLowerCase();
      if (name === '[content_types].xml') types = true;
      if (name === '_rels/.rels') relationships = true;
      offset = next;
    }
    return offset === end && (!types || !relationships);
  }
  return false;
}

export async function probeDocument(format: Format | 'office', open: (signal: AbortSignal) => Promise<Readable>,
  sizeBytes?: number, taskSignal?: AbortSignal): Promise<DocumentProbe> {
  if (sizeBytes !== undefined && sizeBytes > maxBytes) return { reason: 'size_limit' };
  if (active >= 2) return { reason: 'busy' };
  const deadline = AbortSignal.timeout(2_000);
  const signal = taskSignal ? AbortSignal.any([taskSignal, deadline]) : deadline;
  active++;
  let openingAfterDeadline = false;
  try {
    if (signal.aborted) return { reason: 'timeout' };
    const opening = open(signal);
    let onAbort: () => void;
    const aborted = new Promise<undefined>(resolve => {
      onAbort = () => resolve(undefined);
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    const opened = await Promise.race([opening, aborted]).finally(() => signal.removeEventListener('abort', onAbort));
    if (!opened) {
      // Some storage clients cannot abort before the response headers. Keep
      // this slot occupied until the pending connection can be discarded.
      openingAfterDeadline = true;
      void opening.then(stream => { stream.destroy(); }).catch(() => undefined).finally(() => active--);
      return { reason: 'timeout' };
    }
    const stream = addAbortSignal(signal, opened);
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const value of stream) {
      const chunk = Buffer.from(value as Uint8Array);
      length += chunk.byteLength;
      if (length > maxBytes) return { reason: 'size_limit' };
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks, length);
    if (format === 'office') return { reason: sizeBytes === length && !signal.aborted && missingOfficeMetadata(bytes)
      ? 'office_invalid' : 'office_unknown' };
    let result: DocumentProbe;
    if (format === 'pdf') {
      if (bytes.toString('ascii', 0, 5) !== '%PDF-') return { reason: 'pdf_read' };
      try { result = await inspectPdf(new Uint8Array(bytes), signal); }
      catch { result = { reason: 'pdf_read' }; }
    } else {
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (text.includes('\0') || !text.trim()) return { reason: 'text_encoding' };
        result = { reason: 'extracted', pages: [text.replace(/<(\/?KB(?:IMAGE|FORMULA)\b)/giu, '&lt;$1')] };
      } catch { return { reason: 'text_encoding' }; }
    }
    if (result.reason !== 'extracted') return result;
    if (format === 'text') {
      try {
        if (inputImages(result.pages[0]!).length) return { reason: 'embedded_content' };
      } catch { return { reason: 'embedded_content' }; }
      return result;
    }
    // A plain PDF can contain printed Markdown or HTML. Keep those characters
    // visible as text, including brackets used in printed image examples.
    const pages = result.pages.map(page =>
      page.replace(/[&<>\\`*_~[\]!#]/gu, char => `&#${char.charCodeAt(0)};`));
    const separatorBytes = 2 * (pages.length - 1) + 1;
    const canonicalBytes = pages.reduce((bytes, page) => bytes + Buffer.byteLength(page), separatorBytes);
    return canonicalBytes <= DOCUMENT_CANONICAL_MAX_BYTES
      ? { reason: 'extracted', pages } : { reason: 'content_limit', pageCount: pages.length };
  } catch {
    return { reason: signal.aborted ? 'timeout' : 'storage_read' };
  } finally {
    if (!openingAfterDeadline) active--;
  }
}
