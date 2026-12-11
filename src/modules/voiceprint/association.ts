import type pg from 'pg';
import type { Readable } from 'node:stream';
import type { VoiceprintMatching, AuthorizedRoster } from './matching.js';
import { decodeVoiceprintClip, speakerClips, withStagedVoiceprintAudio, type TimedSpeaker } from './audio-clips.js';
import { DomainError } from '../identity/store.js';

export interface SpeakerLink { speakerId: string; personId: string }
export interface RecognizedSpeakers { roster: AuthorizedRoster; links: SpeakerLink[] }
export interface VoiceprintTranscript {
  durationSeconds: number;
  segments: TimedSpeaker[];
}

export class VoiceprintAssociation {
  constructor(private readonly matching: VoiceprintMatching, private readonly decode = decodeVoiceprintClip) {}

  async recognize(userId: string, transcript: VoiceprintTranscript, open: () => Promise<Readable>, size: number,
    abort?: AbortSignal): Promise<RecognizedSpeakers | undefined> {
    const clips = speakerClips(transcript.segments, transcript.durationSeconds);
    if (!clips.length) return;
    const timeout = AbortSignal.timeout(60_000);
    const signal = abort ? AbortSignal.any([abort, timeout]) : timeout;
    const roster = await this.matching.authorizedRoster(userId, signal);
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
          if (matches.length && error instanceof DomainError && error.code === 'VOICEPRINT_SERVICE_BUSY') break;
          throw error;
        }
      }
      return matches;
    });
    return links.length ? { roster, links } : undefined;
  }

  async confirm(tx: pg.PoolClient, userId: string, association: RecognizedSpeakers) {
    if (!await this.matching.stillAuthorized(tx, userId, association.roster)) return [];
    const names = new Map(association.roster.refs.map(ref => [ref.personId, ref.displayName]));
    return association.links.map(link => ({ ...link, displayName: names.get(link.personId)! }));
  }
}
