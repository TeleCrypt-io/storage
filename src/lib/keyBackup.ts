import { clearPendingUpload, clearPendingUploadsForTarget, loadPendingUploads } from "./pendingUploads";
import { backedUpMutation, settleBackupTargets, backupTargetKey, type BackupTarget, StorageError, type TeleCryptIOStorage } from "@telecrypt-io/storage";
import type { Session } from "./session";

type Target = BackupTarget;
interface PendingBackup {
  key: string;
  targets: Map<string, Target>;
  writes: Set<Promise<unknown>>;
  closing: boolean;
  beforeUnload: (event: BeforeUnloadEvent) => void;
}
const pending = new WeakMap<TeleCryptIOStorage, PendingBackup>();
const targetKey = backupTargetKey;

function parseTargets(raw: string | null): Target[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is Target =>
        Boolean(item) && typeof item === "object" && typeof (item as Target).treeId === "string",
    );
  } catch {
    return [];
  }
}

function state(storage: TeleCryptIOStorage): PendingBackup {
  const existing = pending.get(storage);
  if (existing) return existing;
  const client = storage.getClient();
  const key = `telecrypt-io-ui:pending-key-backups:${JSON.stringify([
    client.getHomeserverUrl(), client.getUserId(), client.getDeviceId(),
  ])}`;
  const targets = parseTargets(localStorage.getItem(key) ?? sessionStorage.getItem(key));
  const recovered = new Map(targets.map((target) => [targetKey(target), target]));
  try {
    const homeserver = client.getHomeserverUrl?.();
    const userId = client.getUserId?.();
    if (homeserver && userId) {
      for (const receipt of loadPendingUploads({ homeserver, userId })) {
        if (receipt.fileId) {
          const target = { ...receipt, metadataEventId: receipt.metadataEventId ?? receipt.fileId };
          recovered.set(targetKey(target), { ...recovered.get(targetKey(target)), ...target });
        }
      }
    }
  } catch {
    // Corrupt upload receipts are surfaced by FileManager; never crash backup state boot.
  }
  const value: PendingBackup = {
    key, targets: recovered,
    writes: new Set(), closing: false,
    beforeUnload(event) {
      if (value.targets.size || value.writes.size) {
        event.preventDefault();
        event.returnValue = "";
      }
    },
  };
  pending.set(storage, value);
  window.addEventListener("beforeunload", value.beforeUnload);
  return value;
}

export function startBackupTracking(storage: TeleCryptIOStorage): void {
  state(storage);
}

export function getPendingBackups(storage: TeleCryptIOStorage): Target[] {
  return [...state(storage).targets.values()];
}

export function trackPendingBackup(storage: TeleCryptIOStorage, target: Target): void {
  const value = state(storage);
  persistTargets(storage, value, [target], false);
}

export async function retryPendingBackups(storage: TeleCryptIOStorage, signal?: AbortSignal): Promise<void> {
  const value = state(storage);
  if (!value.targets.size) return;
  await settleBackupTargets(
    storage,
    [...value.targets.values()],
    (targets, settled) => persistTargets(storage, value, targets, settled),
    signal,
  );
}

function persist(value: PendingBackup) {
  if (value.targets.size) localStorage.setItem(value.key, JSON.stringify([...value.targets.values()]));
  else localStorage.removeItem(value.key);
  sessionStorage.removeItem(value.key);
}

function persistTargets(storage: TeleCryptIOStorage, value: PendingBackup, targets: readonly Target[], settled?: boolean) {
  for (const target of targets) {
    const key = targetKey(target);
    if (!settled) value.targets.set(key, target);
    else value.targets.delete(key);
  }
  persist(value);
  if (settled) {
    const client = storage.getClient();
    const account = { homeserver: client.getHomeserverUrl(), userId: client.getUserId()! };
    for (const target of targets) if (target.mediaId && target.fileId) {
      clearPendingUpload(account, { treeId: target.treeId, mediaId: target.mediaId, fileId: target.fileId });
    }
  }
}

/** Keep the committed result separate from backup failure; never repeat the write. */
export function backedUp<Args extends unknown[], Result extends { id: string; backupTarget?: Target }>(
  operation: (storage: TeleCryptIOStorage, ...args: Args) => Promise<Result>,
  label: string,
  fileTree?: (args: Args) => string,
) {
  return (storage: TeleCryptIOStorage, ...args: Args): Promise<Result> => {
    const value = state(storage);
    if (value.closing) return Promise.reject(new StorageError("Logout is finishing pending changes"));
    const write = backedUpMutation(storage, () => operation(storage, ...args), label, {
      fileTreeId: fileTree?.(args),
      persist: (targets, settled) => persistTargets(storage, value, targets, settled),
    });
    value.writes.add(write);
    void write.finally(() => value.writes.delete(write)).catch(() => undefined);
    return write;
  };
}

/** Finish live writes before stopping crypto or revoking this device's session. */
export async function settleKeyBackupBeforeLogout(storage: TeleCryptIOStorage): Promise<void> {
  const value = state(storage);
  value.closing = true;
  try {
    await Promise.allSettled([...value.writes]);
    if (value.targets.size) await storage.startSync();
    await settleBackupTargets(storage, [...value.targets.values()], (targets, settled) => persistTargets(storage, value, targets, settled));
  } catch (cause) {
    value.closing = false;
    throw new StorageError(
      "Decryption keys are not backed up yet. Keep this tab open and retry logging out when the connection recovers.",
      { cause },
    );
  }
}

export function hasPersistedPendingBackups(
  account: Pick<Session, "homeserver" | "userId" | "deviceId">,
): boolean {
  const key = `telecrypt-io-ui:pending-key-backups:${JSON.stringify([
    account.homeserver, account.userId, account.deviceId,
  ])}`;
  if (parseTargets(localStorage.getItem(key) ?? sessionStorage.getItem(key)).length > 0) {
    return true;
  }
  try {
    return loadPendingUploads(account).some((receipt) => Boolean(receipt.fileId) || receipt.status === "backup-pending");
  } catch {
    return true;
  }
}

export async function hasPersistedUnconfirmedKeySafe(
  account: Pick<Session, "userId" | "deviceId">,
): Promise<boolean> {
  if (typeof indexedDB === "undefined") return false;
  const dbName = `telecrypt-io-storage::${account.userId}::${account.deviceId}::key-safe`;
  return new Promise<boolean>((resolve) => {
    let createdFresh = false;
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = () => {
      createdFresh = true;
      if (!req.result.objectStoreNames.contains("state")) {
        req.result.createObjectStore("state");
      }
    };
    req.onerror = () => resolve(true);
    req.onblocked = () => resolve(true);
    req.onsuccess = () => {
      const db = req.result;
      if (createdFresh) {
        db.close();
        try {
          indexedDB.deleteDatabase(dbName);
        } catch {
          // Ignore best-effort cleanup of empty probe DB.
        }
        resolve(false);
        return;
      }
      try {
        const tx = db.transaction("state", "readonly");
        const getReq = tx.objectStore("state").get("setup");
        tx.oncomplete = () => {
          const val = getReq.result as { recoveryKey?: unknown } | undefined;
          db.close();
          resolve(typeof val?.recoveryKey === "string" && val.recoveryKey.length > 0);
        };
        tx.onerror = () => {
          db.close();
          resolve(true);
        };
        tx.onabort = () => {
          db.close();
          resolve(true);
        };
      } catch {
        db.close();
        resolve(true);
      }
    };
  });
}

export function forgetDeletedBackup(storage: TeleCryptIOStorage, treeId: string, fileId?: string): void {
  const value = state(storage);
  for (const [key, target] of value.targets) {
    if (target.treeId === treeId && (fileId === undefined || target.fileId === fileId)) {
      value.targets.delete(key);
    }
  }
  persist(value);
  const client = storage.getClient();
  const homeserver = client.getHomeserverUrl?.();
  const userId = client.getUserId?.();
  if (homeserver && userId) {
    try {
      clearPendingUploadsForTarget({ homeserver, userId }, treeId, fileId);
    } catch {
      // Corrupt receipt storage is surfaced by FileManager.
    }
  }
}

export function stopBackupTracking(storage: TeleCryptIOStorage): void {
  const value = pending.get(storage);
  if (value) window.removeEventListener("beforeunload", value.beforeUnload);
  pending.delete(storage);
}

/** Release the write barrier when logout/replacement preflight is cancelled. */
export function resumeBackupTracking(storage: TeleCryptIOStorage): void { state(storage).closing = false; }
