import { z } from "zod";

export const deletionIdParamSchema = z.object({ id: z.string().uuid() });
export const deletionInvestorIdParamSchema = z.object({ investorId: z.string().uuid() });

const blockerSchema = z.object({
  code: z.string().meta({ description: "Stable code for the reason, e.g. PACKAGE_HAS_INVESTMENTS, INVESTOR_KYC_DECIDED, ACCOUNT_HAS_SIGNED_IN." }),
  message: z.string().meta({ description: "The reason in words, for the person deciding." }),
});

// --- Response shapes (openapi only) ---

export const deletionPreviewSchema = z.object({
  kind: z.enum(["package", "spv", "category", "investment", "investor", "agent", "admin", "esign_template"]),
  id: z.string().uuid(),
  subject: z
    .record(z.string(), z.string().nullable())
    .meta({ description: "What the record is, for the confirm dialog: a name or reference (package/SPV/category name; investment internalRef; investor name; agent name and agent code; admin name and roles). Never an email." }),
  deletable: z.boolean(),
  blockers: z.array(blockerSchema).meta({ description: "Why it cannot be deleted; empty when it can. The DELETE refuses with exactly this list (409 NOT_DELETABLE, error.details.blockers)." }),
  willDelete: z.record(z.string(), z.number().int()).meta({ description: "How many related rows go with it, by table (only those above zero)." }),
});
