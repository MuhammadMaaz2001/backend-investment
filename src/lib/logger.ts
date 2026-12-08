import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import pino from "pino";
import pinoHttp from "pino-http";
import { env, isProduction } from "../config/env";
import { createDailyFileSink } from "./logFiles";
import { formatLogLine } from "./logFormat";

/**
 * The one logger. What it must never write: credentials (Authorization, cookies, Set-Cookie, webhook signatures), email
 * addresses, or the arguments of a failed database call. Three layers, each proven by tests/security/logging.test.ts:
 *   - a header serializer that blanks every sensitive-looking header (by name, not a fixed list, so a header added
 *     later is covered too),
 *   - pino `redact` on the well-known paths (belt and braces),
 *   - an error serializer that withholds the message, stack and `meta` of any database error.
 * A request's line (httpLogger) is built from an allowlist: id, method, path WITHOUT its query string, status, duration and,
 * for a refusal, the error's code and (for our own errors only) its message. Never a body, header, query, address or user.
 *
 * Where lines go: production, stdout as JSON (CloudWatch); development, stdout (one readable coloured line when it is a
 * terminal, else JSON) plus logs/YYYY-MM-DD.log (JSON, 14 days, lib/logFiles.ts); test, nowhere unless captured.
 */

const REDACTED = "[Redacted]";
// authorization, cookie, set-cookie, x-signature and any other *signature* header, anything token/secret/key-ish.
const SENSITIVE_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key)$|signature|token|secret|password|api-key/i;

export function redactHeaders(headers: unknown): unknown {
  if (!headers || typeof headers !== "object") return headers;
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    out[name] = SENSITIVE_HEADER.test(name) ? REDACTED : value;
  }
  return out;
}

interface SerializedError {
  type?: string;
  name?: string;
  message?: string;
  stack?: string;
  code?: unknown;
  [key: string]: unknown;
}

// Prisma's own errors (and the driver errors under them) quote the failed call — model, arguments, sometimes the
// conflicting value — in their message and stack, and carry `meta`. They are recognised by name, by Prisma's P-code,
// or by the fields a PostgreSQL driver error carries.
function isDatabaseError(err: SerializedError): boolean {
  const name = String(err.type ?? err.name ?? "");
  return (
    /^PrismaClient/.test(name) ||
    /DriverAdapterError|DatabaseError/.test(name) ||
    (typeof err.code === "string" && /^P\d{4}$/.test(err.code)) ||
    "clientVersion" in err ||
    "meta" in err ||
    "severity" in err ||
    "detail" in err
  );
}

/** What is logged for an error: its kind and code, and for a database error nothing it quotes. */
export function safeErrorSerializer(err: unknown): SerializedError | unknown {
  if (!err || typeof err !== "object") return err;
  const source = err as SerializedError;
  const kind = String(source.type ?? source.name ?? "Error");
  const code = typeof source.code === "string" || typeof source.code === "number" ? source.code : undefined;
  if (isDatabaseError(source)) {
    return { type: kind, ...(code !== undefined ? { code } : {}), message: "A database call failed (details withheld from the log)" };
  }
  return { type: kind, message: source.message, ...(code !== undefined ? { code } : {}), stack: source.stack };
}

const baseOptions: pino.LoggerOptions = {
  level: env.LOG_LEVEL,
  redact: {
    paths: ["req.headers.authorization", "req.headers.cookie", 'res.headers["set-cookie"]', 'req.headers["x-signature"]', 'res.headers["x-signature"]'],
    censor: REDACTED,
  },
};

// Where log lines go. A swappable sink (not a fixed stream) so the logging test can capture exactly what would be
// written; under test the default sink discards, which keeps the suite's output readable.
type Sink = (line: string) => void;
const discardSink: Sink = () => undefined;

function defaultSink(): Sink {
  if (env.NODE_ENV === "test") return discardSink;
  if (isProduction) return (line) => void process.stdout.write(line);
  const files = createDailyFileSink({ dir: path.resolve(process.cwd(), "logs") });
  const readable = process.stdout.isTTY === true;
  return (line) => {
    process.stdout.write(readable ? formatLogLine(line, true) : line);
    files.write(line);
  };
}

const initialSink = defaultSink();
let sink: Sink = initialSink;
const stream = { write: (line: string) => sink(line) };

/** Tests only: send log lines to `capture` (or back to the default with null). */
export function setLogSink(capture: Sink | null): void {
  sink = capture ?? initialSink;
}

export const logger = pino({ ...baseOptions, serializers: { err: safeErrorSerializer } }, stream);

// Polled or static, so only at debug level: the health check and the API docs. The health check stays at debug whatever it answers:
// polled every few seconds, a 503 while the database is down would bury every other line (it reports nothing but up or down).
const QUIET_PATH = /^\/(health|openapi\.json|openapi\/[^/]*|docs(\/.*)?)$/;
const HEALTH_PATH = /^\/health$/;

/** A request's path as logged: never its query string, which can carry a code or token. */
export function pathOf(url: unknown): string {
  return String(url ?? "").split(/[?#]/)[0];
}

/** 5xx error, 4xx warn, otherwise info; the quiet paths debug unless they fail with a 5xx; the health check always debug. */
export function requestLogLevel(url: unknown, status: number): pino.Level {
  if (HEALTH_PATH.test(pathOf(url))) return "debug";
  if (status >= 500) return "error";
  if (QUIET_PATH.test(pathOf(url))) return "debug";
  return status >= 400 ? "warn" : "info";
}

/** What errorHandler records on `res.locals` for the request's line: a code, and a message only if it is ours to show. */
export interface LoggedError {
  code: string;
  message?: string;
}
export const LOGGED_ERROR = "loggedError";

type Request = IncomingMessage & { originalUrl?: string };
type Response = ServerResponse & { locals?: Record<string, unknown> };

function requestLine(res: Response, responseTime: unknown) {
  const error = res.locals?.[LOGGED_ERROR] as LoggedError | undefined;
  return {
    status: res.statusCode,
    durationMs: responseTime,
    ...(error ? { errorCode: error.code, ...(error.message ? { errorMessage: error.message } : {}) } : {}),
  };
}

export const httpLogger = pinoHttp<Request, Response>(
  {
    ...baseOptions,
    // pino-http's own req serializer runs first; only these three of its fields are kept.
    serializers: {
      req: (req: { id?: unknown; method?: string; url?: string }) => ({ id: req.id, method: req.method, path: pathOf(req.url) }),
      err: safeErrorSerializer,
    },
    customLogLevel: (req, res) => requestLogLevel(req.originalUrl ?? req.url, res.statusCode),
    customSuccessMessage: () => "request completed",
    customErrorMessage: () => "request completed",
    customSuccessObject: (_req, res, val: { responseTime?: unknown }) => requestLine(res, val.responseTime),
    // A 5xx's error is logged by errorHandler (through safeErrorSerializer); the request line stays one line.
    customErrorObject: (_req, res, _err, val: { responseTime?: unknown }) => requestLine(res, val.responseTime),
  },
  stream as unknown as NodeJS.WritableStream,
);
