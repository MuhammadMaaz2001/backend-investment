import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import * as redis from "../../src/lib/redis";
import { checkHealth } from "../../src/health/service";

vi.mock("../../src/lib/redis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/redis")>();
  return { ...actual, getRedis: vi.fn(actual.getRedis) };
});

// GET /health: no authentication; up only when the database and Redis both answer; nothing but those states in the answer.

describe("GET /health", () => {
  it("answers 200 with the state of each dependency and nothing else, without signing in", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok", database: "ok", redis: "ok" });
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("answers 503 naming Redis when it does not answer in time, instead of hanging", async () => {
    vi.mocked(redis.getRedis).mockReturnValueOnce({ ping: () => new Promise(() => undefined) } as never);
    const started = Date.now();
    const report = await checkHealth(200);
    expect(report).toEqual({ status: "unavailable", database: "ok", redis: "unreachable" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("a check that fails AFTER its timeout is still handled (an unhandled rejection would stop the process)", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      vi.mocked(redis.getRedis).mockReturnValueOnce({ ping: () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error("gave up")), 150)) } as never);
      expect((await checkHealth(50)).redis).toBe("unreachable");
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("answers 503 naming the database when it fails, without its error", async () => {
    const spy = vi.spyOn(prisma, "$queryRaw").mockRejectedValueOnce(Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5432 password=secret"), { code: "ECONNREFUSED" }));
    try {
      const res = await request(app).get("/health");
      expect(res.status).toBe(503);
      expect(res.body).toEqual({ status: "unavailable", database: "unreachable", redis: "ok" });
      expect(JSON.stringify(res.body)).not.toContain("10.0.0.5");
    } finally {
      spy.mockRestore();
    }
  });
});
