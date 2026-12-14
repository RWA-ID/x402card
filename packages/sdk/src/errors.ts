/** An API error: the HTTP status and the API's error code ("forbidden", "not_found", …). */
export class XCardError extends Error {
  readonly status: number;
  readonly code: string;
  /** The response body, when there was one. */
  readonly body?: unknown;
  /** For a paid call that settled and then failed: the settlement receipt (the payment is recorded for refund). */
  readonly receipt?: unknown;
  constructor(status: number, code: string, message: string, extra: { body?: unknown; receipt?: unknown } = {}) {
    super(message);
    this.name = "XCardError";
    this.status = status;
    this.code = code;
    this.body = extra.body;
    this.receipt = extra.receipt;
  }
}
