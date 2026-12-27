import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    root: import.meta.dirname,
    projects: [
      {
        test: {
          name: "wrangler",
          include: ["scenarios/**/*.test.ts"],
          env: { E2E_TARGET: "wrangler" },
          globalSetup: ["./setup/wrangler.globalsetup.ts"],
          // Scenarios boot real servers and open sockets — keep them serial and give
          // the worker room to answer.
          fileParallelism: false,
          testTimeout: 120_000,
        },
      },
    ],
  },
});
