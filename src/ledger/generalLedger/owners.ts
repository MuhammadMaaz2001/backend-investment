import type { LedgerOwnerType, Prisma } from "../../generated/prisma/client";
import { prisma } from "../../lib/prisma";
import { BRAND } from "../../config/brand";

/**
 * Who owns a ledger account, in words: an investor by name and RFID, a package, a category, an agent by name and code, or the company. One query per
 * owner type however many accounts. Never an email, a bank detail or an identity number. Used by the general-ledger reads and the ledger export.
 */

type Db = Prisma.TransactionClient | typeof prisma;

export type OwnerLinkKind = "investor" | "package" | "category" | "agent";

export interface OwnerRef {
  type: LedgerOwnerType;
  id: string;
  /** The investor's, package's, category's or agent's name; "the company" for the platform. */
  name: string;
  rfid: string | null;
  agentCode: string | null;
  /** The name as one line: "Chika Obi (BX-RFID-123456)", "Ngozi Eze (BXA-92UV8V)". */
  label: string;
  /** The admin screen this owner has, or null (the company; a package or category for a viewer whose role cannot open it). */
  link: { kind: OwnerLinkKind; id: string } | null;
}

/** Package and category pages are for admin | super_admin only (a finance admin sees the name without a link). */
const CATALOG_ROLES: readonly string[] = ["admin", "super_admin"];

export const ownerKey = (type: LedgerOwnerType, id: string) => `${type}:${id}`;

export async function resolveOwners(db: Db, owners: { ownerType: LedgerOwnerType; ownerId: string }[], viewerRoles: readonly string[] = []): Promise<Map<string, OwnerRef>> {
  const idsOf = (type: LedgerOwnerType) => [...new Set(owners.filter((o) => o.ownerType === type).map((o) => o.ownerId))];
  const none = Promise.resolve([]);
  const investorIds = idsOf("investor");
  const packageIds = idsOf("package");
  const categoryIds = idsOf("category");
  const agentIds = idsOf("agent");
  const [investors, packages, categories, agents] = await Promise.all([
    investorIds.length ? db.investorProfile.findMany({ where: { id: { in: investorIds } }, select: { id: true, fullName: true, investorRfid: true } }) : none,
    packageIds.length ? db.package.findMany({ where: { id: { in: packageIds } }, select: { id: true, name: true } }) : none,
    categoryIds.length ? db.category.findMany({ where: { id: { in: categoryIds } }, select: { id: true, name: true } }) : none,
    agentIds.length ? db.agentProfile.findMany({ where: { id: { in: agentIds } }, select: { id: true, agentCode: true, user: { select: { displayName: true } } } }) : none,
  ]);
  const catalogLinks = viewerRoles.some((r) => CATALOG_ROLES.includes(r));

  const out = new Map<string, OwnerRef>();
  const base = (type: LedgerOwnerType, id: string) => ({ type, id, rfid: null, agentCode: null });
  for (const i of investors) {
    out.set(ownerKey("investor", i.id), { ...base("investor", i.id), name: i.fullName, rfid: i.investorRfid, label: i.investorRfid ? `${i.fullName} (${i.investorRfid})` : i.fullName, link: { kind: "investor", id: i.id } });
  }
  for (const p of packages) out.set(ownerKey("package", p.id), { ...base("package", p.id), name: p.name, label: p.name, link: catalogLinks ? { kind: "package", id: p.id } : null });
  for (const c of categories) out.set(ownerKey("category", c.id), { ...base("category", c.id), name: c.name, label: c.name, link: catalogLinks ? { kind: "category", id: c.id } : null });
  for (const a of agents) {
    const name = a.user.displayName ?? a.agentCode;
    out.set(ownerKey("agent", a.id), { ...base("agent", a.id), name, agentCode: a.agentCode, label: a.user.displayName ? `${a.user.displayName} (${a.agentCode})` : a.agentCode, link: { kind: "agent", id: a.id } });
  }
  for (const o of owners) {
    const key = ownerKey(o.ownerType, o.ownerId);
    if (out.has(key)) continue;
    const name = o.ownerType === "platform" ? BRAND.companyLabel : `Unknown ${o.ownerType}`;
    out.set(key, { ...base(o.ownerType, o.ownerId), name, label: name, link: null });
  }
  return out;
}
