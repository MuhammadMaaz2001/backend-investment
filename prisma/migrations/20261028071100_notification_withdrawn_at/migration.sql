-- A bell entry taken back because what it announced was retracted: kept for the record, hidden from the bell
-- and the unread count.
ALTER TABLE "notifications" ADD COLUMN "withdrawn_at" TIMESTAMP(3);

-- The unread count leaves withdrawn entries out, so its partial index does too.
DROP INDEX "notifications_in_app_unread_idx";
CREATE INDEX "notifications_in_app_unread_idx" ON "notifications" ("user_id")
  WHERE "channel" = 'in_app' AND "read" = false AND "withdrawn_at" IS NULL;

-- Older project-update notices name only the project. Add the update they announced, where exactly one update of
-- that project was published in the 5 seconds up to the notice (the publish and the notice share one transaction).
-- A notice that matches none, or more than one, keeps its payload as it is and is never withdrawn.
UPDATE "notifications" n
SET "payload" = n."payload" || jsonb_build_object('updateId', u."id")
FROM "site_updates" u
WHERE n."type" = 'category.project_update_published'
  AND NOT (n."payload" ? 'updateId')
  AND u."site_id"::text = n."payload"->>'projectId'
  AND u."published_at" BETWEEN n."created_at" - interval '5 seconds' AND n."created_at"
  AND (
    SELECT count(*) FROM "site_updates" u2
    WHERE u2."site_id" = u."site_id"
      AND u2."published_at" BETWEEN n."created_at" - interval '5 seconds' AND n."created_at"
  ) = 1;

-- Updates retracted before this change leave the bell too (columns are UTC).
UPDATE "notifications" n
SET "withdrawn_at" = (now() AT TIME ZONE 'UTC')
FROM "site_updates" u
WHERE n."type" = 'category.project_update_published'
  AND n."withdrawn_at" IS NULL
  AND u."id"::text = n."payload"->>'updateId'
  AND u."status" = 'retracted';
