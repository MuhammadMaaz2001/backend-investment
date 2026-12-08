import { describe, expect, it } from "vitest";
import { evaluateTemplate } from "../../src/esign/templateRules";
import { ESIGN_DATA_BINDINGS } from "../../src/esign/merge";
import { PREVIEW_SAMPLES } from "../../src/esign/templatePreview";
import { PREVIEW_SAMPLE_KINDS } from "../../src/esign/previewKinds";

// The publish rules as a pure function (esign/templateRules.ts): one case per blocker, and the warnings. The HTTP raise and the approval
// read the same list (tests/esign/template-builder.test.ts).

const A4 = { width: 595.28, height: 841.89 };
const INVESTOR = { id: "11111111-1111-4111-8111-111111111111", roleKey: "investor" as const };
const WITNESS = { id: "22222222-2222-4222-8222-222222222222", roleKey: "witness" as const };
let n = 0;
const id = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;

type Field = Parameters<typeof evaluateTemplate>[0]["fields"][number];
function field(over: Partial<Field> = {}): Field {
  return {
    id: id(),
    templateRoleId: INVESTOR.id,
    type: "textbox",
    label: "A box",
    fillMode: "auto",
    dataBinding: "investor.fullName",
    page: 1,
    position: { xFrac: 0.1, yFrac: 0.1, widthFrac: 0.3, heightFrac: 0.02 },
    required: true,
    options: null,
    ...over,
  };
}
const signature = (over: Partial<Field> = {}) =>
  field({ type: "signature", fillMode: "signature", dataBinding: null, label: "Investor Signature", position: { xFrac: 0.1, yFrac: 0.8, widthFrac: 0.3, heightFrac: 0.03 }, ...over });
const principal = () => field({ dataBinding: "investment.principal", position: { xFrac: 0.1, yFrac: 0.2, widthFrac: 0.3, heightFrac: 0.02 } });
const packageName = () => field({ dataBinding: "package.name", position: { xFrac: 0.1, yFrac: 0.3, widthFrac: 0.3, heightFrac: 0.02 } });

function rules(over: Partial<Parameters<typeof evaluateTemplate>[0]> = {}) {
  return evaluateTemplate({ displayName: "Investment Agreement", pageSizes: [A4, A4], copiedFromPageSizes: null, roles: [INVESTOR], fields: [field(), principal(), packageName(), signature()], ...over });
}
const codes = (issues: { code: string }[]) => issues.map((i) => i.code);

describe("the publish rules", () => {
  it("a complete version has no blockers and no warnings", () => {
    expect(rules()).toEqual({ blockers: [], warnings: [] });
  });

  it("needs a title (shown to investors)", () => {
    expect(codes(rules({ displayName: null }).blockers)).toEqual(["TITLE_MISSING"]);
    expect(codes(rules({ displayName: "   " }).blockers)).toEqual(["TITLE_MISSING"]);
  });

  it("needs the investor as a signer, with a required signature box", () => {
    expect(codes(rules({ roles: [], fields: [] }).blockers)).toEqual(["NO_INVESTOR_ROLE"]);
    expect(codes(rules({ fields: [field(), principal(), packageName()] }).blockers)).toEqual(["NO_INVESTOR_SIGNATURE"]);
    expect(codes(rules({ fields: [field(), principal(), packageName(), signature({ required: false })] }).blockers)).toEqual(["NO_INVESTOR_SIGNATURE"]);
    // An initials box is not a signature.
    expect(codes(rules({ fields: [field(), principal(), packageName(), signature({ type: "initials" })] }).blockers)).toEqual(["NO_INVESTOR_SIGNATURE"]);
  });

  it("refuses a signer the engine doesn't know, and a field without a signer", () => {
    expect(codes(rules({ roles: [INVESTOR, { id: id(), roleKey: "agent" }] }).blockers)).toEqual(["ROLE_NOT_SUPPORTED"]);
    const orphan = field({ templateRoleId: null });
    expect(rules({ fields: [orphan, principal(), packageName(), signature()] }).blockers).toEqual([expect.objectContaining({ code: "FIELD_WITHOUT_ROLE", fieldId: orphan.id })]);
    // A role id the version doesn't have.
    expect(codes(rules({ fields: [field({ templateRoleId: WITNESS.id }), principal(), packageName(), signature()] }).blockers)).toEqual(["FIELD_WITHOUT_ROLE"]);
  });

  it("every other signer signs and types their own name, in required boxes", () => {
    const witnessSignature = signature({ templateRoleId: WITNESS.id, label: "Witness Signature" });
    const witnessName = field({ templateRoleId: WITNESS.id, type: "full_name", fillMode: "signer_entered", dataBinding: null, label: "Witness Name", position: { xFrac: 0.5, yFrac: 0.5, widthFrac: 0.2, heightFrac: 0.02 } });
    const base = [field(), principal(), packageName(), signature()];
    expect(codes(rules({ roles: [INVESTOR, WITNESS], fields: [...base, witnessSignature] }).blockers)).toEqual(["ROLE_NAME_MISSING"]);
    expect(codes(rules({ roles: [INVESTOR, WITNESS], fields: [...base, witnessName] }).blockers)).toEqual(["ROLE_SIGNATURE_MISSING"]);
    expect(codes(rules({ roles: [INVESTOR, WITNESS], fields: base }).blockers)).toEqual(["ROLE_SIGNATURE_MISSING", "ROLE_NAME_MISSING"]);
    expect(codes(rules({ roles: [INVESTOR, WITNESS], fields: [...base, witnessSignature, { ...witnessName, required: false }] }).blockers)).toEqual(["ROLE_NAME_MISSING"]);
    expect(rules({ roles: [INVESTOR, WITNESS], fields: [...base, witnessSignature, witnessName] }).blockers).toEqual([]);

    // A named signer is held to the same, by its own label.
    const GUARANTOR = { id: id(), roleKey: "additional" as const, key: "guarantor", label: "Guarantor" };
    const guarantorBlockers = rules({ roles: [INVESTOR, GUARANTOR], fields: base }).blockers;
    expect(codes(guarantorBlockers)).toEqual(["ROLE_SIGNATURE_MISSING", "ROLE_NAME_MISSING"]);
    expect(guarantorBlockers[0].message).toBe("Add a required signature box for the Guarantor.");
  });

  it("signers have their own keys and names, and data-filled boxes belong to the investor", () => {
    const guarantor = { id: id(), roleKey: "additional" as const, key: "guarantor", label: "Guarantor" };
    const twin = { id: id(), roleKey: "additional" as const, key: "co_guarantor", label: "guarantor " };
    const own = (roleId: string) => [
      signature({ templateRoleId: roleId, label: "Signature" }),
      field({ templateRoleId: roleId, type: "full_name", fillMode: "signer_entered", dataBinding: null, label: "Name", position: { xFrac: 0.5, yFrac: 0.6, widthFrac: 0.2, heightFrac: 0.02 } }),
    ];
    const base = [field(), principal(), packageName(), signature()];
    expect(codes(rules({ roles: [INVESTOR, guarantor, twin], fields: [...base, ...own(guarantor.id), ...own(twin.id)] }).blockers)).toEqual(["ROLE_DUPLICATE"]);
    expect(codes(rules({ roles: [INVESTOR, { ...guarantor, label: " " }], fields: [...base, ...own(guarantor.id)] }).blockers)).toEqual(["ROLE_LABEL_MISSING"]);
    const onGuarantor = field({ templateRoleId: guarantor.id, dataBinding: "investor.email", position: { xFrac: 0.5, yFrac: 0.7, widthFrac: 0.2, heightFrac: 0.02 } });
    expect(rules({ roles: [INVESTOR, guarantor], fields: [...base, ...own(guarantor.id), onGuarantor] }).blockers).toEqual([expect.objectContaining({ code: "AUTO_FIELD_ON_OTHER_SIGNER", fieldId: onGuarantor.id })]);
  });

  it("every box sits inside a page the PDF has, at a usable size", () => {
    const offPage = field({ page: 3 });
    expect(rules({ fields: [offPage, principal(), packageName(), signature()] }).blockers).toEqual([expect.objectContaining({ code: "FIELD_PAGE_MISSING", fieldId: offPage.id })]);
    expect(codes(rules({ fields: [field({ position: { xFrac: 0.8, yFrac: 0.1, widthFrac: 0.3, heightFrac: 0.02 } }), principal(), packageName(), signature()] }).blockers)).toEqual(["FIELD_OUTSIDE_PAGE"]);
    expect(codes(rules({ fields: [field({ position: { xFrac: 0.1, yFrac: 0.99, widthFrac: 0.3, heightFrac: 0.02 } }), principal(), packageName(), signature()] }).blockers)).toEqual(["FIELD_OUTSIDE_PAGE"]);
    expect(codes(rules({ fields: [field({ position: { xFrac: 0.1, yFrac: 0.1, widthFrac: 0.3, heightFrac: 0.001 } }), principal(), packageName(), signature()] }).blockers)).toEqual(["FIELD_TOO_SMALL"]);
    expect(codes(rules({ fields: [field({ position: { xFrac: "a" } as never }), principal(), packageName(), signature()] }).blockers)).toEqual(["FIELD_POSITION_INVALID"]);
    // Measured flush with the right edge and rounded to 4 decimals: still inside.
    expect(rules({ fields: [field({ position: { xFrac: 0.7, yFrac: 0.1, widthFrac: 0.3001, heightFrac: 0.02 } }), principal(), packageName(), signature()] }).blockers).toEqual([]);
  });

  it("an outlined option lies inside its own box", () => {
    const choices = (x: number) => field({ dataBinding: "package.name", position: { xFrac: 0.1, yFrac: 0.3, widthFrac: 0.3, heightFrac: 0.02, choices: [{ value: "Gold", xFrac: x, widthFrac: 0.05 }] } });
    expect(rules({ fields: [field(), principal(), choices(0.2), signature()] }).blockers).toEqual([]);
    expect(codes(rules({ fields: [field(), principal(), choices(0.38), signature()] }).blockers)).toEqual(["CHOICE_OUTSIDE_FIELD"]);
  });

  it("a data-filled box shows a detail we have; a data-filled date shows the signing date", () => {
    expect(codes(rules({ fields: [field({ dataBinding: "not.a.detail" }), principal(), packageName(), signature()] }).blockers)).toEqual(["BINDING_UNKNOWN"]);
    expect(codes(rules({ fields: [field({ dataBinding: null }), principal(), packageName(), signature()] }).blockers)).toEqual(["BINDING_UNKNOWN"]);
    const date = (binding: string) => field({ type: "date_signed", dataBinding: binding, position: { xFrac: 0.5, yFrac: 0.5, widthFrac: 0.2, heightFrac: 0.02 } });
    expect(rules({ fields: [field(), principal(), packageName(), signature(), date("agreement.effectiveDate")] }).blockers).toEqual([]);
    expect(codes(rules({ fields: [field(), principal(), packageName(), signature(), date("investor.fullName")] }).blockers)).toEqual(["DATE_BINDING_INVALID"]);
  });

  it("a checkbox is ticked by the signer; a choice has something to choose from", () => {
    const box = { xFrac: 0.5, yFrac: 0.5, widthFrac: 0.03, heightFrac: 0.02 };
    expect(codes(rules({ fields: [field(), principal(), packageName(), signature(), field({ type: "checkbox", position: box })] }).blockers)).toEqual(["CHECKBOX_NOT_TYPED"]);
    expect(rules({ fields: [field(), principal(), packageName(), signature(), field({ type: "checkbox", fillMode: "signer_entered", dataBinding: null, position: box })] }).blockers).toEqual([]);
    expect(codes(rules({ fields: [field(), principal(), packageName(), signature(), field({ type: "dropdown", fillMode: "signer_entered", dataBinding: null, position: box, options: { choices: [] } })] }).blockers)).toEqual(["CHOICES_MISSING"]);
  });

  it("warns, without stopping anything, about a missing key detail, overlapping boxes and a changed page", () => {
    expect(codes(rules({ fields: [signature()] }).warnings)).toEqual(["KEY_DETAIL_MISSING", "KEY_DETAIL_MISSING", "KEY_DETAIL_MISSING"]);
    expect(rules({ fields: [signature()] }).blockers).toEqual([]);
    const overlapping = field({ dataBinding: "investor.email", position: { xFrac: 0.2, yFrac: 0.105, widthFrac: 0.3, heightFrac: 0.02 } });
    expect(codes(rules({ fields: [field(), overlapping, principal(), packageName(), signature()] }).warnings)).toEqual(["FIELDS_OVERLAP"]);
    // The same box on another page doesn't overlap.
    expect(rules({ fields: [field(), { ...overlapping, page: 2 }, principal(), packageName(), signature()] }).warnings).toEqual([]);
    expect(codes(rules({ copiedFromPageSizes: [{ width: 612, height: 792 }, A4] }).warnings)).toEqual(["PAGE_SIZE_CHANGED"]);
    expect(codes(rules({ copiedFromPageSizes: [A4] }).warnings)).toEqual(["PAGE_COUNT_CHANGED"]);
  });

  it("every message is written for a person (no codes, keys or field ids in it)", () => {
    const all = [
      ...rules({ displayName: null, roles: [{ id: id(), roleKey: "agent" }], fields: [field({ templateRoleId: null, page: 9, dataBinding: "not.a.detail", position: { xFrac: 0.9, yFrac: 0.1, widthFrac: 0.3, heightFrac: 0.001 } })] }).blockers,
      ...rules({ fields: [signature()] }).warnings,
    ];
    expect(all.length).toBeGreaterThan(5);
    for (const issue of all) {
      expect(issue.message).not.toMatch(/[a-z]+_[a-z]+|[a-z]+\.[a-z][A-Za-z]+|[0-9a-f]{8}-[0-9a-f]{4}/);
    }
  });
});

describe("the preview's sample values", () => {
  it("cover every detail an agreement can be filled with, in both sets (the signing date is the day itself)", () => {
    const keys = Object.keys(ESIGN_DATA_BINDINGS).filter((k) => k !== "agreement.effectiveDate").sort();
    for (const kind of PREVIEW_SAMPLE_KINDS) expect(Object.keys(PREVIEW_SAMPLES[kind]).sort()).toEqual(keys);
  });

  it("the long set is the longest realistic case: a name with a middle name, a 12-digit amount, a long address", () => {
    const long = PREVIEW_SAMPLES.long;
    expect(long["investor.fullName"].split(" ").length).toBeGreaterThanOrEqual(3);
    expect(long["investment.principal"].replace(/[^0-9]/g, "").slice(0, -2)).toHaveLength(12);
    expect(long["investor.address"].length).toBeGreaterThan(120);
    for (const key of Object.keys(long)) expect(long[key].length).toBeGreaterThanOrEqual(PREVIEW_SAMPLES.typical[key].length);
  });
});
