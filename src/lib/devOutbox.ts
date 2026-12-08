import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

// A local, development-only copy of every email the app sends, so the confirmation codes and links in
// them can be read without opening a mailbox. Plain files in a git-ignored folder, never a database
// table. It never exists in production: writing refuses there, and env.ts refuses to start the server
// in production with it switched on. These files hold one-time codes — keep them out of logs and git.

export interface OutboxEmail {
  to: string;
  subject: string;
  text: string;
  html?: string;
  sentAt: string;
}

/** Where the outbox lives: DEV_EMAIL_OUTBOX_DIR if set, else `.dev-outbox` at the repository root. */
export function outboxDir(): string {
  return process.env.DEV_EMAIL_OUTBOX_DIR ? path.resolve(process.env.DEV_EMAIL_OUTBOX_DIR) : path.resolve(__dirname, "..", "..", ".dev-outbox");
}

export function assertOutboxAllowed(nodeEnv: string | undefined = process.env.NODE_ENV): void {
  if ((nodeEnv ?? "").toLowerCase() === "production") {
    throw new Error("The development email outbox cannot be used in production.");
  }
}

// How many emails to keep: the outbox is a convenience, not an archive.
const KEEP_NEWEST = 300;
let counter = 0;

const normalise = (address: string) => address.trim().toLowerCase();

/** Writes one email to the outbox. Throws in production. */
export function writeOutboxEmail(email: { to: string; subject: string; text: string; html?: string }, dir: string = outboxDir()): string {
  assertOutboxAllowed();
  fs.mkdirSync(dir, { recursive: true });
  counter += 1;
  // Name sorts by time (then by order within the same millisecond); the address is inside the file, never in the name.
  const name = `${String(Date.now()).padStart(15, "0")}-${String(counter % 1_000_000).padStart(6, "0")}-${randomBytes(3).toString("hex")}.json`;
  const body: OutboxEmail = { to: normalise(email.to), subject: email.subject, text: email.text, ...(email.html ? { html: email.html } : {}), sentAt: new Date().toISOString() };
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(body, null, 2), "utf8");
  prune(dir);
  return file;
}

function listNewestFirst(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .reverse();
}

function prune(dir: string): void {
  try {
    for (const old of listNewestFirst(dir).slice(KEEP_NEWEST)) fs.rmSync(path.join(dir, old), { force: true });
  } catch {
    // Tidying is best-effort.
  }
}

/** The most recent email sent to `address` (case-insensitive), or null if there is none. */
export function readLatestEmailTo(address: string, dir: string = outboxDir()): OutboxEmail | null {
  assertOutboxAllowed();
  const wanted = normalise(address);
  for (const file of listNewestFirst(dir)) {
    try {
      const mail = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as OutboxEmail;
      if (normalise(mail.to) === wanted) return mail;
    } catch {
      // A half-written or foreign file is skipped.
    }
  }
  return null;
}
