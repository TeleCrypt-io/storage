import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach } from "vitest";

// Every suite starts with a disposable default profile, including mocked commands
// whose real receipt/persistence helpers remain active.
const directory = mkdtempSync(join(tmpdir(), "telecrypt-cli-test-default-"));
const selectProfile = () => {
  const testDirectory = mkdtempSync(join(directory, "case-"));
  process.env.TELECRYPT_IO_STORAGE_HOME = join(testDirectory, "profile");
  process.env.XDG_CONFIG_HOME = join(testDirectory, "config");
};
selectProfile();
beforeEach(selectProfile);
afterAll(() => rmSync(directory, { recursive: true, force: true }));
