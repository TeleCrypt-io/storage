import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import "./App.css";
import { StorageProvider, useStorage } from "./context/StorageContext";
import { LoginScreen } from "./components/LoginScreen";
import { BrandMark } from "./components/BrandMark";
import { formatElapsed } from "./lib/formatElapsed";
import { isCleanupPendingUpload, loadPendingUploads } from "./lib/pendingUploads";

const FileManager = lazy(async () => ({ default: (await import("./components/FileManager")).FileManager }));
const RecoveryPanel = lazy(async () => ({
  default: (await import("./components/RecoveryPanel")).RecoveryPanel,
}));

type View = "vaults" | "recovery";

function ConnectingScreen() {
  const { error, connectLog } = useStorage();
  const [now, setNow] = useState(() => Date.now());
  const startedAt = connectLog[0]?.at ?? now;

  // oxlint-disable react/set-state-in-effect
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(id);
  }, []);

  return (
    <div className="centered connecting-screen">
      <p data-testid="connecting">Connecting…</p>
      <p className="muted connecting-hint">
        First login may take up to a minute while encryption initializes.
      </p>
      <p className="muted connecting-elapsed" data-testid="connect-elapsed">
        Elapsed {formatElapsed(now - startedAt)}
      </p>

      <ol className="connect-log tc-surface" data-testid="connect-log" aria-live="polite">
        {connectLog.map((entry, i) => {
          const isLatest = i === connectLog.length - 1;
          const relative = formatElapsed(entry.at - startedAt);
          return (
            <li key={`${entry.at}-${i}`} className={isLatest ? "latest" : undefined}>
              <span className="connect-log-time">{relative}</span>
              <span className="connect-log-msg">{entry.message}</span>
            </li>
          );
        })}
      </ol>

      {error && (
        <p className="error" data-testid="connect-error">
          {error}
        </p>
      )}
    </div>
  );
}

function Shell() {
  const { status, session, storage, error, logout, logoutPending } = useStorage();
  const [readyStorage, setReadyStorage] = useState<typeof storage>(null);
  const keySafeReady = storage !== null && readyStorage === storage;
  const onReadinessChange = useCallback((ready: boolean) => {
    setReadyStorage(ready ? storage : null);
  }, [storage]);
  const [abandonLogout, setAbandonLogout] = useState(false);
  const [confirmAbandon, setConfirmAbandon] = useState(false);
  const [abandonUploadsLogout, setAbandonUploadsLogout] = useState(false);
  const [confirmAbandonUploads, setConfirmAbandonUploads] = useState(false);
  const [logoutCheckError, setLogoutCheckError] = useState<string | null>(null);
  async function requestLogout() {
    setLogoutCheckError(null);
    try {
      if ((await storage?.keySafe.getStatus())?.state === "confirmation-required") {
        setAbandonLogout(true);
        return;
      }
      if (session) {
        try {
          if (loadPendingUploads(session).some(isCleanupPendingUpload)) {
            setAbandonUploadsLogout(true);
            return;
          }
        } catch {
          // Let logout surface corrupt upload receipt storage cleanly.
        }
      }
      await logout();
    } catch { setLogoutCheckError("Could not check the Recovery Key. Retry before logging out."); }
  }
  const [view, setView] = useState<View>("vaults");

  if (status === "signed-out" || status === "error") {
    return <LoginScreen />;
  }

  if (status === "connecting") {
    return <ConnectingScreen />;
  }

  return (
    <div className="app">
      <header className="topbar">
        <span className="brand">
          <BrandMark />
          <span>TeleCrypt Storage</span>
        </span>
        <span className="user muted" data-testid="current-user">
          {session?.userId}
        </span>
        <nav>
          <button
            type="button"
            className={view === "vaults" ? "active" : ""}
            onClick={() => setView("vaults")}
            data-testid="nav-vaults"
            disabled={!keySafeReady}
          >
            Files
          </button>
          <button
            type="button"
            className={view === "recovery" ? "active" : ""}
            onClick={() => setView("recovery")}
            data-testid="nav-key-safe"
          >
            Decryption Key Safe
          </button>
        </nav>
        <button
          type="button"
          className="link"
          onClick={() => void requestLogout()}
          disabled={logoutPending}
          data-testid="logout"
        >
          {logoutPending ? "Logging out…" : "Log out"}
        </button>
      </header>
      <main className="app-main">
        {logoutCheckError && <p role="alert">{logoutCheckError}</p>}
        {abandonLogout && <div role="dialog" aria-modal="true" aria-label="Unconfirmed Recovery Key" data-testid="logout-unconfirmed-recovery-key">
          <p>Save your Recovery Key and confirm it in Decryption Key Safe first.</p>
          <button onClick={() => { setView("recovery"); setAbandonLogout(false); }} data-testid="logout-save-recovery-key">Save and confirm my key</button>
          <label><input type="checkbox" checked={confirmAbandon} onChange={(e) => setConfirmAbandon(e.target.checked)} data-testid="logout-abandon-recovery-key-confirm" />I understand that abandoning the unconfirmed Recovery Key permanently locks access to the created Safe.</label>
          <button disabled={!confirmAbandon || logoutPending} onClick={() => { setAbandonLogout(false); setConfirmAbandon(false); void logout({ abandonUnconfirmedRecoveryKey: true }); }} data-testid="logout-abandon-recovery-key">Abandon key and log out</button>
          <button onClick={() => { setAbandonLogout(false); setConfirmAbandon(false); }}>Cancel</button>
        </div>}
        {abandonUploadsLogout && <div role="dialog" aria-modal="true" aria-label="Pending uploads" data-testid="logout-inaccessible-uploads">
          <p>Unresolved upload receipts remain. Finish or clean them up in Files first, or explicitly abandon these local receipts (remote media is not deleted).</p>
          <button onClick={() => { setView("vaults"); setAbandonUploadsLogout(false); setConfirmAbandonUploads(false); }} data-testid="logout-go-files">Open Files</button>
          <label><input type="checkbox" checked={confirmAbandonUploads} onChange={(e) => setConfirmAbandonUploads(e.target.checked)} data-testid="logout-abandon-uploads-confirm" />I understand that abandoning unresolved local upload receipts leaves any remote media untouched.</label>
          <button disabled={!confirmAbandonUploads || logoutPending} onClick={() => { setAbandonUploadsLogout(false); setConfirmAbandonUploads(false); void logout({ abandonInaccessibleUploads: true }); }} data-testid="logout-abandon-uploads">Abandon receipts and log out</button>
          <button onClick={() => { setAbandonUploadsLogout(false); setConfirmAbandonUploads(false); }}>Cancel</button>
        </div>}

        {error && (
          <p className="error" data-testid="shell-error">
            {error}
          </p>
        )}
        <Suspense fallback={<p className="muted">Loading encrypted storage…</p>}>
          <div className="recovery-wrap" hidden={keySafeReady && view === "vaults"}>
            <RecoveryPanel hidden={keySafeReady && view === "vaults"} onReadinessChange={onReadinessChange} />
          </div>
          {keySafeReady && view === "vaults" && (
            <FileManager />
          )}
        </Suspense>
      </main>
    </div>
  );
}

function App() {
  return (
    <StorageProvider>
      <Shell />
    </StorageProvider>
  );
}

export default App;
