import type pg from 'pg';
import { assertScope, transaction, DomainError, type Scope } from '../identity/store.js';
import type { SpeechCredentialCache } from './cache.js';

export class SpeechService {
  constructor(private readonly pool: pg.Pool, private readonly cache?: SpeechCredentialCache) {}

  async credentials(scope: Scope) {
    // Do not hold a database transaction while waiting for Redis or Tencent.
    await this.authorize(scope);
    if (!this.cache) throw new DomainError(503, 'SPEECH_NOT_CONFIGURED');
    const credentials = await this.cache.get(scope);
    // Logout/disable while issuance or distributed-lock waiting was in flight.
    await this.authorize(scope);
    return { ...credentials, serverTime: Math.floor(Date.now() / 1000) };
  }

  private async authorize(scope: Scope) {
    try { await transaction(this.pool, tx => assertScope(tx, scope)); }
    catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError(503, 'SPEECH_CREDENTIALS_UNAVAILABLE');
    }
  }
}
