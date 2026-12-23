import type { UploadReceipt, UploadReceiptWriter } from "@telecrypt-io/storage/core";
import { uploadReceiptsPath, readPrivateFile, writePrivateFile, profileDir, type ProfileLock } from "./profile.js";

export function pendingUploads(dir = profileDir(), lock?: ProfileLock): UploadReceipt[] {
  const bytes = readPrivateFile(uploadReceiptsPath(dir), lock);
  if (!bytes) return [];
  const receipts: unknown = JSON.parse(bytes.toString("utf8"));
  if (!Array.isArray(receipts) || !receipts.every((receipt) =>
    receipt && typeof receipt.treeId === "string" && typeof receipt.mediaId === "string" &&
    (receipt.fileId === undefined || typeof receipt.fileId === "string"))) {
    throw new Error("Invalid saved upload receipts");
  }
  return receipts;
}
export function uploadReceiptWriter(treeId: string): UploadReceiptWriter {
  let mediaId: string | undefined;
  return (receipt) => {
    if (receipt) mediaId = receipt.mediaId;
    const receipts = pendingUploads().filter((item) => item.treeId !== treeId || item.mediaId !== mediaId);
    if (receipt) receipts.push(receipt);
    writePrivateFile(uploadReceiptsPath(), JSON.stringify(receipts) + "\n");
  };
}

export function clearUploadReceipt(treeId: string, mediaId: string, dir = profileDir(), lock?: ProfileLock): void {
  const receipts = pendingUploads(dir, lock).filter((item) => item.treeId !== treeId || item.mediaId !== mediaId);
  writePrivateFile(uploadReceiptsPath(dir), JSON.stringify(receipts) + "\n", lock);
}
