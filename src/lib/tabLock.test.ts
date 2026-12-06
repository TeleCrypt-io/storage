import { describe, expect, it, vi } from "vitest";
import { acquireStorageTabLock, showTabLockNotice } from "./tabLock";

describe("browser tab ownership", () => {
  it("keeps the exclusive lock callback pending for the document lifetime", async () => {
    let holding: Promise<void> | undefined;
    const request = vi.fn((_name, _options, callback) => {
      holding = callback({ name: "telecrypt-storage-tab-lock", mode: "exclusive" });
      return holding;
    });
    await expect(acquireStorageTabLock({ request } as unknown as LockManager)).resolves.toBe("acquired");
    expect(request).toHaveBeenCalledWith("telecrypt-storage-tab-lock", { mode: "exclusive", ifAvailable: true }, expect.any(Function));
    let released = false;
    void holding?.then(() => { released = true; });
    await Promise.resolve();
    expect(released).toBe(false);
  });

  it("reports contention without waiting for or stealing the other tab's lock", async () => {
    const request = vi.fn(async (_name, _options, callback) => callback(null));
    await expect(acquireStorageTabLock({ request } as unknown as LockManager)).resolves.toBe("blocked");
    const root = document.createElement("main");
    showTabLockNotice(root, "blocked");
    expect(root.textContent).toContain("already open in another tab");
    expect(root.textContent).toContain("Close the other");
    expect(root.querySelector("button")?.textContent).toBe("Reload / Retry");
  });

  it("explains unsupported browsers and request failures without granting ownership", async () => {
    await expect(acquireStorageTabLock(undefined)).resolves.toBe("unsupported");
    const root = document.createElement("main");
    showTabLockNotice(root, "unsupported");
    expect(root.textContent).toContain("supports Web Locks");
    const request = vi.fn().mockRejectedValue(new Error("lock unavailable"));
    await expect(acquireStorageTabLock({ request } as unknown as LockManager)).rejects.toThrow("lock unavailable");
  });
});
