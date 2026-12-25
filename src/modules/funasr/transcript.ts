import type pg from 'pg';
import type { AssetReadCache } from '../content-assets/asset-read-cache.js';
import type { ContentAssetService } from '../content-assets/service.js';
import type { ContentStatus } from '../../contracts/content-status.js';
import { idempotent } from '../../lib/idempotency.js';
import { advanceContentAssetMetadataRevision } from '../content-assets/content-cursor.js';
import { originalAudioResource } from '../content-assets/original-audio.js';
import { assertScope, DomainError, transaction, type Scope } from '../identity/store.js';
import { audioSpeakerNumbers, editAudioTranscript, findAudioTranscript, persistAudioTranscript,
  readAudioTranscript, readAudioTranscriptText, readLegacyAudioTranscript, isAudioTranscriptText } from './transcript-data.js';

interface Asset {
  title: string;
  source_kind: string;
  created_at: Date;
  processing_status: ContentStatus;
  asset_kind: string;
  content_asset_revision: string;
  content_asset_revision_id: string;
  etag: string;
}

export type SpeakerNameEdit = { speakerName: string } & (
  { scope: 'segment'; segmentId: string } | { scope: 'speaker'; speakerId: string }
);

export class FunAsrTranscripts {
  constructor(private readonly pool: pg.Pool, private readonly secret: string, private readonly assets: ContentAssetService, private readonly cache?: AssetReadCache) {}

  private async readAsset(tx: pg.PoolClient, scope: Scope, id: string, edit = false) {
    await assertScope(tx, scope);
    const asset = (await tx.query<Asset>(`SELECT title,source_kind,created_at,processing_status,
      asset_kind,content_asset_revision,content_asset_revision_id,etag
      FROM content_assets WHERE content_asset_id=$1 AND user_id=$2 AND state='active' ${edit ? 'FOR UPDATE' : 'FOR SHARE'}`, [id, scope.userId])).rows[0];
    if (!asset) throw new DomainError(404, 'CONTENT_ASSET_NOT_FOUND');

    const resourceId = await originalAudioResource(tx, scope.userId, id) ?? null;
    const ref = asset.processing_status === 'ready' && resourceId
      ? await findAudioTranscript(tx, id, scope.userId, resourceId, edit) : undefined;

    return { asset, resourceId, ref };
  }

  async read(scope: Scope, id: string) {
    const cached = await this.cache?.prepare(scope, 'transcript-text', id, isAudioTranscriptText);
    return transaction(this.pool, async tx => {
      const { asset, resourceId, ref } = await this.readAsset(tx, scope, id);
      const header = {
        contentAssetId: id, title: asset.title, sourceKind: asset.source_kind,
        createdAt: asset.created_at.toISOString(), contentStatus: asset.processing_status,
        resourceId, transcriptionId: ref?.transcriptionId ?? null,
      };
      if (!ref) return { ...header, durationMs: null, language: null, text: null, contentRevision: null };

      const { text, contentRevision, durationSeconds, language } = cached
        ? await cached(tx, ref.cacheStamp, () => readAudioTranscriptText(tx, ref)) : await readAudioTranscriptText(tx, ref);
      return {
        ...header, text, contentRevision, durationMs: Math.round(durationSeconds * 1000), language,
      };
    });
  }

  async fullText(scope: Scope, id: string) {
    const cached = await this.cache?.prepare(scope, 'transcript-text', id, isAudioTranscriptText);
    return transaction(this.pool, async tx => {
      const { ref } = await this.readAsset(tx, scope, id);
      if (!ref) throw new DomainError(404, 'TRANSCRIPT_NOT_FOUND');
      const { text, contentRevision } = cached
        ? await cached(tx, ref.cacheStamp, () => readAudioTranscriptText(tx, ref)) : await readAudioTranscriptText(tx, ref);
      return { transcriptionId: ref.transcriptionId, text, contentRevision };
    });
  }

  async edit(scope: Scope, id: string, segmentId: string, input: { text: string; revision: number }, key: string) {
    if (input.text.includes('\u0000') || /[\uD800-\uDFFF]/u.test(input.text)) {
      throw new DomainError(400, 'TRANSCRIPT_SEGMENT_TEXT_INVALID');
    }
    return transaction(this.pool, async tx => {
      const { asset, ref, resourceId } = await this.readAsset(tx, scope, id, true);
      const [owner, position] = segmentId.split(':');
      const index = Number(position);
      if (asset.asset_kind !== 'audio' || !ref || !resourceId || ref.transcriptionId !== owner || !Number.isSafeInteger(index) || index < 0 || index >= ref.segmentCount) {
        throw new DomainError(404, 'TRANSCRIPT_SEGMENT_NOT_FOUND');
      }
      return idempotent(tx, this.secret, scope.userId, 'content-asset.transcript.edit', key, { id, segmentId, ...input }, async () => {
        if (!ref.persisted) {
          const legacy = await readLegacyAudioTranscript(tx, ref.transcriptionId);
          await persistAudioTranscript(tx, { assetId: id, resourceId, transcriptionId: ref.transcriptionId, ...legacy });
        }
        const result = await editAudioTranscript(tx, { transcriptionId: ref.transcriptionId, index, ...input });
        if (!result) throw new DomainError(409, 'TRANSCRIPT_SEGMENT_REVISION_CONFLICT');
        const versions = await this.assets.saveCorrectedTranscript(tx, scope, id, asset, result.fullText);
        return { segmentId, text: input.text, revision: result.revision, contentRevision: result.contentRevision, ...versions };
      });
    });
  }

  async renameSpeaker(scope: Scope, id: string, input: SpeakerNameEdit, ifMatch: string, key: string) {
    const speakerName = input.speakerName.trim();
    if (!speakerName || [...speakerName].length > 128 || /[\p{Cc}\uD800-\uDFFF]/u.test(speakerName)) {
      throw new DomainError(400, 'TRANSCRIPT_SPEAKER_NAME_INVALID');
    }
    return transaction(this.pool, async tx => {
      const { asset, resourceId, ref } = await this.readAsset(tx, scope, id, true);
      return idempotent(tx, this.secret, scope.userId, 'content-asset.transcript.rename-speaker', key,
        { id, ...input, speakerName, ifMatch }, async () => {
          if (asset.etag !== ifMatch) throw new DomainError(412, 'CONTENT_ASSET_REVISION_MISMATCH');
          if (!ref || !resourceId || asset.asset_kind !== 'audio') throw new DomainError(404, 'TRANSCRIPT_NOT_FOUND');
          const current = await readAudioTranscript(tx, ref);
          const { transcript } = current;
          const matches = input.scope === 'segment'
            ? transcript.segments.filter((_, index) => `${ref.transcriptionId}:${index}` === input.segmentId)
            : transcript.segments.filter(segment => segment.speakerId === input.speakerId);
          if (!matches.length) {
            throw new DomainError(404, input.scope === 'segment' ? 'TRANSCRIPT_SEGMENT_NOT_FOUND' : 'TRANSCRIPT_SPEAKER_NOT_FOUND');
          }
          const changed = matches.filter(segment => segment.speakerName !== speakerName);
          if (!changed.length) return { etag: asset.etag, speakerName, updatedSegmentCount: 0 };

          for (const segment of changed) segment.speakerName = speakerName;
          transcript.speakerNumbers = Object.fromEntries(audioSpeakerNumbers(transcript));
          await persistAudioTranscript(tx, { assetId: id, resourceId, transcriptionId: ref.transcriptionId, ...current });
          const etag = await advanceContentAssetMetadataRevision(tx, scope.userId, id, asset);
          return { etag, speakerName, updatedSegmentCount: changed.length };
        });
    });
  }
}
