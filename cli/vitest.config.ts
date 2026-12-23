import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./test/setup.ts"],
    // Runtime credentials must never enter retained evidence for secret-free runs.
    onConsoleLog: () => process.env.HARNESS_SECRET_FREE_EVIDENCE === "1" ? false : undefined,
    globalSetup: ["./test/harness/globalSetup.ts"],
    retry: 0,
    testTimeout: 30000,
    hookTimeout: 30000,
    exclude: ["**/node_modules/**"],
  },
});
