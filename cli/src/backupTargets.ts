import type { TeleCryptIOStorage } from "@telecrypt-io/storage";
import { backupTargetKey, settleBackupTargets, type BackupTarget } from "@telecrypt-io/storage/core";
import { backupTargetsPath, profileDir, readPrivateFile, writePrivateFile, type ProfileLock } from "./profile.js";
import { clearUploadReceipt, pendingUploads } from "./uploadReceipts.js";

export function pendingBackupTargets(dir = profileDir(), lock?: ProfileLock): BackupTarget[] {
  const bytes = readPrivateFile(backupTargetsPath(dir), lock);
  const targets: unknown = bytes ? JSON.parse(bytes.toString("utf8")) : [];
  if (!Array.isArray(targets) || targets.some((t) => !t || typeof t.treeId !== "string" ||
    (t.fileId !== undefined && typeof t.fileId !== "string") || (t.metadataEventId !== undefined && typeof t.metadataEventId !== "string"))) {
    throw new Error("Invalid saved key backup targets; preserve the profile");
  }
  const exact = new Map((targets as BackupTarget[]).map((t) => [backupTargetKey(t), t]));
  // Recover the interval between an acknowledged attachment and the outer
  // mutation's backup persistence, including a process killed mid-publication.
  for (const receipt of pendingUploads(dir, lock)) if (receipt.fileId) {
    const target = { ...receipt, metadataEventId: receipt.metadataEventId ?? receipt.fileId };
    exact.set(backupTargetKey(target), { ...exact.get(backupTargetKey(target)), ...target });
  }
  return [...exact.values()];
}
export function persistBackupTargets(targets: readonly BackupTarget[], settled = false, dir = profileDir(), lock?: ProfileLock): void {
  const remaining = new Map(pendingBackupTargets(dir, lock).map((t) => [backupTargetKey(t), t]));
  for (const target of targets) {
    if (settled) remaining.delete(backupTargetKey(target));
    else remaining.set(backupTargetKey(target), target);
    if (settled && target.mediaId && target.listingEventId) clearUploadReceipt(target.treeId, target.mediaId, dir, lock);
  }
  writePrivateFile(backupTargetsPath(dir), JSON.stringify([...remaining.values()]) + "\n", lock);
}
export async function settlePendingBackupTargets(storage: TeleCryptIOStorage, signal?: AbortSignal, dir = profileDir(), lock?: ProfileLock): Promise<void> {
  await settleBackupTargets(storage, pendingBackupTargets(dir, lock), (targets, settled) => persistBackupTargets(targets, settled, dir, lock), signal);
}
