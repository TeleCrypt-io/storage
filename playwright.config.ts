import { defineConfig, devices } from "@playwright/test";
import path from "node:path";

// Playwright forces colored child-process output; do not also pass NO_COLOR,
// which Node reports as a conflicting, ignored setting.
delete process.env.NO_COLOR;
if (process.env.HARNESS_SECRET_FREE_EVIDENCE === "1") {
  process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";
}

const configuredEvidenceDir = process.env.HARNESS_EVIDENCE_DIR;
if (!configuredEvidenceDir || !path.isAbsolute(configuredEvidenceDir) || configuredEvidenceDir.includes("\0")) {
  throw new Error("local Storage E2E requires an absolute HARNESS_EVIDENCE_DIR");
}
const evidenceDir = path.resolve(configuredEvidenceDir);

// E2E uses the operator-started disposable Synapse/MAS fixture at localhost:8008
// and starts only this repository's Vite development server.
export default defineConfig({
  testDir: "./test/e2e",
  timeout: 90_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: "list",
  outputDir: evidenceDir,
  preserveOutput: "always",
  use: {
    baseURL: "http://localhost:5173",
    trace: process.env.HARNESS_SECRET_FREE_EVIDENCE === "1" ? "off" : "on",
  },
  webServer: {
    command: "npx vite --mode e2e --port 5173 --strictPort",
    url: "http://localhost:5173",
    reuseExistingServer: true,
    timeout: 30_000,
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
