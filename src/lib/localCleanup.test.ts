import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { finishLocalCleanup, rememberLocalCleanup, resumeLocalCleanup } from "./localCleanup";
import { loadSession, saveSessionIfCurrent, type Session } from "./session";
const target: Session = { homeserver: "http://localhost:8008", userId: "@alice:localhost:8008", deviceId: "OLD", oidcIssuer: "https://auth.example.test/", oidcClientId: "client", accessToken: "secret-access", refreshToken: "secret-refresh" };
const prefix = `telecrypt-io-storage::${target.userId}::${target.deviceId}`;
beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });
afterEach(() => vi.restoreAllMocks());

it("stores only device identity and resumes local deletion after tab closure", async () => {
  rememberLocalCleanup(target);
  expect(JSON.stringify(localStorage)).not.toContain("secret-");
  const remove = vi.spyOn(indexedDB, "deleteDatabase");
  sessionStorage.clear();
  await resumeLocalCleanup();
  expect(remove.mock.calls.map(([name]) => name)).toEqual([prefix + "::matrix-sdk-crypto", prefix + "::matrix-sdk-crypto-meta", prefix + "::key-safe"]);
  expect(localStorage.length).toBe(0);
});
it("retains a blocked cleanup obligation until an actual successful retry", async () => {
  const request = {} as IDBOpenDBRequest;
  const remove = vi.spyOn(indexedDB, "deleteDatabase").mockImplementationOnce(() => { queueMicrotask(() => request.onblocked?.(new Event("blocked") as IDBVersionChangeEvent)); return request; });
  rememberLocalCleanup(target);
  await expect(finishLocalCleanup(target)).rejects.toThrow("blocked");
  expect(localStorage.length).toBe(1);
  remove.mockRestore();
  await resumeLocalCleanup();
  expect(localStorage.length).toBe(0);
});
it("does not erase an active session reusing the device, or its encryption databases", async () => {
  rememberLocalCleanup(target);
  saveSessionIfCurrent(target, null);
  const remove = vi.spyOn(indexedDB, "deleteDatabase");
  await resumeLocalCleanup();
  expect(remove).not.toHaveBeenCalled();
  expect(loadSession()).toEqual(target);
  expect(localStorage.length).toBe(1);
});
it("cleans the old device without clearing a newer session", async () => {
  rememberLocalCleanup(target);
  const newer = { ...target, deviceId: "NEW", accessToken: "new-access", refreshToken: "new-refresh" };
  saveSessionIfCurrent(newer, null);
  await resumeLocalCleanup();
  expect(loadSession()).toEqual(newer);
  expect(localStorage.length).toBe(0);
});
