import { randomUUID } from "crypto";
import { describe, expect, it } from "vitest";
import request from "supertest";
import { PDFDocument } from "pdf-lib";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { createAdmin, createUser } from "../factories/users";
import { authHeaderFor } from "../helpers/auth";
import { buildSyntheticPdfBytes, createTestTemplate } from "../factories/esign";

function fileOf(templateId: string, headers: Record<string, string>) {
  return request(app).get(`/admin/esign/templates/${templateId}/file`).set(headers);
}

describe("E-sign admin — a template version's PDF", () => {
  it("streams the exact uploaded PDF, inline, never cached, with no audit entry", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const uploaded = await buildSyntheticPdfBytes(3);
    const template = await createTestTemplate({ name: "file_stream_test", pdfBytes: uploaded });
    const auditsBefore = await prisma.auditLog.count();

    const res = await fileOf(template.id, authHeaderFor(user.id, { roles: ["admin"] }));
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("application/pdf");
    expect(res.headers["content-disposition"]).toBe(`inline; filename="file_stream_test-v${template.version}.pdf"`);
    expect(res.headers["cache-control"]).toBe("private, no-store");

    const bytes = res.body as Buffer;
    expect(Buffer.compare(bytes, uploaded)).toBe(0);
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(3);
    expect(await prisma.auditLog.count()).toBe(auditsBefore);
  });

  it("works for a draft, an active and an archived version alike", async () => {
    const { user } = await createAdmin({ roles: ["super_admin"] });
    const headers = authHeaderFor(user.id, { roles: ["super_admin"] });
    // A name has one draft at a time, so the draft is started last.
    const first = await createTestTemplate({ name: "file_status_test" });
    const second = await createTestTemplate({ name: "file_status_test" });
    const draft = await createTestTemplate({ name: "file_status_test", activate: false });

    const statuses = await prisma.esignTemplate.findMany({ where: { id: { in: [draft.id, first.id, second.id] } }, select: { id: true, status: true } });
    expect(new Map(statuses.map((s) => [s.id, s.status]))).toEqual(new Map([[draft.id, "draft"], [first.id, "archived"], [second.id, "active"]]));

    for (const template of [draft, first, second]) {
      const res = await fileOf(template.id, headers);
      expect(res.status).toBe(200);
      expect((res.body as Buffer).subarray(0, 5).toString()).toBe("%PDF-");
    }
  });

  it("404s for an unknown id, 422s for a malformed one", async () => {
    const { user } = await createAdmin({ roles: ["admin"] });
    const headers = authHeaderFor(user.id, { roles: ["admin"] });
    expect((await fileOf(randomUUID(), headers)).status).toBe(404);
    expect((await fileOf("not-a-uuid", headers)).status).toBe(422);
  });

  it("is for admin and super admin only: other admin roles and investors get 403, no token 401", async () => {
    const template = await createTestTemplate({ name: "file_access_test" });
    const { user: finance } = await createAdmin({ roles: ["finance_admin"] });
    const { user: investor } = await createUser({ roles: ["investor"] });

    expect((await fileOf(template.id, authHeaderFor(finance.id, { roles: ["finance_admin"] }))).status).toBe(403);
    expect((await fileOf(template.id, authHeaderFor(investor.id, { roles: ["investor"] }))).status).toBe(403);
    expect((await request(app).get(`/admin/esign/templates/${template.id}/file`)).status).toBe(401);
  });
});
