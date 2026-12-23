import {
  requestServerLogout as sharedLogout,
  type LogoutCredentials,
  type RefreshedLogoutCredentials,
  StorageError,
} from "@telecrypt-io/storage/core";
import {
  acquireProfileLock,
  clearProfileUnlocked,
  hasLogoutMarker,
  readPendingSession,
  readSession,
  profileDir,
  throwWithLockReleaseFailure,
  writeLogoutMarkerUnlocked,
  writePendingSessionUnlocked,
  writeSessionUnlocked,
} from "./profile.js";
import type { ProfileLock } from "./profile.js";
import { assertTrustedHomeserver } from "./oidc.js";
import { commandSignal } from "./cancellation.js";
import { settlePendingBackupTargets } from "./backupTargets.js";
import { pendingUploads } from "./uploadReceipts.js";
import { openStorage, waitForBackupSettled } from "./storage.js";

const DEFAULT_LOGOUT_TIMEOUT_MS = 10_000;

export async function requestServerLogout(
  session: LogoutCredentials,
  timeoutMs = 10_000,
  externalSignal?: AbortSignal,
  onRefreshed?: (credentials: RefreshedLogoutCredentials) => void,
): Promise<void> {
  assertTrustedHomeserver(session.homeserver, session.matrixServerName);
  return sharedLogout(session, timeoutMs, externalSignal, onRefreshed);
}

function localLogoutCleanupError(cause: unknown): StorageError {
  return new StorageError("server logout succeeded but local cleanup is incomplete — retry logout", { cause });
}

export interface LogoutResult {
  hadSession: boolean;
  serverLogout: "revoked" | "not-needed";
}

/** Completes local cleanup after the server has confirmed revocation. The
 * marker makes a later retry idempotent if deletion is interrupted. If marker
 * persistence itself fails, direct cleanup is attempted before surfacing the
 * incomplete local state. */
export function finishRemoteLogout(dir: string = profileDir(), heldLock?: ProfileLock): void {
  try {
    writeLogoutMarkerUnlocked(dir, heldLock);
  } catch (markerError) {
    try {
      clearProfileUnlocked(dir, heldLock);
      return;
    } catch (localCleanupError) {
      throw localLogoutCleanupError(new AggregateError(
        [markerError, localCleanupError],
        "server logout local cleanup failed",
      ));
    }
  }
  try {
    // Remove the marker last so an interrupted cleanup can be retried without
    // presenting the revoked token again.
    clearProfileUnlocked(dir, heldLock);
  } catch (localCleanupError) {
    throw localLogoutCleanupError(localCleanupError);
  }
}

/**
 * Revokes the remote session before deleting local credentials. If revocation
 * fails, the profile remains intact so the caller can retry when connectivity
 * returns. Local state is only removed after the server confirms success.
 */
export async function logoutProfile(
  dir: string = profileDir(),
  signal: AbortSignal = commandSignal,
  options: { abandonUnconfirmedRecoveryKey?: boolean } = {},
): Promise<LogoutResult> {
  const lock = acquireProfileLock(dir);
  let operationFailed = false;
  let operationError: unknown;
  try {
    const remoteAlreadyRevoked = hasLogoutMarker(dir, lock);
    const session = readSession(dir, lock);
    const pending = readPendingSession(dir, lock);
    if (session && pending) {
      throw new StorageError("profile contains both complete and pending login state; inspect it before retrying");
    }
    let revocable = session ?? pending;
    if (revocable && !remoteAlreadyRevoked) {
      if (session) {
        const opened = await openStorage(dir, signal, true, lock);
        let backupError: unknown;
        try {
          await opened.run(async (operationSignal) => {
            const status = await opened.storage.keySafe.getStatus(operationSignal);
            if (status.state === "confirmation-required" && !options.abandonUnconfirmedRecoveryKey) {
              throw new StorageError("Recovery Key is unconfirmed. Save it with `telecrypt-io storage key-safe setup --output <new-private-file>`, then run `telecrypt-io storage key-safe confirm-saved`. To deliberately abandon it and permanently lock access to the created Safe, use logout --abandon-unconfirmed-recovery-key.");
            }
            await settlePendingBackupTargets(opened.storage, operationSignal, dir, lock);
            if (status.state !== "ready") return;
            await waitForBackupSettled(opened.storage, undefined, operationSignal);
          },
            "key backup settlement",
          );
        } catch (error) {
          backupError = error;
        }
        try {
          await opened.close();
        } catch (error) {
          if (backupError) throw new AggregateError([backupError, error], "key backup and profile cleanup failed; retry logout");
          throw error;
        }
        if (backupError) throw new StorageError(backupError instanceof StorageError ? backupError.message : "key backup did not settle; keep this profile and retry logout", { cause: backupError });
      }
      // Shutdown can persist rotated credentials; read only now, under this lock.
      revocable = readSession(dir, lock) ?? readPendingSession(dir, lock);
      if (!revocable) throw new StorageError("logout credentials disappeared; preserve the profile and retry");
      if (pendingUploads(dir, lock).length) throw new StorageError("Upload receipts remain. Settle committed uploads or run storage file cleanup-upload before logout; retain this profile.");
      await requestServerLogout(
        revocable,
        DEFAULT_LOGOUT_TIMEOUT_MS,
        signal,
        (credentials) => {
          if (session) {
            writeSessionUnlocked({ ...readSession(dir, lock)!, ...credentials }, dir, lock);
          } else if (pending) {
            writePendingSessionUnlocked({ ...pending, ...credentials }, dir, lock);
          }
        },
      );
    }
    // The marker makes a retry idempotent: a successful remote revoke must
    // never force the user to present the old access token again merely
    // because local deletion was interrupted.
    if (revocable || remoteAlreadyRevoked) finishRemoteLogout(dir, lock);
    else clearProfileUnlocked(dir, lock);
    return {
      hadSession: revocable !== null,
      serverLogout: revocable || remoteAlreadyRevoked ? "revoked" : "not-needed",
    };
  } catch (error) {
    operationFailed = true;
    operationError = error;
    throw error;
  } finally {
    if (operationFailed) throwWithLockReleaseFailure(lock, operationError);
    lock.release();
  }
}
