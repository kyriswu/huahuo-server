/** An expected application failure, safe to expose through the API envelope. */
export class DomainError extends Error {
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;
  constructor(public statusCode: number, public code: string, public commit = false, options?: ErrorOptions & { retryable?: boolean; retryAfterSeconds?: number }) {
    super(code, options);
    this.retryable = options?.retryable ?? (statusCode === 503);
    this.retryAfterSeconds = options?.retryAfterSeconds;
  }
}
