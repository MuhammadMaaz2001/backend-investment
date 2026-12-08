-- Email notifications (October 26 decision): two new outcomes for a notification row. Their own migration, as every new enum
-- value here, so the next migration and the app can use them.
-- skipped: deliberately not sent (the investor turned update emails off, a repeat within minutes, a daily cap, or a digest item no
--          longer waiting). awaiting_digest: an admin's work email held for their daily digest.
ALTER TYPE "NotificationStatus" ADD VALUE IF NOT EXISTS 'skipped';
ALTER TYPE "NotificationStatus" ADD VALUE IF NOT EXISTS 'awaiting_digest';
