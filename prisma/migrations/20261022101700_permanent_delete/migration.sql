-- Permanent delete of a test investor (src/deletion/). The KYC history tables (kyc_reviews, screening_result_changes, risk_level_overrides,
-- kyc_rescreen_flags) and the bank-details history (investing_account_changes) stay append-only. The one exception is a DELETE inside a
-- transaction that named that KYC case (or investor) with set_config(..., true), which lasts only until the transaction ends:
--   KYC history: only for a case that never received a decision (no kyc_reviews row at all, so a review itself can never be deleted), was never
--   approved, and never screened as a potential or confirmed match;
--   bank-details history: only for an investor with no ledger account.
-- Nothing is switched off, no table lock is taken, and every other UPDATE or DELETE is still refused. The trigger names are unchanged.

CREATE OR REPLACE FUNCTION refuse_kyc_history_change() RETURNS trigger AS $$
DECLARE
  case_id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF TG_TABLE_NAME = 'screening_result_changes' THEN
      SELECT kyc_profile_id INTO case_id FROM screening_results WHERE id = OLD.screening_result_id;
    ELSE
      case_id := OLD.kyc_profile_id;
    END IF;
    IF case_id IS NOT NULL
       AND current_setting('bricketx.deleting_kyc_case', true) = case_id::text
       AND NOT EXISTS (SELECT 1 FROM kyc_reviews r WHERE r.kyc_profile_id = case_id)
       AND NOT EXISTS (SELECT 1 FROM kyc_profiles k WHERE k.id = case_id AND (k.status = 'approved' OR k.approved_at IS NOT NULL))
       AND NOT EXISTS (SELECT 1 FROM screening_results s WHERE s.kyc_profile_id = case_id AND s.result IN ('potential_match', 'confirmed_match'))
       AND NOT EXISTS (
         SELECT 1 FROM screening_result_changes c JOIN screening_results s ON s.id = c.screening_result_id
         WHERE s.kyc_profile_id = case_id
           AND (c.previous_result IN ('potential_match', 'confirmed_match') OR c.new_result IN ('potential_match', 'confirmed_match'))
       ) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION '% is append-only: KYC history is never edited or deleted', TG_TABLE_NAME;
END
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION refuse_account_change_edit() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND current_setting('bricketx.deleting_investor', true) = OLD.investor_id::text
     AND NOT EXISTS (SELECT 1 FROM ledger_accounts a WHERE a.owner_type = 'investor' AND a.owner_id = OLD.investor_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'investing_account_changes is append-only';
END
$$ LANGUAGE plpgsql;
