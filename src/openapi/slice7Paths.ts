import type { ZodOpenApiOperationObject, ZodOpenApiResponseObject } from "zod-openapi";
import {
  mobileLoginResponseSchema,
  mobileLoginSchema,
  mobileLogoutSchema,
  mobileMfaVerifyResponseSchema,
  mobileMfaVerifySchema,
  mobileRefreshResponseSchema,
  mobileRefreshSchema,
} from "../auth/schema";
import {
  adminPreferencesResponseSchema,
  adminPreferencesSchema,
  investorPreferencesResponseSchema,
  investorPreferencesSchema,
  listNotificationsQuerySchema,
  listNotificationsResponseSchema,
  markAllReadResponseSchema,
  markReadResponseSchema,
  notificationIdParamsSchema,
  unreadCountResponseSchema,
  unsubscribeBodySchema,
  unsubscribeQuerySchema,
} from "../notifications/schema";
import {
  adminOverviewResponseSchema,
  investorOverviewResponseSchema,
  overviewPresignResponseSchema,
  overviewPresignSchema,
  saveOverviewSchema,
} from "../dashboard/overviewSchema";
import {
  adminClosureDetailResponseSchema,
  closureIdParamsSchema,
  listClosuresQuerySchema,
  listClosuresResponseSchema,
  ownClosureResponseSchema,
  rejectClosureSchema,
  requestClosureResponseSchema,
  requestClosureSchema,
} from "../accountClosure/schema";

import {
  createTicketSchema,
  listOwnTicketsQuerySchema,
  listOwnTicketsResponseSchema,
  ownTicketDetailResponseSchema,
  ownTicketSummaryResponseSchema,
  replyTicketSchema,
  ticketAttachmentParamsSchema,
  ticketDownloadResponseSchema,
  ticketIdParamsSchema,
  ticketPresignResponseSchema,
  ticketPresignSchema,
} from "../tickets/schema";
import {
  auditLogDetailResponseSchema,
  auditLogIdParamsSchema,
  exportAuditLogsQuerySchema,
  listAuditLogsQuerySchema,
  listAuditActionsResponseSchema,
  listAuditLogsResponseSchema,
} from "../auditLogs/schema";
import {
  addNoteSchema,
  adminReplySchema,
  adminTicketDetailResponseSchema,
  assignTicketSchema,
  changeStatusSchema,
  listTicketsQuerySchema,
  listTicketsResponseSchema,
} from "../tickets/adminSchema";
import { BRAND } from "../config/brand";

// Slice 7 week 1: the notification bells, the investor dashboard overview panel, the investor app's sign-in and account closure.
// Built with the same shared pieces as document.ts, passed in so this file stays a plain list of operations.

interface Shared {
  op: (partial: ZodOpenApiOperationObject) => ZodOpenApiOperationObject;
  bearerAuth: { bearerAuth: string[] };
  notAuthenticated: ZodOpenApiResponseObject;
  forbidden: ZodOpenApiResponseObject;
  notFound: ZodOpenApiResponseObject;
  validationFailed: ZodOpenApiResponseObject;
  tooManyRequests: ZodOpenApiResponseObject;
  errorResponse: (description: string) => ZodOpenApiResponseObject;
}

export function slice7Paths(s: Shared) {
  const { op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, tooManyRequests, errorResponse } = s;
  const json = (description: string, schema: unknown) => ({ description, content: { "application/json": { schema } } }) as ZodOpenApiResponseObject;

  const BELL =
    "A notification is an item with a type, a title, a short text and a link target (`link.type` + `link.id`: the page to open; null when it points at nothing). Text is fixed per event type and never carries an amount, a name or an account. Only the caller's own items are ever returned; an id that is not theirs is a 404. An item taken back (what it announced was retracted, e.g. a project update) is in no list or count.";

  const bell = (prefix: string, tag: string, who: string, guard: Record<string, unknown>) => ({
    [prefix]: {
      get: op({
        tags: [tag],
        summary: `${who} bell: list notifications`,
        description: `Newest first, paged with \`before\` = the previous page's \`nextCursor\`. Also returns the unread count. ${BELL}`,
        security: [bearerAuth],
        requestParams: { query: listNotificationsQuerySchema },
        responses: { "200": json("A page of notifications", listNotificationsResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed, ...guard },
      }),
    },
    [`${prefix}/unread-count`]: {
      get: op({
        tags: [tag],
        summary: `${who} bell: unread count`,
        security: [bearerAuth],
        responses: { "200": json("The count", unreadCountResponseSchema), "401": notAuthenticated, "403": forbidden },
      }),
    },
    [`${prefix}/read-all`]: {
      post: op({
        tags: [tag],
        summary: `${who} bell: mark everything read`,
        description: "Audited when anything was unread.",
        security: [bearerAuth],
        responses: { "200": json("How many were marked", markAllReadResponseSchema), "401": notAuthenticated, "403": forbidden },
      }),
    },
    [`${prefix}/{id}/read`]: {
      post: op({
        tags: [tag],
        summary: `${who} bell: mark one read`,
        description: "Idempotent. Audited the first time. Not the caller's own: 404. An item that was taken back since the list was loaded answers 200 with the title \"No longer available\", a fixed sentence and `link: null` (nothing to open; nothing is written).",
        security: [bearerAuth],
        requestParams: { path: notificationIdParamsSchema },
        responses: { "200": json("The item and the new unread count", markReadResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
  });

  return {
    ...bell("/notifications", "Notifications", "Investor", {}),
    ...bell("/admin/notifications", "Notifications", "Admin", {}),
    ...bell("/agent/notifications", "Notifications", "Agent", {}),

    "/notifications/preferences": {
      get: op({
        tags: ["Notifications"],
        summary: "Investor: my email settings",
        description: "Whether update emails are on, and what is always emailed whatever the setting. Everything still appears in the bell.",
        security: [bearerAuth],
        responses: { "200": json("The settings", investorPreferencesResponseSchema), "401": notAuthenticated, "403": forbidden },
      }),
      patch: op({
        tags: ["Notifications"],
        summary: "Investor: turn update emails on or off",
        description: "Update emails: payments received, investment active, payouts and withdrawals paid, answers to requests, support replies, statements. Security and account emails cannot be turned off. Audited when it changes.",
        security: [bearerAuth],
        requestBody: { content: { "application/json": { schema: investorPreferencesSchema } } },
        responses: { "200": json("The settings", investorPreferencesResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/admin/notifications/preferences": {
      get: op({
        tags: ["Notifications"],
        summary: "Admin: my email settings",
        description: "How emails about work waiting for this admin arrive (each at once, or one daily summary at `digestTimeUtc`). Alerts about money and settings always arrive at once.",
        security: [bearerAuth],
        responses: { "200": json("The settings", adminPreferencesResponseSchema), "401": notAuthenticated, "403": forbidden },
      }),
      patch: op({
        tags: ["Notifications"],
        summary: "Admin: choose immediate emails or a daily summary",
        description: "Work already waiting for the summary is sent in the next one. Audited when it changes.",
        security: [bearerAuth],
        requestBody: { content: { "application/json": { schema: adminPreferencesSchema } } },
        responses: { "200": json("The settings", adminPreferencesResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/email/unsubscribe": {
      post: op({
        tags: ["Notifications"],
        summary: "Turn update emails off from an email's link (no sign-in)",
        description: "Investor-web's unsubscribe page posts the token from the link. Always 204, whether or not the token was valid. Rate-limited.",
        requestBody: { content: { "application/json": { schema: unsubscribeBodySchema } } },
        responses: { "204": { description: "Done (or nothing to do)" }, "422": validationFailed, "429": tooManyRequests },
      }),
    },
    "/email/unsubscribe/one-click": {
      post: op({
        tags: ["Notifications"],
        summary: "One-click unsubscribe from a mail client (RFC 8058)",
        description: "The address in an update email's List-Unsubscribe header; not for the portals. Always 204. Rate-limited.",
        requestParams: { query: unsubscribeQuerySchema },
        responses: { "204": { description: "Done (or nothing to do)" }, "422": validationFailed, "429": tooManyRequests },
      }),
    },

    "/dashboard/overview": {
      get: op({
        tags: ["Dashboard Overview"],
        summary: `The investor dashboard's 'what ${BRAND.company} does' panel`,
        description: "One block shared by every investor: title, sanitised rich text and an optional image (a link good for about five minutes). `overview` is null until an administrator has written it.",
        security: [bearerAuth],
        responses: { "200": json("The panel", investorOverviewResponseSchema), "401": notAuthenticated, "403": forbidden },
      }),
    },
    "/admin/dashboard/overview": {
      get: op({
        tags: ["Dashboard Overview"],
        summary: "Read the overview panel for editing",
        description: "role: admin | super_admin. Also returns the image's object key and who last changed it.",
        security: [bearerAuth],
        responses: { "200": json("The panel", adminOverviewResponseSchema), "401": notAuthenticated, "403": forbidden },
      }),
      put: op({
        tags: ["Dashboard Overview"],
        summary: "Save the overview panel",
        description:
          "role: admin | super_admin. Replaces the panel. The text is sanitised on save (what comes back may differ from what was sent); images and video do not go inside the text. `imageKey`: leave out to keep the current image, null to remove it, or the `objectKey` from the image presign after uploading the file (read back and checked: JPEG, PNG or WebP, up to 10 MB; a refused file is deleted). Audited.",
        security: [bearerAuth],
        requestBody: { content: { "application/json": { schema: saveOverviewSchema } } },
        responses: { "200": json("The saved panel", adminOverviewResponseSchema), "400": errorResponse("Empty text after sanitising, or the uploaded image was refused"), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/admin/dashboard/overview/image/presign": {
      post: op({
        tags: ["Dashboard Overview"],
        summary: "Get a URL to upload the panel's image",
        description: "role: admin | super_admin. PUT the file to `uploadUrl` with the same Content-Type, then save the panel with `imageKey` = `objectKey`. Nothing is stored until it is saved.",
        security: [bearerAuth],
        requestBody: { content: { "application/json": { schema: overviewPresignSchema } } },
        responses: { "200": json("The upload URL", overviewPresignResponseSchema), "400": errorResponse("Not a JPEG, PNG or WebP image"), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },

    "/auth/mobile/login": {
      post: op({
        tags: ["Auth Mobile"],
        summary: "Investor app: sign in",
        description:
          "For the investor app only. Same checks, rate limits and account lockout as POST /auth/login, but the REFRESH TOKEN IS RETURNED IN THE BODY (never a cookie): store it in the device keychain/keystore. No Origin check. Investor and premium_investor accounts only: an admin or agent account is refused (403) after its password is verified. `mfaRequired` is only ever returned for an investor account that has two-factor sign-in (none do today).",
        requestBody: { content: { "application/json": { schema: mobileLoginSchema } } },
        responses: {
          "200": json("Tokens (or a second step)", mobileLoginResponseSchema),
          "401": errorResponse("Invalid email or password"),
          "403": errorResponse("Account suspended, deactivated or closed; or not an investor account"),
          "422": validationFailed,
          "429": tooManyRequests,
        },
      }),
    },
    "/auth/mobile/mfa/verify": {
      post: op({
        tags: ["Auth Mobile"],
        summary: "Investor app: second sign-in step",
        description: "Same as POST /auth/mfa/verify, with the refresh token returned in the body. Refuses a challenge that belongs to a non-investor account (403).",
        requestBody: { content: { "application/json": { schema: mobileMfaVerifySchema } } },
        responses: {
          "200": json("Tokens", mobileMfaVerifyResponseSchema),
          "401": errorResponse("Unknown, expired or used-up token, or a wrong or already used code"),
          "403": errorResponse("Not an investor account, or the account is not allowed in"),
          "422": validationFailed,
          "429": tooManyRequests,
        },
      }),
    },
    "/auth/mobile/refresh": {
      post: op({
        tags: ["Auth Mobile"],
        summary: "Investor app: rotate the refresh token",
        description:
          "Send the stored refresh token in the body; the response carries a NEW one that replaces it (the old one is spent). Same families and reuse detection as the web: presenting a spent token within 30 seconds of its rotation (a double refresh) returns the SAME new session again - the same new refresh token and an access token that expires when the first one does, nothing extended; later, it revokes the whole session family. In the rare case that session has itself been rotated on in the meantime the answer is 401 `REFRESH_SUPERSEDED` (nothing issued or revoked; use the newest token). A token whose account was closed, deactivated or had its sessions ended gets 401; an admin's token is refused and its session ended.",
        requestBody: { content: { "application/json": { schema: mobileRefreshSchema } } },
        responses: {
          "200": json("A new pair", mobileRefreshResponseSchema),
          "401": errorResponse("Unknown, revoked, expired or superseded refresh token (error.code REFRESH_SUPERSEDED when a token spent moments ago was already rotated on again)"),
          "403": errorResponse("Not an investor account"),
          "422": validationFailed,
          "429": tooManyRequests,
        },
      }),
    },
    "/auth/mobile/logout": {
      post: op({
        tags: ["Auth Mobile"],
        summary: "Investor app: sign out",
        description: "Ends the session family of the refresh token sent in the body. Needs no access token. Always 204 (an unknown token is simply nothing to end).",
        requestBody: { content: { "application/json": { schema: mobileLogoutSchema } } },
        responses: { "204": { description: "Session ended" }, "422": validationFailed, "429": tooManyRequests },
      }),
    },

    "/account-closure": {
      get: op({
        tags: ["Account Closure"],
        summary: "The investor's latest account-closure request",
        description: "Status of the caller's own latest request (pending, approved, rejected, cancelled); `decisionReason` is the reason shown when it was rejected. `request` is null if they never asked.",
        security: [bearerAuth],
        responses: { "200": json("The request", ownClosureResponseSchema), "401": notAuthenticated, "403": forbidden },
      }),
      post: op({
        tags: ["Account Closure"],
        summary: "Ask for the account to be closed",
        description:
          "Optional reason. Nothing changes until an administrator approves; admins and the super admin are notified. 201 for a new request; 200 returning the existing one when a request is already pending. At most 3 requests a day (429).",
        security: [bearerAuth],
        requestBody: { content: { "application/json": { schema: requestClosureSchema } } },
        responses: { "200": json("Already pending", requestClosureResponseSchema), "201": json("Request made", requestClosureResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed, "429": tooManyRequests },
      }),
    },
    "/account-closure/cancel": {
      post: op({
        tags: ["Account Closure"],
        summary: "Cancel the pending request",
        security: [bearerAuth],
        responses: { "200": json("Cancelled", requestClosureResponseSchema), "401": notAuthenticated, "403": forbidden, "409": errorResponse("There is no pending request") },
      }),
    },
    "/admin/account-closures": {
      get: op({
        tags: ["Account Closure"],
        summary: "Account-closure queue",
        description: "role: admin | super_admin. Default status=pending (oldest first); `all` for everything (newest first).",
        security: [bearerAuth],
        requestParams: { query: listClosuresQuerySchema },
        responses: { "200": json("The requests", listClosuresResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/admin/account-closures/{id}": {
      get: op({
        tags: ["Account Closure"],
        summary: "One closure request, with what stands in the way",
        description:
          "role: admin | super_admin. `blockers` is read fresh: an investment that is not finished, money owed either way (non-zero investor ledger balances), a refund, payout or withdrawal still in flight. `canApprove` is true only while pending with no blockers. Opening it is audited (it shows an investor's name, email and money).",
        security: [bearerAuth],
        requestParams: { path: closureIdParamsSchema },
        responses: { "200": json("The request", adminClosureDetailResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/admin/account-closures/{id}/approve": {
      post: op({
        tags: ["Account Closure"],
        summary: "Approve: close the account",
        description:
          "role: admin | super_admin. Re-checks the blockers inside the transaction: any blocker is 409 `ACCOUNT_CLOSURE_BLOCKED` with `error.details.blockers`. On success the account's status becomes closed, every session ends at once, sign-in is refused, the investor is emailed, and nothing is deleted. Audited.",
        security: [bearerAuth],
        requestParams: { path: closureIdParamsSchema },
        responses: { "200": json("The decided request", adminClosureDetailResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Blocked, or already decided or withdrawn"), "422": validationFailed },
      }),
    },
    "/admin/account-closures/{id}/reject": {
      post: op({
        tags: ["Account Closure"],
        summary: "Reject, with a reason the investor sees",
        description: "role: admin | super_admin. The reason is required, plain text, shown to the investor on their request; the investor gets a bell notification. Audited.",
        security: [bearerAuth],
        requestParams: { path: closureIdParamsSchema },
        requestBody: { content: { "application/json": { schema: rejectClosureSchema } } },
        responses: { "200": json("The decided request", adminClosureDetailResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Already decided or withdrawn"), "422": validationFailed },
      }),
    },

    "/tickets": {
      get: op({
        tags: ["Support Tickets"],
        summary: "The investor's own tickets",
        description: "Newest activity first; optional `status` filter. Only the caller's own tickets are ever returned. Support staff, assignments and internal notes never appear in any investor response.",
        security: [bearerAuth],
        requestParams: { query: listOwnTicketsQuerySchema },
        responses: { "200": json("A page of tickets", listOwnTicketsResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
      post: op({
        tags: ["Support Tickets"],
        summary: "Open a ticket",
        description:
          "Issue type, subject, first message, an optional link to ONE of the investor's own investments (not theirs: 404) or to a package (published, or one they invested in; else 404) but not both, and up to 5 attachments (upload each through `/tickets/attachments/presign` first; PDF, JPEG or PNG, 10 MB; read back and checked here, a refused file is deleted). The new ticket is `open`; admins and the super admin are told in the app and by email (no message text). At most 10 new tickets a day (429 with Retry-After). Audited.",
        security: [bearerAuth],
        requestBody: { content: { "application/json": { schema: createTicketSchema } } },
        responses: { "201": json("The ticket with its thread", ownTicketDetailResponseSchema), "400": errorResponse("An attachment was refused (missing, wrong type or size, already used)"), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed, "429": tooManyRequests },
      }),
    },
    "/tickets/summary": {
      get: op({
        tags: ["Support Tickets"],
        summary: "How many of the investor's tickets are in each state",
        description: "The caller's own tickets only, counted by status: open, awaiting the investor, awaiting support, resolved. Closed tickets are not counted.",
        security: [bearerAuth],
        responses: { "200": json("The counts", ownTicketSummaryResponseSchema), "401": notAuthenticated, "403": forbidden },
      }),
    },
    "/tickets/attachments/presign": {
      post: op({
        tags: ["Support Tickets"],
        summary: "Get a URL to upload a ticket attachment",
        description: "PUT the file to `uploadUrl` with the same Content-Type, then send `objectKey` (and a display `fileName`) in the ticket or reply. Nothing is stored until the message is sent.",
        security: [bearerAuth],
        requestBody: { content: { "application/json": { schema: ticketPresignSchema } } },
        responses: { "200": json("The upload URL", ticketPresignResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/tickets/{id}": {
      get: op({
        tags: ["Support Tickets"],
        summary: "One of the investor's tickets, with its thread",
        description: "Messages oldest first, each `from` you or support (staff are never named), with its attachments. Not the caller's own: 404.",
        security: [bearerAuth],
        requestParams: { path: ticketIdParamsSchema },
        responses: { "200": json("The ticket", ownTicketDetailResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/tickets/{id}/replies": {
      post: op({
        tags: ["Support Tickets"],
        summary: "Reply on a ticket",
        description:
          "Sets the status to `awaiting_admin` (a resolved ticket is reopened). A closed ticket is 409. The assignee (or every admin and super admin while unassigned) is told in the app and by email, with no message text. At most 30 replies an hour per investor (429 with Retry-After). Audited.",
        security: [bearerAuth],
        requestParams: { path: ticketIdParamsSchema },
        requestBody: { content: { "application/json": { schema: replyTicketSchema } } },
        responses: { "201": json("The ticket with its thread", ownTicketDetailResponseSchema), "400": errorResponse("An attachment was refused"), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("The ticket is closed"), "422": validationFailed, "429": tooManyRequests },
      }),
    },
    "/tickets/{id}/close": {
      post: op({
        tags: ["Support Tickets"],
        summary: "Close the investor's own ticket",
        description: "Final for the investor: no more replies. Already closed: 409. Audited.",
        security: [bearerAuth],
        requestParams: { path: ticketIdParamsSchema },
        responses: { "200": json("The closed ticket", ownTicketDetailResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("Already closed"), "422": validationFailed },
      }),
    },
    "/tickets/{id}/attachments/{attachmentId}/download": {
      get: op({
        tags: ["Support Tickets"],
        summary: "A link to download one attachment",
        description: "Returns a link good for about five minutes. A file that is not on the caller's own ticket: 404.",
        security: [bearerAuth],
        requestParams: { path: ticketAttachmentParamsSchema },
        responses: { "200": json("The link", ticketDownloadResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },

    "/admin/tickets": {
      get: op({
        tags: ["Support Tickets"],
        summary: "Ticket queue",
        description:
          "role: any admin role (admin and super admin work the queue; finance and compliance admins read only). Filters: `status`, `issueType`, `assignedToMe=true`, `unassigned=true` (not both), `investorId`. Sorted by the time of the last message, `sort=newest` (default) or `oldest`. `lastMessageFrom` says who wrote last.",
        security: [bearerAuth],
        requestParams: { query: listTicketsQuerySchema },
        responses: { "200": json("A page of tickets", listTicketsResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/admin/tickets/{id}": {
      get: op({
        tags: ["Support Tickets"],
        summary: "One ticket: thread, attachments and internal notes",
        description: "role: any admin role. Opening it is audited (it shows an investor's words). `notes` are internal and exist only in admin responses; `canAct` is false for a read-only role.",
        security: [bearerAuth],
        requestParams: { path: ticketIdParamsSchema },
        responses: { "200": json("The ticket", adminTicketDetailResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/admin/tickets/{id}/attachments/{attachmentId}/download": {
      get: op({
        tags: ["Support Tickets"],
        summary: "A link to download one attachment",
        description: "role: any admin role. A link good for about five minutes. Every open is audited.",
        security: [bearerAuth],
        requestParams: { path: ticketAttachmentParamsSchema },
        responses: { "200": json("The link", ticketDownloadResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/admin/tickets/{id}/attachments/presign": {
      post: op({
        tags: ["Support Tickets"],
        summary: "Get a URL to upload a file for a reply",
        description: "role: admin | super_admin. The file is stored in the ticket's investor's folder; send `objectKey` in the reply. Same type and size limits as the investor's.",
        security: [bearerAuth],
        requestParams: { path: ticketIdParamsSchema },
        requestBody: { content: { "application/json": { schema: ticketPresignSchema } } },
        responses: { "200": json("The upload URL", ticketPresignResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/admin/tickets/{id}/replies": {
      post: op({
        tags: ["Support Tickets"],
        summary: "Reply to the investor",
        description: "role: admin | super_admin. Sets the status to `awaiting_investor` and tells the investor in the app. Up to 5 attachments (PDF, JPEG, PNG, 10 MB). A closed ticket is 409: reopen it first. Does not change the assignment. Audited.",
        security: [bearerAuth],
        requestParams: { path: ticketIdParamsSchema },
        requestBody: { content: { "application/json": { schema: adminReplySchema } } },
        responses: { "201": json("The ticket", adminTicketDetailResponseSchema), "400": errorResponse("An attachment was refused"), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": errorResponse("The ticket is closed"), "422": validationFailed },
      }),
    },
    "/admin/tickets/{id}/notes": {
      post: op({
        tags: ["Support Tickets"],
        summary: "Add an internal note",
        description: "role: admin | super_admin. Never shown to the investor; notes cannot be edited or deleted. Audited (the note id, not its text).",
        security: [bearerAuth],
        requestParams: { path: ticketIdParamsSchema },
        requestBody: { content: { "application/json": { schema: addNoteSchema } } },
        responses: { "201": json("The ticket", adminTicketDetailResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/admin/tickets/{id}/assign": {
      post: op({
        tags: ["Support Tickets"],
        summary: "Assign (or unassign) a ticket",
        description:
          "role: admin | super_admin. `assigneeId` must be an active admin or super admin (422 otherwise), or null to unassign. The new assignee is told in the app and by email (no message text), unless they assigned it to themselves. Assigning to who already has it changes nothing. Audited.",
        security: [bearerAuth],
        requestParams: { path: ticketIdParamsSchema },
        requestBody: { content: { "application/json": { schema: assignTicketSchema } } },
        responses: { "200": json("The ticket", adminTicketDetailResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/admin/tickets/{id}/status": {
      post: op({
        tags: ["Support Tickets"],
        summary: "Change a ticket's status",
        description: "role: admin | super_admin. Any of open, awaiting_investor, awaiting_admin, resolved, closed (including reopening a closed ticket). Setting the status it already has changes nothing. Audited.",
        security: [bearerAuth],
        requestParams: { path: ticketIdParamsSchema },
        requestBody: { content: { "application/json": { schema: changeStatusSchema } } },
        responses: { "200": json("The ticket", adminTicketDetailResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },

    "/admin/audit-logs": {
      get: op({
        tags: ["Admin Audit Log"],
        summary: "List audit log entries",
        description:
          "role: admin | super_admin (finance and compliance admins: 403). Read-only; the log is append-only. Newest first, paged. Filters combine: `actorId`, `action` and `entity` (exact), `entityId`, and `from`/`to` (a bare date covers the whole UTC day). `exportLimit` is the most rows an export of the same filters holds; compare it with `total` to warn before exporting. Rows carry no details: open one for those.",
        security: [bearerAuth],
        requestParams: { query: listAuditLogsQuerySchema },
        responses: { "200": json("A page of entries", listAuditLogsResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/admin/audit-logs/actions": {
      get: op({
        tags: ["Admin Audit Log"],
        summary: "List the known audit action names",
        description: "role: admin | super_admin. Every action name the application can write, sorted, for the `action` filter's menu. Read from the code, not from the table, so it is fast and also names actions that have not happened yet.",
        security: [bearerAuth],
        responses: { "200": json("The action names", listAuditActionsResponseSchema), "401": notAuthenticated, "403": forbidden },
      }),
    },
    "/admin/audit-logs/export": {
      get: op({
        tags: ["Admin Audit Log"],
        summary: "Export the filtered audit log as CSV",
        description:
          "role: admin | super_admin. The same filters as the list. Returns at most the newest `exportLimit` matching rows; `X-Export-Row-Count`, `X-Export-Row-Limit`, `X-Export-Total-Matching` and `X-Export-Truncated` (true when rows were left out) say so, and are readable from the browser. Details are masked exactly as in the detail view. Opening the file in a spreadsheet is safe: values that would read as a formula are prefixed. The export is itself recorded in the log (who, the filters, how many rows; never the content).",
        security: [bearerAuth],
        requestParams: { query: exportAuditLogsQuerySchema },
        responses: {
          "200": {
            description: "A CSV file (UTF-8 with a byte-order mark), one row per entry: id, time, actor_id, actor_name, actor_email, action, entity, entity_id, ip, details (JSON text).",
            headers: {
              "X-Export-Row-Count": { description: "Rows in this file.", schema: { type: "integer" } },
              "X-Export-Row-Limit": { description: "The most rows an export holds.", schema: { type: "integer" } },
              "X-Export-Total-Matching": { description: "Entries that match the filters, including any left out.", schema: { type: "integer" } },
              "X-Export-Truncated": { description: "true when the file holds only the newest rows of a larger result.", schema: { type: "string", enum: ["true", "false"] } },
            },
            content: { "text/csv": { schema: { type: "string" } } },
          },
          "401": notAuthenticated,
          "403": forbidden,
          "422": validationFailed,
        },
      }),
    },
    "/admin/audit-logs/{id}": {
      get: op({
        tags: ["Admin Audit Log"],
        summary: "Read one audit log entry",
        description:
          "role: admin | super_admin. `details` is what the entry stored, with secrets hidden and account or identity numbers cut to their last four characters; `detailsMasked` says when anything was changed on the way out. Encrypted values are never returned.",
        security: [bearerAuth],
        requestParams: { path: auditLogIdParamsSchema },
        responses: { "200": json("The entry", auditLogDetailResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
  };
}
