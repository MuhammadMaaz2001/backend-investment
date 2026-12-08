-- An investor's RFID (BX-RFID-xxxxxx): one per investor, assigned at their first activation.
-- Unique, immutable once set, and never reused (investors are never deleted outside dev cleanup).
-- Hand-written: the partial rule below (a CHECK and a trigger) has no Prisma schema DSL form.

ALTER TABLE "investor_profiles" ADD COLUMN "investor_rfid" TEXT;

CREATE UNIQUE INDEX "investor_profiles_investor_rfid_key" ON "investor_profiles"("investor_rfid");

-- Six digits, leading zeros allowed. NULL until the investor's first activation.
ALTER TABLE "investor_profiles" ADD CONSTRAINT "investor_profiles_investor_rfid_format"
  CHECK ("investor_rfid" IS NULL OR "investor_rfid" ~ '^BX-RFID-[0-9]{6}$');

-- Once set, it can never change, whatever wrote the update.
CREATE FUNCTION investor_rfid_immutable() RETURNS trigger AS $$
BEGIN
  IF OLD.investor_rfid IS NOT NULL AND NEW.investor_rfid IS DISTINCT FROM OLD.investor_rfid THEN
    RAISE EXCEPTION 'An investor RFID cannot be changed once it has been assigned';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER investor_rfid_immutable
  BEFORE UPDATE OF investor_rfid ON "investor_profiles"
  FOR EACH ROW EXECUTE FUNCTION investor_rfid_immutable();
