import { useState } from "react";
import { useStorage } from "../context/StorageContext";
import { getRuntimeSettings } from "../lib/buildConfig";
import { BrandMark } from "./BrandMark";

export function LoginScreen() {
  const {
    loginWithOidc,
    retryConnect,
    hasSavedSession,
    replacementAbandonRequired,
    error,
    status,
    logoutPending,
  } = useStorage();
  const [confirmAbandon, setConfirmAbandon] = useState(false);
  // The product always uses MAS/OIDC; password authentication is never
  // exposed by this client.
  const busy = status === "connecting" || logoutPending;

  async function handleOidc() {
    await loginWithOidc();
  }

  async function handleAbandonLogin() {
    setConfirmAbandon(false);
    await loginWithOidc({ abandonUnconfirmedRecoveryKey: true });
  }

  const oidcLabel = `Log in with ${new URL(getRuntimeSettings().homeserver).host}`;

  return (
    <div className="centered">
      <div className="panel">
        <div className="login-brand">
          <BrandMark />
          <h1>TeleCrypt.io Storage</h1>
        </div>
        {error && (
          <p className="error" data-testid="auth-error">
            {error}
          </p>
        )}
        {status === "error" && hasSavedSession && (
          <button
            className="btn btn-primary"
            type="button"
            disabled={busy}
            onClick={() => void retryConnect()}
            data-testid="retry-connect"
          >
            Retry connection
          </button>
        )}
        {replacementAbandonRequired && (
          <div className="warning" data-testid="replace-session-abandon">
            <label>
              <input
                type="checkbox"
                checked={confirmAbandon}
                onChange={(e) => setConfirmAbandon(e.target.checked)}
                data-testid="replace-abandon-confirm"
              />
              {" "}I understand that replacing this unreachable session permanently deletes its local encryption keys.
            </label>
            <button
              className="btn btn-danger"
              type="button"
              disabled={busy || !confirmAbandon}
              onClick={() => void handleAbandonLogin()}
              data-testid="replace-abandon-login"
            >
              Abandon local keys and log in
            </button>
          </div>
        )}
        <button className="btn btn-primary" type="button" disabled={busy} onClick={handleOidc} data-testid="oidc-login">
          {logoutPending ? "Logging out…" : busy ? "Working…" : oidcLabel}
        </button>
      </div>
    </div>
  );
}
