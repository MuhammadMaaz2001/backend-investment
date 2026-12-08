-- A hold a compliance admin places by hand. Unlike the derived `compliance` reason (which clears itself at the next build),
-- this one stays until a compliance admin or the super admin releases it.
-- Postgres cannot use an enum value in the transaction that adds it, so it lives in its own file (as 20261010100000_statements_enums does).
ALTER TYPE "PayoutHoldReason" ADD VALUE 'compliance_hold';
