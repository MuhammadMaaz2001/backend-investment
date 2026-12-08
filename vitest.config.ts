import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    globalSetup: ["./tests/global-setup.ts"],
    setupFiles: ["./tests/setup.ts"],
    include: ["tests/**/*.test.ts"],
    testTimeout: 20_000,
    hookTimeout: 30_000,
    // All test files share ONE Postgres test database and ONE Redis logical DB — running
    // files in parallel would let one file's per-test TRUNCATE/FLUSHDB race another file's
    // in-flight assertions. The suite is small, so running sequentially is simple, correct,
    // and still fast; this is the thing to revisit first if the suite ever grows large enough
    // that sequential execution becomes the bottleneck (e.g. by giving each file its own
    // schema/Redis DB index instead).
    fileParallelism: false,
  },
});
