-- Three generated investor documents (master spec 5.3): the investment confirmation (kind investment_certificate), the withdrawal
-- confirmation and the signing certificate. A new enum value can't be used in the transaction that adds it, so the values come
-- first, in a migration of their own.
ALTER TYPE "StatementKind" ADD VALUE 'investment_certificate';
ALTER TYPE "StatementKind" ADD VALUE 'withdrawal_confirmation';
ALTER TYPE "StatementKind" ADD VALUE 'signing_certificate';
