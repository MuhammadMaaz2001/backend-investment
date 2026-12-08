-- Receiving bank details now change immediately (a super_admin's change takes effect at once,
-- audited and emailed to every admin) instead of going through a second super_admin's approval.
-- See CLAUDE.md's bank-details entry. Hand-written for the same reason as every other migration
-- in this project (no TTY for `prisma migrate dev`, and its diff would drop+add a renamed
-- column and lose the data).

-- 1. "Who made this version current". Was proposed_by, when a second person approved; that
--    person is now the only actor, so the column is renamed rather than replaced (keeps every
--    existing row's value). approved_by and approval_request_id stay, nullable, as history for
--    the versions that were approved by a second super_admin.
ALTER TABLE "bank_details" RENAME COLUMN "proposed_by" TO "changed_by";

-- 2. The reason given for the change, kept on the version itself so the history reads without
--    having to open the audit log. Backfilled for existing versions from the approval request
--    that created them (its remarks held the maker's stated reason).
ALTER TABLE "bank_details" ADD COLUMN "reason" TEXT;
UPDATE "bank_details" b
SET "reason" = a."remarks"
FROM "approval_requests" a
WHERE a."id" = b."approval_request_id";

-- 3. The rest of the bank's postal address. All nullable: existing versions have none of these
--    on record, and state/province and postal code don't apply to every country.
ALTER TABLE "bank_details"
  ADD COLUMN "city" TEXT,
  ADD COLUMN "state_province" TEXT,
  ADD COLUMN "postal_code" TEXT,
  ADD COLUMN "country" VARCHAR(2);

-- 4. A change proposed under the old rules and still waiting for a second super_admin can never
--    be decided now (the action is no longer registered), so it would sit in every approver's
--    queue forever. Close it as rejected, with an audit entry saying why. Its own payload and
--    remarks are left exactly as they were. Nothing else about approval requests is touched.
WITH closed AS (
  UPDATE "approval_requests"
  SET "status" = 'rejected', "decided_at" = now()
  WHERE "entity_type" = 'bank_details' AND "status" = 'pending'
  RETURNING "id", "entity_id"
)
INSERT INTO "audit_logs" ("id", "actor", "action", "entity", "entity_id", "details", "created_at")
SELECT
  gen_random_uuid(),
  '00000000-0000-0000-0000-000000000001'::uuid,
  'approval_closed_action_removed',
  'bank_details',
  "entity_id",
  json_build_object(
    'requestId', "id",
    'reason', 'Bank details no longer need a second approval, so this pending request was closed without being applied.'
  )::text,
  now()
FROM closed;
