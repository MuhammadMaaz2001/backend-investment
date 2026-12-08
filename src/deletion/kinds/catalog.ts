import { NotFoundError } from "../../errors/AppError";
import { blockIf, type DeletionBlocker, type DeletionKindDefinition } from "../types";

/** An SPV never used: no category belongs to it (nothing else names an SPV; the ledger has no SPV accounts). No related rows, no files. */
export const spvDeletion: DeletionKindDefinition = {
  async lock(tx, id) {
    // Blocks a category being created under it meanwhile (its FK takes KEY SHARE on this row).
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM spvs WHERE id = ${id}::uuid FOR UPDATE`;
    if (rows.length === 0) throw new NotFoundError("SPV");
  },

  async inspect(db, id) {
    const spv = await db.spv.findUnique({ where: { id }, select: { name: true, jurisdiction: true } });
    if (!spv) throw new NotFoundError("SPV");
    const blockers: DeletionBlocker[] = [];
    blockIf(blockers, await db.category.count({ where: { spvId: id } }), "SPV_HAS_CATEGORIES", "Categories belong to this SPV, so it cannot be deleted. Deactivate it instead.");
    return { subject: { name: spv.name, jurisdiction: spv.jurisdiction }, blockers, willDelete: {}, files: { keys: [], prefixes: [] } };
  },

  async remove(tx, id) {
    await tx.spv.delete({ where: { id } });
  },
};

/**
 * A category never used: no package allocation, investment allocation, ledger account or ledger correction names it, and no gallery, site or
 * asset is grouped under it. No related rows, no files.
 */
export const categoryDeletion: DeletionKindDefinition = {
  async lock(tx, id) {
    // Blocks an allocation, gallery, site or asset naming it meanwhile (their FKs take KEY SHARE on this row).
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM categories WHERE id = ${id}::uuid FOR UPDATE`;
    if (rows.length === 0) throw new NotFoundError("Category");
  },

  async inspect(db, id) {
    const category = await db.category.findUnique({ where: { id }, select: { name: true, spvId: true } });
    if (!category) throw new NotFoundError("Category");
    const [packageAllocations, investmentAllocations, ledgerAccounts, corrections, galleries, sites, assets] = await Promise.all([
      db.packageAllocation.count({ where: { categoryId: id } }),
      db.investmentAllocation.count({ where: { categoryId: id } }),
      db.ledgerAccount.count({ where: { ownerType: "category", ownerId: id } }),
      db.ledgerCorrection.count({ where: { OR: [{ debitOwnerType: "category", debitOwnerId: id }, { creditOwnerType: "category", creditOwnerId: id }] } }),
      db.packageGallery.count({ where: { categoryId: id } }),
      db.site.count({ where: { categoryId: id } }),
      db.asset.count({ where: { categoryId: id } }),
    ]);
    const blockers: DeletionBlocker[] = [];
    blockIf(blockers, packageAllocations, "CATEGORY_IN_PACKAGES", "Packages allocate capital to this category, so it cannot be deleted. Deactivate it instead.");
    blockIf(blockers, investmentAllocations, "CATEGORY_IN_INVESTMENTS", "Investments hold capital in this category, so it cannot be deleted. Deactivate it instead.");
    blockIf(blockers, ledgerAccounts, "CATEGORY_IN_LEDGER", "This category has accounts in the ledger, so it cannot be deleted. Deactivate it instead.");
    blockIf(blockers, corrections, "CATEGORY_IN_CORRECTIONS", "A manual ledger correction names this category, so it cannot be deleted.");
    blockIf(blockers, galleries, "CATEGORY_IN_GALLERIES", "A package gallery is grouped under this category, so it cannot be deleted.");
    blockIf(blockers, sites + assets, "CATEGORY_HAS_ASSETS", "Sites or assets are recorded under this category, so it cannot be deleted.");
    return { subject: { name: category.name, spvId: category.spvId }, blockers, willDelete: {}, files: { keys: [], prefixes: [] } };
  },

  async remove(tx, id) {
    await tx.category.delete({ where: { id } });
  },
};
