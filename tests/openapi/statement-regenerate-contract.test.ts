import { describe, expect, it } from "vitest";
import { prisma } from "../../src/lib/prisma";
import { getOpenApiDocument } from "../helpers/openapi";
import { activeInvestor, batchApi, builtBatch, createAdminWith, pendingRequest, rejectRequest } from "../factories/statements";

// Regenerating ONE investor's statement answers 200 with `outcome` beside the batch; regenerating the whole batch answers 202 with the batch alone.
// The contract must say both, or a generated client drops `outcome`.

describe("POST /admin/statement-batches/{id}/regenerate in the contract", () => {
  it("declares 200 with outcome (generated, failed, exists, closed) and the batch, and 202 with the batch", async () => {
    const { body } = await getOpenApiDocument();
    const resolve = (schema: any): any => (schema?.$ref ? resolve(body.components.schemas[schema.$ref.split("/").pop()]) : schema);
    const responses = body.paths["/admin/statement-batches/{id}/regenerate"].post.responses;

    const one = resolve(responses["200"].content["application/json"].schema);
    expect(one.required).toEqual(expect.arrayContaining(["outcome", "batch"]));
    expect([...resolve(one.properties.outcome).enum].sort()).toEqual(["closed", "exists", "failed", "generated"]);

    const whole = resolve(responses["202"].content["application/json"].schema);
    expect(whole.required).toEqual(["batch"]);
  });

  it("the real responses have that shape", async () => {
    const a = await activeInvestor();
    const batch = await builtBatch();
    await rejectRequest(await createAdminWith(["admin"]), (await pendingRequest(batch.id)).id);
    const admin = await createAdminWith(["admin"]);

    const one = await batchApi.regenerate(admin, batch.id, { investorId: a.investorProfile.id });
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ outcome: "generated", batch: { id: batch.id } });

    const whole = await batchApi.regenerate(admin, batch.id);
    expect(whole.status).toBe(202);
    expect(Object.keys(whole.body)).toEqual(["batch"]);
    expect((await prisma.statementBatch.findUniqueOrThrow({ where: { id: batch.id } })).status).toBe("building");
  });
});
