import { types as pgTypes, type CustomTypesConfig } from "pg";

/**
 * Startup options for every connection the app opens to Postgres: the session's time zone is UTC, whatever the server is set to.
 *
 * Every timestamp column is TIMESTAMP(3) WITHOUT time zone holding UTC (Prisma's convention). In a session on another zone, anything the database
 * turns into one of those columns from a `timestamptz` (a raw `now()`, a default, a cast) is converted to that zone first: on the dev server, set to
 * America/Los_Angeles, a raw `now()` stored Pacific wall-clock time that every reader then took for UTC. Raw SQL still binds the app's clock
 * (`${new Date()}`) rather than the database's `now()`, so it follows the same clock as Prisma's own writes in the row; this setting is the net
 * under it. `tests/lib/sql-utc-now.test.ts` proves a fresh app connection is UTC even when the database's default is not.
 */
export const DB_SESSION_OPTIONS = "-c TimeZone=UTC";

const TIMESTAMP_OID = 1114;
const DATE_OID = 1082;

/**
 * Type parsers for a plain `pg` client (a script's), which every one passes as `types` beside `DB_SESSION_OPTIONS`. node-postgres's own
 * parser reads a TIMESTAMP WITHOUT time zone in the PROCESS's zone, whatever the session's: on a machine in Asia/Karachi a version published
 * at 06:04 UTC read back as 01:04 UTC. These read it as the UTC it holds, and a DATE as its `YYYY-MM-DD` text (never a local midnight). The
 * session's zone doesn't help on the way in either: such a client sends a bound Date as local wall-clock time, so it binds `toISOString()`.
 * The app's own client is Prisma's adapter, which has its own parsers. `tests/lib/process-timezone.test.ts` holds every plain client to this.
 */
export const PG_UTC_TYPES: CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: "text" | "binary") => {
    if (oid === TIMESTAMP_OID && format !== "binary") return (text: string) => new Date(`${text.replace(" ", "T")}Z`);
    if (oid === DATE_OID && format !== "binary") return (text: string) => text;
    return pgTypes.getTypeParser(oid, format);
  }) as CustomTypesConfig["getTypeParser"],
};
