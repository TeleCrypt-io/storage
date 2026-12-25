import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// Component/wiring tests only (jsdom, core/ mocked at the boundary).
// Real end-to-end coverage runs against Stage via Harness.
export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test-setup.ts"],
    exclude: ["**/node_modules/**", "**/cli/**", "**/sdk/**"],
  },
});
