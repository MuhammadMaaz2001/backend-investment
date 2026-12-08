import { describe, expect, it } from "vitest";
import { renderAdminDigest, renderNotificationEmail } from "../../src/notifications/templates";
import { NOTIFICATION_EVENT_CHANNELS } from "../../src/notifications/events";
import { NOTIFICATION_RULES } from "../../src/notifications/rules";
import { env } from "../../src/config/env";

// Only an event whose rule lists the email channel has an email (investor updates live in the app: see rules.test.ts).
const ALL_EVENT_TYPES = Object.entries(NOTIFICATION_EVENT_CHANNELS)
  .filter(([, channels]) => channels.includes("email"))
  .map(([type]) => type);

// Content-safety net at the template layer itself — every event type's rendered email
// (independent of any specific case, since render() takes only the event type, never a
// payload) must carry the shared branding/link/support-contact shape and none of the banned
// categories of case data. The stronger, "did a real leak actually happen" proof is in
// tests/notifications/kyc-wiring.test.ts, which asserts on a real decision's real notes text.
describe("notification email templates", () => {
  it.each(ALL_EVENT_TYPES)("renders %s with the shared branding, a portal link, and support contact", (type) => {
    const rendered = renderNotificationEmail(type);

    expect(rendered.subject.length).toBeGreaterThan(0);
    expect(rendered.text).toContain("Investment Portal");
    expect(rendered.text).toMatch(/Sign in:/);
    expect(rendered.text).toContain(env.SUPPORT_EMAIL);
    expect(rendered.html).toContain("Investment Portal");
    expect(rendered.html).toContain(env.SUPPORT_EMAIL);
    expect(rendered.html).toMatch(/<a href="http/);
  });

  it.each(ALL_EVENT_TYPES)("never promises a timeframe in %s", (type) => {
    const rendered = renderNotificationEmail(type);
    const combined = `${rendered.subject} ${rendered.text}`.toLowerCase();
    for (const word of ["hour", "day", "week", "business day", "shortly", "soon"]) {
      expect(combined).not.toContain(word);
    }
  });

  // The one template that names who acted and which package. It reads those two payload fields and
  // nothing else, and every other template ignores the payload entirely.
  it("bank_details.changed names the admin and the package, and nothing else from the payload", () => {
    const rendered = renderNotificationEmail("bank_details.changed", {
      changedByEmail: "super@example.local",
      packageName: "Gold Package",
      accountNumber: "1234567890",
      bankName: "Secret Bank",
    });
    expect(rendered.text).toContain("super@example.local");
    expect(rendered.html).toContain("super@example.local");
    expect(rendered.text).toContain("Gold Package");
    expect(rendered.html).toContain("Gold Package");
    expect(`${rendered.text}${rendered.html}`).not.toMatch(/1234567890|Secret Bank/);
  });

  it("bank_details.changed escapes the actor's address and the package name in the HTML body", () => {
    const rendered = renderNotificationEmail("bank_details.changed", {
      changedByEmail: '<b>"x"</b>@a.co',
      packageName: "<i>Gold</i>",
    });
    expect(rendered.html).not.toContain("<b>");
    expect(rendered.html).not.toContain("<i>");
    expect(rendered.html).toContain("&lt;b&gt;");
    expect(rendered.html).toContain("&lt;i&gt;");
  });

  it("bank_details.changed still renders sensibly with no payload", () => {
    const rendered = renderNotificationEmail("bank_details.changed");
    expect(rendered.text).toMatch(/changed/i);
    expect(rendered.text).not.toMatch(/undefined|null/);
  });

  it("every other template ignores the payload entirely", () => {
    // The templates that name the acting admin (bank_details.changed, package.terms_changed, the two payout setting changes, the outbound rail change, and the commission settings and tiers changes) read exactly that payload field (and the package, for the first two).
    for (const type of ALL_EVENT_TYPES.filter((t) => t !== "bank_details.changed" && t !== "package.terms_changed" && t !== "payments.payout_minimum_changed" && t !== "payments.payout_sending_changed" && t !== "payments.outbound_rail_changed" && t !== "commissions.settings_changed" && t !== "commissions.tiers_changed")) {
      expect(renderNotificationEmail(type, { changedByEmail: "leak@x.co", accountNumber: "999" })).toEqual(renderNotificationEmail(type));
    }
  });

  it("throws on an unknown event type rather than silently sending something blank", () => {
    expect(() => renderNotificationEmail("not.a.real.event")).toThrow();
  });
});

// The October 26 investor emails: a greeting by first name, one plain line naming the investment by its reference, a link to the page,
// the settings footer on an update email. Nothing from the payload but one id for the link: no figure, no other personal detail.
describe("investor update and security emails", () => {
  const INVESTMENT_ID = "11111111-2222-4333-8444-555555555555";
  const LEAKS = { investmentId: INVESTMENT_ID, amount: "12345.67", currency: "USD", investorName: "Leaky Person", accountNumber: "99887766", email: "leak@x.co", notes: "secret note" };
  const investorTypes = Object.entries(NOTIFICATION_RULES).filter(([, r]) => r.audience === "investor" && r.channels.includes("email")).map(([t]) => t);
  const context = { firstName: "Amira Khan", investmentRef: "BX-100012", unsubscribeUrl: `${env.PORTAL_URL}/unsubscribe?token=abc.def` };

  it.each(investorTypes)("%s greets by first name and carries nothing from the payload but the link's id", (type) => {
    const rendered = renderNotificationEmail(type, LEAKS, context);
    const all = `${rendered.subject}\n${rendered.text}\n${rendered.html}`;
    expect(rendered.text).toContain("Hello Amira,");
    expect(all).not.toContain("Khan");
    for (const leak of ["12345.67", "Leaky Person", "99887766", "leak@x.co", "secret note"]) expect(all, leak).not.toContain(leak);
    expect(rendered.text).toMatch(/Sign in:/);
  });

  it("an investment update names the investment by its reference and opens it", () => {
    const rendered = renderNotificationEmail("investment.activated", LEAKS, context);
    expect(rendered.subject).toBe("Your investment is now active");
    expect(rendered.text).toContain("There's an update on your investment BX-100012. Sign in to see it.");
    expect(rendered.text).toContain(`Sign in: ${env.PORTAL_URL}/investments/${INVESTMENT_ID}`);
    expect(renderNotificationEmail("investment.funding_shortfall", LEAKS, context).text).toContain(`${env.PORTAL_URL}/investments/${INVESTMENT_ID}/funding`);
  });

  it("without a reference it still reads well, and without a name it says Hello", () => {
    const rendered = renderNotificationEmail("investor.payout_paid", { investmentId: INVESTMENT_ID }, {});
    expect(rendered.text).toContain("Hello,");
    expect(rendered.text).toContain("There's an update on one of your investments.");
    expect(rendered.text).not.toMatch(/undefined|null|\{investment\}/);
  });

  it("KYC, support and statement emails name no investment and open their own page", () => {
    expect(renderNotificationEmail("kyc.rejected", LEAKS, context).subject).toBe("An update on your KYC application");
    expect(renderNotificationEmail("kyc.rejected", LEAKS, context).text).toContain(`Sign in: ${env.PORTAL_URL}/kyc`);
    expect(renderNotificationEmail("investor.ticket_replied", { ticketId: INVESTMENT_ID }, context).text).toContain(`${env.PORTAL_URL}/support/${INVESTMENT_ID}`);
    const statement = renderNotificationEmail("investor.monthly_statement_ready", { statementId: INVESTMENT_ID }, context);
    expect(statement.text).toContain("A new statement is ready in your Investment Portal account.");
    expect(statement.text).toContain(`${env.PORTAL_URL}/statements?statementId=${INVESTMENT_ID}`);
    for (const t of ["kyc.approved", "investor.ticket_replied", "investor.monthly_statement_ready"]) expect(renderNotificationEmail(t, LEAKS, context).text).not.toContain("BX-100012");
  });

  it("an update email has the settings footer and the stop link; a security email has neither", () => {
    const update = renderNotificationEmail("investment.funds_received", LEAKS, context);
    expect(update.text).toContain(`${env.PORTAL_URL}/account/notifications`);
    expect(update.text).toContain(context.unsubscribeUrl);
    expect(update.html).toContain("Stop these update emails");
    const security = renderNotificationEmail("investor.bank_details_changed", undefined, context);
    expect(security.text).not.toContain("/account/notifications");
    expect(security.text).not.toContain("unsubscribe");
  });

  it("escapes the first name in the HTML", () => {
    const rendered = renderNotificationEmail("investment.activated", LEAKS, { firstName: "<b>Amira</b>" });
    expect(rendered.html).not.toContain("<b>Amira</b>");
    expect(rendered.html).toContain("&lt;b&gt;Amira&lt;/b&gt;");
  });

  it("an admin work email opens the page the work is on", () => {
    expect(renderNotificationEmail("kyc.case_awaiting_review", { kycId: INVESTMENT_ID }).text).toContain(`Sign in: ${env.ADMIN_PORTAL_URL}/compliance/${INVESTMENT_ID}`);
    expect(renderNotificationEmail("tickets.created", { ticketId: INVESTMENT_ID }).text).toContain(`${env.ADMIN_PORTAL_URL}/support?ticketId=${INVESTMENT_ID}`);
    expect(renderNotificationEmail("investors.bank_details_changed", { investorProfileId: INVESTMENT_ID }).text).toContain(`${env.ADMIN_PORTAL_URL}/investors/${INVESTMENT_ID}`);
    // Never a link built from anything but an id.
    expect(renderNotificationEmail("tickets.created", { ticketId: "../../evil" }).text).toContain(`Sign in: ${env.ADMIN_PORTAL_URL}/support\n`);
  });
});

describe("the admins' daily digest email", () => {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  it("lists each item with its link, and counts what does not fit", () => {
    const items = Array.from({ length: 52 }, (_, n) => ({ type: "tickets.created", payload: { ticketId: id(n) } }));
    items.unshift({ type: "approvals.request_raised", payload: { approvalRequestId: id(99), investorName: "Sam Lee", internalRef: "BX-100001", amount: "50000.00", currency: "USD" } } as never);
    const rendered = renderAdminDigest(items, 50);
    expect(rendered.subject).toBe("Investment Portal: 53 items waiting for you");
    expect(rendered.text).toContain(`- A request is waiting for your decision (investor Sam Lee, investment BX-100001, USD 50000.00): ${env.ADMIN_PORTAL_URL}/approvals/${id(99)}`);
    expect(rendered.text).toContain(`${env.ADMIN_PORTAL_URL}/support?ticketId=${id(0)}`);
    expect(rendered.text).toContain("And 3 more items in the admin portal.");
    expect((rendered.text.match(/^- /gm) ?? []).length).toBe(50);
  });

  it("escapes what it lists", () => {
    const rendered = renderAdminDigest([{ type: "approvals.request_raised", payload: { approvalRequestId: id(1), investorName: "<i>x</i>" } }], 50);
    expect(rendered.subject).toBe("Investment Portal: 1 item waiting for you");
    expect(rendered.html).not.toContain("<i>x</i>");
  });
});
