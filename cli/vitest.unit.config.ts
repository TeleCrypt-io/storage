import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./test/setup.ts"],
    globalSetup: [],
    exclude: ["**/node_modules/**", "test/functional/**", "test/harness/**"],
  },
});
