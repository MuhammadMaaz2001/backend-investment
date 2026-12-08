import { z } from "zod";

/**
 * How an investment came to its end, told apart without a new status: `early_exit` for one whose maturity date was moved by an approved early exit
 * (the only thing that ever sets `original_maturity_date`), `maturity` for one that reached its signed date. Null while it is still running (or never ran).
 */
export type MaturityKind = "maturity" | "early_exit";

export function maturityKindOf(row: { status: string; originalMaturityDate: Date | null }): MaturityKind | null {
  if (row.originalMaturityDate) return "early_exit";
  return row.status === "matured" || row.status === "withdrawn" ? "maturity" : null;
}

export const maturityKindSchema = z.enum(["maturity", "early_exit"]).meta({
  description: "early_exit = ended early by an approved early exit request (its status is still matured, then withdrawn once paid out); maturity = reached its signed maturity date. Null while it is still running.",
});
