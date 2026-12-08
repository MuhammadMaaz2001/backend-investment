import { prisma } from "../src/lib/prisma";
import { ROLES } from "../src/config/constants";
import { Jurisdiction } from "../src/generated/prisma/client";
import { seedDefaultTiers } from "../src/commissions/seedTiers";

const ROLE_LABELS: Record<(typeof ROLES)[number], string> = {
  investor: "Investor",
  premium_investor: "Premium Investor",
  agent: "Agent",
  admin: "Admin",
  finance_admin: "Finance Admin",
  compliance_admin: "Compliance Admin",
  super_admin: "Super Admin",
};

// Fixed, pre-existing reference data (Slice 2 build spec) — not admin-manageable, no
// SPV-creation endpoint exists on purpose. One SPV per Jurisdiction enum value. Names are
// placeholders (the actual legal entity names weren't available in this repo — the DBML
// reference doc this data set is drawn from isn't checked in here); update in place via this
// seed file if the real names are confirmed later, categories/packages reference spvId, not
// the name, so changing it here is non-breaking.
const SPVS: { jurisdiction: Jurisdiction; name: string }[] = [
  { jurisdiction: Jurisdiction.UK, name: "Alpha Holdings Ltd" },
  { jurisdiction: Jurisdiction.Pakistan, name: "Beta Holdings (Pvt) Ltd" },
  { jurisdiction: Jurisdiction.UAE, name: "Gamma Holdings FZE" },
  { jurisdiction: Jurisdiction.Kenya, name: "Delta Holdings Ltd" },
];

async function main() {
  for (const key of ROLES) {
    await prisma.role.upsert({
      where: { key },
      update: { label: ROLE_LABELS[key] },
      create: { key, label: ROLE_LABELS[key] },
    });
  }

  // Spv has no unique column besides `id` (randomly generated, not deterministic), so a real
  // Prisma `upsert` isn't possible here — find-then-create/update by jurisdiction instead,
  // same re-run-safe effect.
  for (const spv of SPVS) {
    const existing = await prisma.spv.findFirst({ where: { jurisdiction: spv.jurisdiction } });
    if (existing) {
      await prisma.spv.update({ where: { id: existing.id }, data: { name: spv.name } });
    } else {
      await prisma.spv.create({ data: { jurisdiction: spv.jurisdiction, name: spv.name, active: true } });
    }
  }

  // The five default agent commission tiers (Slice 6), only when there are none: a tier the super admin has edited is never put back.
  await seedDefaultTiers(prisma);
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (err) => {
    console.error(err);
    await prisma.$disconnect();
    process.exit(1);
  });
