import type { AppConfig } from '../../config/config.js';
import { SearchIndexError } from '../../lib/search-index/types.js';
import { ServiceHttpClient, readJsonResponse } from '../http-client.js';

type BulkAck = { errors?: boolean; error?: unknown; skipped_lines?: number;
  items?: Array<{ error?: unknown; bulk?: { table: string; status: number; created: number; error?: unknown } }> };

export class ManticoreClient {
  private readonly http = new ServiceHttpClient({ dependency: 'manticore' });
  constructor(private readonly config: NonNullable<AppConfig['manticore']>, private readonly resource: 'FILE_DOCUMENT' | 'GRAPH_VECTOR' | 'WORLD' | 'CHAT_MESSAGE') {}

  post(operation: 'bulk' | 'search', body: string, signal?: AbortSignal) {
    return this.http.request(this.config.url + '/' + operation, {
      method: 'POST', body, signal, headers: {
        authorization: 'Bearer ' + this.config.token,
        'content-type': operation === 'bulk' ? 'application/x-ndjson' : 'application/json',
      },
    }, { timeoutMs: 10_000, operation }, async response => {
      if (!response.ok) throw new SearchIndexError(this.resource + '_STORE_UNAVAILABLE', response.status >= 500 || response.status === 429);
      return readJsonResponse(response, 4 * 1024 * 1024);
    });
  }

  async write(table: string, lines: object[], created: number, signal?: AbortSignal) {
    const result = await this.post('bulk', lines.map(line => JSON.stringify(line)).join('\n') + '\n', signal) as BulkAck;
    const ack = result?.items?.[0]?.bulk;
    if (!ack || result.errors !== false || result.error || result.items?.[0]?.error || ack.error || result.skipped_lines !== 0 ||
        result.items?.length !== 1 || ack.table !== table || ![200,201].includes(ack.status) || ack.created !== created) throw new SearchIndexError(this.resource + '_STORE_RESPONSE_INVALID', true);
  }
}
