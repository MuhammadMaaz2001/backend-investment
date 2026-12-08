import type { Prisma, PackageBankDetails } from "../generated/prisma/client";
import { PAYMENTS_ADMIN_ROLES } from "../config/constants";
import { NULL_APPROVAL_SUBJECT, registerRetiredApprovalAction, type ApprovalSubject } from "../approvals/registry";
import { auditLog } from "../lib/auditLog";
import { countryName } from "../lib/country";
import { notifyMany } from "../notifications/service";
import { getUserIdsWithRoles } from "../notifications/recipients";
import type { PackageBankDetailsInput } from "./schema";

// ==========================================================
// A package's receiving bank account — where an investor sends their money. See CLAUDE.md's package
// bank details entry for the design; in short:
//
// - It lives on the package (package_bank_details, one row per package), is saved from the package
//   builder through the same create/update calls as the disclaimer, and a package can't be
//   published without it (packages/service.ts's assertPublishReady, missing item "bank_details").
// - It is edited IN PLACE. There is no version history: funding instructions (the screen and the
//   PDF) are read live from it on every request, so an edit shows at once. An investment records
//   the account it was LAST shown (investments.funding_bank_details, rewritten by
//   investments/service.ts's resolveFundingInstructions when it differs); that record is never
//   what an investor is shown, it only tells an admin which account an investor was last given.
// - Any catalog admin may change it, immediately, with no approval. What stops it being changed
//   quietly is visibility: every change writes an audit entry (who, when, from where, the full
//   before and after) in the same transaction, and emails every PAYMENTS_ADMIN_ROLES holder that a
//   package's account changed and by whom — never any of the account details.
// ==========================================================

/** Who made a change and from where — recorded on the audit entry. */
export interface ChangeActor {
  id: string;
  ip?: string | null;
  userAgent?: string | null;
}

/** The account's fields as stored and as recorded on an investment: no ids, no timestamps, no derived name. */
export type BankAccountFields = {
  bankName: string;
  accountName: string;
  accountNumber: string | null;
  iban: string | null;
  swiftBic: string | null;
  bankAddress: string;
  city: string | null;
  stateProvince: string | null;
  postalCode: string | null;
  country: string;
  currency: string;
  achRoutingNumber: string | null;
  fedwireRoutingNumber: string | null;
};

const FIELD_KEYS: (keyof BankAccountFields)[] = [
  "bankName",
  "accountName",
  "accountNumber",
  "iban",
  "swiftBic",
  "bankAddress",
  "city",
  "stateProvince",
  "postalCode",
  "country",
  "currency",
  "achRoutingNumber",
  "fedwireRoutingNumber",
];

/** Validated request input -> the stored shape (every field that doesn't apply is a real null). */
export function fieldsFromInput(input: PackageBankDetailsInput): BankAccountFields {
  return {
    bankName: input.bankName,
    accountName: input.accountName,
    accountNumber: input.accountNumber ?? null,
    iban: input.iban ?? null,
    swiftBic: input.swiftBic ?? null,
    bankAddress: input.bankAddress,
    city: input.city ?? null,
    stateProvince: input.stateProvince ?? null,
    postalCode: input.postalCode ?? null,
    country: input.country,
    currency: input.currency,
    achRoutingNumber: input.achRoutingNumber ?? null,
    fedwireRoutingNumber: input.fedwireRoutingNumber ?? null,
  };
}

export function fieldsFromRow(row: PackageBankDetails): BankAccountFields {
  return {
    bankName: row.bankName,
    accountName: row.accountName,
    accountNumber: row.accountNumber,
    iban: row.iban,
    swiftBic: row.swiftBic,
    bankAddress: row.bankAddress,
    city: row.city,
    stateProvince: row.stateProvince,
    postalCode: row.postalCode,
    country: row.country,
    currency: row.currency,
    achRoutingNumber: row.achRoutingNumber,
    fedwireRoutingNumber: row.fedwireRoutingNumber,
  };
}

/** The account as the admin builder and funding instructions show it: the fields plus the readable country name. */
export function shapeBankDetails<T extends { country: string | null }>(fields: T) {
  return { ...fields, countryName: countryName(fields.country) };
}

/** Whether an investment's recorded copy (investments.funding_bank_details) already holds exactly these fields. Older copies may lack `country`: that reads as null. */
export function recordedBankDetailsMatch(recorded: Prisma.JsonValue | null, fields: BankAccountFields): boolean {
  if (!recorded || typeof recorded !== "object" || Array.isArray(recorded)) return false;
  const stored = recorded as Record<string, unknown>;
  return FIELD_KEYS.every((key) => (stored[key] ?? null) === fields[key]);
}

/**
 * Saves a package's bank account inside the caller's transaction: writes the row, the audit entry
 * and the notification rows together, so none can exist without the others. Returns the
 * notification ids for the caller to dispatch once its own transaction commits (an empty list when
 * nothing changed). Saving exactly what is already stored is a no-op: no audit entry, no email.
 *
 * The first save counts as a change like any other: a package's account decides where money goes
 * the moment it is published, so an admin setting one on a draft is just as worth telling the
 * others about as one replacing an existing account.
 */
export async function savePackageBankDetails(
  tx: Prisma.TransactionClient,
  pkg: { id: string; name: string },
  input: PackageBankDetailsInput,
  actor: ChangeActor,
): Promise<{ changed: boolean; notificationIds: string[] }> {
  const next = fieldsFromInput(input);
  const existing = await tx.packageBankDetails.findUnique({ where: { packageId: pkg.id } });
  const before = existing ? fieldsFromRow(existing) : null;

  if (before && FIELD_KEYS.every((key) => before[key] === next[key])) {
    return { changed: false, notificationIds: [] };
  }

  await tx.packageBankDetails.upsert({
    where: { packageId: pkg.id },
    create: { packageId: pkg.id, ...next },
    update: next,
  });

  await auditLog(tx, {
    actor: actor.id,
    action: "package_bank_details_changed",
    entity: "package",
    entityId: pkg.id,
    details: {
      userAgent: actor.userAgent ?? null,
      from: before ? shapeBankDetails(before) : null,
      to: shapeBankDetails(next),
    },
    ip: actor.ip ?? undefined,
  });

  // Every admin is told, the person who made the change included. The email names the package and
  // who changed it, never any of the account (see notifications/templates.ts).
  const actorRow = await tx.user.findUniqueOrThrow({ where: { id: actor.id }, select: { email: true } });
  const recipients = await getUserIdsWithRoles(PAYMENTS_ADMIN_ROLES, tx);
  const { notificationIds } = await notifyMany(tx, {
    type: "bank_details.changed",
    userIds: recipients,
    payload: { changedByEmail: actorRow.email, packageName: pkg.name },
  });

  return { changed: true, notificationIds };
}

// ==========================================================
// The retired `bank_details:update` approval. Changes to a receiving account no longer go through
// approval (see above), but requests raised while they did are still in the history. Registered here
// as retired — not as an action: nothing can raise or decide one, `registered` stays false and only a
// super admin reads its contents — so the Approval Center can say what each is about without ever
// printing the account: the package (when the record names one) and the account number's last four
// characters. The full number never appears in a list (redactPayload) — only in a super admin's
// single-request detail.
// ==========================================================

const ACCOUNT_NUMBER_KEYS = ["accountNumber", "iban"] as const;
const ROUTING_KEYS = ["achRoutingNumber", "fedwireRoutingNumber"] as const;

function last4(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const compact = value.replace(/\s+/g, "");
  return compact.length > 0 ? compact.slice(-4) : null;
}

function accountLast4Of(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const record = payload as Record<string, unknown>;
  for (const key of ACCOUNT_NUMBER_KEYS) {
    const found = last4(record[key]);
    if (found) return found;
  }
  return null;
}

function redactBankDetailsPayload(payload: unknown): unknown {
  if (typeof payload !== "object" || payload === null) return payload;
  const copy: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
  for (const key of [...ACCOUNT_NUMBER_KEYS, ...ROUTING_KEYS]) {
    const tail = last4(copy[key]);
    if (tail) copy[key] = `••••${tail}`;
  }
  return copy;
}

registerRetiredApprovalAction({
  entityType: "bank_details",
  action: "update",
  redactPayload: redactBankDetailsPayload,
  async resolveSubjects(db, entries) {
    // The package, when the record names one (a payload's packageId, or the entityId itself when it
    // is a package's id). Requests raised when the account was still global name none.
    const candidateIds = new Set<string>();
    for (const e of entries) {
      const named = (e.payload as { packageId?: unknown } | null)?.packageId;
      candidateIds.add(typeof named === "string" ? named : e.entityId);
    }
    const packages = await db.package.findMany({ where: { id: { in: [...candidateIds] } }, select: { id: true, name: true } });
    const nameById = new Map(packages.map((p) => [p.id, p.name]));

    const result = new Map<string, ApprovalSubject>();
    for (const e of entries) {
      const named = (e.payload as { packageId?: unknown } | null)?.packageId;
      result.set(e.key, {
        ...NULL_APPROVAL_SUBJECT,
        packageName: nameById.get(typeof named === "string" ? named : e.entityId) ?? null,
        accountLast4: accountLast4Of(e.payload),
      });
    }
    return result;
  },
});
