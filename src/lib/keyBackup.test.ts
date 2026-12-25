import { afterEach, describe, expect, it, vi } from "vitest";
import { MutationPartialError, type TeleCryptIOStorage } from "@telecrypt-io/storage";
import { backedUp, settleKeyBackupBeforeLogout, startBackupTracking, stopBackupTracking } from "./keyBackup";

const clients: TeleCryptIOStorage[] = [];
function fixture(deviceId = "DEVICE") {
  const waitForKeyBackup = vi.fn().mockResolvedValue("backed_up");
  const storage = {
    getClient: () => ({ getHomeserverUrl: () => "https://matrix.example.test", getUserId: () => "@alice:example.test", getDeviceId: () => deviceId }),
    waitForKeyBackup,
    startSync: vi.fn().mockResolvedValue(undefined),
  } as unknown as TeleCryptIOStorage;
  clients.push(storage);
  return { storage, waitForKeyBackup };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
afterEach(() => {
  for (const storage of clients.splice(0)) stopBackupTracking(storage);
  sessionStorage.clear();
  localStorage.clear();
});

describe("browser write and logout backup settlement", () => {
  it("does not report a write complete until backup finishes", async () => {
    const { storage, waitForKeyBackup } = fixture();
    const backup = deferred<"backed_up" | "deleted">();
    waitForKeyBackup.mockReturnValue(backup.promise);
    const operation = vi.fn().mockResolvedValue({ id: "$file" });
    let finished = false;
    const result = backedUp(operation, "file upload", () => "!vault")(storage).then(() => { finished = true; });
    await vi.waitFor(() => expect(waitForKeyBackup).toHaveBeenCalledWith("!vault", "$file"));
    expect(finished).toBe(false);
    const leaving = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);
    backup.resolve("backed_up");
    await result;
    const safeToLeave = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(safeToLeave);
    expect(safeToLeave.defaultPrevented).toBe(false);
  });

  it("retains a committed write across reload and retries backup without repeating it", async () => {
    const { storage, waitForKeyBackup } = fixture();
    waitForKeyBackup.mockRejectedValue(new Error("backup unavailable"));
    const operation = vi.fn().mockResolvedValue({ id: "$file" });
    await expect(backedUp(operation, "file upload", () => "!vault")(storage)).rejects.toMatchObject({
      operation: "file upload key backup", completedIds: ["$file"],
    });
    stopBackupTracking(storage);
    sessionStorage.clear(); // Simulate closing the original tab.
    const reloaded = fixture();
    startBackupTracking(reloaded.storage);
    const leaving = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);
    reloaded.waitForKeyBackup.mockRejectedValueOnce(new Error("still unavailable"));
    await expect(settleKeyBackupBeforeLogout(reloaded.storage)).rejects.toThrow("Keep this tab open");
    await settleKeyBackupBeforeLogout(reloaded.storage);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(reloaded.waitForKeyBackup).toHaveBeenCalledTimes(2);
    expect(localStorage.length).toBe(0);
  });

  it("waits for an in-flight write and prevents another write during logout", async () => {
    const { storage, waitForKeyBackup } = fixture();
    const mutation = deferred<{ id: string }>();
    const operation = vi.fn().mockReturnValue(mutation.promise);
    const write = backedUp(operation, "vault creation");
    const result = write(storage);
    let loggedOut = false;
    const logout = settleKeyBackupBeforeLogout(storage).then(() => { loggedOut = true; });
    await expect(write(storage)).rejects.toThrow("Logout is finishing");
    expect(loggedOut).toBe(false);
    mutation.resolve({ id: "!vault" });
    await result;
    await logout;
    expect(waitForKeyBackup).toHaveBeenCalledWith("!vault", undefined);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("clears a pending target when the SDK confirms remote deletion", async () => {
    const { storage, waitForKeyBackup } = fixture();
    waitForKeyBackup.mockRejectedValue(new Error("backup unavailable"));
    await expect(backedUp(async () => ({ id: "$file" }), "file upload", () => "!vault")(storage)).rejects.toThrow();
    waitForKeyBackup.mockResolvedValueOnce("deleted");
    await settleKeyBackupBeforeLogout(storage);
    expect(waitForKeyBackup).toHaveBeenCalledTimes(2);
    expect(localStorage.length).toBe(0);
  });

  it("settles backup targets from a committed upload error and preserves the mutation error", async () => {
    const { storage, waitForKeyBackup } = fixture();
    const mutation = new MutationPartialError(
      "upload file",
      ["mxc://example.test/media", "$file"],
      "the listing readback failed",
      { treeId: "!vault", backupTargets: [{ treeId: "!vault", fileId: "$file" }] },
    );
    const upload = vi.fn().mockRejectedValue(mutation);

    await expect(backedUp(upload, "file upload", () => "!vault")(storage)).rejects.toBe(mutation);

    expect(waitForKeyBackup).toHaveBeenCalledWith("!vault", "$file");
    expect(upload).toHaveBeenCalledTimes(1);
    expect(localStorage.length).toBe(0);
  });

  it("retains partial-write backup targets across reload and retries without repeating upload", async () => {
    const { storage, waitForKeyBackup } = fixture();
    const mutation = new MutationPartialError(
      "upload file",
      ["mxc://example.test/media", "$file"],
      "the listing readback failed",
      { treeId: "!vault", backupTargets: [{ treeId: "!vault", fileId: "$file" }] },
    );
    const upload = vi.fn().mockRejectedValue(mutation);
    waitForKeyBackup.mockRejectedValue(new Error("backup unavailable"));
    await expect(backedUp(upload, "file upload", () => "!vault")(storage)).rejects.toMatchObject({
      operation: "upload file",
      completedIds: ["mxc://example.test/media", "$file"],
      backupTargets: [{ treeId: "!vault", fileId: "$file" }],
    });
    expect(localStorage.length).toBe(1);

    stopBackupTracking(storage);
    sessionStorage.clear(); // Simulate closing the original tab.
    const reloaded = fixture();
    startBackupTracking(reloaded.storage);
    await settleKeyBackupBeforeLogout(reloaded.storage);

    expect(reloaded.waitForKeyBackup).toHaveBeenCalledWith("!vault", "$file");
    expect(upload).toHaveBeenCalledTimes(1);
    expect(localStorage.length).toBe(0);
  });

  it("retains a partial rename across reload and accepts confirmed deletion on logout retry", async () => {
    const { storage, waitForKeyBackup } = fixture();
    const rename = vi.fn().mockRejectedValue(new MutationPartialError(
      "rename file", ["$metadata"], "readback failed",
      { treeId: "!vault", backupTargets: [{ treeId: "!vault", fileId: "$file", metadataEventId: "$metadata" }] },
    ));
    waitForKeyBackup.mockRejectedValue(new Error("backup unavailable"));
    await expect(backedUp(rename, "file rename", () => "!vault")(storage)).rejects.toMatchObject({
      operation: "rename file", backupTargets: [{ treeId: "!vault", fileId: "$file", metadataEventId: "$metadata" }],
    });
    stopBackupTracking(storage);
    sessionStorage.clear(); // Simulate closing the original tab.
    const reloaded = fixture();
    reloaded.waitForKeyBackup.mockRejectedValueOnce(new Error("still unavailable"));
    await expect(settleKeyBackupBeforeLogout(reloaded.storage)).rejects.toThrow("Keep this tab open");
    reloaded.waitForKeyBackup.mockResolvedValueOnce("deleted");
    await settleKeyBackupBeforeLogout(reloaded.storage);
    expect(reloaded.waitForKeyBackup).toHaveBeenCalledWith("!vault", "$file", { metadataEventId: "$metadata" });
    expect(rename).toHaveBeenCalledTimes(1);
    expect(reloaded.waitForKeyBackup).toHaveBeenCalledTimes(2);
    expect(localStorage.length).toBe(0);
  });

  it("retains the exact target from a successful rename across a failed backup and reload", async () => {
    const { storage, waitForKeyBackup } = fixture();
    const target = { treeId: "!vault", fileId: "$file", metadataEventId: "$first-name" };
    const rename = vi.fn().mockResolvedValue({ id: "$file", name: "first", backupTarget: target });
    waitForKeyBackup.mockRejectedValue(new Error("backup unavailable"));
    await expect(backedUp(rename, "file rename", () => "!vault")(storage)).rejects.toMatchObject({
      backupTargets: [target],
    });
    stopBackupTracking(storage);
    sessionStorage.clear(); // Simulate closing the original tab.
    const reloaded = fixture();
    await settleKeyBackupBeforeLogout(reloaded.storage);
    expect(reloaded.waitForKeyBackup).toHaveBeenCalledWith("!vault", "$file", { metadataEventId: "$first-name" });
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it("does not apply another device's pending backup to this logout", async () => {
    const { storage, waitForKeyBackup } = fixture("FIRST");
    waitForKeyBackup.mockRejectedValue(new Error("backup unavailable"));
    await expect(backedUp(async () => ({ id: "!vault" }), "vault creation")(storage)).rejects.toThrow();
    const other = fixture("SECOND");
    await settleKeyBackupBeforeLogout(other.storage);
    expect(other.waitForKeyBackup).not.toHaveBeenCalled();
  });
});

it("recovers a committed upload receipt after tab closure before backup-target persistence", async () => {
  const { savePendingUpload, loadPendingUploads } = await import("./pendingUploads");
  const account = { homeserver: "https://matrix.example.test", userId: "@alice:example.test" };
  const receipt = { treeId: "!vault", mediaId: "mxc://example.test/accepted", fileId: "$attachment", metadataEventId: "$attachment" };
  savePendingUpload(account, receipt);
  sessionStorage.clear();
  const reloaded = fixture();
  await settleKeyBackupBeforeLogout(reloaded.storage);
  expect(reloaded.waitForKeyBackup).toHaveBeenCalledWith(receipt.treeId, receipt.fileId, { metadataEventId: receipt.fileId });
  expect(loadPendingUploads(account)).toEqual([]);
});

it("forgetDeletedBackup clears both pending backups and upload receipts for deleted files and vaults", async () => {
  const { savePendingUpload, loadPendingUploads } = await import("./pendingUploads");
  const { forgetDeletedBackup, getPendingBackups, trackPendingBackup } = await import("./keyBackup");
  const account = { homeserver: "https://matrix.example.test", userId: "@alice:example.test" };
  const { storage } = fixture();
  trackPendingBackup(storage, { treeId: "!vault", fileId: "$f1", metadataEventId: "$f1", mediaId: "mxc://example.test/m1" });
  trackPendingBackup(storage, { treeId: "!vault", fileId: "$f2", metadataEventId: "$f2", mediaId: "mxc://example.test/m2" });
  savePendingUpload(account, { treeId: "!vault", fileId: "$f1", mediaId: "mxc://example.test/m1", status: "backup-pending" });
  savePendingUpload(account, { treeId: "!vault", fileId: "$f2", mediaId: "mxc://example.test/m2", status: "backup-pending" });

  forgetDeletedBackup(storage, "!vault", "$f1");
  expect(getPendingBackups(storage)).toHaveLength(1);
  expect(loadPendingUploads(account)).toHaveLength(1);

  // Deleting the whole vault (fileId === undefined) clears all remaining vault targets and receipts.
  forgetDeletedBackup(storage, "!vault");
  expect(getPendingBackups(storage)).toEqual([]);
  expect(loadPendingUploads(account)).toEqual([]);
});
