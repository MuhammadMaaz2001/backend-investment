-- AFTER RESTORING THE DEVELOPMENT DATABASE ON STAGING (deploy/COPY-DEV-TO-STAGING.md), once, before the api and worker start.
-- Run as bricketx_owner, connected to bricketx_portal_staging:
--
--   psql "<owner connection>" -f deploy/db/03-after-dev-copy.sql
--
-- Stops staging from acting on development's leftovers: no old email or digest goes out, no development link or session works, and
-- payout, withdrawal and commission sending is back to the production default (off). One transaction: all of it or nothing.
-- Touches ONLY what is listed below. Never touched: money rows (ledger, payments, refunds, payouts), the audit log, KYC, documents.
--
-- What is NOT in the database, so there is nothing here to clear: refresh tokens, one-time codes, MFA challenges, lockouts, rate
-- limits and the BullMQ queues all live in Redis, and staging's Redis is its own (never copied). The development email outbox is
-- files on the development machine.

\set ON_ERROR_STOP on

BEGIN;

-- guard:start
-- 0. Only ever on the staging database.
DO $$
BEGIN
  IF current_database() <> 'bricketx_portal_staging' THEN
    RAISE EXCEPTION 'This script runs only on bricketx_portal_staging, not on %.', current_database();
  END IF;
END $$;
-- guard:end

-- 1. Refuse while an outbound refund is queued: the worker's sender would send it on staging's Airwallex sandbox, and the kill switch
--    in step 6 does not cover refunds. Resolve it on development (send, fail or cancel it there), dump again, restore again.
DO $$
DECLARE queued integer;
BEGIN
  SELECT count(*) INTO queued FROM payment_transactions WHERE direction = 'outbound' AND status = 'pending' AND settles_type = 'refund';
  IF queued > 0 THEN
    RAISE EXCEPTION '% outbound refund(s) are queued to send. Resolve them on development, then dump and restore again.', queued;
  END IF;
END $$;

-- 2. Every session ends: bumping the version refuses any access token issued before (they also fail staging's new JWT secret).
UPDATE users SET token_version = token_version + 1;

-- 3. Unused admin set-password links: revoked (they were emailed to development addresses, and the stored hash needs no secret).
UPDATE admin_invitations SET revoked_at = (now() AT TIME ZONE 'UTC') WHERE used_at IS NULL AND revoked_at IS NULL;

-- 4. Unexpired package preview links: revoked (same reason).
UPDATE package_preview_links SET revoked_at = (now() AT TIME ZONE 'UTC') WHERE revoked_at IS NULL AND expires_at > (now() AT TIME ZONE 'UTC');

-- 5. Emails development never sent: skipped, never sent here. The bell (in_app rows) keeps every item. `sent`, `failed` and `skipped`
--    rows are final already: nothing ever sends them again, so they are left as they are.
UPDATE notification_digests
   SET status = 'failed', last_error = 'Not sent: copied from the development database', updated_at = (now() AT TIME ZONE 'UTC')
 WHERE status = 'pending';
UPDATE notifications
   SET status = 'skipped', last_error = 'Not sent: copied from the development database', updated_at = (now() AT TIME ZONE 'UTC')
 WHERE channel <> 'in_app' AND status IN ('pending', 'awaiting_digest');

-- 6. Development's payout setting: sending back to the default, which in production (staging included) is OFF for payouts,
--    withdrawals and commissions. The super admin turns it on in admin-web when staging should send sandbox transfers.
UPDATE payout_settings SET sending_enabled = NULL, updated_at = (now() AT TIME ZONE 'UTC') WHERE sending_enabled IS NOT NULL;

-- What is left, for the record. Every line but the last should be 0; the last counts payouts, withdrawals and commissions that wait,
-- unsent, while sending is off.
SELECT 'notifications still to send' AS what, count(*) AS n FROM notifications WHERE channel <> 'in_app' AND status IN ('pending', 'awaiting_digest')
UNION ALL SELECT 'digests still to send', count(*) FROM notification_digests WHERE status = 'pending'
UNION ALL SELECT 'live admin invitations', count(*) FROM admin_invitations WHERE used_at IS NULL AND revoked_at IS NULL
UNION ALL SELECT 'live preview links', count(*) FROM package_preview_links WHERE revoked_at IS NULL AND expires_at > (now() AT TIME ZONE 'UTC')
UNION ALL SELECT 'payout sending set explicitly', count(*) FROM payout_settings WHERE sending_enabled IS NOT NULL
UNION ALL SELECT 'outbound payments queued', count(*) FROM payment_transactions WHERE direction = 'outbound' AND status = 'pending';

COMMIT;
