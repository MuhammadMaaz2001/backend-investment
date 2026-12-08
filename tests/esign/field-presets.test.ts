import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { ESIGN_DATA_BINDINGS } from "../../src/esign/merge";
import { FIELD_PRESETS, FIELD_PRESET_KEYS } from "../../src/esign/fieldPresets";
import { FORMATS_FOR_TYPE, PALETTE_FIELD_TYPES, SIGNING_DATE_BINDING } from "../../src/esign/palette";
import { PREVIEW_SAMPLES } from "../../src/esign/templatePreview";
import { PREVIEW_SAMPLE_KINDS } from "../../src/esign/previewKinds";
import { templateRules } from "../../src/esign/templateRules";
import { createApprovedInvestor } from "../factories/users";
import { createPublishedPackageWithAllocations } from "../factories/catalog";
import { createRole, createTestTemplate, publishTestTemplate } from "../factories/esign";
import { createAdminWith, type TestAdmin } from "../factories/refunds";
import { TEST_BANK_ACCOUNT, ensureValidatedAccount } from "../factories/bank";
import { authHeaderFor } from "../helpers/auth";

// Quick fields (esign/fieldPresets.ts): ready-made boxes on the five base types, created with `preset`, and the formats a typed box is
// checked against at signing (email and phone by the registration rules, a name in Latin letters).

const POSITION = (y: number) => ({ xFrac: 0.1, yFrac: y, widthFrac: 0.3, heightFrac: 0.02 });
const fieldsUrl = (id: string) => `/admin/esign/templates/${id}/fields`;

async function draftWithSigners() {
  const template = await createTestTemplate({ activate: false, displayName: "Investment Agreement" });
  const investor = await createRole(template.id, "investor", { required: true, signingOrder: 1 });
  const witness = await createRole(template.id, "witness", { required: false, signingOrder: 2 });
  return { template, investor, witness };
}

async function addPreset(admin: TestAdmin, templateId: string, body: Record<string, unknown>) {
  return request(app).post(fieldsUrl(templateId)).set(admin.headers).send({ page: 1, position: POSITION(0.1), ...body });
}

describe("the quick fields list", () => {
  it("lists every preset for the catalogue roles, each one a palette type with a known binding or a format", async () => {
    const admin = await createAdminWith(["admin"]);
    const res = await request(app).get("/admin/esign/field-presets").set(admin.headers);
    expect(res.status).toBe(200);
    expect(res.body.presets.map((p: { key: string }) => p.key)).toEqual([...FIELD_PRESET_KEYS]);
    expect(FIELD_PRESETS.map((p) => p.key)).toEqual([...FIELD_PRESET_KEYS]);

    for (const preset of res.body.presets as (typeof FIELD_PRESETS)[number][]) {
      expect(PALETTE_FIELD_TYPES as readonly string[]).toContain(preset.type);
      expect(preset.defaultSize.widthFrac).toBeGreaterThan(0);
      expect(preset.defaultSize.heightFrac).toBeGreaterThan(0);
      if (preset.fillMode === "auto") {
        expect(Object.keys(ESIGN_DATA_BINDINGS), preset.key).toContain(preset.dataBinding);
        expect(preset.format).toBeNull();
        expect(preset.signer).toBe("investor");
      } else {
        expect(preset.fillMode).toBe("signer_entered");
        expect(preset.dataBinding).toBeNull();
        expect(FORMATS_FOR_TYPE[preset.type], preset.key).toContain(preset.format);
        expect(preset.signer).toBe("other_signer");
      }
    }
    const byKey = new Map((res.body.presets as { key: string }[]).map((p) => [p.key, p]));
    expect(byKey.get("investor_rfid")).toMatchObject({ dataBinding: "investor.rfid", required: false });
    expect(byKey.get("effective_date")).toMatchObject({ type: "date_signed", dataBinding: SIGNING_DATE_BINDING });
    expect(byKey.get("signer_phone")).toMatchObject({ type: "textbox", format: "phone" });
  });

  it("every binding a preset prints has a sample in both preview sets (the signing date is the day itself)", () => {
    for (const preset of FIELD_PRESETS) {
      if (!preset.dataBinding || preset.dataBinding === SIGNING_DATE_BINDING) continue;
      for (const kind of PREVIEW_SAMPLE_KINDS) expect(PREVIEW_SAMPLES[kind][preset.dataBinding], `${kind} ${preset.key}`).toBeTruthy();
    }
  });

  it("is admin-only", async () => {
    const { user } = await createApprovedInvestor();
    expect((await request(app).get("/admin/esign/field-presets").set(authHeaderFor(user.id, { roles: ["investor"] }))).status).toBe(403);
  });
});

describe("placing a quick field", () => {
  it("sets type, fill mode, binding and format from the preset; a data box goes to the investor unless told otherwise", async () => {
    const admin = await createAdminWith(["admin"]);
    const { template, investor, witness } = await draftWithSigners();

    const amount = await addPreset(admin, template.id, { preset: "investment_amount" });
    expect(amount.status, JSON.stringify(amount.body)).toBe(201);
    expect(amount.body.field).toMatchObject({ type: "textbox", fillMode: "auto", dataBinding: "investment.principal", label: "Investment amount", required: true, templateRoleId: investor.id, options: { preset: "investment_amount" } });

    const phone = await addPreset(admin, template.id, { preset: "signer_phone", templateRoleId: witness.id, label: "Witness phone", required: false });
    expect(phone.status, JSON.stringify(phone.body)).toBe(201);
    expect(phone.body.field).toMatchObject({ type: "textbox", fillMode: "signer_entered", dataBinding: null, label: "Witness phone", required: false, templateRoleId: witness.id, options: { format: "phone", preset: "signer_phone" } });

    const rfid = await addPreset(admin, template.id, { preset: "investor_rfid" });
    expect(rfid.body.field).toMatchObject({ dataBinding: "investor.rfid", required: false });

    // Moving or relabelling the box never changes what it must hold.
    const patched = await request(app).patch(`${fieldsUrl(template.id)}/${phone.body.field.id}`).set(admin.headers).send({ options: { format: "text", preset: "signer_name", maxLength: 40 } });
    expect(patched.status).toBe(200);
    expect(patched.body.field.options).toEqual({ format: "phone", preset: "signer_phone", maxLength: 40 });

    const audits = await prisma.auditLog.findMany({ where: { entityId: template.id, action: "esign_field_created" } });
    const details = audits.map((a) => JSON.parse(String(a.details)) as { fieldId: string });
    expect(details.find((d) => d.fieldId === amount.body.field.id)).toMatchObject({ preset: "investment_amount", dataBinding: "investment.principal" });
  });

  it("refuses a box typed by another signer on the investor or on no signer, a preset with its own type, and neither", async () => {
    const admin = await createAdminWith(["admin"]);
    const { template, investor } = await draftWithSigners();

    const onInvestor = await addPreset(admin, template.id, { preset: "signer_email", templateRoleId: investor.id });
    expect(onInvestor.status).toBe(422);
    expect(onInvestor.body.error.code).toBe("PRESET_NEEDS_OTHER_SIGNER");
    expect((await addPreset(admin, template.id, { preset: "signer_email" })).body.error.code).toBe("PRESET_NEEDS_OTHER_SIGNER");

    expect((await addPreset(admin, template.id, { preset: "package_name", type: "textbox" })).status).toBe(422);
    expect((await addPreset(admin, template.id, { preset: "package_name", format: "text" })).status).toBe(422);
    expect((await addPreset(admin, template.id, {})).status).toBe(422);
    expect((await addPreset(admin, template.id, { preset: "not_a_preset" })).status).toBe(422);
    expect(await prisma.esignField.count({ where: { templateId: template.id } })).toBe(0);
  });

  it("the base types still work, with a format only where the type takes it", async () => {
    const admin = await createAdminWith(["admin"]);
    const { template, witness } = await draftWithSigners();
    const ok = await addPreset(admin, template.id, { type: "textbox", fillMode: "signer_entered", format: "address", templateRoleId: witness.id });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.field.options).toEqual({ format: "address" });

    for (const bad of [
      { type: "email", fillMode: "signer_entered", format: "phone" },
      { type: "full_name", fillMode: "signer_entered", format: "address" },
      { type: "textbox", fillMode: "auto", dataBinding: "package.name", format: "text" },
      { type: "dropdown", fillMode: "signer_entered" },
    ]) {
      expect((await addPreset(admin, template.id, { ...bad, templateRoleId: witness.id })).status, JSON.stringify(bad)).toBe(422);
    }
  });

  it("a required RFID box, or a format a box can't use, stops the publish", async () => {
    const admin = await createAdminWith(["admin"]);
    const { template, witness } = await draftWithSigners();
    const rfid = await addPreset(admin, template.id, { preset: "investor_rfid", required: true });
    expect(rfid.status).toBe(201);
    // Not something the API lets through; written directly (the draft allows it) to show the rules catch it anyway.
    await prisma.esignField.create({ data: { templateId: template.id, templateRoleId: witness.id, type: "email", fillMode: "signer_entered", page: 1, position: POSITION(0.4), required: true, options: { format: "phone" } } });
    const codes = (await templateRules(prisma, template.id)).blockers.map((b) => [b.code, b.fieldId]);
    expect(codes).toContainEqual(["FIELD_CANT_BE_REQUIRED", rfid.body.field.id]);
    expect(codes.map((c) => c[0])).toContain("FORMAT_INVALID");
  });
});

describe("signing a quick-field agreement", () => {
  async function signableQuickTemplate(admin: TestAdmin) {
    const { template, investor, witness } = await draftWithSigners();
    const add = async (body: Record<string, unknown>, y: number) => (await addPreset(admin, template.id, { ...body, position: POSITION(y) })).body.field as { id: string };
    const fields = {
      rfid: await add({ preset: "investor_rfid" }, 0.05),
      name: await add({ preset: "investor_full_name" }, 0.1),
      signingDate: await add({ preset: "signing_date" }, 0.15),
      investorSignature: await add({ type: "signature", fillMode: "signature", templateRoleId: investor.id }, 0.8),
      witnessName: await add({ preset: "signer_name", templateRoleId: witness.id }, 0.3),
      witnessEmail: await add({ preset: "signer_email", templateRoleId: witness.id }, 0.35),
      witnessPhone: await add({ preset: "signer_phone", templateRoleId: witness.id }, 0.4),
      witnessAddress: await add({ preset: "signer_address", templateRoleId: witness.id }, 0.45),
      witnessSignature: await add({ type: "signature", fillMode: "signature", templateRoleId: witness.id }, 0.9),
    };
    expect((await templateRules(prisma, template.id)).blockers).toEqual([]);
    await publishTestTemplate(template.id);
    return fields;
  }

  async function startSigning() {
    const { user, investorProfile } = await createApprovedInvestor();
    const headers = authHeaderFor(user.id, { roles: ["investor"] });
    expect((await request(app).patch("/investors/me/agreement-profile").set(headers).send({ identityDocumentType: "passport", identityDocumentNumber: "P1234567" })).status).toBe(200);
    await ensureValidatedAccount(user.id, TEST_BANK_ACCOUNT);
    const pkg = await createPublishedPackageWithAllocations();
    const committed = await request(app).post("/investments").set(headers).send({ packageId: pkg.package.id, principal: "50000.00", payoutFrequency: "yearly", professionalDeclarationAccepted: true, disclaimerAccepted: true });
    expect(committed.status).toBe(201);
    const started = await request(app).post(`/esign/investments/${committed.body.investment.id}/envelope`).set(headers);
    expect(started.status).toBe(200);
    return { headers, investorProfile, envelopeId: started.body.envelope.id as string, startFields: started.body.fields as { id: string; format: string | null }[] };
  }

  it("checks each typed box by its format: email and phone by the registration rules, the name in Latin letters", async () => {
    const admin = await createAdminWith(["admin"]);
    const f = await signableQuickTemplate(admin);
    const { headers, investorProfile, envelopeId, startFields } = await startSigning();
    // The investor app reads each box's format, so it can check as the investor types.
    const formatOf = new Map(startFields.map((x) => [x.id, x.format]));
    expect([formatOf.get(f.witnessName.id), formatOf.get(f.witnessEmail.id), formatOf.get(f.witnessPhone.id), formatOf.get(f.witnessAddress.id), formatOf.get(f.rfid.id)]).toEqual(["text", "email", "phone", "address", null]);

    const sign = (witness: { name?: string; email?: string; phone?: string; address?: string }) =>
      request(app)
        .post(`/esign/envelopes/${envelopeId}/sign`)
        .set(headers)
        .send({
          witnessPresent: true,
          values: [
            { fieldId: f.investorSignature.id, signature: { method: "typed", text: "Jane Investor" } },
            { fieldId: f.witnessName.id, value: witness.name ?? "Alex Witness" },
            { fieldId: f.witnessEmail.id, value: witness.email ?? "Alex.Witness@Example.com" },
            { fieldId: f.witnessPhone.id, value: witness.phone ?? "+971 (50) 123-45.67" },
            { fieldId: f.witnessAddress.id, value: witness.address ?? "Flat 5, Building 9, Dubai" },
            { fieldId: f.witnessSignature.id, signature: { method: "typed", text: "Alex Witness" } },
          ],
        });

    const badEmail = await sign({ email: "alex@witness" });
    expect(badEmail.status).toBe(422);
    expect(badEmail.body.error.details).toMatchObject({ fieldId: f.witnessEmail.id });
    for (const phone of ["0501234567", "+971 50", "call me"]) {
      const res = await sign({ phone });
      expect(res.status, phone).toBe(422);
      expect(res.body.error.details).toMatchObject({ fieldId: f.witnessPhone.id });
    }
    const arabicName = await sign({ name: "أحمد الراشد" });
    expect(arabicName.status).toBe(422);
    expect(arabicName.body.error.code).toBe("NAME_NOT_LATIN");
    expect(arabicName.body.error.details).toMatchObject({ fieldId: f.witnessName.id });
    expect((await prisma.esignEnvelope.findUniqueOrThrow({ where: { id: envelopeId } })).status).toBe("pending");

    // The RFID box is optional (an investor has none before their first activation); one they already have prints.
    await prisma.investorProfile.update({ where: { id: investorProfile.id }, data: { investorRfid: "BX-RFID-123456" } });
    const signed = await sign({ name: "Zoë Müller" });
    expect(signed.status, JSON.stringify(signed.body)).toBe(200);
    const stored = new Map((await prisma.esignFieldValue.findMany({ where: { envelopeId } })).map((v) => [v.fieldId, v.value]));
    expect(stored.get(f.witnessName.id)).toBe("Zoë Müller");
    expect(stored.get(f.witnessEmail.id)).toBe("alex.witness@example.com");
    expect(stored.get(f.witnessPhone.id)).toBe("+971501234567");
    expect(stored.get(f.witnessAddress.id)).toBe("Flat 5, Building 9, Dubai");
    expect(stored.get(f.rfid.id)).toBe("BX-RFID-123456");
  });
});
