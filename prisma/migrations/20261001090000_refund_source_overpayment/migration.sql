-- A refund can now be raised against an overpayment's excess: the part of a deposit above the
-- committed amount that activation set aside in suspense (see CLAUDE.md's refunds entry). No data
-- migration — no existing refund has this source.
--
-- Must be its own migration/transaction — Postgres forbids using a newly-added enum value in the
-- same transaction that adds it, and the next migration's index refers to it. Written by hand, same
-- non-interactive-environment reason as every other migration in this project.
ALTER TYPE "RefundSource" ADD VALUE 'overpayment';
