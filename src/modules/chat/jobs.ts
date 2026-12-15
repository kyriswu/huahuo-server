import type pg from 'pg';
import { ParserExecutionDeferred } from '../../lib/document-parser-machine/index.js';
import { DomainError, transaction, type Scope } from '../identity/store.js';
import { createImageInterpretations } from '../image-interpretations/service.js';
import { ManagedDocumentExtractor } from '../ingestion/document-extraction.js';
import { parserRequestId } from '../ingestion/parser-task-continuation.js';
import { DocumentPreparationError } from '../rag/document-preparation.js';
import { StorageService } from '../storage/service.js';
import { replaceContentAssetImages } from '../content-assets/content-asset-word-count.js';
import type { TaskEngine, Attempt } from '../tasks/engine.js';
import { lockOwnedAttemptTx } from '../tasks/lifecycle.js';
import { finalizeUnsuccessfulTaskTx } from '../tasks/reservations.js';
import { hash, terminal, type TaskRow } from '../tasks/model.js';
import { streamHuox, type HuoxContent } from './agent.js';
import type { StoredStep } from './execution.js';
import { maxMaterialChars } from './model.js';

interface Turn {
  deleted_at: Date|null; conversation_id: string; input_type: 'text'|'file'|'image'; input_text: string|null; material_text: string|null;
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
    const { rows: [turn] } = await db.query<Turn>(`SELECT m.*,c.deleted_at,r.object_key,r.object_version,r.mime_type,r.size_bytes,r.storage_driver,r.storage_bucket,
      (r.status='ready' AND NOT coalesce(r.meta->>'purpose'='voiceprint',false)) AS usable,
      EXISTS (SELECT 1 FROM user_sessions s JOIN users u ON u.id=s.user_id WHERE s.id=m.session_id AND s.user_id=m.user_id
        AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND s.access_expires_at>clock_timestamp()
        AND u.status='active' AND u.deleted_at IS NULL) AS session_valid
      FROM chat_turns m JOIN chat_conversations c ON c.id=m.conversation_id LEFT JOIN resources r ON r.resource_id=m.resource_id AND r.user_id=m.user_id
      WHERE m.run_id=$1 AND m.user_id=$2`, [a.task.id, a.task.user_id]);
    if (!turn) throw new DomainError(404, 'CHAT_RUN_NOT_FOUND');
    // A previously submitted PDF must settle even if the session expired while waiting.
    // Its save callback and every new dispatch perform the full authorization check.
    if (settlePdf && turn.deleted_at)
      await db.query('UPDATE tasks SET cancel_requested_at=coalesce(cancel_requested_at,now()) WHERE id=$1',[a.task.id]);
    if (settlePdf && turn.input_type === 'file') return { ...turn, mime_type: 'application/pdf' };
    if (turn.deleted_at) throw new DomainError(404, 'CHAT_CONVERSATION_NOT_FOUND');
    if (!turn.session_valid) throw new DomainError(401, 'AUTH_SESSION_EXPIRED');
    if (turn.input_type !== 'text' && !turn.usable) throw new DomainError(404, 'RESOURCE_NOT_FOUND');
    if (turn.input_type !== 'text' && (turn.storage_driver !== this.storage.config.storageDriver ||
        turn.storage_bucket !== (this.storage.config.storageAliyunOss?.bucket ?? this.storage.config.storageS3?.bucket ?? null)))
      throw new DomainError(409, 'RESOURCE_STORAGE_MISMATCH');
    return turn;
  }

  private async active(tx: pg.PoolClient, conversationId: string) {
    const result = await tx.query('SELECT id FROM chat_conversations WHERE id=$1 AND deleted_at IS NULL FOR SHARE',[conversationId]);
    return Boolean(result.rowCount);
  }

  private async recordIntent(a: Attempt, conversationId: string, target: 'huox'|'chat-image') {
    return transaction(this.pool, async tx => {
      if (!await lockOwnedAttemptTx(tx, a)) return false;
      if (target === 'huox') {
        const admitted = await tx.query(`UPDATE chat_conversations SET agent_contacted=true,agent_inflight=$2
          WHERE id=$1 AND deleted_at IS NULL AND agent_inflight IS NULL`,[conversationId,a.task.id]);
        if (!admitted.rowCount) return false;
      } else if (!await this.active(tx,conversationId)) return false;
      await tx.query("UPDATE tasks SET external_state='unknown',external_reference=$2 WHERE id=$1",[a.task.id,target+':'+a.task.id]);
      return true;
    });
  }

  // A terminal upstream receipt remains valid even if the local attempt lost
  // its lease. Only the exact dispatched run can release this conversation.
  private async settleDispatch(a: Attempt, conversationId: string) {
    return transaction(this.pool, async tx => {
      const {rows:[task]} = await tx.query<TaskRow>('SELECT * FROM tasks WHERE id=$1 FOR UPDATE',[a.task.id]);
      const {rows:[row]} = await tx.query('UPDATE chat_conversations SET agent_inflight=NULL WHERE id=$1 AND agent_inflight=$2 RETURNING deleted_at',
        [conversationId,a.task.id]);
      if (!row?.deleted_at) return false;
      if (task && !terminal(task.state) && task.external_reference === 'huox:'+task.id) {
        await tx.query("UPDATE tasks SET external_state='none' WHERE id=$1",[task.id]);
        await tx.query("UPDATE task_attempts SET state='abandoned',finished_at=now() WHERE task_id=$1 AND state='running'",[task.id]);
        await finalizeUnsuccessfulTaskTx(tx,{...task,external_state:'none'},{state:'cancelled',errorCode:'CHAT_CONVERSATION_DELETED'});
      }
      await tx.query('UPDATE chat_conversation_deletions SET cleanup_after=now() WHERE id=$1 AND cleaned_at IS NULL',[conversationId]);
      return true;
    });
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

  private async prepare(a: Attempt, row: Turn, scope: Scope): Promise<HuoxContent> {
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
          if (!await this.active(tx,row.conversation_id)) return;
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
          canSubmit: tx => this.active(tx,row.conversation_id),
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
          if (!await this.recordIntent(a,row.conversation_id,'chat-image')) throw new DomainError(409, 'CHAT_STALE_ATTEMPT');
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

  async execute(a: Attempt, engine: Pick<TaskEngine, 'finish'|'fail'>) {
    const origin = this.storage.config.agentBaseUrl;
    const settlePdf = Boolean(parserRequestId(a.task.external_reference) || a.task.external_reference?.startsWith('xberg-complete:'));
    if (!origin && !settlePdf) return engine.fail(a, 'CHAT_AGENT_UNAVAILABLE', false);
    let row: Turn, scope: Scope, input: HuoxContent;
    try {
      row = await this.load(a, this.pool, settlePdf);
      scope = { userId: a.task.user_id!, sessionId: row.session_id, authMethod: row.auth_method, traceId: a.task.trace_id };
      input = await this.prepare(a, row, scope);
      await this.load(a);
    }
    catch (error) {
      if (error instanceof ParserExecutionDeferred) throw error;
      if (error instanceof DomainError || error instanceof DocumentPreparationError) return engine.fail(a, error.code, false, 'chat-image:' + a.task.id);
      throw error;
    }
    if (!origin) return engine.fail(a, 'CHAT_AGENT_UNAVAILABLE', false);
    // A lost response or expired lease must never dispatch this turn a second time.
    if (!await this.recordIntent(a,row.conversation_id,'huox')) return engine.fail(a, 'CHAT_DISPATCH_CLOSED', false);
    let answer = '', pending = '', sequence = 0, lastFlush = 0;
    const flush = async (step?: StoredStep) => {
      if (!pending && !step) return;
      await transaction(this.pool, async tx => {
        if (!await lockOwnedAttemptTx(tx, a)) throw new DomainError(409, 'CHAT_STALE_ATTEMPT');
        if (!await this.active(tx,row.conversation_id)) return;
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
        if (await this.settleDispatch(a,row.conversation_id)) return true;
        return engine.fail(a, error.code, false, 'huox:' + a.task.id);
      }
      return engine.fail(a, 'CHAT_OUTCOME_UNKNOWN', false);
    }
    if (await this.settleDispatch(a,row.conversation_id)) return true;
    return engine.finish(a, hash(answer), Buffer.byteLength(answer), async tx => {
      if (await this.active(tx,row.conversation_id)) await tx.query('UPDATE chat_turns SET answer=$2 WHERE run_id=$1', [a.task.id, answer]);
      await tx.query("UPDATE tasks SET external_state='none' WHERE id=$1", [a.task.id]);
    });
  }
}
