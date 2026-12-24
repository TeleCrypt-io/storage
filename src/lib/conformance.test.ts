import { describe, expect, it } from "vitest";
import { isValidName, isValidPath } from "@telecrypt-io/storage";
import vectors from "../../cli/conformance-vectors.json";

describe("Cross-client vault and path conformance vectors", () => {
  it("matches shared vault name vectors with Rust CLI", () => {
    for (const name of vectors.validVaultNames) {
      expect(isValidName(name), `expected valid vault name: ${JSON.stringify(name)}`).toBe(true);
    }
    for (const name of vectors.invalidVaultNames) {
      expect(isValidName(name), `expected invalid vault name: ${JSON.stringify(name)}`).toBe(false);
    }
  });

  it("matches shared file path vectors with Rust CLI", () => {
    for (const path of vectors.validPaths) {
      expect(isValidPath(path), `expected valid path: ${JSON.stringify(path)}`).toBe(true);
    }
    for (const path of vectors.invalidPaths) {
      expect(isValidPath(path), `expected invalid path: ${JSON.stringify(path)}`).toBe(false);
    }
  });
});
