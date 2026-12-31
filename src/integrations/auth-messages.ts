import { readJsonResponse } from './http-client.js';

export class AuthMessageError extends Error {
  constructor(readonly outcome: 'rejected' | 'unknown') {
    super(outcome === 'rejected' ? 'AUTH_MESSAGE_REJECTED' : 'AUTH_MESSAGE_OUTCOME_UNKNOWN');
    this.name = 'AuthMessageError';
  }
}

export function validateAuthMessageUrl(value: string): string {
  const url = URL.parse(value);
  const internal = url?.protocol === 'http:' && url.port === '8080'
    && ['huahuo-auth', 'huahuo-auth.ns-applications.svc.cluster.local'].includes(url.hostname);
  const local = url?.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (!url || !(url.origin === 'https://auth.hzkeyouxiang.cn' || internal || local)
    || value !== url.href || url.href !== url.origin + url.pathname
    || !/^\/hooks\/v1\/huahuo-server\/[A-Za-z0-9_-]{43}\/elon\/messages$/.test(url.pathname)) {
    throw new Error('INVALID_AUTH_MESSAGE_URL');
  }
  return url.href;
}

export interface FeishuCard {
  schema: '2.0';
  config: { update_multi: true; width_mode: 'default'; summary: { content: string } };
  body: { padding: string; vertical_spacing: string; elements: readonly object[] };
}

export const authMessageMaxBytes = 20 * 1024;

/** Project-scoped Auth notifications. Bot credentials stay in Auth. */
export class AuthMessages {
  readonly #url: string;
  constructor(url: string, private readonly fetchImpl: typeof fetch = fetch) {
    this.#url = validateAuthMessageUrl(url);
  }

  async send(message: { text: string } | { card: FeishuCard }, idempotencyKey: string): Promise<void> {
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(idempotencyKey)) throw new AuthMessageError('rejected');
    const isCard = 'card' in message;
    if (isCard ? message.card.schema !== '2.0' || !message.card.body.elements.length
      : !message.text.trim() || Buffer.byteLength(message.text) > 12_000) throw new AuthMessageError('rejected');
    const body = JSON.stringify(isCard ? { card: message.card } : { text: message.text });
    if (Buffer.byteLength(body) > authMessageMaxBytes) throw new AuthMessageError('rejected');
    let response: Response;
    try {
      response = await this.fetchImpl(this.#url, {
        method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': idempotencyKey },
        body, redirect: 'error', signal: AbortSignal.timeout(5_000),
      });
    } catch { throw new AuthMessageError('unknown'); }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      // A conflict may mean a previous webhook outcome was unconfirmed. Never resend it.
      const rejected = response.status >= 400 && response.status < 500
        && ![408, 409].includes(response.status);
      throw new AuthMessageError(rejected ? 'rejected' : 'unknown');
    }
    const receipt = await readJsonResponse(response, 8 * 1024).catch(() => undefined);
    const receiptId = isCard ? /^(wh|om)_[A-Za-z0-9_-]+$/ : /^wh_[A-Za-z0-9_-]+$/;
    if (!receipt || typeof receipt !== 'object' || !('deliveryId' in receipt)
      || typeof receipt.deliveryId !== 'string' || !receiptId.test(receipt.deliveryId)) {
      throw new AuthMessageError('unknown');
    }
  }
}
