import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDailyFileSink } from "../../src/lib/logFiles";
import { formatLogLine } from "../../src/lib/logFormat";

// The development console's readable line (lib/logFormat.ts) and the day-by-day log files (lib/logFiles.ts).

const requestLine = (status: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ level: 30, time: Date.UTC(2026, 9, 26, 9, 5, 7, 42), pid: 1, hostname: "h", req: { id: 1, method: "GET", path: "/auth/me" }, status, durationMs: 12, msg: "request completed", ...extra }) + "\n";

describe("console format", () => {
  it("colours a request line by status: 2xx green, 3xx cyan, 4xx yellow, 5xx red", () => {
    expect(formatLogLine(requestLine(200), true)).toContain("\x1b[32mGET /auth/me 200 12ms\x1b[0m");
    expect(formatLogLine(requestLine(304), true)).toContain("\x1b[36mGET /auth/me 304 12ms\x1b[0m");
    expect(formatLogLine(requestLine(422, { errorCode: "VALIDATION_ERROR", errorMessage: "Validation failed" }), true)).toContain(
      "\x1b[33mGET /auth/me 422 12ms VALIDATION_ERROR Validation failed\x1b[0m",
    );
    expect(formatLogLine(requestLine(500, { errorCode: "INTERNAL_ERROR" }), true)).toContain("\x1b[31mGET /auth/me 500 12ms INTERNAL_ERROR\x1b[0m");
  });

  it("without colours it is the same text with no escape codes", () => {
    const line = formatLogLine(requestLine(401, { errorCode: "UNAUTHORIZED", errorMessage: "Unauthorized" }), false);
    expect(line).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3} GET \/auth\/me 401 12ms UNAUTHORIZED Unauthorized\n$/);
    expect(line).not.toContain("\x1b");
  });

  it("any other line shows its level, message and its own fields; a line that is not JSON passes through", () => {
    const line = formatLogLine(JSON.stringify({ level: 50, time: 0, pid: 1, hostname: "h", msg: "Unhandled error", err: { type: "Error" } }) + "\n", false);
    expect(line).toMatch(/ERROR Unhandled error \{"err":\{"type":"Error"\}\}\n$/);
    expect(formatLogLine("plain text\n", true)).toBe("plain text\n");
  });
});

describe("daily log files", () => {
  let dir: string;
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("writes JSON lines to YYYY-MM-DD.log, starts a new file each UTC day and keeps 14 days", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "bx-logs-"));
    for (const name of ["2026-10-06.log", "2026-10-13.log", "notes.txt"]) fs.writeFileSync(path.join(dir, name), "old\n");

    let now = new Date("2026-10-26T23:59:59Z");
    const sink = createDailyFileSink({ dir, now: () => now });
    sink.write('{"msg":"a"}\n');
    sink.write('{"msg":"b"}\n');
    now = new Date("2026-10-27T00:00:01Z");
    sink.write('{"msg":"c"}\n');
    await sink.close();

    expect(fs.readFileSync(path.join(dir, "2026-10-26.log"), "utf8")).toBe('{"msg":"a"}\n{"msg":"b"}\n');
    expect(fs.readFileSync(path.join(dir, "2026-10-27.log"), "utf8")).toBe('{"msg":"c"}\n');
    // Opening 26 Oct keeps 13 Oct onwards (14 days counting today); opening 27 Oct then drops 13 Oct. Other files stay.
    expect(fs.readdirSync(dir).sort()).toEqual(["2026-10-26.log", "2026-10-27.log", "notes.txt"]);
  });
});
