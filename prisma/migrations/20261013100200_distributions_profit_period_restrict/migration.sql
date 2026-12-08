-- A distribution must keep its profit period: refuse to delete a period that has distributions (was SET NULL on a NOT NULL column).
ALTER TABLE "distributions" DROP CONSTRAINT "distributions_profit_period_id_fkey", ADD CONSTRAINT "distributions_profit_period_id_fkey" FOREIGN KEY ("profit_period_id") REFERENCES "profit_periods"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
