/** A payout frequency as documents print it: the agreement (esign/merge.ts) and the investment confirmation (statements/investorDocuments.ts). */
export function formatPayoutFrequency(freq: string | null): string | null {
  if (!freq) return null;
  const labels: Record<string, string> = { quarterly: "Quarterly", half_yearly: "Half-Yearly", yearly: "Yearly" };
  return labels[freq] ?? freq;
}
