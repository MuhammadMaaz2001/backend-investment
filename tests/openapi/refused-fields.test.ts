import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { openApiDocument } from "../../src/openapi/document";
import { createUser } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { GB_ADDRESS, GB_BANK_DETAILS, gbChangeBody } from "../factories/bank";

// `legalName` and `currency` are refused on the bank-details requests. They used to be declared with
// z.never(), which the generated client typed as `any`; they are now declared as what they are — a
// deprecated string that is always refused — so the generated types are precise.

type Schema = { type?: string; deprecated?: boolean; description?: string; properties?: Record<string, Schema>; required?: string[]; not?: unknown; $ref?: string };

const doc = openApiDocument as unknown as { paths: Record<string, Record<string, { requestBody?: { content: Record<string, { schema: Schema }> } }>> };
const bodyOf = (path: string, method: string): Schema => doc.paths[path][method].requestBody!.content["application/json"].schema;

const REQUESTS: [string, string, (s: Schema) => Schema][] = [
  ["POST /investors/me/bank-account/changes", "bankDetails.currency", () => bodyOf("/investors/me/bank-account/changes", "post").properties!.bankDetails.properties!.currency],
  ["PATCH /investors/me/agreement-profile", "bankDetails.currency", () => bodyOf("/investors/me/agreement-profile", "patch").properties!.bankDetails.properties!.currency],
  ["PATCH /investors/me/agreement-profile", "legalName", () => bodyOf("/investors/me/agreement-profile", "patch").properties!.legalName],
  ["PATCH /esign/envelopes/{envelopeId}/party-details", "legalName", () => bodyOf("/esign/envelopes/{envelopeId}/party-details", "patch").properties!.legalName],
  ["PATCH /esign/envelopes/{envelopeId}/party-details", "bankDetails.currency", () => bodyOf("/esign/envelopes/{envelopeId}/party-details", "patch").properties!.bankDetails.properties!.currency],
];

describe("refused request fields are declared precisely in the OpenAPI document", () => {
  it.each(REQUESTS)("%s — %s is a deprecated string that says it is refused, and is never required", (_route, _field, get) => {
    const schema = get({});
    expect(schema).toMatchObject({ type: "string", deprecated: true });
    expect(schema.description).toMatch(/^Refused/);
    expect(schema.not).toBeUndefined();
    expect(Object.keys(schema).length).toBeGreaterThan(0); // not the empty schema `any` is generated from
  });

  it("neither field is among its object's required properties", () => {
    const patch = bodyOf("/investors/me/agreement-profile", "patch");
    expect(patch.required ?? []).not.toContain("legalName");
    expect(patch.properties!.bankDetails.required ?? []).not.toContain("currency");
  });
});

describe("the fields are still refused, with the plain message, whatever is sent", () => {
  it("currency and legalName are refused with a 422 and nothing is saved", async () => {
    const { user } = await createUser({ fullName: "Amara Okafor" });
    const headers = authHeaderFor(user.id, { roles: ["investor"] });

    for (const value of ["USD", "", 5, null, true]) {
      const res = await request(app).post("/investors/me/bank-account/changes").set(headers).send(gbChangeBody("Amara Okafor", { bankDetails: { ...GB_BANK_DETAILS, currency: value } }));
      expect(res.status, JSON.stringify(value)).toBe(422);
      expect(JSON.stringify(res.body)).toMatch(/Currency can't be chosen/);
    }

    for (const value of ["Amara Okafor", 7, null]) {
      const res = await request(app).patch("/investors/me/agreement-profile").set(headers).send({ legalName: value });
      expect(res.status, JSON.stringify(value)).toBe(422);
      expect(JSON.stringify(res.body)).toMatch(/first and last name/);
    }
  });

  it("leaving them out is fine", async () => {
    const { user } = await createUser({ fullName: "Amara Okafor" });
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    const res = await request(app).post("/investors/me/bank-account/changes").set(headers).send({ accountHolder: { firstName: "Amara", lastName: "Okafor" }, accountAddress: GB_ADDRESS, bankDetails: GB_BANK_DETAILS });
    expect(res.status).toBe(200); // a first entry applies at once
    expect(res.body.outcome.status).toBe("applied");
  });
});
