import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { TeleCryptIOStorage } from "@telecrypt-io/storage";
import { getRuntimeSettings } from "../lib/buildConfig";
import { formatOperationError } from "../lib/formatOperationError";
import {
  hasPersistedPendingBackups,
  hasPersistedUnconfirmedKeySafe,
  resumeBackupTracking,
  settleKeyBackupBeforeLogout,
  startBackupTracking,
  stopBackupTracking,
} from "../lib/keyBackup";
import { finishLocalCleanup, rememberLocalCleanup, resumeLocalCleanup } from "../lib/localCleanup";
import {
  beginOidcLogin,
  clearDeviceId,
  completeOidcLoginFromCallback,
  handleUnmatchedOidcCallback,
  hasMatchingOidcCallback,
  hasOidcCallback,
  revokeSessionOnServer,
} from "../lib/oidcAuth";
import { clearCleanupPendingUploads, isCleanupPendingUpload, loadPendingUploads } from "../lib/pendingUploads";
import { clearSession, loadSession, saveSession, type Session } from "../lib/session";

export type ConnectionStatus = "signed-out" | "connecting" | "ready" | "error";

export interface ConnectLogEntry {
  at: number;
  message: string;
}

const UI_INIT_TIMEOUT_MS = 90_000;
const UI_SYNC_TIMEOUT_MS = 45_000;
const UI_CONNECT_TIMEOUT_MS = 120_000;

interface StorageContextValue {
  status: ConnectionStatus;
  session: Session | null;
  storage: TeleCryptIOStorage | null;
  accountSignal: AbortSignal | null;
  error: string | null;
  connectLog: ConnectLogEntry[];
  hasSavedSession: boolean;
  replacementAbandonRequired: boolean;
  retryConnect: () => Promise<void>;
  loginWithOidc: (options?: { abandonUnconfirmedRecoveryKey?: boolean; abandonInaccessibleUploads?: boolean }) => Promise<void>;
  logout: (options?: { abandonUnconfirmedRecoveryKey?: boolean; abandonInaccessibleUploads?: boolean }) => Promise<void>;
  logoutPending: boolean;
}

const StorageContext = createContext<StorageContextValue | null>(null);

function stopClientQuietly(client: TeleCryptIOStorage | null): void {
  if (!client) return;
  try {
    stopBackupTracking(client);
    client.getClient().stopClient();
  } catch {
    // Ignore stop errors during teardown.
  }
}

export function StorageProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<ConnectionStatus>("signed-out");
  const [session, setSession] = useState<Session | null>(null);
  const [storage, setStorage] = useState<TeleCryptIOStorage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connectLog, setConnectLog] = useState<ConnectLogEntry[]>([]);
  const [logoutPending, setLogoutPending] = useState(false);
  const [accountSignal, setAccountSignal] = useState<AbortSignal | null>(null);
  const [replacementAbandonRequired, setReplacementAbandonRequired] = useState(false);

  const genRef = useRef(0);
  const storageRef = useRef<TeleCryptIOStorage | null>(null);
  const sessionRef = useRef<Session | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const accountAbortRef = useRef<AbortController | null>(null);
  storageRef.current = storage;
  sessionRef.current = session;

  const appendLog = useCallback((message: string) => {
    setConnectLog((prev) => {
      if (message.startsWith("Downloading encryption engine") && prev.at(-1)?.message.startsWith("Downloading encryption engine")) {
        return [...prev.slice(0, -1), { at: Date.now(), message }];
      }
      return [...prev, { at: Date.now(), message }];
    });
  }, []);

  const stopActive = useCallback(() => {
    genRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    accountAbortRef.current?.abort();
    accountAbortRef.current = null;
    setAccountSignal(null);
    stopClientQuietly(storageRef.current);
    storageRef.current = null;
    sessionRef.current = null;
    setStorage(null);
    setSession(null);
    setConnectLog([]);
  }, []);

  const connect = useCallback(
    async (initialSession: Session) => {
      stopActive();
      const gen = genRef.current;
      const controller = new AbortController();
      abortRef.current = controller;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`Connection timed out after ${Math.round(UI_CONNECT_TIMEOUT_MS / 1000)}s`));
        }, UI_CONNECT_TIMEOUT_MS);
      });
      let currentSession = initialSession;
      let client: TeleCryptIOStorage | null = null;

      setStatus("connecting");
      setError(null);
      setReplacementAbandonRequired(false);
      setConnectLog([{ at: Date.now(), message: `Opening encrypted session for ${initialSession.userId}…` }]);

      try {
        const core = await import("../lib/core");
        const { homeserver, serverName } = getRuntimeSettings();
        const authMetadata = await Promise.race([
          core.discoverOidcIssuer(homeserver, controller.signal),
          timeoutPromise,
        ]);
        if (core.validateOidcEndpoint(authMetadata.issuer, "OIDC issuer") !== initialSession.oidcIssuer) {
          throw new Error("Authentication issuer changed; sign out and sign in again.");
        }
        const tokenRefreshFunction = core.buildTokenRefreshFunction(
          authMetadata,
          initialSession.oidcClientId,
          async (tokens) => {
            if (gen !== genRef.current) throw new Error("Session is no longer active");
            const next = core.applyRefreshedTokens(currentSession, tokens);
            saveSession(next);
            currentSession = next;
            sessionRef.current = next;
            setSession(next);
          },
          initialSession.deviceId,
        );
        const createFromOidc = core.TeleCryptIOStorage.createFromOidc as unknown as (
          options: Parameters<typeof core.TeleCryptIOStorage.createFromOidc>[0] & { serverName: string },
        ) => Promise<TeleCryptIOStorage>;
        let creationTimedOut = false;
        const creation = createFromOidc({
          baseUrl: homeserver,
          serverName,
          userId: initialSession.userId,
          accessToken: initialSession.accessToken,
          deviceId: initialSession.deviceId,
          refreshToken: initialSession.refreshToken,
          tokenRefreshFunction: (refreshToken: string, refreshSignal?: AbortSignal) => {
            if (gen !== genRef.current) return Promise.reject(new Error("Session is no longer active"));
            return tokenRefreshFunction(refreshToken, refreshSignal);
          },
          syncTimeoutMs: UI_SYNC_TIMEOUT_MS,
          initTimeoutMs: UI_INIT_TIMEOUT_MS,
          startClient: false,
          signal: controller.signal,
          onProgress: (msg: string) => {
            if (gen === genRef.current) appendLog(msg);
          },
        });
        void creation.then((late) => {
          if (creationTimedOut) stopClientQuietly(late);
        }).catch(() => undefined);
        client = await Promise.race([
          creation,
          timeoutPromise.catch((err) => {
            creationTimedOut = true;
            throw err;
          }),
        ]);
        if (gen !== genRef.current) {
          stopClientQuietly(client);
          return;
        }
        const acctAbort = new AbortController();
        accountAbortRef.current = acctAbort;
        setAccountSignal(acctAbort.signal);
        startBackupTracking(client);
        storageRef.current = client;
        sessionRef.current = currentSession;
        setStorage(client);
        setSession(currentSession);
        setStatus("ready");
      } catch (err) {
        stopClientQuietly(client);
        if (gen !== genRef.current) return;
        genRef.current += 1;
        const msg = formatOperationError(err);
        appendLog(`Failed: ${msg}`);
        setError(msg);
        setStatus("error");
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (abortRef.current === controller) abortRef.current = null;
      }
    },
    [appendLog, stopActive],
  );

  useEffect(() => {
    return () => {
      stopActive();
    };
  }, [stopActive]);

  useEffect(() => {
    const boot = async () => {
      try {
        await resumeLocalCleanup();
      } catch (err) {
        setError(formatOperationError(err));
        setStatus("error");
        return;
      }
      if (hasOidcCallback()) {
        if (!hasMatchingOidcCallback()) {
          const unmatchedError = await handleUnmatchedOidcCallback();
          if (unmatchedError) {
            setError(unmatchedError);
            const existing = loadSession();
            if (existing) {
              void connect(existing);
            } else {
              setStatus("error");
            }
            return;
          }
        } else {
          const gen = ++genRef.current;
          const controller = new AbortController();
          abortRef.current = controller;
          setStatus("connecting");
          setError(null);
          setConnectLog([{ at: Date.now(), message: "Completing sign-in…" }]);
          try {
            const s = await completeOidcLoginFromCallback(controller.signal);
            if (gen !== genRef.current) return;
            try {
              saveSession(s);
            } catch (saveErr) {
              await revokeSessionOnServer(s, controller.signal).catch(() => undefined);
              throw saveErr;
            }
            await connect(s);
          } catch (err) {
            if (gen !== genRef.current) return;
            setError(formatOperationError(err));
            setStatus("error");
          } finally {
            if (abortRef.current === controller) abortRef.current = null;
          }
          return;
        }
      }
      const existing = loadSession();
      if (existing) {
        void connect(existing);
      } else {
        setStatus("signed-out");
      }
    };
    void boot();
    // Run once on mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const ensureSafeToLeave = useCallback(
    async (
      live: TeleCryptIOStorage | null,
      current: Session | null,
      options?: { abandonUnconfirmedRecoveryKey?: boolean; abandonInaccessibleUploads?: boolean },
    ) => {
      const abandonUnconfirmed = Boolean(options?.abandonUnconfirmedRecoveryKey);
      const abandonUploads = Boolean(options?.abandonInaccessibleUploads);
      if (live) {
        const safe = await live.keySafe.getStatus();
        if (safe.state === "confirmation-required" && !abandonUnconfirmed) {
          throw new Error(
            "Save and confirm the Recovery Key before logging out, or explicitly confirm abandoning access to the created Safe.",
          );
        }
        await settleKeyBackupBeforeLogout(live);
      } else if (current) {
        if (await hasPersistedUnconfirmedKeySafe(current)) {
          if (!abandonUnconfirmed) {
            const err = new Error(
              "The saved session has an unconfirmed Recovery Key. Retry connection first, or explicitly confirm abandoning access to the created Safe.",
            );
            (err as Error & { requireAbandonConfirm?: boolean }).requireAbandonConfirm = true;
            throw err;
          }
        }
        if (hasPersistedPendingBackups(current) && !abandonUnconfirmed) {
          const err = new Error(
            "Decryption keys for recent uploads are still waiting for key backup. Retry connection first, or explicitly confirm abandoning local encryption keys.",
          );
          (err as Error & { requireAbandonConfirm?: boolean }).requireAbandonConfirm = true;
          throw err;
        }
      }
      if (current && loadPendingUploads(current).some(isCleanupPendingUpload)) {
        if (!abandonUploads) {
          const err = new Error("Finish or clean up pending uploads in Files before logging out.");
          (err as Error & { requireUploadAbandonConfirm?: boolean }).requireUploadAbandonConfirm = true;
          throw err;
        }
        clearCleanupPendingUploads(current);
      }
    },
    [],
  );

  const retryConnect = useCallback(async () => {
    const existing = sessionRef.current ?? loadSession();
    if (!existing) {
      setStatus("signed-out");
      setError(null);
      setReplacementAbandonRequired(false);
      return;
    }
    await connect(existing);
  }, [connect]);

  const loginWithOidc = useCallback(async (options?: { abandonUnconfirmedRecoveryKey?: boolean; abandonInaccessibleUploads?: boolean }) => {
    const live = storageRef.current;
    const current = sessionRef.current ?? loadSession();
    try {
      await ensureSafeToLeave(live, current, {
        abandonUnconfirmedRecoveryKey: options?.abandonUnconfirmedRecoveryKey,
        abandonInaccessibleUploads: options?.abandonInaccessibleUploads ?? options?.abandonUnconfirmedRecoveryKey,
      });
      setReplacementAbandonRequired(false);
      const latestCurrent = sessionRef.current ?? loadSession() ?? current;
      if (latestCurrent) rememberLocalCleanup(latestCurrent);
    } catch (err) {
      if (live) resumeBackupTracking(live);
      if (
        (err as { requireAbandonConfirm?: boolean; requireUploadAbandonConfirm?: boolean })?.requireAbandonConfirm ||
        (err as { requireUploadAbandonConfirm?: boolean })?.requireUploadAbandonConfirm
      ) {
        setReplacementAbandonRequired(true);
      }
      setError(formatOperationError(err));
      return;
    }
    stopActive();
    const controller = new AbortController();
    abortRef.current = controller;
    setStatus("connecting");
    setError(null);
    setConnectLog([{ at: Date.now(), message: "Redirecting to sign-in…" }]);
    try {
      await beginOidcLogin(controller.signal);
    } catch (err) {
      setError(formatOperationError(err));
      setStatus("error");
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  }, [ensureSafeToLeave, stopActive]);

  const logout = useCallback(
    async (options?: { abandonUnconfirmedRecoveryKey?: boolean; abandonInaccessibleUploads?: boolean }) => {
      if (logoutPending) return;
      const target = sessionRef.current ?? loadSession();
      if (!target) {
        stopActive();
        clearSession();
        setStatus("signed-out");
        setError(null);
        return;
      }
      const live = storageRef.current;
      setLogoutPending(true);
      setError(null);
      let latestTarget: Session;
      try {
        await ensureSafeToLeave(live, target, options);
        // Re-read after settlement in case backup retries rotated the OAuth refresh/access tokens.
        latestTarget = sessionRef.current ?? loadSession() ?? target;
        rememberLocalCleanup(latestTarget);
      } catch (err) {
        if (live) resumeBackupTracking(live);
        setError(formatOperationError(err));
        setLogoutPending(false);
        return;
      }
      stopActive();
      try {
        await revokeSessionOnServer(latestTarget);
        clearDeviceId(latestTarget.oidcIssuer);
        clearSession();
        await finishLocalCleanup(latestTarget);
        setStatus("signed-out");
        setError(null);
        setReplacementAbandonRequired(false);
      } catch (err) {
        setError(formatOperationError(err));
        setStatus("error");
      } finally {
        setLogoutPending(false);
      }
    },
    [ensureSafeToLeave, logoutPending, stopActive],
  );

  const hasSavedSession = Boolean(session ?? loadSession());

  return (
    <StorageContext.Provider
      value={{
        status,
        session,
        storage,
        accountSignal,
        error,
        connectLog,
        hasSavedSession,
        replacementAbandonRequired,
        retryConnect,
        loginWithOidc,
        logout,
        logoutPending,
      }}
    >
      {children}
    </StorageContext.Provider>
  );
}

// oxlint-disable-next-line react/only-export-components
export function useStorage(): StorageContextValue {
  const ctx = useContext(StorageContext);
  if (!ctx) throw new Error("useStorage() must be used within a StorageProvider");
  return ctx;
}
