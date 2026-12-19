export class ServiceNowError extends Error {
  /**
   * True when a write (POST, PATCH, PUT, DELETE) timed out with no answer. The instance may still
   * have committed it, so check the record before sending the write again.
   */
  public unconfirmed?: boolean;

  constructor(
    message: string,
    public code: string,
    public details?: unknown
  ) {
    super(message);
    this.name = 'ServiceNowError';
  }
}

/**
 * A write that timed out with no answer from ServiceNow. Keeps the name `AbortError`, which is what a
 * timed-out request has always thrown, and adds `unconfirmed: true`.
 */
export class UnconfirmedWriteError extends Error {
  readonly unconfirmed = true;
  constructor(message: string) {
    super(message);
    this.name = 'AbortError';
  }
}

/** True when the error is a write that timed out and may still have been committed. */
export function isUnconfirmedWrite(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { unconfirmed?: unknown }).unconfirmed === true;
}
