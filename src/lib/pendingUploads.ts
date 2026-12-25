import type { UploadReceipt } from "@telecrypt-io/storage";
import type { Session } from "./session";

export type PendingUpload = UploadReceipt;

type Account = Pick<Session, "homeserver" | "userId">;

function storageKey(account: Account): string {
  return `telecrypt-io-ui:pending-uploads:${JSON.stringify([account.homeserver, account.userId])}`;
}

export function samePendingUpload(a: PendingUpload, b: PendingUpload): boolean {
  return a.treeId === b.treeId && a.mediaId === b.mediaId && a.fileId === b.fileId;
}

/** True only for unacknowledged or uncertain uploads that have not committed a file event. */
export function isCleanupPendingUpload(item: PendingUpload): boolean {
  return !item.fileId && item.status !== "backup-pending";
}

export function loadPendingUploads(account: Account): PendingUpload[] {
  const raw = window.localStorage.getItem(storageKey(account));
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Stored upload cleanup details are invalid");
  }
  if (!Array.isArray(parsed) || !parsed.every((item: unknown) => {
    if (!item || typeof item !== "object") return false;
    const target = item as Partial<PendingUpload>;
    return typeof target.treeId === "string" && target.treeId.length > 0 &&
      typeof target.mediaId === "string" && target.mediaId.length > 0 &&
      (target.fileId === undefined || typeof target.fileId === "string") &&
      (target.transactionId === undefined || typeof target.transactionId === "string") &&
      (target.status === undefined || target.status === "uploading" || target.status === "uncertain" || target.status === "backup-pending");
  })) throw new Error("Stored upload cleanup details are invalid");
  return parsed as PendingUpload[];
}

export function savePendingUpload(account: Account, target: PendingUpload): void {
  const pending = loadPendingUploads(account);
  const existing = pending.findIndex((item) => item.treeId === target.treeId && item.mediaId === target.mediaId);
  if (existing < 0) pending.push(target);
  else pending[existing] = target;
  window.localStorage.setItem(storageKey(account), JSON.stringify(pending));
}

export function clearPendingUpload(account: Account, target: PendingUpload): void {
  const remaining = loadPendingUploads(account).filter((item) => !samePendingUpload(item, target));
  if (remaining.length) window.localStorage.setItem(storageKey(account), JSON.stringify(remaining));
  else window.localStorage.removeItem(storageKey(account));
}

export function clearPendingUploadsForTarget(account: Account, treeId: string, fileId?: string): void {
  const existing = loadPendingUploads(account);
  const remaining = existing.filter((item) => {
    if (item.treeId !== treeId) return true;
    if (fileId === undefined) return false;
    return item.fileId !== fileId;
  });
  if (remaining.length === existing.length) return;
  if (remaining.length) window.localStorage.setItem(storageKey(account), JSON.stringify(remaining));
  else window.localStorage.removeItem(storageKey(account));
}

export function clearCleanupPendingUploads(account: Account): void {
  const existing = loadPendingUploads(account);
  const remaining = existing.filter((item) => !isCleanupPendingUpload(item));
  if (remaining.length === existing.length) return;
  if (remaining.length) window.localStorage.setItem(storageKey(account), JSON.stringify(remaining));
  else window.localStorage.removeItem(storageKey(account));
}
