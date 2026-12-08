import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { announceBatch } from "../../src/statements/batches";
import { getOpenApiDocument } from "../helpers/openapi";
import {
  activeInvestor,
  approveRequest,
  batchApi,
  createAdminWith,
  documentsOf,
  isoDay,
  pendingRequest,
  publishedBatch,
} from "../factories/statements";

// GET /documents tells the investor app whether a monthly statement is a correction, and the day the statement it replaces was issued, so the app
// never has to read the title for it. The day is the one the PDF prints ("It replaces the one issued on ...") and the one the replaced statement
// was listed with: its batch's publication day.

type Doc = { kind: string; id: string; title: string; date: string; corrected: boolean; replacesIssuedOn: string | null };
const docsOf = async (userId: string) => (await documentsOf(userId)).body.documents as Doc[];

/** Dates a published batch earlier than today (its row is frozen by trigger once approved, so the test steps round it), so the days can be told apart. */
async function backdatePublication(batchId: string, day: string) {
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
    await tx.$executeRaw`UPDATE statement_batches SET published_at = ${new Date(`${day}T09:00:00Z`)} WHERE id = ${batchId}::uuid`;
  });
}

/** Raises a correction of one statement, has a second admin approve it, and tells the investor. */
async function correctAndPublish(statementId: string, reason: string) {
  const made = await batchApi.correct(await createAdminWith(["admin"]), [{ statementId, reason }]);
  if (made.status !== 201) throw new Error(`correction refused: ${made.status} ${JSON.stringify(made.body)}`);
  const res = await approveRequest(await createAdminWith(["admin"]), (await pendingRequest(made.body.batch.id)).id);
  if (res.status !== 200) throw new Error(`approval failed: ${res.status}`);
  await announceBatch(made.body.batch.id);
  return made.body.batch.id as string;
}

describe("a monthly statement in Documents says whether it is a correction", () => {
  it("an original is not corrected and replaces nothing; once corrected, the correction says so and names the day the original was issued", async () => {
    const a = await activeInvestor({ fullName: "Amara Okafor" });
    const { batch } = await publishedBatch();
    await backdatePublication(batch.id, "2026-09-01");
    const v1 = await prisma.statement.findFirstOrThrow({ where: { batchId: batch.id } });

    let [doc] = (await docsOf(a.user.id)).filter((d) => d.kind === "monthly_statement");
    expect(doc).toMatchObject({ id: v1.id, date: "2026-09-01", corrected: false, replacesIssuedOn: null });

    // A correction waiting for approval changes nothing the investor sees.
    const made = await batchApi.correct(await createAdminWith(["admin"]), [{ statementId: v1.id, reason: "Capital held left out a refund" }]);
    expect(made.status).toBe(201);
    [doc] = (await docsOf(a.user.id)).filter((d) => d.kind === "monthly_statement");
    expect(doc).toMatchObject({ id: v1.id, corrected: false, replacesIssuedOn: null });

    expect((await approveRequest(await createAdminWith(["admin"]), (await pendingRequest(made.body.batch.id)).id)).status).toBe(200);
    await announceBatch(made.body.batch.id);
    const v2 = await prisma.statement.findFirstOrThrow({ where: { supersedesId: v1.id }, include: { batch: true } });

    const monthly = (await docsOf(a.user.id)).filter((d) => d.kind === "monthly_statement");
    expect(monthly).toHaveLength(1);
    expect(monthly[0]).toMatchObject({ id: v2.id, corrected: true, replacesIssuedOn: "2026-09-01", date: isoDay(v2.batch!.publishedAt!) });
  });

  it("a correction of a correction names the day of the statement it replaces, not the first one", async () => {
    const a = await activeInvestor();
    const { batch } = await publishedBatch();
    await backdatePublication(batch.id, "2026-08-03");
    const v1 = await prisma.statement.findFirstOrThrow({ where: { batchId: batch.id } });

    const firstCorrection = await correctAndPublish(v1.id, "First correction");
    await backdatePublication(firstCorrection, "2026-09-10");
    const v2 = await prisma.statement.findFirstOrThrow({ where: { supersedesId: v1.id } });
    await correctAndPublish(v2.id, "Second correction");
    const v3 = await prisma.statement.findFirstOrThrow({ where: { supersedesId: v2.id } });

    const monthly = (await docsOf(a.user.id)).filter((d) => d.kind === "monthly_statement");
    expect(monthly).toEqual([expect.objectContaining({ id: v3.id, corrected: true, replacesIssuedOn: "2026-09-10" })]);
  });

  it("every other document carries corrected false and no replaced day, and another investor sees none of it", async () => {
    const a = await activeInvestor();
    const other = await activeInvestor({ fullName: "Kofi Mensah" });
    const { batch } = await publishedBatch();
    const v1 = await prisma.statement.findFirstOrThrow({ where: { batchId: batch.id, investorId: a.investorProfile.id } });
    await correctAndPublish(v1.id, "A correction for one investor only");
    const v2 = await prisma.statement.findFirstOrThrow({ where: { supersedesId: v1.id } });

    // An account statement of their own, so a document of another kind is listed beside the monthly one.
    await prisma.statement.create({ data: { investorId: a.investorProfile.id, kind: "transaction_ledger", periodStart: new Date("2026-01-01T00:00:00Z"), periodEnd: new Date("2026-01-31T00:00:00Z"), fileKey: "statements/x.pdf", contentHash: "0".repeat(64), generatedAt: new Date() } });

    const mine = await docsOf(a.user.id);
    expect(mine.some((d) => d.kind === "statement")).toBe(true);
    for (const d of mine.filter((d) => d.kind !== "monthly_statement")) expect(d).toMatchObject({ corrected: false, replacesIssuedOn: null });

    const theirs = await docsOf(other.user.id);
    expect(theirs.map((d) => d.id)).not.toContain(v2.id);
    expect(theirs.map((d) => d.id)).not.toContain(v1.id);
    const theirMonthly = theirs.filter((d) => d.kind === "monthly_statement");
    expect(theirMonthly).toHaveLength(1);
    expect(theirMonthly[0]).toMatchObject({ corrected: false, replacesIssuedOn: null });
  });

  it("the contract declares both fields on every document", async () => {
    const { body } = await getOpenApiDocument();
    const resolve = (schema: any): any => (schema?.$ref ? resolve(body.components.schemas[schema.$ref.split("/").pop()]) : schema);
    const response = resolve(body.paths["/documents"].get.responses["200"].content["application/json"].schema);
    const item = resolve(resolve(response.properties.documents).items);
    expect(item.required).toEqual(expect.arrayContaining(["corrected", "replacesIssuedOn"]));
    expect(resolve(item.properties.corrected).type).toBe("boolean");
  });
});
