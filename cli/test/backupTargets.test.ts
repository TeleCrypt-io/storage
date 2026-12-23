import { expect, it, vi } from "vitest";
import type { TeleCryptIOStorage } from "@telecrypt-io/storage";
import { acquireProfileLock } from "../src/profile.js";
import { uploadReceiptWriter, pendingUploads } from "../src/uploadReceipts.js";
import { pendingBackupTargets, persistBackupTargets, settlePendingBackupTargets } from "../src/backupTargets.js";

it("recovers exact attachment backup work from a receipt before outer mutation persistence", async () => {
  const lock = acquireProfileLock();
  try {
    const receipt = { treeId: "!vault:example.test", mediaId: "mxc://example.test/accepted", fileId: "$attachment", metadataEventId: "$attachment" };
    await uploadReceiptWriter(receipt.treeId)(receipt);
    expect(pendingBackupTargets()).toEqual([receipt]);
    const waitForKeyBackup = vi.fn().mockResolvedValue("backed_up");
    const storage = { waitForKeyBackup } as unknown as TeleCryptIOStorage;
    await settlePendingBackupTargets(storage);
    expect(waitForKeyBackup).toHaveBeenCalledWith(receipt.treeId, receipt.fileId, { metadataEventId: receipt.fileId });
    expect(pendingUploads()).toEqual([receipt]); // Backup does not commit an absent listing.
    await uploadReceiptWriter(receipt.treeId)({ ...receipt, listingEventId: "$listing" });
    await settlePendingBackupTargets(storage);
    expect(pendingUploads()).toEqual([]);
    expect(pendingBackupTargets()).toEqual([]);
  } finally { lock.release(); }
});
it("persists exact rename events through failure and settles them on a later invocation", async () => {
  const lock = acquireProfileLock();
  try {
    const target = { treeId: "!vault:example.test", fileId: "$attachment", metadataEventId: "$rename" };
    persistBackupTargets([target]);
    const storage = { waitForKeyBackup: vi.fn().mockRejectedValue(new Error("backup unavailable")) };
    await expect(settlePendingBackupTargets(storage as unknown as TeleCryptIOStorage)).rejects.toThrow();
    expect(pendingBackupTargets()).toEqual([target]);
    const retry = { waitForKeyBackup: vi.fn().mockResolvedValue("backed_up") };
    await settlePendingBackupTargets(retry as unknown as TeleCryptIOStorage);
    expect(retry.waitForKeyBackup).toHaveBeenCalledWith(target.treeId, target.fileId, { metadataEventId: "$rename" });
    expect(pendingBackupTargets()).toEqual([]);
  } finally { lock.release(); }
});
