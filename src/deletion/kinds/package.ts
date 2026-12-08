import { NotFoundError } from "../../errors/AppError";
import { blockIf, nonZero, type DeletionBlocker, type DeletionKindDefinition, type Tx } from "../types";

/**
 * A draft package nobody has invested in. "Draft" is not enough on its own: a package's status can be set freely, so a draft that was ever
 * published has versions (investor-visible history, never deleted). Its stored files all live under `packages/{id}/`, swept whole.
 */
export const packageDeletion: DeletionKindDefinition = {
  async lock(tx, id) {
    // FOR UPDATE also waits for (and then blocks) a publish, which takes FOR NO KEY UPDATE, and any insert naming the package (its FK takes KEY SHARE).
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM packages WHERE id = ${id}::uuid FOR UPDATE`;
    if (rows.length === 0) throw new NotFoundError("Package");
  },

  async inspect(db: Tx, id: string) {
    const pkg = await db.package.findUnique({ where: { id }, select: { name: true, status: true } });
    if (!pkg) throw new NotFoundError("Package");
    const [
      investments,
      versions,
      notes,
      publishedUpdates,
      profitPeriods,
      pools,
      maturityRequests,
      tickets,
      performanceYears,
      ledgerAccounts,
      approvals,
    ] = await Promise.all([
      db.investment.count({ where: { packageId: id } }),
      db.packageVersion.count({ where: { packageId: id } }),
      db.packageInternalNote.count({ where: { packageId: id } }),
      db.packageUpdate.count({ where: { packageId: id, status: "published" } }),
      db.profitPeriod.count({ where: { packageId: id } }),
      db.investmentPool.count({ where: { packageId: id } }),
      db.maturityRequest.count({ where: { OR: [{ requestedPackageId: id }, { planPackageId: id }] } }),
      db.supportTicket.count({ where: { packageId: id } }),
      db.packagePerformanceYear.count({ where: { packageId: id } }),
      db.ledgerAccount.count({ where: { ownerType: "package", ownerId: id } }),
      db.approvalRequest.count({ where: { entityId: id } }),
    ]);

    const blockers: DeletionBlocker[] = [];
    if (pkg.status !== "draft") blockers.push({ code: "PACKAGE_NOT_DRAFT", message: "Only a draft package can be deleted. Archive a published or archived package instead." });
    blockIf(blockers, investments, "PACKAGE_HAS_INVESTMENTS", "Investors have started or made investments in this package, so it cannot be deleted. Archive it instead.");
    blockIf(blockers, versions, "PACKAGE_WAS_PUBLISHED", "This package was published at some point, and its published versions are kept for good. Archive it instead.");
    blockIf(blockers, notes, "PACKAGE_HAS_NOTES", "This package has internal notes, which are never deleted. Archive it instead.");
    blockIf(blockers, publishedUpdates, "PACKAGE_HAS_PUBLISHED_UPDATES", "This package has published updates, which are never deleted. Archive it instead.");
    blockIf(blockers, profitPeriods, "PACKAGE_HAS_PROFIT_PERIODS", "Profit periods have been entered for this package, so it cannot be deleted.");
    blockIf(blockers, pools, "PACKAGE_HAS_POOLS", "Investment pools have been formed for this package, so it cannot be deleted.");
    blockIf(blockers, maturityRequests, "PACKAGE_IN_MATURITY_PLANS", "An investor's maturity plan names this package, so it cannot be deleted.");
    blockIf(blockers, tickets, "PACKAGE_HAS_SUPPORT_TICKETS", "A support request is about this package, so it cannot be deleted.");
    blockIf(blockers, performanceYears, "PACKAGE_HAS_PERFORMANCE", "Historical performance has been worked out for this package, so it cannot be deleted.");
    blockIf(blockers, ledgerAccounts, "PACKAGE_IN_LEDGER", "This package has accounts in the ledger, so it cannot be deleted.");
    blockIf(blockers, approvals, "PACKAGE_HAS_APPROVALS", "An approval request concerns this package, so it cannot be deleted.");

    const [roiTiers, allocations, galleries, media, keyInfo, resources, documents, sections, faqs, draftUpdates, updateImages, previewLinks, bankDetails, assetLinks, agreementTemplate] = await Promise.all([
      db.packageRoiTier.count({ where: { packageId: id } }),
      db.packageAllocation.count({ where: { packageId: id } }),
      db.packageGallery.count({ where: { packageId: id } }),
      db.packageMedia.count({ where: { packageId: id } }),
      db.packageKeyInfo.count({ where: { packageId: id } }),
      db.packageResource.count({ where: { packageId: id } }),
      db.packageDocument.count({ where: { packageId: id } }),
      db.packageSection.count({ where: { packageId: id } }),
      db.packageFaq.count({ where: { packageId: id } }),
      db.packageUpdate.count({ where: { packageId: id, status: "draft" } }),
      db.packageUpdateImage.count({ where: { update: { packageId: id, status: "draft" } } }),
      db.packagePreviewLink.count({ where: { packageId: id } }),
      db.packageBankDetails.count({ where: { packageId: id } }),
      db.assetPackageLink.count({ where: { packageId: id } }),
      db.packageAgreementTemplate.count({ where: { packageId: id } }),
    ]);

    return {
      subject: { name: pkg.name, status: pkg.status },
      blockers,
      willDelete: nonZero({ roiTiers, allocations, galleries, media, keyInfo, resources, documents, sections, faqs, draftUpdates, updateImages, previewLinks, bankDetails, assetLinks, agreementTemplate }),
      files: { keys: [], prefixes: [`packages/${id}/`] },
    };
  },

  async remove(tx, id) {
    // A draft update's images cascade with it; the trigger lets a draft update be deleted, never a published one (there are none here).
    await tx.packageUpdate.deleteMany({ where: { packageId: id } });
    await tx.packagePreviewLink.deleteMany({ where: { packageId: id } });
    await tx.packageFaq.deleteMany({ where: { packageId: id } });
    await tx.packageSection.deleteMany({ where: { packageId: id } });
    await tx.packageDocument.deleteMany({ where: { packageId: id } });
    await tx.packageResource.deleteMany({ where: { packageId: id } });
    await tx.packageKeyInfo.deleteMany({ where: { packageId: id } });
    await tx.packageMedia.deleteMany({ where: { packageId: id } });
    await tx.packageGallery.deleteMany({ where: { packageId: id } });
    await tx.packageAllocation.deleteMany({ where: { packageId: id } });
    await tx.packageRoiTier.deleteMany({ where: { packageId: id } });
    await tx.packageBankDetails.deleteMany({ where: { packageId: id } });
    await tx.assetPackageLink.deleteMany({ where: { packageId: id } });
    await tx.packageAgreementTemplate.deleteMany({ where: { packageId: id } });
    await tx.package.delete({ where: { id } });
  },
};
