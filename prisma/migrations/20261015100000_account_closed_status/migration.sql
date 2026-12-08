-- An account whose holder asked for it to be closed, and an administrator approved. It cannot sign in; nothing is deleted.
-- Postgres cannot use an enum value in the transaction that adds it, so it lives in its own file (as 20261012100000_payout_compliance_hold_enum does).
ALTER TYPE "UserStatus" ADD VALUE 'closed';
