import type pg from 'pg';
import type { Readable } from 'node:stream';
import { VoiceprintBusy } from '../../integrations/voiceprint/client.js';
import type { VoiceprintMatching, AuthorizedRoster } from './matching.js';
import { decodeVoiceprintClip, stageVoiceprintAudio, type SpeakerClip, type TimedSpeaker } from './audio-clips.js';
import { DomainError } from '../identity/store.js';

export interface SpeakerLink { speakerId: string; personId: string }
export interface RecognizedSpeakers { roster: AuthorizedRoster; links: SpeakerLink[] }
export interface VoiceprintTranscript {
  durationSeconds: number;
  segments: TimedSpeaker[];
}
type StagedAudio = Awaited<ReturnType<typeof stageVoiceprintAudio>>;
interface CachedAudio { audio: StagedAudio; expiry: NodeJS.Timeout }

export class VoiceprintAssociation {
  private readonly audio = new Map<string, CachedAudio>();

  constructor(private readonly matching: VoiceprintMatching, private readonly decode = decodeVoiceprintClip) {}

  async recognize(userId: string, clip: SpeakerClip, source: string, open: () => Promise<Readable>, size: number,
    abort?: AbortSignal): Promise<RecognizedSpeakers | undefined> {
    const timeout = AbortSignal.timeout(60_000);
    const signal = abort ? AbortSignal.any([abort, timeout]) : timeout;
    const roster = await this.matching.authorizedRoster(userId, signal);
    if (!roster.candidates.length) return;

    const cached = this.takeAudio(source);
    let audio: StagedAudio;
    try {
      audio = cached ?? await stageVoiceprintAudio(open, size, signal);
    } catch (error) {
      if (error instanceof Error && error.message === 'VOICEPRINT_TEMP_STORAGE_BUSY') {
        // An idle cached source must not keep an unrelated task waiting for scratch space.
        await this.close();
        audio = await stageVoiceprintAudio(open, size, signal).catch((cause: unknown) => {
          if (cause instanceof Error && cause.message === 'VOICEPRINT_TEMP_STORAGE_BUSY') throw new VoiceprintBusy();
          throw cause;
        });
      } else throw error;
    }

    try {
      const result = await this.matching.match(await this.decode(audio.file, clip.windows, signal), roster, signal);
      return { roster, links: result.personId === null ? [] : [{ speakerId: clip.speakerId, personId: result.personId }] };
    } catch (error) {
      if (error instanceof DomainError && error.statusCode === 422) return { roster, links: [] };
      if (timeout.aborted && !abort?.aborted) throw new DomainError(503, 'VOICEPRINT_AUDIO_UNAVAILABLE');
      throw error;
    } finally {
      await this.retainAudio(source, audio);
    }
  }

  private takeAudio(source: string) {
    const cached = this.audio.get(source);
    if (cached) {
      clearTimeout(cached.expiry);
      this.audio.delete(source);
      return cached.audio;
    }
  }

  private async retainAudio(source: string, audio: StagedAudio) {
    const replaced = this.takeAudio(source);
    const oldest = this.audio.keys().next().value;
    const evicted = oldest !== undefined && this.audio.size >= 2 ? this.takeAudio(oldest) : undefined;
    const expiry = setTimeout(() => { void this.takeAudio(source)?.close().catch(() => undefined); }, 10_000);
    expiry.unref();
    this.audio.set(source, { audio, expiry });
    await Promise.all([replaced?.close(), evicted?.close()]);
  }

  async close() {
    await Promise.all([...this.audio.keys()].map(source => this.takeAudio(source)?.close()));
  }

  async confirm(tx: pg.PoolClient, userId: string, association: RecognizedSpeakers) {
    if (!await this.matching.stillAuthorized(tx, userId, association.roster)) return [];
    const names = new Map(association.roster.refs.map(ref => [ref.personId, ref.displayName]));
    return association.links.map(link => ({ ...link, displayName: names.get(link.personId)! }));
  }
}
