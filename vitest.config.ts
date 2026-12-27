import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["src/tests/**/*.test.{ts,tsx}", "e2e/src/**/*.test.ts"], environment: "node" },
});
