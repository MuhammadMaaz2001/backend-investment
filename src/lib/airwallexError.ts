/**
 * The error every Airwallex call raises (lib/airwallex.ts). Its own file so the test suite can
 * replace the API client with a fake while both sides still throw and catch the same class.
 *
 * `definitive`: Airwallex refused the request and created nothing, so the same request may be
 * corrected and re-sent. false: the outcome is unknown (timeout, network, 5xx, 429), so the
 * caller must look the transfer up by its request_id before doing anything else.
 */
export class AirwallexError extends Error {
  /** Airwallex refused the request and created nothing. */
  readonly definitive: boolean;
  readonly httpStatus: number | null;
  readonly code: string | null;
  /** Set on `duplicate_request_id`: the transfer the same request_id already created. */
  readonly existingTransferId: string | null;

  constructor(
    message: string,
    opts: { definitive: boolean; httpStatus?: number | null; code?: string | null; existingTransferId?: string | null },
  ) {
    super(message);
    this.name = "AirwallexError";
    this.definitive = opts.definitive;
    this.httpStatus = opts.httpStatus ?? null;
    this.code = opts.code ?? null;
    this.existingTransferId = opts.existingTransferId ?? null;
  }

  get isDuplicateRequest(): boolean {
    return this.code === "duplicate_request_id";
  }
}
