import { Prisma } from "../generated/prisma/client";
import { prisma } from "../lib/prisma";
import { isRichTextEffectivelyEmpty } from "../lib/richText";
import { BadRequestError, ConflictError, ValidationError } from "../errors/AppError";
import { getPoolingSettings } from "./settings";

/**
 * The investor's side of pooling, decided at commit and while a draft is edited (investments/service.ts calls this from both).
 *
 * An investment UNDER the package's minimum can only be made by accepting the platform-wide pooling disclaimer; one at or above the minimum
 * cannot be pooled (the rule is for investors who would otherwise be below the minimum). Accepting needs:
 *   - the disclaimer to exist (pooling is unavailable until an administrator has written it),
 *   - the version of the text the investor was shown to be the current one (so what they read is what they accept), and
 *   - the amount to reach the pooled-member minimum (a setting, $1,000.00 by default).
 * The accepted text is copied onto the investment (like the package disclaimer) so a later edit of the text never rewrites what they agreed to.
 */

type Db = Prisma.TransactionClient | typeof prisma;

export interface PoolingDecision {
  /** A new acceptance to store. */
  set: { at: Date; text: string } | null;
  /** Remove a consent the investment had. */
  clear: boolean;
}

export interface PoolingInput {
  poolingAccepted?: boolean;
  poolingDisclaimerVersion?: number;
}

export async function decidePooling(
  db: Db,
  pkg: { minInvestment: Prisma.Decimal },
  principalText: string,
  input: PoolingInput,
  current: { poolingAcceptedAt: Date | null } | null,
): Promise<PoolingDecision> {
  const principal = new Prisma.Decimal(principalText);
  const below = principal.lt(pkg.minInvestment);
  const has = current?.poolingAcceptedAt != null;
  const settings = await getPoolingSettings(db);
  const available = settings.disclaimerHtml !== null && !isRichTextEffectivelyEmpty(settings.disclaimerHtml);

  const tooLow = () =>
    new ValidationError({
      field: "principal",
      message: `Must be at least ${pkg.minInvestment.toString()}`,
      minInvestment: pkg.minInvestment.toString(),
      provided: principalText,
      // Whether the investor may go on by accepting the pooling disclaimer instead (the screen offers it when true).
      poolingAvailable: available,
      poolingMinimum: settings.minMemberAmount.toFixed(2),
    });
  const belowMemberMinimum = () =>
    new ValidationError({
      field: "principal",
      message: `Must be at least ${settings.minMemberAmount.toFixed(2)} to invest through a pool`,
      minInvestment: settings.minMemberAmount.toFixed(2),
      provided: principalText,
    });

  if (input.poolingAccepted === true) {
    if (!below) {
      throw new ValidationError({
        field: "poolingAccepted",
        message: `Pooling is only for an amount below this package's minimum of ${pkg.minInvestment.toString()}`,
        minInvestment: pkg.minInvestment.toString(),
        provided: principalText,
      });
    }
    if (!available) throw new ConflictError("Investing through a pool is not available yet. Please invest at least the package minimum, or contact us.");
    if (input.poolingDisclaimerVersion === undefined) throw new BadRequestError("Say which version of the pooling terms you were shown (poolingDisclaimerVersion).");
    if (input.poolingDisclaimerVersion !== settings.version) throw new ConflictError("The pooling terms changed while you were reading them. Please read them again before you accept.");
    if (principal.lt(settings.minMemberAmount)) throw belowMemberMinimum();
    return { set: { at: new Date(), text: settings.disclaimerHtml! }, clear: has };
  }

  if (input.poolingAccepted === false) {
    if (below) throw tooLow();
    return { set: null, clear: has };
  }

  // Not mentioned: what the investment already has stands, as far as the amount allows.
  if (below) {
    if (!has) throw tooLow();
    if (principal.lt(settings.minMemberAmount)) throw belowMemberMinimum();
    return { set: null, clear: false };
  }
  // Raised to the minimum or more: it no longer needs a pool.
  return { set: null, clear: has };
}

/** The columns a decision writes. */
export function poolingColumns(decision: PoolingDecision): { poolingAcceptedAt?: Date | null; poolingAcceptedText?: string | null } {
  if (decision.set) return { poolingAcceptedAt: decision.set.at, poolingAcceptedText: decision.set.text };
  if (decision.clear) return { poolingAcceptedAt: null, poolingAcceptedText: null };
  return {};
}
