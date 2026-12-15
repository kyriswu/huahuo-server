import { Queue, QueueEvents } from 'bullmq';
import { Redis } from 'ioredis';
import type { AppConfig } from '../../config/config.js';
import { checkAudioPreparationInput, type AudioObject, type AudioPreparationInput } from './audio-object.js';

export const audioPreparationQueue = 'transcription';
export const audioPreparationJob = 'prepare-audio';

/** Internal API caller: await a file result from the existing content queue. No business writes. */
export class AudioPreparationClient {
  private readonly connection: Redis;
  private readonly queue: Queue;
  private readonly events: QueueEvents;

  constructor(config: Pick<AppConfig, 'redisQueueUrl' | 'queuePrefix'>) {
    this.connection = new Redis(config.redisQueueUrl, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 1500 });
    this.connection.on('error', () => undefined);
    this.queue = new Queue(audioPreparationQueue, { connection: this.connection, prefix: config.queuePrefix });
    this.events = new QueueEvents(audioPreparationQueue, { connection: { ...this.connection.options, maxRetriesPerRequest: null }, prefix: config.queuePrefix });
    this.queue.on('error', () => undefined);
    this.events.on('error', () => undefined);
  }

  async prepare(input: AudioPreparationInput): Promise<AudioObject> {
    checkAudioPreparationInput(input);
    await this.events.waitUntilReady();
    const job = await this.queue.add(audioPreparationJob, input, {
      jobId: `audio-${input.requestId}`, attempts: 3, backoff: { type: 'exponential', delay: 3000 },
      removeOnComplete: { age: 3600, count: 1000 }, removeOnFail: { age: 3600, count: 1000 },
    });
    // A repeated request ID may only refer to the exact same input.
    const current = await this.queue.getJob(job.id!);
    if (!current || current.name !== audioPreparationJob || current.data.videoUrl !== input.videoUrl) throw new Error('AUDIO_PREPARATION_REQUEST_CONFLICT');
    const output: unknown = await current.waitUntilFinished(this.events, 65 * 60_000);
    const object = output as Partial<AudioObject> | null;
    if (!object || object.objectKey !== `audio-extractions/${input.requestId}.wav` || typeof object.version !== 'string'
      || !object.version || object.mimeType !== 'audio/wav' || !Number.isSafeInteger(object.sizeBytes)
      || object.sizeBytes! < 44 || object.sizeBytes! > 1024 ** 3) throw new Error('AUDIO_PREPARATION_RESULT_INVALID');
    return object as AudioObject;
  }

  async close() {
    await Promise.all([this.events.close(), this.queue.close()]);
    this.connection.disconnect();
  }
}
