import { z } from "zod";
import type { ZodOpenApiOperationObject, ZodOpenApiResponseObject } from "zod-openapi";
import {
  agentDetailEntity,
  agentEntity,
  agentIdParamSchema,
  agentLinkEntity,
  agentInvestorEntity,
  capabilityPeriodEntity,
  consentDocumentPresignResponseSchema,
  consentDocumentPresignSchema,
  consentDocumentViewResponseSchema,
  inviteAgentSchema,
  lapseAgentSchema,
  lapseEventEntity,
  linkIdParamSchema,
  listAgentInvestorsQuerySchema,
  listAgentsQuerySchema,
  listLinksQuerySchema,
  reinstateAgentSchema,
  requestLinkSchema,
  setLicenceSchema,
} from "../agents/adminSchema";
import {
  bankRequirementsQuerySchema,
  createNoteSchema,
  idParamSchema as portalIdParamSchema,
  listNotesQuerySchema,
  listOwnCommissionsQuerySchema,
  listOwnInvestorsQuerySchema,
  listOwnPaymentsQuerySchema,
  commissionHistoryEntity,
  ownCommissionEntity,
  ownDashboardEntity,
  ownDebtEntity,
  ownInvestorEntity,
  ownNoteEntity,
  ownPaymentEntity,
  ownProfileEntity,
  updateNoteSchema,
} from "../agents/portalSchema";
import { PIPELINE_STAGES } from "../agents/pipeline";
import {
  adminBankAccountResponseSchema,
  bankChangeIdParamSchema,
  bankRequirementsResponseSchema,
  cancelBankChangeResponseSchema,
  confirmBankChangeResponseSchema,
  confirmBankChangeSchema,
  ownBankAccountResponseSchema,
  resendBankChangeResponseSchema,
  submitBankAccountChangeSchema,
  submitBankChangeResponseSchema,
} from "../investors/bank/schema";
import {
  assessmentEntity,
  batchEntity,
  commissionEntity,
  commissionSettingsEntity,
  debtEntity,
  holdPaymentSchema,
  idParamSchema,
  listAssessmentsQuerySchema,
  listBatchesQuerySchema,
  listCommissionsQuerySchema,
  listDebtsQuerySchema,
  listPaymentsQuerySchema,
  paymentEntity,
  raiseBatchSchema,
  releasePaymentSchema,
  replaceTiersSchema,
  requeuePaymentSchema,
  tierEntity,
  updateCommissionSettingsSchema,
  writeOffDebtSchema,
} from "../commissions/schema";
import { BRAND } from "../config/brand";

// Slice 6: agents and commissions. Three audiences: the administrators (/admin/agents, /admin/commissions), the agent's own portal (/agent), and the
// agent's notification bell (/agent/notifications is served by the shared bell, see notificationsPaths in document.ts).
// Built with the same shared pieces as document.ts, passed in so this file stays a plain list of operations.

interface Shared {
  op: (partial: ZodOpenApiOperationObject) => ZodOpenApiOperationObject;
  bearerAuth: { bearerAuth: string[] };
  notAuthenticated: ZodOpenApiResponseObject;
  forbidden: ZodOpenApiResponseObject;
  notFound: ZodOpenApiResponseObject;
  validationFailed: ZodOpenApiResponseObject;
  errorResponse: (description: string) => ZodOpenApiResponseObject;
}

const page = { page: z.number().int(), pageSize: z.number().int(), total: z.number().int() };

export function agentsPaths(s: Shared) {
  const { op, bearerAuth, notAuthenticated, forbidden, notFound, validationFailed, errorResponse } = s;
  const json = (description: string, schema: unknown) => ({ description, content: { "application/json": { schema } } }) as ZodOpenApiResponseObject;
  const body = (schema: unknown) => ({ content: { "application/json": { schema } } }) as never;
  const conflict = errorResponse("The action is not allowed in the current state");

  const READ = "Any admin role.";
  const MANAGE = "role: admin | super_admin.";
  const MONEY = "role: finance_admin | admin | super_admin. A compliance admin has no access to commission.";
  const agentRes = json("The agent", z.object({ agent: agentDetailEntity }));
  const paymentRes = json("The payment", z.object({ payment: paymentEntity, commissions: z.array(commissionEntity), offsets: z.array(z.object({ id: z.string().uuid(), debtId: z.string().uuid(), amount: z.string(), createdAt: z.string().datetime() })) }));
  const agentAction = (summary: string, description: string, schema?: unknown) =>
    op({
      tags: ["Admin Agents"],
      summary,
      description: `${MANAGE} ${description}`,
      security: [bearerAuth],
      requestParams: { path: agentIdParamSchema },
      ...(schema ? { requestBody: body(schema) } : {}),
      responses: { "200": agentRes, "401": notAuthenticated, "403": forbidden, "404": notFound, "409": conflict, ...(schema ? { "422": validationFailed } : {}) },
    });

  return {
    // ------------------------------------------------------------ admin: agents
    "/admin/agents": {
      get: op({
        tags: ["Admin Agents"],
        summary: "List agents",
        description: `${READ} Oldest first. \`status\`: invited (no password yet), active, deactivated. \`lapsed\` filters on the lapse state.`,
        security: [bearerAuth],
        requestParams: { query: listAgentsQuerySchema },
        responses: { "200": json("A page of agents", z.object({ agents: z.array(agentEntity), ...page })), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
      post: op({
        tags: ["Admin Agents"],
        summary: "Invite an agent",
        description: `${MANAGE} Creates the agent's account (no self-registration exists) with no password and emails a single-use set-password link (72 hours) to \`{AGENT_PORTAL_URL}/set-password?token=<token>\`; the page posts the token and a new password to POST /auth/set-password. The agent then signs in with their email address and that password (agents do not use two-factor sign-in). The super admin can instead create the account with a password (POST /admin/accounts). The response carries the agent code investors enter as their referral code at sign-up.`,
        security: [bearerAuth],
        requestBody: body(inviteAgentSchema),
        responses: { "201": agentRes, "401": notAuthenticated, "403": forbidden, "409": conflict, "422": validationFailed },
      }),
    },
    "/admin/agents/links": {
      get: op({
        tags: ["Admin Agents"],
        summary: "Links between investors and agents",
        description: `${READ} Every link, newest first: made by a referral code at sign-up, or by an administrator (assignment or re-link, which waits for a second administrator's approval).`,
        security: [bearerAuth],
        requestParams: { query: listLinksQuerySchema },
        responses: { "200": json("A page of links", z.object({ links: z.array(agentLinkEntity), ...page })), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
      post: op({
        tags: ["Admin Agents"],
        summary: "Link an investor to an agent, or move them to another",
        description: `${MANAGE} Raises the \`agent_referral:relink\` approval (a second administrator decides; the super admin may act alone). Records the investor's consent (how, and the day it was given, with an optional uploaded document; an administrator records it, the investor does not confirm in the portal), the reason and the effective date. From the effective date, investments the investor commits follow the new agent; commission already earned never moves. The agent must be active and not lapsed. One request at a time per investor.`,
        security: [bearerAuth],
        requestBody: body(requestLinkSchema),
        responses: {
          "201": json("Raised", z.object({ linkId: z.string().uuid(), approvalRequest: z.object({ id: z.string().uuid(), status: z.string(), directBySuperAdmin: z.boolean() }) })),
          "401": notAuthenticated,
          "403": forbidden,
          "404": notFound,
          "409": conflict,
          "422": validationFailed,
        },
      }),
    },
    "/admin/agents/links/consent-document/presign": {
      post: op({
        tags: ["Admin Agents"],
        summary: "Get a link to upload an investor's consent document",
        description: `${MANAGE} A presigned PUT into the caller's own folder for ONE file (PDF, JPEG or PNG, up to 10 MB). Upload the file to \`uploadUrl\` with the same content type, then send the returned \`objectKey\` as \`consentDocument\` when raising the change of agent. Nothing is recorded until the change is raised; the stored file is read back and checked then, and a file that fails is deleted.`,
        security: [bearerAuth],
        requestBody: body(consentDocumentPresignSchema),
        responses: { "200": json("Where to upload", consentDocumentPresignResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/admin/agents/links/{linkId}/consent-document": {
      get: op({
        tags: ["Admin Agents"],
        summary: "Open the consent document of a change of agent",
        description: `${MANAGE} The file's name, type and size, and a link that works for about five minutes. Each open is audited. 404 when the change has no document. Every other admin role sees only \`consent.hasDocument\` on the link list.`,
        security: [bearerAuth],
        requestParams: { path: linkIdParamSchema },
        responses: { "200": json("The document", consentDocumentViewResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound },
      }),
    },
    "/admin/agents/{id}": {
      get: op({ tags: ["Admin Agents"], summary: "One agent", description: `${READ} With their pipeline, capital, commission totals, bank-account state and capability progress.`, security: [bearerAuth], requestParams: { path: agentIdParamSchema }, responses: { "200": agentRes, "401": notAuthenticated, "403": forbidden, "404": notFound } }),
    },
    "/admin/agents/{id}/investors": {
      get: op({
        tags: ["Admin Agents"],
        summary: "An agent's investors",
        description: `${READ} The investors currently linked to the agent, each with their pipeline stage (${PIPELINE_STAGES.join(" → ")}) and outcome flags. Admins see more than the agent does.`,
        security: [bearerAuth],
        requestParams: { path: agentIdParamSchema, query: listAgentInvestorsQuerySchema },
        responses: { "200": json("A page of investors", z.object({ investors: z.array(agentInvestorEntity), ...page })), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed },
      }),
    },
    "/admin/agents/{id}/capability": {
      get: op({ tags: ["Admin Agents"], summary: "An agent's capability reviews", description: `${READ} Each review period that has ended, what the agent achieved and the targets then in force.`, security: [bearerAuth], requestParams: { path: agentIdParamSchema }, responses: { "200": json("The reviews", z.object({ periods: z.array(capabilityPeriodEntity) })), "401": notAuthenticated, "403": forbidden, "404": notFound } }),
    },
    "/admin/agents/{id}/lapse-history": {
      get: op({ tags: ["Admin Agents"], summary: "When an agent was lapsed and reinstated", description: READ, security: [bearerAuth], requestParams: { path: agentIdParamSchema }, responses: { "200": json("The history", z.object({ events: z.array(lapseEventEntity) })), "401": notAuthenticated, "403": forbidden, "404": notFound } }),
    },
    "/admin/agents/{id}/bank-account": {
      get: op({ tags: ["Admin Agents"], summary: "An agent's bank account (masked)", description: `${READ} Masked, with the bank network's answer on the details and the masked history of changes. No administrator can change it: only the agent does.`, security: [bearerAuth], requestParams: { path: agentIdParamSchema }, responses: { "200": json("The account", adminAgentBankSchema()), "401": notAuthenticated, "403": forbidden, "404": notFound } }),
    },
    "/admin/agents/{id}/reinvite": { post: agentAction("Send an agent a new invitation", "Only for an agent who has not set a password yet; the old link stops working.") },
    "/admin/agents/{id}/deactivate": { post: agentAction("Deactivate an agent", "No sign-in, sessions end now. Commission keeps accruing and payment is held until they are active again.") },
    "/admin/agents/{id}/reactivate": { post: agentAction("Reactivate an agent", "They can sign in again.") },
    "/admin/agents/{id}/licence": { put: agentAction("Record an agent's licence", "Sent fields replace the stored ones. Moving the expiry later re-arms the expiry alert. An agent whose licence has expired is lapsed the next day by the daily pass.", setLicenceSchema) },
    "/admin/agents/{id}/lapse": { post: agentAction("Lapse an agent", "No new investor can be linked and no new commission is recorded until an administrator reinstates them; commission already earned is kept and its payment waits (a setting).", lapseAgentSchema) },
    "/admin/agents/{id}/reinstate": { post: agentAction("Reinstate a lapsed agent", "Refused while the lapse was for an expired licence and no renewal has been recorded. A capability lapse starts a fresh review period.", reinstateAgentSchema) },

    // ------------------------------------------------------------ admin: commissions
    "/admin/commissions/settings": {
      get: op({ tags: ["Admin Commissions"], summary: "The commission settings", description: `${MONEY} Each value says whether it is the built-in default. Capability targets are empty until the board sets them.`, security: [bearerAuth], responses: { "200": json("The settings", z.object({ settings: commissionSettingsEntity })), "401": notAuthenticated, "403": forbidden } }),
      put: op({
        tags: ["Admin Commissions"],
        summary: "Change the commission settings",
        description: "role: super_admin only (an admin gets 403; every payments role reads them). Only the sent keys change; null puts one back to its default (or, for a target, to not set). Audited and emailed to every payments admin, naming who changed it. A change applies to what happens next: a commission already recorded keeps its dates.",
        security: [bearerAuth],
        requestBody: body(updateCommissionSettingsSchema),
        responses: { "200": json("The settings", z.object({ settings: commissionSettingsEntity })), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/admin/commissions/tiers": {
      get: op({ tags: ["Admin Commissions"], summary: "The commission tiers", description: `${MONEY} A commission is paid at the rate of the tier the investor's running total under the agent reaches (the highest start at or below it).`, security: [bearerAuth], responses: { "200": json("The tiers", z.object({ tiers: z.array(tierEntity), updatedAt: z.string().datetime().nullable(), updatedBy: z.string().uuid().nullable() })), "401": notAuthenticated, "403": forbidden } }),
      put: op({
        tags: ["Admin Commissions"],
        summary: "Replace the commission tiers",
        description: "role: super_admin only. The whole set, sent at once. Applies to commissions recorded from now on; earlier commissions keep the tier they were recorded with. Audited and emailed.",
        security: [bearerAuth],
        requestBody: body(replaceTiersSchema),
        responses: { "200": json("The tiers", z.object({ tiers: z.array(tierEntity), updatedAt: z.string().datetime().nullable(), updatedBy: z.string().uuid().nullable() })), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/admin/commissions": {
      get: op({ tags: ["Admin Commissions"], summary: "List commissions", description: `${MONEY} Newest first. \`dueNow=true\`: the commissions due now (accrued and payable on or before today in UTC, the server's date) - the list the admin dashboard's commission dueNow count stands for; with a status other than accrued it is 422.`, security: [bearerAuth], requestParams: { query: listCommissionsQuerySchema }, responses: { "200": json("A page of commissions", z.object({ commissions: z.array(commissionEntity), ...page })), "401": notAuthenticated, "403": forbidden, "422": validationFailed } }),
    },
    "/admin/commissions/{id}": {
      get: op({
        tags: ["Admin Commissions"],
        summary: "One commission, explained",
        description: `${MONEY} With the assessment behind it (the investor's running total before and after, the floor, the tier, the dates), its history, and the debt if it was taken back after it had been paid.`,
        security: [bearerAuth],
        requestParams: { path: idParamSchema },
        responses: {
          "200": json("The commission", z.object({ commission: commissionEntity, assessment: assessmentEntity, events: z.array(z.object({ id: z.string().uuid(), type: z.string(), from: z.string().nullable(), to: z.string().nullable(), actorKind: z.string(), actor: z.unknown().nullable(), metadata: z.unknown(), createdAt: z.string().datetime() })), debt: z.object({ id: z.string().uuid(), amount: z.string(), recoveredAmount: z.string(), status: z.string() }).nullable() })),
          "401": notAuthenticated,
          "403": forbidden,
          "404": notFound,
        },
      }),
    },
    "/admin/commissions/assessments": {
      get: op({ tags: ["Admin Commissions"], summary: "Commission assessments", description: `${MONEY} Every activated investment that carried an agent is assessed once: a commission, or the reason there was none (below the floor, the agent was lapsed, a reinvestment).`, security: [bearerAuth], requestParams: { query: listAssessmentsQuerySchema }, responses: { "200": json("A page of assessments", z.object({ assessments: z.array(assessmentEntity), ...page })), "401": notAuthenticated, "403": forbidden, "422": validationFailed } }),
    },
    "/admin/commissions/batches": {
      get: op({ tags: ["Admin Commissions"], summary: "List commission batches", description: MONEY, security: [bearerAuth], requestParams: { query: listBatchesQuerySchema }, responses: { "200": json("A page of batches", z.object({ batches: z.array(batchEntity), ...page })), "401": notAuthenticated, "403": forbidden, "422": validationFailed } }),
    },
    "/admin/commissions/batches/build": {
      post: op({ tags: ["Admin Commissions"], summary: "Build the draft commission batch now", description: `${MONEY} The daily pass does the same. One payment per agent: every commission past its payable date and not already in a payment, less what the agent owes back. Takes no date. Raises and approves nothing.`, security: [bearerAuth], responses: { "200": json("What was built", z.object({ batchId: z.string().uuid().nullable(), batchReference: z.string().nullable(), paymentsCreated: z.number().int(), paymentsUpdated: z.number().int(), newlyHeld: z.number().int(), belowMinimum: z.number().int() })), "401": notAuthenticated, "403": forbidden } }),
    },
    "/admin/commissions/batches/{id}": {
      get: op({ tags: ["Admin Commissions"], summary: "One commission batch with its payments", description: MONEY, security: [bearerAuth], requestParams: { path: idParamSchema }, responses: { "200": json("The batch", z.object({ batch: batchEntity, payments: z.array(paymentEntity) })), "401": notAuthenticated, "403": forbidden, "404": notFound } }),
    },
    "/admin/commissions/batches/{id}/raise": {
      post: op({
        tags: ["Admin Commissions"],
        summary: "Raise a draft batch for approval",
        description: `${MONEY} Raises the \`commission:send_batch\` approval. A different administrator (admin or super admin) approves it in the Approval Center; the super admin may act alone with the step-up code. Approval makes each payment payable and queues one transfer per payment, sent in the background after the agent's bank details are checked once more. Sending shares the payout kill switch.`,
        security: [bearerAuth],
        requestParams: { path: idParamSchema },
        requestBody: body(raiseBatchSchema),
        responses: { "201": json("Raised", z.object({ batchId: z.string().uuid(), approvalRequest: z.object({ id: z.string().uuid(), status: z.string(), directBySuperAdmin: z.boolean() }) })), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": conflict, "422": validationFailed },
      }),
    },
    "/admin/commissions/payments": {
      get: op({ tags: ["Admin Commissions"], summary: "List commission payments", description: `${MONEY} \`needsAttention=true\`: a payment that failed, or that is held by a person or by the bank's return.`, security: [bearerAuth], requestParams: { query: listPaymentsQuerySchema }, responses: { "200": json("A page of payments", z.object({ payments: z.array(paymentEntity), ...page })), "401": notAuthenticated, "403": forbidden, "422": validationFailed } }),
    },
    "/admin/commissions/payments/{id}": {
      get: op({ tags: ["Admin Commissions"], summary: "One commission payment", description: `${MONEY} With its commissions and what it recovered from the agent's debts.`, security: [bearerAuth], requestParams: { path: idParamSchema }, responses: { "200": paymentRes, "401": notAuthenticated, "403": forbidden, "404": notFound } }),
    },
    "/admin/commissions/payments/{id}/hold": {
      post: op({ tags: ["Admin Commissions"], summary: "Hold a payment", description: `${MONEY} A payment that has not been sent. Needs a note. While an agent has a payment held by a person nothing else is built for them.`, security: [bearerAuth], requestParams: { path: idParamSchema }, requestBody: body(holdPaymentSchema), responses: { "200": paymentRes, "401": notAuthenticated, "403": forbidden, "404": notFound, "409": conflict, "422": validationFailed } }),
    },
    "/admin/commissions/payments/{id}/release": {
      post: op({ tags: ["Admin Commissions"], summary: "Release a held payment", description: `${MONEY} For a hold a person placed or a payment the bank returned (which needs a fresh check of the agent's bank details with the bank network, 503 BANK_CHECK_UNAVAILABLE when it cannot be reached). The payment waits in the draft batch for the next approval.`, security: [bearerAuth], requestParams: { path: idParamSchema }, requestBody: body(releasePaymentSchema), responses: { "200": paymentRes, "401": notAuthenticated, "403": forbidden, "404": notFound, "409": conflict, "422": validationFailed, "503": errorResponse("The bank network could not be reached") } }),
    },
    "/admin/commissions/payments/{id}/retry": {
      post: op({ tags: ["Admin Commissions"], summary: "Retry a failed payment", description: `${MONEY} Sends the failed transfer again, to the account it was approved for. Never automatic.`, security: [bearerAuth], requestParams: { path: idParamSchema }, responses: { "200": paymentRes, "401": notAuthenticated, "403": forbidden, "404": notFound, "409": conflict } }),
    },
    "/admin/commissions/payments/{id}/requeue": {
      post: op({ tags: ["Admin Commissions"], summary: "Send a failed payment back to the next batch", description: `${MONEY} Gives up on the failed transfer; the payment goes into the draft batch for a new approval.`, security: [bearerAuth], requestParams: { path: idParamSchema }, requestBody: body(requeuePaymentSchema), responses: { "200": paymentRes, "401": notAuthenticated, "403": forbidden, "404": notFound, "409": conflict, "422": validationFailed } }),
    },
    "/admin/commissions/debts": {
      get: op({ tags: ["Admin Commissions"], summary: "What agents owe back", description: `${MONEY} A commission that had been paid when its investment early-exited inside the clawback period becomes a debt of the full amount, taken off the agent's later payments.`, security: [bearerAuth], requestParams: { query: listDebtsQuerySchema }, responses: { "200": json("A page of debts", z.object({ debts: z.array(debtEntity), ...page })), "401": notAuthenticated, "403": forbidden, "422": validationFailed } }),
    },
    "/admin/commissions/debts/{id}/write-off": {
      post: op({ tags: ["Admin Commissions"], summary: "Write off what an agent owes", description: "role: super_admin only, and it needs a fresh authenticator code in X-Step-Up-Code (403 STEP_UP_REQUIRED / STEP_UP_INVALID otherwise): the super admin acts alone, so the security alert is emailed after it commits. Writes off what is still owed on a debt, with a reason. Nothing is posted: the ledger never held it. Refused while a payment that takes it off is in progress.", security: [bearerAuth], requestParams: { path: idParamSchema }, requestBody: body(writeOffDebtSchema), responses: { "200": json("The debt", z.object({ debt: debtEntity })), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": conflict, "422": validationFailed } }),
    },

    // ------------------------------------------------------------ the agent's own portal
    "/agent/me": {
      get: op({ tags: ["Agent Portal"], summary: "The signed-in agent", description: "role: agent. Their code, licence expiry, lapse state with a message they can act on, and progress against the capability targets when the board has set them.", security: [bearerAuth], responses: { "200": json("The agent", z.object({ agent: ownProfileEntity })), "401": notAuthenticated, "403": forbidden } }),
    },
    "/agent/dashboard": {
      get: op({ tags: ["Agent Portal"], summary: "The agent's dashboard", description: "role: agent. Investors referred, how many at each stage, and commission accrued, pending approval, approved, paid and clawed back, with what is owed back.", security: [bearerAuth], responses: { "200": json("The dashboard", ownDashboardEntity), "401": notAuthenticated, "403": forbidden } }),
    },
    "/agent/pipeline": {
      get: op({ tags: ["Agent Portal"], summary: "The CRM pipeline", description: `role: agent. Every stage (${PIPELINE_STAGES.join(" → ")}) with its investors: name, country and the two outcome flags (KYC rejected, account closed). Nothing else about an investor is ever shown to an agent.`, security: [bearerAuth], responses: { "200": json("The pipeline", z.object({ stages: z.array(z.object({ stage: z.enum(PIPELINE_STAGES), count: z.number().int(), investors: z.array(ownInvestorEntity) })) })), "401": notAuthenticated, "403": forbidden } }),
    },
    "/agent/investors": {
      get: op({ tags: ["Agent Portal"], summary: "My investors", description: "role: agent. Only the agent's own referrals. Name, country and pipeline stage. The search matches the name only.", security: [bearerAuth], requestParams: { query: listOwnInvestorsQuerySchema }, responses: { "200": json("A page of investors", z.object({ investors: z.array(ownInvestorEntity), ...page })), "401": notAuthenticated, "403": forbidden, "422": validationFailed } }),
    },
    "/agent/investors/{id}": {
      get: op({ tags: ["Agent Portal"], summary: "One of my investors", description: "role: agent. Name, country and stage, with the commissions earned from them. Another agent's investor is a 404, the same as an id that does not exist.", security: [bearerAuth], requestParams: { path: portalIdParamSchema }, responses: { "200": json("The investor", z.object({ investor: ownInvestorEntity, commissions: z.array(ownCommissionEntity) })), "401": notAuthenticated, "403": forbidden, "404": notFound } }),
    },
    "/agent/commissions": {
      get: op({ tags: ["Agent Portal"], summary: "My commissions", description: "role: agent. Accrual, approval status, paid history and clawbacks with their reason.", security: [bearerAuth], requestParams: { query: listOwnCommissionsQuerySchema }, responses: { "200": json("A page of commissions", z.object({ commissions: z.array(ownCommissionEntity), ...page })), "401": notAuthenticated, "403": forbidden, "422": validationFailed } }),
    },
    "/agent/commissions/{id}": {
      get: op({ tags: ["Agent Portal"], summary: "One of my commissions", description: "role: agent. With what happened to it and when. Another agent's commission is a 404.", security: [bearerAuth], requestParams: { path: portalIdParamSchema }, responses: { "200": json("The commission", z.object({ commission: ownCommissionEntity, history: z.array(commissionHistoryEntity) })), "401": notAuthenticated, "403": forbidden, "404": notFound } }),
    },
    "/agent/debts": {
      get: op({ tags: ["Agent Portal"], summary: "What I owe back", description: "role: agent. A commission already paid that was taken back is deducted from later payments; what is not yet deducted is listed here.", security: [bearerAuth], responses: { "200": json("The debts", z.object({ debts: z.array(ownDebtEntity) })), "401": notAuthenticated, "403": forbidden } }),
    },
    "/agent/payments": {
      get: op({ tags: ["Agent Portal"], summary: "My commission payments", description: `role: agent. Newest first. Each payment: its batch, status, the day it was paid, what it paid (commission, less what you owed back, gross, tax, net), the commissions it covered, and, when ${BRAND.company} held it, the reason in plain words.`, security: [bearerAuth], requestParams: { query: listOwnPaymentsQuerySchema }, responses: { "200": json("A page of payments", z.object({ payments: z.array(ownPaymentEntity), ...page })), "401": notAuthenticated, "403": forbidden, "422": validationFailed } }),
    },
    "/agent/payments/{id}": {
      get: op({ tags: ["Agent Portal"], summary: "One of my commission payments", description: "role: agent. Another agent's payment is a 404, the same as an id that does not exist.", security: [bearerAuth], requestParams: { path: portalIdParamSchema }, responses: { "200": json("The payment", z.object({ payment: ownPaymentEntity })), "401": notAuthenticated, "403": forbidden, "404": notFound } }),
    },
    "/agent/notes": {
      get: op({ tags: ["Agent Portal"], summary: "My notes and reminders", description: "role: agent. Never visible to an investor or to another agent.", security: [bearerAuth], requestParams: { query: listNotesQuerySchema }, responses: { "200": json("A page of notes", z.object({ notes: z.array(ownNoteEntity), ...page })), "401": notAuthenticated, "403": forbidden, "422": validationFailed } }),
      post: op({ tags: ["Agent Portal"], summary: "Add a note or reminder", description: "role: agent. Optionally about one of the agent's own investors.", security: [bearerAuth], requestBody: body(createNoteSchema), responses: { "201": json("The note", z.object({ note: ownNoteEntity })), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed } }),
    },
    "/agent/notes/{id}": {
      patch: op({ tags: ["Agent Portal"], summary: "Change a note, move its reminder or mark it done", description: "role: agent. Your own note only.", security: [bearerAuth], requestParams: { path: portalIdParamSchema }, requestBody: body(updateNoteSchema), responses: { "200": json("The note", z.object({ note: ownNoteEntity })), "401": notAuthenticated, "403": forbidden, "404": notFound, "422": validationFailed } }),
      delete: op({ tags: ["Agent Portal"], summary: "Delete a note", description: "role: agent. Your own note only.", security: [bearerAuth], requestParams: { path: portalIdParamSchema }, responses: { "204": { description: "Deleted" }, "401": notAuthenticated, "403": forbidden, "404": notFound } }),
    },
    "/agent/bank-account": {
      get: op({ tags: ["Agent Portal"], summary: "My commission bank account", description: "role: agent. Masked. Whether the bank network has accepted the details is never shown to the agent.", security: [bearerAuth], responses: { "200": json("The account", ownBankAccountResponseSchema), "401": notAuthenticated, "403": forbidden } }),
    },
    "/agent/bank-account/requirements": {
      get: op({ tags: ["Agent Portal"], summary: "What the bank form asks for", description: "role: agent. The same list for every country.", security: [bearerAuth], requestParams: { query: bankRequirementsQuerySchema }, responses: { "200": json("The requirements", bankRequirementsResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed } }),
    },
    "/agent/bank-account/changes": {
      post: op({
        tags: ["Agent Portal"],
        summary: "Set or change my bank details",
        description: "role: agent. Same rules as an investor's payout account: a save is refused (422 BANK_DETAILS_INVALID) only for an empty required field; details that do not exist yet apply at once (200); a change to existing details waits for the 6-digit code emailed to the agent (202) and applies only when confirmed. The bank network's check runs afterwards, in the background, and only holds the agent's payment if it refuses.",
        security: [bearerAuth],
        requestBody: body(submitBankAccountChangeSchema),
        responses: { "200": json("Applied, or unchanged", submitBankChangeResponseSchema), "202": json("Waiting for the code", submitBankChangeResponseSchema), "401": notAuthenticated, "403": forbidden, "422": validationFailed },
      }),
    },
    "/agent/bank-account/changes/{changeId}/confirm": {
      post: op({ tags: ["Agent Portal"], summary: "Confirm a bank-details change with its code", description: "role: agent. Five tries per code.", security: [bearerAuth], requestParams: { path: bankChangeIdParamSchema }, requestBody: body(confirmBankChangeSchema), responses: { "200": json("Applied", confirmBankChangeResponseSchema), "400": errorResponse("Wrong or expired code"), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": conflict, "429": errorResponse("Too many tries") } }),
    },
    "/agent/bank-account/changes/{changeId}/cancel": {
      post: op({ tags: ["Agent Portal"], summary: "Cancel a bank-details change that is waiting", description: "role: agent.", security: [bearerAuth], requestParams: { path: bankChangeIdParamSchema }, responses: { "200": json("Cancelled", cancelBankChangeResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": conflict } }),
    },
    "/agent/bank-account/changes/{changeId}/resend": {
      post: op({ tags: ["Agent Portal"], summary: "Send the confirmation code again", description: "role: agent. A gap between sends, and a limit on how many.", security: [bearerAuth], requestParams: { path: bankChangeIdParamSchema }, responses: { "200": json("Sent", resendBankChangeResponseSchema), "401": notAuthenticated, "403": forbidden, "404": notFound, "409": conflict, "429": errorResponse("Too soon, or too many") } }),
    },
  };
}

function adminAgentBankSchema() {
  return z.object({
    agent: z.object({ id: z.string().uuid(), code: z.string(), name: z.string().nullable(), email: z.string() }),
    bankAccount: adminBankAccountResponseSchema.shape.bankAccount,
    readiness: adminBankAccountResponseSchema.shape.readiness,
    pendingChange: adminBankAccountResponseSchema.shape.pendingChange,
    history: z.array(z.object({ id: z.string().uuid(), kind: z.enum(["first_entry", "change"]), changedFields: z.array(z.string()), after: z.record(z.string(), z.unknown()), createdAt: z.string() })),
  });
}
