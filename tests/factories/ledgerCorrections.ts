import { randomUUID } from "node:crypto";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { PLATFORM_LEDGER_OWNER_ID } from "../../src/config/constants";
import { createCategory } from "./catalog";
import { approveRequest, createAdminWith, type TestAdmin } from "./refunds";
import { postLedgerTransaction } from "../helpers/ledger";
import { storeSample } from "../helpers/uploads";

/** Helpers for the manual ledger correction tests (tests/ledger/corrections*.test.ts). */

export { approveRequest, createAdminWith, type TestAdmin };

export const PRESIGN = "/admin/ledger/corrections/document/presign";
export const CORRECTIONS = "/admin/ledger/corrections";

export const shareLeg = { ownerType: "platform", accountType: "bricketx_share" } as const;
export const categoryLeg = (categoryId: string) => ({ ownerType: "category", ownerId: categoryId, accountType: "category_allocation" }) as const;

/** A category with `amount` deployed into it: DR its allocation / CR the company's share, which keeps the reconciliation difference where it was. */
export async function deployedCategory(amount: string, name = `Category ${randomUUID().slice(0, 8)}`) {
  const category = await createCategory({ name });
  await postLedgerTransaction({
    idempotencyKey: `test:deploy:${randomUUID()}`,
    type: "test_deployment",
    sourceType: "manual",
    sourceId: randomUUID(),
    postings: [
      { ownerType: "category", ownerId: category.id, accountType: "category_allocation", direction: "debit", amount },
      { ownerType: "platform", ownerId: PLATFORM_LEDGER_OWNER_ID, accountType: "bricketx_share", direction: "credit", amount },
    ],
  });
  return category;
}

export async function balanceOf(ownerType: string, ownerId: string, accountType: string): Promise<string> {
  const row = await prisma.ledgerAccount.findFirst({ where: { ownerType: ownerType as never, ownerId, accountType: accountType as never } });
  return (row?.balance ?? 0).toString();
}
export const shareBalance = () => balanceOf("platform", PLATFORM_LEDGER_OWNER_ID, "bricketx_share");
export const categoryBalance = (categoryId: string) => balanceOf("category", categoryId, "category_allocation");

/** An uploaded, stored file in the admin's own folder, ready to be named in a request. */
export async function uploadedDocument(admin: TestAdmin, mime: "application/pdf" | "image/jpeg" | "image/png" = "application/pdf", fileName = "Instruction.pdf") {
  const res = await request(app).post(PRESIGN).set(admin.headers).send({ fileName, mimeType: mime, sizeBytes: 300 });
  if (res.status !== 200) throw new Error(`presign failed: ${res.status} ${JSON.stringify(res.body)}`);
  await storeSample(res.body.objectKey, mime);
  return { objectKey: res.body.objectKey as string, fileName };
}

/** A body that raises a correction: DR the category, CR the company's share (reduces the capital deployed in the category). */
export function correctionBody(parts: { debit: object; credit: object; document: object; amount?: string } & Record<string, unknown>) {
  return { amount: "250.00", reason: "The allocation was booked to the wrong category", ...parts };
}

export const raiseCorrection = (admin: { headers: object }, body: Record<string, unknown>) => request(app).post(CORRECTIONS).set(admin.headers as never).send(body);
export const previewCorrection = (admin: { headers: object }, body: Record<string, unknown>) => request(app).post(`${CORRECTIONS}/preview`).set(admin.headers as never).send(body);

/** Two categories with money in them and an admin ready to raise: the usual scenario. */
export async function scenario(options: { first?: string; second?: string } = {}) {
  const from = await deployedCategory(options.first ?? "1000.00", "Real Estate");
  const to = await deployedCategory(options.second ?? "400.00", "Agriculture");
  const maker = await createAdminWith(["finance_admin"]);
  const checker = await createAdminWith(["admin"]);
  /** Moves `amount` out of the first category into the second. */
  const body = async (extra: Record<string, unknown> = {}) => correctionBody({ debit: categoryLeg(to.id), credit: categoryLeg(from.id), document: await uploadedDocument(maker), ...extra });
  return { from, to, maker, checker, body };
}

/** A real approval request, for tests that write a ledger_corrections row directly (its approval_request_id must point at one by commit). */
export async function approvalRequestFor(adminId: string) {
  return prisma.approvalRequest.create({
    data: { entityType: "ledger_adjustment", entityId: randomUUID(), action: "post", maker: adminId, status: "pending", requiredApprovals: 1, approverRoles: ["admin"], createdAt: new Date() },
  });
}
