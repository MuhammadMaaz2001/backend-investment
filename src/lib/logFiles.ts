import fs from "node:fs";
import path from "node:path";

/**
 * Development only (lib/logger.ts): every log line, as written (JSON), appended to `<dir>/YYYY-MM-DD.log`, one file per UTC
 * day; files older than `retainDays` days (today counts) are deleted when a day's file is opened. Nothing is opened until
 * the first line. A write failure turns file logging off with one notice on stderr: the console carries on.
 */

const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.log$/;
const DAY_MS = 24 * 60 * 60 * 1000;

const utcDay = (date: Date) => date.toISOString().slice(0, 10);

export interface DailyFileSinkOptions {
  dir: string;
  retainDays?: number;
  /** Tests only: the clock deciding which day a line belongs to. */
  now?: () => Date;
}

export function createDailyFileSink({ dir, retainDays = 14, now = () => new Date() }: DailyFileSinkOptions) {
  let day: string | null = null;
  let stream: fs.WriteStream | null = null;
  let disabled = false;
  const closing: Promise<void>[] = [];
  const end = (old: fs.WriteStream | null) => {
    if (old) closing.push(new Promise<void>((resolve) => old.end(resolve)));
  };

  const disable = (error: unknown) => {
    if (disabled) return;
    disabled = true;
    end(stream);
    stream = null;
    const code = (error as { code?: unknown })?.code;
    process.stderr.write(`Log files are off: writing to the logs folder failed${code ? ` (${String(code)})` : ""}.\n`);
  };

  const prune = (today: Date) => {
    const oldestKept = utcDay(new Date(today.getTime() - (retainDays - 1) * DAY_MS));
    for (const name of fs.readdirSync(dir)) {
      const match = DAY_FILE.exec(name);
      if (match && match[1] < oldestKept) fs.rmSync(path.join(dir, name), { force: true });
    }
  };

  const open = (today: Date) => {
    fs.mkdirSync(dir, { recursive: true });
    end(stream);
    day = utcDay(today);
    stream = fs.createWriteStream(path.join(dir, `${day}.log`), { flags: "a" });
    stream.on("error", disable);
    prune(today);
  };

  const write = (line: string) => {
    if (disabled) return;
    try {
      const today = now();
      if (utcDay(today) !== day) open(today);
      stream!.write(line);
    } catch (error) {
      disable(error);
    }
  };

  /** Resolves once everything written so far is on disk (tests). */
  const close = async () => {
    end(stream);
    stream = null;
    day = null;
    await Promise.all(closing.splice(0));
  };

  return { write, close };
}
