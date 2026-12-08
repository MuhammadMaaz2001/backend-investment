-- An email address is one spelling per account, and there is exactly one super admin.
--
-- 1. users.email is stored trimmed and lower-case (the application normalises it on every path, lib/email.ts). Existing
--    rows are normalised first; the unique index on lower(email) then refuses two accounts that differ only by case, and the
--    CHECK refuses a row that is not already in the one spelling. If two existing accounts collide once normalised, the
--    CREATE UNIQUE INDEX below fails and nothing is changed: resolve them by hand first.
UPDATE "users" SET "email" = lower(btrim("email")) WHERE "email" <> lower(btrim("email"));

CREATE UNIQUE INDEX "users_email_lower_key" ON "users" (lower("email"));

ALTER TABLE users ADD CONSTRAINT users_email_normalised_chk CHECK (email = lower(btrim(email)));

-- 2. Only one user_roles row may carry super_admin (the role is exempt from maker-checker, so a second holder would be a second
--    person who can act alone). users/roles.ts's assignRoles already refuses a second one; this is the database saying it too.
CREATE UNIQUE INDEX "user_roles_single_super_admin_key" ON "user_roles" ("role_key") WHERE "role_key" = 'super_admin';
