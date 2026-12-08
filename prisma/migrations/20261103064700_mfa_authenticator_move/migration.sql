-- Moving an admin's authenticator to a new phone: the new secret waits here, encrypted like two_factor_secret_enc,
-- until a code from the new phone confirms it. The live secret is untouched until then.
ALTER TABLE "users"
  ADD COLUMN "two_factor_pending_secret_enc" TEXT,
  ADD COLUMN "two_factor_pending_expires_at" TIMESTAMP(3);

ALTER TABLE "users"
  ADD CONSTRAINT "users_two_factor_pending_together"
  CHECK (("two_factor_pending_secret_enc" IS NULL) = ("two_factor_pending_expires_at" IS NULL));

ALTER TABLE "users"
  ADD CONSTRAINT "users_two_factor_pending_secret_enc_chk"
  CHECK ("two_factor_pending_secret_enc" IS NULL OR "two_factor_pending_secret_enc" LIKE 'bx1.%');
