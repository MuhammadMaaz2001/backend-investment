-- Statements (Slice 4, 6.5). Prisma's schema has no syntax for the CHECK constraints or the trigger below, so they
-- exist only here (schema.prisma points at this file).

-- Nothing has ever written statements (the table has been unused since the first migration); refuse to reshape it
-- if something has, because the new columns are NOT NULL.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "statements") THEN
    RAISE EXCEPTION 'statements already holds rows; this migration reshapes it and expects none';
  END IF;
END $$;

ALTER TABLE "statements"
  DROP COLUMN "url",
  -- The private object (a random key, never derived from any id) and the SHA-256 of exactly the bytes stored there.
  ADD COLUMN "file_key" TEXT NOT NULL,
  ADD COLUMN "content_hash" TEXT NOT NULL,
  -- The investment an advice or an investment-scoped statement is about; null for a statement across all of them.
  ADD COLUMN "investment_id" UUID,
  -- The payout a payout advice is for. Unique: a payout has at most one advice, whoever generates it and however often.
  ADD COLUMN "payout_id" UUID;

ALTER TABLE "statements" ADD CONSTRAINT "statements_investment_id_fkey" FOREIGN KEY ("investment_id") REFERENCES "investments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "statements" ADD CONSTRAINT "statements_payout_id_fkey" FOREIGN KEY ("payout_id") REFERENCES "payouts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE UNIQUE INDEX "statements_payout_id_key" ON "statements"("payout_id");
CREATE INDEX "statements_investor_id_generated_at_idx" ON "statements"("investor_id", "generated_at" DESC);
CREATE INDEX "statements_investment_id_idx" ON "statements"("investment_id");

-- An advice names its payout and nothing else does.
ALTER TABLE "statements" ADD CONSTRAINT "statements_advice_payout_chk"
  CHECK (("kind" = 'payout_advice') = ("payout_id" IS NOT NULL));
-- Every statement says which days it covers, and they are in order.
ALTER TABLE "statements" ADD CONSTRAINT "statements_period_chk"
  CHECK ("period_start" IS NOT NULL AND "period_end" IS NOT NULL AND "period_start" <= "period_end");

-- A statement is evidence of what was shown: once written it is never changed (a new one is generated instead).
CREATE FUNCTION "statements_refuse_update"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'statements are never changed once written';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "statements_no_update" BEFORE UPDATE ON "statements" FOR EACH ROW EXECUTE FUNCTION "statements_refuse_update"();
