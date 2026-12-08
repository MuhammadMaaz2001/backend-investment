// What no investor response may carry (tests/returns/investor-visibility.test.ts is the permanent guard; other scans share this list).

// Property names that belong to the returns engine. A new field on it must be added here, or be admin-only.
export const FORBIDDEN_KEYS =
  /^(rateAnnual|rate_annual|investorSharePct|investor_share_pct|defaultInvestorSharePct|default_investor_share_pct|packageDefaultSharePct|splitReason|bricketxShare|bricketx_share|bricketxFundingNet|actualInvestorShare|floorAmount|capAmount|creditedAmount|floorTopupAmount|lossCoveredAmount|buffer\w*|advance\w*|roiTiers|roiMinAnnual|roiMaxAnnual|roi_min_annual|roi_max_annual|distributions?|profitPeriod\w*|investmentReturns|returns|deduct\w*|writtenOff\w*|adminNote|bricketxFunding|exitDeduction\w*|principalUnlocked)$/i;

/** Every key anywhere in a JSON text that FORBIDDEN_KEYS names. */
export function forbiddenKeysIn(text: string): string[] {
  const found: string[] = [];
  JSON.parse(text, (key, value) => {
    if (FORBIDDEN_KEYS.test(key)) found.push(key);
    return value;
  });
  return found;
}
