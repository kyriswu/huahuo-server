import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { AppConfig } from '../../config/config.js';
import { DocumentPreparationError, validateSourceUri } from '../rag/document-preparation.js';
import { ownedObjectKey } from '../storage/object-locator.js';
import { openPublicDownload } from '../tasks/video-download.js';

// Docling accepts at most 100 MiB per source by default. Stage downloads on
// disk so a broken or oversized response never records a parser POST intent.
const doclingFileLimit = 100 * 1024 * 1024;

export async function stageExternalDocument(url: string, config: AppConfig, signal: AbortSignal):
  Promise<{ open: () => Promise<Readable>; cleanup: () => Promise<void> }> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  const maxBytes = Math.min(doclingFileLimit, config.maxUploadBytes, config.uploadHardMaxBytes);
  const directory = await mkdtemp(join(tmpdir(), 'document-source-'));
  const file = join(directory, 'original');
  const cleanup = () => rm(directory, { recursive: true, force: true });
  let response: Awaited<ReturnType<typeof openPublicDownload>> | undefined;
  try {
    response = await openPublicDownload(url, deadline, target => {
      validateSourceUri(target.href, config);
      // A redirect must not turn an external import into a privileged read of
      // a platform Resource. Those always require the normal owner/version lookup.
      if (ownedObjectKey(target.href, config) !== undefined)
        throw new DocumentPreparationError('RAG_SOURCE_RESOURCE_MISMATCH');
    });
    const length = response.headers['content-length'];
    if (length !== undefined && (!/^\d+$/u.test(length) || Number(length) > maxBytes))
      throw new DocumentPreparationError('RAG_SOURCE_FILE_TOO_LARGE');
    if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')
      throw new DocumentPreparationError('RAG_SOURCE_DOWNLOAD_UNSUPPORTED_ENCODING');

    let bytes = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > maxBytes) return callback(new DocumentPreparationError('RAG_SOURCE_FILE_TOO_LARGE'));
        callback(null, chunk);
      },
    });
    await pipeline(response, limit, createWriteStream(file, { flags: 'wx', mode: 0o600 }), { signal: deadline });
    if (bytes === 0 || (length !== undefined && bytes !== Number(length)))
      throw new DocumentPreparationError('RAG_SOURCE_DOWNLOAD_INCOMPLETE', true);
    return { open: async () => createReadStream(file), cleanup };
  } catch (error) {
    response?.destroy();
    await cleanup().catch(() => undefined);
    if (error instanceof DocumentPreparationError) throw error;
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
    if (code === 'VIDEO_DOWNLOAD_ADDRESS_INVALID' || code === 'VIDEO_DOWNLOAD_URL_INVALID')
      throw new DocumentPreparationError('RAG_SOURCE_HOST_NOT_ALLOWED');
    if (code === 'VIDEO_DOWNLOAD_FORBIDDEN')
      throw new DocumentPreparationError('RAG_SOURCE_DOWNLOAD_FORBIDDEN');
    throw new DocumentPreparationError('RAG_SOURCE_DOWNLOAD_FAILED', true);
  }
}
