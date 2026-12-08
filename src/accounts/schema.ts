import { z } from "zod";
import { emailAddress, optionalString } from "../lib/zod";
import { latinName } from "../lib/latinName";
import { countrySchema } from "../lib/bankFields";
import { passwordSchema, phoneNumberSchema } from "../auth/schema";
import { adminEntity, assignableRoles } from "../admins/schema";
import { agentDetailEntity, inviteAgentSchema } from "../agents/adminSchema";
import { investorSummaryResponseSchema } from "../investors/adminSchema";

// The super admin creates an account with a password (POST /admin/accounts). The password follows the registration rule (auth/schema.ts) and is
// emailed to the address given; it is never stored in plain, logged, audited or returned.

const name = z.string().trim().min(1).max(200);
// An investor's name is screened and printed on the agreement: Latin script only (lib/latinName.ts). An admin's or agent's is not held to it.
const investorName = latinName(name);
const password = passwordSchema.meta({ description: "At least 8 characters, with a lowercase letter, an uppercase letter and a digit (the registration rule). Emailed to the new account's address; never returned." });

const investorAccount = z.strictObject({
  kind: z.literal("investor"),
  name: investorName,
  email: emailAddress,
  password,
  phone: phoneNumberSchema,
  country: optionalString(countrySchema),
  referralCode: optionalString(z.string().trim().min(1)).meta({
    description: "An agent's referral code (BXA-...). Links the investor to that agent exactly as a code typed at sign-up does. A code no agent has, or one of an agent who is lapsed or deactivated, is refused (422) rather than ignored.",
  }),
});

const adminAccount = z.strictObject({
  kind: z.literal("admin"),
  name,
  email: emailAddress,
  password,
  roles: assignableRoles,
});

const agentAccount = z.strictObject({
  kind: z.literal("agent"),
  name,
  email: emailAddress,
  password,
  licenceNumber: inviteAgentSchema.shape.licenceNumber,
  licenceAuthority: inviteAgentSchema.shape.licenceAuthority,
  licenceExpiresOn: inviteAgentSchema.shape.licenceExpiresOn,
});

export const createAccountSchema = z.discriminatedUnion("kind", [investorAccount, adminAccount, agentAccount]);
export type CreateAccountInput = z.infer<typeof createAccountSchema>;
export type AccountKind = CreateAccountInput["kind"];

// --- Response shapes (openapi only) ---

const credentialsEmailSent = z.boolean().meta({
  description: "Whether the email carrying the sign-in details was accepted by the mail provider. false: the account exists anyway; the person can choose \"Forgot password\" on the sign-in page to set a new one.",
});

export const createAccountResponseSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("investor"), investor: investorSummaryResponseSchema.shape.investor, credentialsEmailSent }),
  z.object({ kind: z.literal("admin"), admin: adminEntity, credentialsEmailSent }),
  z.object({ kind: z.literal("agent"), agent: agentDetailEntity, credentialsEmailSent }),
]);
