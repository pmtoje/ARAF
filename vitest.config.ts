import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname, "src") } },
  test: {
    environment: "node",
    globalSetup: ["./tests/global-setup.ts"],
    setupFiles: ["./tests/setup-env.ts"],
    // Test files run in parallel, each worker on its own database copy (tests/test-db.ts).
    pool: "forks",
    poolOptions: { forks: { maxForks: Math.max(1, Math.min(4, Number(process.env.TEST_WORKERS ?? 4))), minForks: 1 } },
    testTimeout: 30000,
    hookTimeout: 60000,
  },
});
