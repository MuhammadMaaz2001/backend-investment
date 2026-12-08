import { Prisma } from "../generated/prisma/client";
import type { Package, PayoutFrequency } from "../generated/prisma/client";
import type { prisma } from "../lib/prisma";
import { ConflictError, NotFoundError, ValidationError } from "../errors/AppError";
import { MATURITY_MIN_REINVEST_USD, PLATFORM_CURRENCY } from "../config/constants";
import { getPackagePayoutOptions } from "../packages/service";
import { isRichTextEffectivelyEmpty } from "../lib/richText";
import { PACKAGE_TERMS_INCOMPLETE_MESSAGE, resolveRoiRange } from "../returns/terms";

type Db = Prisma.TransactionClient | typeof prisma;
const usd = (d: Prisma.Decimal) => `${PLATFORM_CURRENCY} ${d.toFixed(2)}`;

export interface ReinvestTerms {
  packageId: string;
  /** Null when everything available is reinvested. */
  amount: Prisma.Decimal | null;
  chosenTenureYears: number | null;
  payoutFrequency: PayoutFrequency;
}

/** The least that can be reinvested into a package: $50,000, or the package's own minimum if that is higher (Premium, say). */
export function minimumReinvestment(pkg: Pick<Package, "minInvestment">): Prisma.Decimal {
  const floor = new Prisma.Decimal(MATURITY_MIN_REINVEST_USD);
  return pkg.minInvestment.gt(floor) ? pkg.minInvestment : floor;
}

/**
 * The checks a reinvestment's terms must pass, whoever is proposing them (the investor's request, an admin's plan): any PUBLISHED package
 * (a draft or archived one is a 404, like everywhere), a tenure only for the dynamic Multi-Asset Fund, a payout frequency the package offers,
 * return terms and a disclaimer in place, and an amount that meets the minimum. `available` is the most that can be reinvested (the
 * principal before settlement, the amount due after). A partial reinvestment must leave something to withdraw: reinvesting all of it is the
 * other option, with no amount. Returns the package and the minimum.
 */
export async function checkReinvestTerms(db: Db, terms: ReinvestTerms, rules: { available: Prisma.Decimal; partial: boolean }) {
  const pkg = await db.package.findUnique({ where: { id: terms.packageId } });
  if (!pkg || pkg.status !== "published") throw new NotFoundError("Package");
  const minimum = minimumReinvestment(pkg);

  if (pkg.isDynamic) {
    if (terms.chosenTenureYears == null) throw new ValidationError({ field: "chosenTenureYears", message: "Choose how many years (1 to 5) for this package." });
  } else if (terms.chosenTenureYears != null) {
    throw new ValidationError({ field: "chosenTenureYears", message: "This package has a fixed term, so no number of years can be chosen." });
  }
  const options = await getPackagePayoutOptions(pkg.id);
  if (!options.includes(terms.payoutFrequency)) {
    throw new ValidationError({ field: "payoutFrequency", message: `This package pays ${options.join(", ") || "on no schedule yet"}.`, allowed: options });
  }

  if (rules.partial) {
    if (!terms.amount) throw new ValidationError({ field: "amount", message: "Say how much to reinvest." });
    if (terms.amount.lt(minimum)) throw new ValidationError({ field: "amount", message: `At least ${usd(minimum)} must be reinvested into this package.`, minimum: minimum.toFixed(2) });
    if (terms.amount.gte(rules.available)) throw new ValidationError({ field: "amount", message: "That is all of it. To reinvest everything, choose to reinvest without an amount." });
  } else {
    if (terms.amount) throw new ValidationError({ field: "amount", message: "Leave the amount out to reinvest everything, or choose a partial reinvestment." });
    if (rules.available.lt(minimum)) throw new ValidationError({ field: "packageId", message: `This package needs at least ${usd(minimum)}, which is more than there is to reinvest.`, minimum: minimum.toFixed(2) });
  }

  if (isRichTextEffectivelyEmpty(pkg.disclaimerText)) throw new ConflictError("This package has no disclaimer configured yet and cannot be invested in");
  if (!(await resolveRoiRange(db, pkg, terms.chosenTenureYears))) throw new ConflictError(PACKAGE_TERMS_INCOMPLETE_MESSAGE);
  return { pkg, minimum };
}
