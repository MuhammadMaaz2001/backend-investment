import { AppError } from "../errors/AppError";
import { checkWithAirwallex } from "../investors/bank/airwallexCheck";
import { evaluateBankAccount } from "../investors/bank/evaluate";
import type { BankAccountShape } from "../investors/bank/types";
import type { RefundDestination } from "./destination";

// A refund to the SENDER of an unidentified deposit goes to an account an admin typed in, so — unlike an
// investor's own account, which was checked when they saved it — nothing has looked at it yet. Before the
// refund is raised (so before anyone is asked to approve it) it gets the same two checks every payout
// account gets: the company's completeness rule (every required detail given), then Airwallex's validation. Nothing is saved
// or sent by either.

export function shapeFromDestination(d: RefundDestination): BankAccountShape {
  return {
    kind: d.entityType,
    legalName: d.accountHolderName,
    firstName: d.firstName,
    lastName: d.lastName,
    address: { street: d.address.street, city: d.address.city, state: d.address.state, postcode: d.address.postcode, country: d.address.country },
    bankDetails: {
      bankName: d.bankName,
      country: d.bankCountry,
      accountNumber: d.accountNumber,
      iban: d.iban,
      swiftBic: d.swiftBic,
      localClearingCode: d.routingNumber,
    },
  };
}

export async function assertSenderAccountAccepted(destination: RefundDestination): Promise<void> {
  const shape = shapeFromDestination(destination);

  const issues = evaluateBankAccount(shape);
  if (issues.length > 0) {
    throw new AppError(422, "REFUND_ACCOUNT_INVALID", `The bank account details need attention before this refund can be raised: ${issues.map((i) => i.message).join(" ")}`, {
      issues: issues.map((i) => ({ field: i.name, label: i.label, kind: i.kind, message: i.message })),
    });
  }

  const check = await checkWithAirwallex(shape);
  // No Airwallex in this deployment (fully manual): the account counts as accepted once it passes our own rules above.
  if (check.outcome === "not_connected") return;
  if (check.outcome === "refused") {
    throw new AppError(422, "REFUND_ACCOUNT_REFUSED", `The bank network would not accept this account, so the refund was not raised. ${check.message}`, { errors: check.errors });
  }
  if (check.outcome === "unavailable") {
    throw new AppError(503, "REFUND_ACCOUNT_NOT_CHECKED", "The bank network could not be asked to check this account right now, so the refund was not raised. Please try again in a few minutes.");
  }
}
