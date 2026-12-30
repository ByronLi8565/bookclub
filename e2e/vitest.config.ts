import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ["scenarios/**/*.test.ts"],
    globalSetup: ["./setup/wrangler.globalsetup.ts"],
    // Scenarios open sockets on one shared worker: keep them serial and give it room to answer.
    fileParallelism: false,
    testTimeout: 120_000,
  },
});
