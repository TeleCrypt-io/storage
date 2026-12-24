import { loadSession, type Session } from "./session";

type CleanupTarget = Pick<Session, "homeserver" | "userId" | "deviceId">;
const KEY = "telecrypt-io-ui:local-key-cleanup";
const identity = (target: CleanupTarget) => JSON.stringify([target.homeserver, target.userId, target.deviceId]);

function obligations(): CleanupTarget[] {
  const raw = localStorage.getItem(KEY);
  if (!raw) return [];
  let targets: unknown;
  try {
    targets = JSON.parse(raw);
  } catch {
    localStorage.removeItem(KEY);
    return [];
  }
  if (
    !Array.isArray(targets) ||
    targets.some((t) => !t || typeof t.homeserver !== "string" || typeof t.userId !== "string" || typeof t.deviceId !== "string")
  ) {
    localStorage.removeItem(KEY);
    return [];
  }
  return targets as CleanupTarget[];
}

export function rememberLocalCleanup(target: CleanupTarget): void {
  const targets = obligations();
  if (!targets.some((t) => identity(t) === identity(target))) {
    targets.push({ homeserver: target.homeserver, userId: target.userId, deviceId: target.deviceId });
  }
  localStorage.setItem(KEY, JSON.stringify(targets));
}

export async function finishLocalCleanup(target: CleanupTarget): Promise<void> {
  const active = loadSession();
  if (active && identity(active) === identity(target)) return;
  const prefix = `telecrypt-io-storage::${target.userId}::${target.deviceId}`;
  for (const suffix of ["::matrix-sdk-crypto", "::matrix-sdk-crypto-meta", "::key-safe"]) {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(prefix + suffix);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(new Error("Could not erase local encryption keys; retry logout"));
      request.onblocked = () => reject(new Error("Local key cleanup is blocked. Close other tabs using this device, then retry."));
    });
  }
  const remaining = obligations().filter((t) => identity(t) !== identity(target));
  if (remaining.length) localStorage.setItem(KEY, JSON.stringify(remaining));
  else localStorage.removeItem(KEY);
}

export async function resumeLocalCleanup(): Promise<void> {
  for (const target of obligations()) {
    await finishLocalCleanup(target);
  }
}
