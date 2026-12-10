import type pg from 'pg';
import type { Readable } from 'node:stream';
import type { VoiceprintMatching, Roster } from './matching.js';
import { decodeVoiceprintClip, speakerClips, withStagedVoiceprintAudio, type TimedSpeaker } from './audio-clips.js';
import { DomainError } from '../identity/store.js';
import { lockVoiceprintRoster } from './service.js';

export interface SpeakerLink { speakerId: string; personId: string }
export interface RecognizedSpeakers { roster: Roster; links: SpeakerLink[] }
export interface VoiceprintTranscript {
  durationSeconds: number;
  segments: TimedSpeaker[];
  speakers?: { speakerId: string; personId?: string }[];
}

export class VoiceprintAssociation {
  constructor(private readonly matching: VoiceprintMatching, private readonly closeStore: () => Promise<void>,
    private readonly decode = decodeVoiceprintClip) {}

  close() { return this.closeStore(); }

  async recognize(userId: string, transcript: VoiceprintTranscript, open: () => Promise<Readable>, size: number,
    abort?: AbortSignal): Promise<RecognizedSpeakers | undefined> {
    const linked = new Set(transcript.speakers?.filter(item => item.personId).map(item => item.speakerId));
    const clips = speakerClips(transcript.segments, transcript.durationSeconds).filter(item => !linked.has(item.speakerId));
    if (!clips.length) return;
    const timeout = AbortSignal.timeout(60_000);
    const signal = abort ? AbortSignal.any([abort, timeout]) : timeout;
    const roster = await this.matching.roster(userId, undefined, signal);
    if (!roster.candidates.length) return;
    const links = await withStagedVoiceprintAudio(open, size, signal, async file => {
      const matches: SpeakerLink[] = [];
      for (const clip of clips) {
        if (signal.aborted) break;
        try {
          const result = await this.matching.match(await this.decode(file, clip.windows, signal), roster, signal);
          if (result.personId !== null) matches.push({ speakerId: clip.speakerId, personId: result.personId });
        } catch (error) {
          if (error instanceof DomainError && error.statusCode === 422) continue;
          if (timeout.aborted || abort?.aborted) break;
          throw error;
        }
      }
      return matches;
    });
    return links.length ? { roster, links } : undefined;
  }

  async confirm(tx: pg.PoolClient, userId: string, association: RecognizedSpeakers) {
    await lockVoiceprintRoster(tx, userId);
    return await this.matching.isCurrent(userId, association.roster) ? association.links : [];
  }
}
