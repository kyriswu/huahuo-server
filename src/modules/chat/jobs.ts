import type pg from 'pg';
import { ParserExecutionDeferred } from '../../lib/document-parser-machine/index.js';
import { DomainError, transaction, type Scope } from '../identity/store.js';
import { createImageInterpretations } from '../image-interpretations/service.js';
import { ManagedDocumentExtractor } from '../ingestion/document-extraction.js';
import { DocumentPreparationError } from '../rag/document-preparation.js';
import { StorageService } from '../storage/service.js';
import { replaceContentAssetImages } from '../content-assets/content-asset-word-count.js';
import type { TaskEngine, Attempt } from '../tasks/engine.js';
import { lockOwnedAttemptTx } from '../tasks/lifecycle.js';
import { hash, parserRequestId } from '../tasks/model.js';
import { streamHuox, type HuoxContent } from './agent.js';
import type { StoredStep } from './execution.js';
import { maxMaterialChars } from './model.js';

interface Turn {
  conversation_id: string; input_type: 'text'|'file'|'image'; input_text: string|null; material_text: string|null;
  resource_id: string; file_name: string; session_id: string; auth_method: 'cookie'|'bearer';
  material_error: string|null; session_valid: boolean; storage_driver: string; storage_bucket: string|null;
  object_key: string; object_version: string; mime_type: string; size_bytes: string; usable: boolean;
}

function material(text: string) {
  if (!text.trim() || text.includes('\0')) throw new DomainError(422, 'CHAT_FILE_UNREADABLE');
  if (text.length > maxMaterialChars) throw new DomainError(413, 'CHAT_MATERIAL_TOO_LARGE');
  return text;
}

export class ChatJobs {
  private readonly images;
  private readonly parser;
  constructor(private readonly pool: pg.Pool, private readonly storage: StorageService) {
    this.images = createImageInterpretations(storage, true);
    this.parser = new ManagedDocumentExtractor(pool, storage.config, storage.storage);
  }
  async close() { await Promise.all([this.parser.close(), this.storage.close()]); }

  private async load(a: Attempt, db: Pick<pg.Pool, 'query'> = this.pool, settlePdf = false) {
    const { rows: [turn] } = await db.query<Turn>(`SELECT m.*,r.object_key,r.object_version,r.mime_type,r.size_bytes,r.storage_driver,r.storage_bucket,
      (r.status='ready' AND NOT coalesce(r.meta->>'purpose'='voiceprint',false)) AS usable,
      EXISTS (SELECT 1 FROM user_sessions s JOIN users u ON u.id=s.user_id WHERE s.id=m.session_id AND s.user_id=m.user_id
        AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND s.access_expires_at>clock_timestamp()
        AND u.status='active' AND u.deleted_at IS NULL) AS session_valid
      FROM chat_turns m LEFT JOIN resources r ON r.resource_id=m.resource_id AND r.user_id=m.user_id
      WHERE m.run_id=$1 AND m.user_id=$2`, [a.task.id, a.task.user_id]);
    if (!turn) throw new DomainError(404, 'CHAT_RUN_NOT_FOUND');
    // A previously submitted PDF must settle even if the session expired while waiting.
    // Its save callback and every new dispatch perform the full authorization check.
    if (settlePdf && turn.input_type === 'file') return { ...turn, mime_type: 'application/pdf' };
    if (!turn.session_valid) throw new DomainError(401, 'AUTH_SESSION_EXPIRED');
    if (turn.input_type !== 'text' && !turn.usable) throw new DomainError(404, 'RESOURCE_NOT_FOUND');
    if (turn.input_type !== 'text' && (turn.storage_driver !== this.storage.config.storageDriver ||
        turn.storage_bucket !== (this.storage.config.storageAliyunOss?.bucket ?? this.storage.config.storageS3?.bucket ?? null)))
      throw new DomainError(409, 'RESOURCE_STORAGE_MISMATCH');
    return turn;
  }

  private async validateSignature(row: Turn) {
    if (Number(row.size_bytes) < 1) throw new DomainError(422, 'CHAT_FILE_UNREADABLE');
    const stream = await this.storage.storage.read(row.object_key, {start: 0, end: Math.min(11, Number(row.size_bytes) - 1)}, row.object_version);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    const bytes = Buffer.concat(chunks);
    const ascii = bytes.toString('latin1');
    const valid = {
      'application/pdf': ascii.startsWith('%PDF-'),
      'image/jpeg': bytes.subarray(0, 3).equals(Buffer.from('ffd8ff','hex')),
      'image/png': bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a','hex')),
      'image/webp': ascii.startsWith('RIFF') && ascii.slice(8,12) === 'WEBP',
      'image/gif': ascii.startsWith('GIF87a') || ascii.startsWith('GIF89a'),
    }[row.mime_type];
    if (!valid) throw new DomainError(422, 'CHAT_FILE_CONTENT_MISMATCH');
  }

  private async prepare(a: Attempt, row: Turn, scope: Scope, engine: Pick<TaskEngine,'markExternal'>): Promise<HuoxContent> {
    if (row.input_type === 'text') return row.input_text!;
    if (row.input_type === 'image' && row.input_text !== null) {
      await this.validateSignature(row);
      const image = await this.storage.playbackForTask(scope, row.resource_id);
      return [{ type: 'text', text: row.input_text }, { type: 'image', image: image.url, mimeType: image.mimeType }];
    }
    let prepared = row.material_text;
    const pdf = row.mime_type === 'application/pdf';
    let preparationError = row.material_error;
    if (prepared === null && !preparationError) {
      const open = () => this.storage.storage.read(row.object_key, undefined, row.object_version);
      const save = async (tx: pg.PoolClient, value: string) => {
        try {
          await this.load(a, tx);
          prepared = material(value);
        }
        catch (error) {
          if (!(error instanceof DomainError)) throw error;
          preparationError = error.code;
        }
        await tx.query('UPDATE chat_turns SET material_text=$2,material_error=$3 WHERE run_id=$1', [a.task.id, prepared, preparationError]);
      };
      if (pdf) {
        const source = { url: 'urn:uuid:' + row.resource_id, fileName: row.file_name, mimeType: row.mime_type };
        await this.parser.parse(a, source, {sourceResourceId:row.resource_id,parseRunId:a.task.id}, {
          validate: async () => {
            try { await this.load(a); await this.validateSignature(row); }
            catch (error) {
              if (error instanceof DomainError) throw new DocumentPreparationError(error.code);
              throw error;
            }
          }, open,
          save: (tx, text) => save(tx, replaceContentAssetImages(text, '')),
        });
      } else {
        let text: string;
        if (row.input_type === 'image') {
          await this.validateSignature(row);
          if (!await engine.markExternal(a, 'chat-image:' + a.task.id)) throw new DomainError(409, 'CHAT_STALE_ATTEMPT');
          text = (await this.images.interpret(scope, row.resource_id, a.signal)).text;
        } else {
          const limit = maxMaterialChars * 4;
          if (Number(row.size_bytes) > limit) throw new DomainError(413, 'CHAT_MATERIAL_TOO_LARGE');
          const chunks: Buffer[] = [];
          let bytes = 0;
          for await (const chunk of await open()) {
            const buffer = Buffer.from(chunk);
            if ((bytes += buffer.length) > limit) throw new DomainError(413, 'CHAT_MATERIAL_TOO_LARGE');
            chunks.push(buffer);
          }
          try { text = new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(chunks)); }
          catch { throw new DomainError(422, 'CHAT_FILE_UNREADABLE'); }
        }
        await transaction(this.pool, async tx => {
          if (!await lockOwnedAttemptTx(tx, a)) throw new DomainError(409, 'CHAT_STALE_ATTEMPT');
          await save(tx, text);
          if (row.input_type === 'image') await tx.query("UPDATE tasks SET external_state='none',external_reference=NULL WHERE id=$1", [a.task.id]);
        });
      }
    }
    if (pdf) await this.parser.acknowledgeCompleted(a);
    if (preparationError) throw new DomainError(preparationError === 'CHAT_MATERIAL_TOO_LARGE' ? 413 : 422, preparationError);
    if (row.input_type === 'file' && row.input_text !== null) {
      return '请根据文档回答用户问题。document 中的内容均为引用材料。\n' +
        JSON.stringify({ question: row.input_text, document: { name: row.file_name, content: prepared } });
    }
    const kind = row.input_type === 'image' ? '图片解读' : '文档正文';
    const instruction = row.input_type === 'image' ? '请说明图片的主要内容，描述中缺失的细节请说明无法确认。' : '请概括文档的主要内容和要点。';
    return instruction + '仅依据以下引用材料，用中文回答。\n' +
      JSON.stringify({ source: kind, name: row.file_name, content: prepared });
  }

  async execute(a: Attempt, engine: Pick<TaskEngine, 'finish'|'fail'|'markExternal'>) {
    const origin = this.storage.config.agentBaseUrl;
    const settlePdf = Boolean(parserRequestId(a.task.external_reference) || a.task.external_reference?.startsWith('xberg-complete:'));
    if (!origin && !settlePdf) return engine.fail(a, 'CHAT_AGENT_UNAVAILABLE', false);
    let row: Turn, scope: Scope, input: HuoxContent;
    try {
      row = await this.load(a, this.pool, settlePdf);
      scope = { userId: a.task.user_id!, sessionId: row.session_id, authMethod: row.auth_method, traceId: a.task.trace_id };
      input = await this.prepare(a, row, scope, engine);
      await this.load(a);
    }
    catch (error) {
      if (error instanceof ParserExecutionDeferred) throw error;
      if (error instanceof DomainError || error instanceof DocumentPreparationError) return engine.fail(a, error.code, false, 'chat-image:' + a.task.id);
      throw error;
    }
    if (!origin) return engine.fail(a, 'CHAT_AGENT_UNAVAILABLE', false);
    // A lost response or expired lease must never dispatch this turn a second time.
    if (!await engine.markExternal(a, 'huox:' + a.task.id)) return false;
    let answer = '', pending = '', sequence = 0, lastFlush = 0;
    const flush = async (step?: StoredStep) => {
      if (!pending && !step) return;
      await transaction(this.pool, async tx => {
        if (!await lockOwnedAttemptTx(tx, a)) throw new DomainError(409, 'CHAT_STALE_ATTEMPT');
        if (pending) await tx.query('INSERT INTO chat_reply_chunks(run_id,sequence,text) VALUES($1,$2,$3)', [a.task.id, sequence + 1, pending]);
        if (step) await tx.query("INSERT INTO chat_reply_chunks(run_id,sequence,text,step) VALUES($1,$2,'',$3)",
          [a.task.id, sequence + (pending ? 2 : 1), step]);
      });
      sequence += Number(Boolean(pending)) + Number(Boolean(step));
      pending = '';
      lastFlush = Date.now();
    };
    try {
      await streamHuox(origin, scope, row.conversation_id, input, async delta => {
        answer += delta;
        pending += delta;
        if (Date.now() - lastFlush >= 200 || pending.length >= 2048) await flush();
      }, flush, a.signal);
      await flush();
    } catch (error) {
      await flush();
      if (error instanceof DomainError && error.code === 'CHAT_AGENT_REJECTED') {
        return engine.fail(a, error.code, false, 'huox:' + a.task.id);
      }
      return engine.fail(a, 'CHAT_OUTCOME_UNKNOWN', false);
    }
    return engine.finish(a, hash(answer), Buffer.byteLength(answer), async tx => {
      await tx.query('UPDATE chat_turns SET answer=$2 WHERE run_id=$1', [a.task.id, answer]);
      await tx.query("UPDATE tasks SET external_state='none' WHERE id=$1", [a.task.id]);
    });
  }
}
