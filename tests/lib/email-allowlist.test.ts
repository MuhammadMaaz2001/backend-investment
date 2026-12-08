import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../../src/config/env";
import { logger } from "../../src/lib/logger";
import { isRecipientAllowed, parseEmailAllowlist } from "../../src/lib/emailAllowlist";

// EMAIL_ALLOWED_RECIPIENTS (lib/emailAllowlist.ts): when set, the mailer sends only to listed addresses and @domains; unset, everyone.

// The real mailer, with the Resend client replaced (the suite's global mock of lib/mailer is bypassed below with importActual).
const { resendSend } = vi.hoisted(() => ({ resendSend: vi.fn(async () => ({ data: { id: "msg_1" }, error: null })) }));
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: resendSend };
  },
}));

const saved = env.EMAIL_ALLOWED_RECIPIENTS;
afterEach(() => {
  env.EMAIL_ALLOWED_RECIPIENTS = saved;
  resendSend.mockClear();
  vi.restoreAllMocks();
});

describe("parsing", () => {
  it("unset or empty means no restriction", () => {
    expect(parseEmailAllowlist(undefined)).toBeNull();
    expect(parseEmailAllowlist("")).toBeNull();
    expect(parseEmailAllowlist("   ")).toBeNull();
  });

  it("reads addresses and @domains, ignoring case, spaces and empty entries", () => {
    const list = parseEmailAllowlist(" QA@Investment-Portal-Demo.com , @Example.TEST,, ")!;
    expect([...list.addresses]).toEqual(["qa@investment-portal-demo.com"]);
    expect([...list.domains]).toEqual(["example.test"]);
  });

  it("refuses an entry that is neither, naming its position and never its value", () => {
    expect(() => parseEmailAllowlist("qa@investment-portal-demo.com,not-an-address")).toThrow("EMAIL_ALLOWED_RECIPIENTS entry 2 is neither an email address nor an @domain.");
    expect(() => parseEmailAllowlist("@nodot")).toThrow(/entry 1/);
    try {
      parseEmailAllowlist("secret-looking-value");
    } catch (err) {
      expect((err as Error).message).not.toContain("secret-looking-value");
    }
  });

  it("refuses a value that lists nothing (commas only), rather than quietly meaning everyone", () => {
    expect(() => parseEmailAllowlist(" , ,")).toThrow(/lists no address/);
  });
});

describe("matching", () => {
  const list = parseEmailAllowlist("qa@investment-portal-demo.com,@example.test");

  it("allows a listed address and any address at a listed domain, in any case", () => {
    expect(isRecipientAllowed("QA@investment-portal-demo.com", list)).toBe(true);
    expect(isRecipientAllowed(" anyone@EXAMPLE.test ", list)).toBe(true);
  });

  it("refuses everything else, a subdomain and a look-alike included", () => {
    expect(isRecipientAllowed("other@investment-portal-demo.com", list)).toBe(false);
    expect(isRecipientAllowed("a@sub.example.test", list)).toBe(false);
    expect(isRecipientAllowed("a@example.test.evil.com", list)).toBe(false);
    expect(isRecipientAllowed("example.test", list)).toBe(false);
  });

  it("allows everyone with no allowlist", () => {
    expect(isRecipientAllowed("anyone@anywhere.example", null)).toBe(true);
  });
});

describe("the real mailer", () => {
  const load = () => vi.importActual<typeof import("../../src/lib/mailer")>("../../src/lib/mailer");

  it("sends to an allowed recipient", async () => {
    env.EMAIL_ALLOWED_RECIPIENTS = parseEmailAllowlist("@tests.investment-portal-demo.com");
    const { sendEmail } = await load();
    await sendEmail("person@tests.investment-portal-demo.com", "Hello", "Body");
    expect(resendSend).toHaveBeenCalledTimes(1);
  });

  it("skips anyone else without throwing, and its log line carries the subject, never the address", async () => {
    env.EMAIL_ALLOWED_RECIPIENTS = parseEmailAllowlist("@tests.investment-portal-demo.com");
    const info = vi.spyOn(logger, "info");
    const { sendEmail } = await load();
    await expect(sendEmail("outsider@other.investment-portal-demo.com", "Your code", "123456")).resolves.toBeUndefined();
    expect(resendSend).not.toHaveBeenCalled();
    const logged = JSON.stringify(info.mock.calls);
    expect(logged).toContain("not on EMAIL_ALLOWED_RECIPIENTS");
    expect(logged).not.toContain("outsider");
    expect(logged).not.toContain("123456");
  });

  it("sends to everyone when unset, as before", async () => {
    env.EMAIL_ALLOWED_RECIPIENTS = null;
    const { sendEmail } = await load();
    await sendEmail("outsider@other.investment-portal-demo.com", "Hello", "Body");
    expect(resendSend).toHaveBeenCalledTimes(1);
  });
});
