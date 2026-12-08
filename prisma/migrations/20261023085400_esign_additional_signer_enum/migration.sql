-- Custom signer roles on agreement templates (status doc 7.7, Phase 3): the kind of a role the admin names themselves (guarantor, spouse...).
-- (Alone in its file: Postgres cannot use a new enum value in the transaction that adds it.)
ALTER TYPE "EsignRoleKey" ADD VALUE IF NOT EXISTS 'additional';
