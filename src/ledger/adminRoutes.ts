import { Router } from "express";
import { authGuard } from "../middleware/authGuard";
import { liveAdminGuard } from "../middleware/liveAdminGuard";
import { roleGuard } from "../middleware/roleGuard";
import { validateBody, validateParams, validateQuery } from "../middleware/validate";
import { PAYMENTS_ADMIN_ROLES } from "../config/constants";
import * as controller from "./adminController";
import * as corrections from "./corrections/controller";
import * as generalLedger from "./generalLedger/controller";
import { listLedgerTransactionsQuerySchema } from "./adminSchema";
import { correctionDocumentPresignSchema, correctionIdParamSchema, correctionLegsSchema, listCorrectionsQuerySchema, raiseCorrectionSchema } from "./corrections/schema";
import { accountIdParamSchema, accountPostingsQuerySchema, journalQuerySchema, listAccountsQuerySchema, trialBalanceQuerySchema } from "./generalLedger/schema";

// Admin-facing ledger - mounted at /admin/ledger in app.ts. Same role gate as /admin/investments and /admin/payments (finance_admin | admin |
// super_admin). The transactions route and the general ledger (generalLedger/: chart of accounts, journal, an account's postings, trial balance)
// are read-only; the only ledger write that starts here is a manual correction (corrections/), which a second administrator must approve in the
// Approval Center before anything is posted - see adminSchema.ts's header comment for the sourceType/sourceId design.
export const ledgerAdminRouter = Router();

ledgerAdminRouter.use(authGuard, liveAdminGuard, roleGuard(PAYMENTS_ADMIN_ROLES));

ledgerAdminRouter.get("/transactions", validateQuery(listLedgerTransactionsQuerySchema), controller.listTransactions);

ledgerAdminRouter.get("/accounts", validateQuery(listAccountsQuerySchema), generalLedger.accounts);
ledgerAdminRouter.get("/accounts/:accountId/postings", validateParams(accountIdParamSchema), validateQuery(accountPostingsQuerySchema), generalLedger.accountPostings);
ledgerAdminRouter.get("/journal/types", generalLedger.journalTypes);
ledgerAdminRouter.get("/journal/people", generalLedger.journalPeople);
ledgerAdminRouter.get("/journal", validateQuery(journalQuerySchema), generalLedger.journal);
ledgerAdminRouter.get("/trial-balance", validateQuery(trialBalanceQuerySchema), generalLedger.trialBalance);

ledgerAdminRouter.post("/corrections/document/presign", validateBody(correctionDocumentPresignSchema), corrections.presignDocument);
ledgerAdminRouter.post("/corrections/preview", validateBody(correctionLegsSchema), corrections.preview);
ledgerAdminRouter.post("/corrections", validateBody(raiseCorrectionSchema), corrections.raise);
// Before /corrections/:id, which would otherwise read "accounts" as an id.
ledgerAdminRouter.get("/corrections/accounts", corrections.accounts);
ledgerAdminRouter.get("/corrections", validateQuery(listCorrectionsQuerySchema), corrections.list);
ledgerAdminRouter.get("/corrections/:id", validateParams(correctionIdParamSchema), corrections.get);
ledgerAdminRouter.get("/corrections/:id/document", validateParams(correctionIdParamSchema), corrections.document);
