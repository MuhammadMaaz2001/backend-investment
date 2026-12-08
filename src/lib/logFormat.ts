/**
 * The development console's view of a log line (lib/logger.ts): pino's JSON line in, one readable line out. A request line
 * reads `time METHOD path status Nms [CODE message]`, coloured by status; any other line `time LEVEL message {fields}`.
 * Only the console is formatted: files and production stay JSON. It formats what the logger already wrote, so it can
 * never show more than the JSON line holds.
 */

const ANSI = { reset: "\x1b[0m", dim: "\x1b[2m", red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m", cyan: "\x1b[36m", gray: "\x1b[90m" };
type Colour = keyof typeof ANSI;

const LEVELS: Record<number, { label: string; colour: Colour }> = {
  10: { label: "TRACE", colour: "gray" },
  20: { label: "DEBUG", colour: "gray" },
  30: { label: "INFO", colour: "green" },
  40: { label: "WARN", colour: "yellow" },
  50: { label: "ERROR", colour: "red" },
  60: { label: "FATAL", colour: "red" },
};

/** 2xx green, 3xx cyan, 4xx yellow, 5xx red. */
export function statusColour(status: number): Colour {
  if (status >= 500) return "red";
  if (status >= 400) return "yellow";
  if (status >= 300) return "cyan";
  return "green";
}

// Fields every line carries, or the request line already shows, so they are not repeated after it.
const SHOWN = new Set(["level", "time", "pid", "hostname", "msg", "req", "status", "durationMs", "errorCode", "errorMessage"]);

function clock(time: unknown): string {
  const date = typeof time === "number" ? new Date(time) : new Date();
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

/** One JSON log line as the console shows it (with a trailing newline). A line that isn't JSON is passed through. */
export function formatLogLine(line: string, colours: boolean): string {
  let log: Record<string, unknown>;
  try {
    log = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return line;
  }
  const paint = (colour: Colour, text: string) => (colours ? `${ANSI[colour]}${text}${ANSI.reset}` : text);
  const time = paint("dim", clock(log.time));
  const req = log.req as { method?: string; path?: string } | undefined;

  if (req && typeof log.status === "number") {
    const parts = [req.method, req.path, String(log.status), `${log.durationMs}ms`];
    if (log.errorCode) parts.push(String(log.errorCode));
    if (log.errorMessage) parts.push(String(log.errorMessage));
    return `${time} ${paint(statusColour(log.status), parts.join(" "))}\n`;
  }

  const level = LEVELS[Number(log.level)] ?? { label: String(log.level), colour: "gray" as Colour };
  const rest = Object.fromEntries(Object.entries(log).filter(([key]) => !SHOWN.has(key)));
  const extra = Object.keys(rest).length ? ` ${paint("gray", JSON.stringify(rest))}` : "";
  return `${time} ${paint(level.colour, level.label.padEnd(5))} ${log.msg ?? ""}${extra}\n`;
}
