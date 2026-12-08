import type { Prisma } from "../generated/prisma/client";

/**
 * A commission due now: recorded and not yet taken into a batch under decision (`accrued`, so also one already in the draft batch), and payable on
 * or before `today` (a UTC day, read from the server's clock). The one rule behind the admin dashboard's `dueNow` figure and the commission list's
 * `dueNow=true`, so the count and the list it stands for can't drift apart.
 */
export const dueNowWhere = (today: Date): Prisma.CommissionWhereInput => ({ status: "accrued", payableFrom: { lte: today } });
