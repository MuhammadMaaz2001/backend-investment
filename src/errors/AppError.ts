export class AppError extends Error {
  statusCode: number;
  code: string;
  details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export class NotFoundError extends AppError {
  constructor(entity: string) {
    super(404, "NOT_FOUND", `${entity} not found`);
  }
}

export class ValidationError extends AppError {
  // `code` names a more specific refusal a client can act on (e.g. NAME_NOT_LATIN, lib/latinName.ts); the details keep the per-field messages.
  constructor(details: unknown, code = "VALIDATION_ERROR") {
    super(422, code, "Validation failed", details);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = "Unauthorized") {
    super(401, "UNAUTHORIZED", message);
  }
}

// A refresh token that was spent a moment ago came back: another request already holds its replacement (the browser has the new cookie
// and retries once). No tokens are issued and nothing is revoked. See security/refreshTokens.ts.
export class RefreshSupersededError extends AppError {
  constructor() {
    super(401, "REFRESH_SUPERSEDED", "This session was just refreshed by another request. Try again with the latest cookie.");
  }
}

export class ForbiddenError extends AppError {
  constructor(message = "Forbidden") {
    super(403, "FORBIDDEN", message);
  }
}

// An investor who has not confirmed their email address. Its own `code` so a frontend can send them to the verification screen
// (openapi/emailVerifiedOperations.ts lists the requests that answer it).
export class EmailNotVerifiedError extends AppError {
  constructor() {
    super(403, "EMAIL_NOT_VERIFIED", "Verify your email before continuing");
  }
}

export class ConflictError extends AppError {
  constructor(message: string) {
    super(409, "CONFLICT", message);
  }
}

export class BadRequestError extends AppError {
  constructor(message: string, details?: unknown) {
    super(400, "BAD_REQUEST", message, details);
  }
}

// A document (agreement, payment instructions) can't be produced because some text in it uses
// characters the PDF fonts can't print (see lib/pdfFonts.ts). 422: the request was fine, the
// data it would print isn't printable. The stable `code` lets a frontend show a dedicated
// "contact support" screen; `details.fields` names what to fix, in words a person would use.
export class UnsupportedCharactersError extends AppError {
  constructor(message: string, details: { fields: string[] }) {
    super(422, "UNSUPPORTED_CHARACTERS", message, details);
  }
}

// The agreement can't be signed because details it prints/depends on haven't been provided yet
// (see investors/agreementRequirements.ts). 422 with a stable `code` so a frontend can send the
// investor to the right form; `details.missing` is the same list the agreement-profile endpoint
// returns, each item with a message already written for the investor.
export class AgreementDetailsIncompleteError extends AppError {
  constructor(message: string, details: { missing: unknown[] }) {
    super(422, "AGREEMENT_DETAILS_INCOMPLETE", message, details);
  }
}

export class TooManyRequestsError extends AppError {
  /** Whole seconds until the same request can succeed; sent as the Retry-After header (errors/errorHandler.ts). Required on purpose: every 429 says when to come back. */
  retryAfterSeconds: number;

  constructor(message: string, retryAfterSeconds: number, code: string = "TOO_MANY_REQUESTS") {
    super(429, code, message);
    this.retryAfterSeconds = Math.max(1, Math.ceil(retryAfterSeconds));
  }
}

// Thrown only by ledger/service.ts's postTransaction() — always a programming-error signal
// (a caller assembled an invalid posting set), never something a user input triggers, hence
// 500 rather than 400/422. See CLAUDE.md's ledger-core entry.
export class LedgerImbalanceError extends AppError {
  constructor(details: unknown) {
    super(500, "LEDGER_UNBALANCED", "Ledger transaction is unbalanced: total debits must equal total credits", details);
  }
}

// Thrown by investments/activation.ts's applyShortfallTopUpInTx when, under the investment row lock,
// a whole-payment refund is in flight. The webhook path never reaches it - classifyAndMatch makes the
// same check first, in the same transaction and under the same lock, and holds the deposit in suspense
// instead - so it is a backstop: if it ever fires, the delivery's transaction rolls back whole and the
// delivery is retried. See CLAUDE.md's shortfall-top-up entry.
export class RefundInProgressError extends AppError {
  constructor(message: string) {
    super(409, "REFUND_IN_PROGRESS", message);
  }
}