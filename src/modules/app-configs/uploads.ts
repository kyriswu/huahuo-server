import type { AliyunOssStorageAdapter } from '../../integrations/object-storage/aliyun-oss.js';
import { seal, unseal } from '../../lib/crypto.js';
import { DomainError } from '../../lib/domain-error.js';
import type { AdminScope } from '../admin/service.js';
import { configPartBytes } from './file-limits.js';
import { configFileMetadata, configFileUrl, configObjectKey, uploadFailure, validateConfigFile } from './files.js';
import type { TemplateField } from './template.js';

type Target = { revision: number; templateRevision: number; rowId: string; fieldKey: string };
export type UploadInput = Target & { filename: string; size: number };
type Ticket = UploadInput & {
  key: string;
  sessionId: string;
  expires: number;
  images?: string[];
  multipart?: { name: string; id: string; etags: string[] };
};

function invalid(): never {
  throw new DomainError(400, 'APP_CONFIG_UPLOAD_INVALID');
}

// Only OSS holds file bytes between requests. Each ticket authenticates the exact ordered parts
// already received, so any admin replica can accept the next part without holding a DB lock.
export class ConfigUploads {
  constructor(
    private readonly oss: AliyunOssStorageAdapter | undefined,
    private readonly base: string,
    private readonly secret?: string
  ) {}

  private get storage() {
    if (!this.oss) throw new DomainError(503, 'APP_CONFIG_OSS_UNAVAILABLE');
    return this.oss;
  }

  private get encryptionKey() {
    if (!this.secret) throw new DomainError(503, 'APP_CONFIG_OSS_UNAVAILABLE');
    return 'app-config-upload:' + this.secret;
  }

  private read(scope: AdminScope, key: string, ticket: unknown) {
    if (typeof ticket !== 'string' || ticket.length > 8192 || !/^[\w-]{16}\.[\w-]{22}\.[\w-]+$/.test(ticket)) invalid();
    let state: Ticket;
    try {
      state = unseal<Ticket>(ticket, this.encryptionKey);
    } catch {
      invalid();
    }
    if (state.sessionId !== scope.sessionId || state.key !== key || state.expires <= Date.now()) invalid();
    return state;
  }

  start(scope: AdminScope, key: string, input: UploadInput, field: TemplateField) {
    const images = validateConfigFile(field, input.filename, input.size);
    if (!this.oss) throw new DomainError(503, 'APP_CONFIG_OSS_UNAVAILABLE');
    const state: Ticket = { ...input, key, sessionId: scope.sessionId, expires: Date.now() + 3600_000, images };
    return { ticket: seal(state, this.encryptionKey), partBytes: configPartBytes };
  }

  async part(scope: AdminScope, key: string, ticket: unknown, bytes: Buffer) {
    const state = this.read(scope, key, ticket);
    const offset = (state.multipart?.etags.length ?? 0) * configPartBytes;
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length !== Math.min(configPartBytes, state.size - offset)) invalid();
    const oss = this.storage;
    if (!state.multipart) {
      const file = configFileMetadata(oss, this.base, key, state.filename, bytes, state.size, state.images);
      const id = await oss.beginMultipart(file.objectKey, file.mime, file.disposition).catch(uploadFailure);
      state.multipart = { name: file.name, id, etags: [] };
    }
    const { name, id, etags } = state.multipart;
    const objectKey = configObjectKey(key, name);
    try {
      etags.push(await oss.putPart(objectKey, id, etags.length + 1, bytes));
      return { ticket: seal(state, this.encryptionKey) };
    } catch (error) {
      await oss.abortUpload(objectKey, id).catch(() => undefined);
      uploadFailure(error);
    }
  }

  async abort(scope: AdminScope, key: string, ticket: string) {
    const { multipart } = this.read(scope, key, ticket);
    if (multipart) await this.storage.abortUpload(configObjectKey(key, multipart.name), multipart.id).catch(uploadFailure);
    return { aborted: true };
  }

  prepare(scope: AdminScope, key: string, target: Target, ticket: unknown) {
    const state = this.read(scope, key, ticket);
    const { multipart } = state;
    if (!multipart || multipart.etags.length !== Math.ceil(state.size / configPartBytes) ||
        state.rowId !== target.rowId || state.fieldKey !== target.fieldKey ||
        state.revision !== target.revision || state.templateRevision !== target.templateRevision) invalid();
    return {
      url: configFileUrl(this.base, key, multipart.name),
      upload: () => this.storage.finishMultipart(configObjectKey(key, multipart.name), multipart.id, multipart.etags)
        .catch(uploadFailure),
    };
  }
}
