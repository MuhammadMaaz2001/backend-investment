-- Session revocation, the admin lifecycle and MFA recovery codes. Prisma's schema has no syntax for the partial unique index
-- below, so it exists only here (schema.prisma points at this file).

ALTER TABLE "users"
  -- Bumped to end every session at once. Access tokens carry the value they were issued with; refresh tokens record it too.
  ADD COLUMN "token_version" INTEGER NOT NULL DEFAULT 0,
  -- An admin's name (admins have no investor profile). Null for everyone who has never been given one.
  ADD COLUMN "display_name" TEXT,
  ADD COLUMN "last_sign_in_at" TIMESTAMP(3),
  -- True for an invited admin who has not yet set a password. The stored password is then the hash of a random value nobody
  -- knows. Cleared when the set-password link is used.
  ADD COLUMN "password_pending" BOOLEAN NOT NULL DEFAULT false;

-- Set-password links. Only the SHA-256 of the token is stored.
CREATE TABLE "admin_invitations" (
  "id"         UUID         NOT NULL,
  "user_id"    UUID         NOT NULL,
  "token_hash" TEXT         NOT NULL,
  "created_by" UUID,
  "created_at" TIMESTAMP(3) NOT NULL,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "used_at"    TIMESTAMP(3),
  "revoked_at" TIMESTAMP(3),
  CONSTRAINT "admin_invitations_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "admin_invitations" ADD CONSTRAINT "admin_invitations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "admin_invitations" ADD CONSTRAINT "admin_invitations_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE UNIQUE INDEX "admin_invitations_token_hash_key" ON "admin_invitations" ("token_hash");
CREATE INDEX "admin_invitations_user_id_idx" ON "admin_invitations" ("user_id");
-- At most one live link per admin, so a re-invite must retire the old one in the same transaction.
CREATE UNIQUE INDEX "admin_invitations_one_live_per_user_key" ON "admin_invitations" ("user_id") WHERE "used_at" IS NULL AND "revoked_at" IS NULL;

-- One-time MFA recovery codes. Only a keyed hash of each code is stored; a code is used by setting used_at.
CREATE TABLE "mfa_recovery_codes" (
  "id"         UUID         NOT NULL,
  "user_id"    UUID         NOT NULL,
  "code_hash"  TEXT         NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL,
  "used_at"    TIMESTAMP(3),
  CONSTRAINT "mfa_recovery_codes_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "mfa_recovery_codes" ADD CONSTRAINT "mfa_recovery_codes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE UNIQUE INDEX "mfa_recovery_codes_user_id_code_hash_key" ON "mfa_recovery_codes" ("user_id", "code_hash");
