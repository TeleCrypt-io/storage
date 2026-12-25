/**
 * Direct browser OIDC/MAS login, callback handling, and session revocation.
 */
import {
  beginAuthorizationCodeFlow,
  completeAuthorizationCodeFlow,
  discoverOidcIssuer,
  extractDeviceIdFromScope,
  registerClient,
  requestServerLogout,
  validateOidcEndpoint,
  whoAmI,
} from "./core";
import { getRuntimeSettings } from "./buildConfig";
import {
  clearOidcTransientState,
  clearSession,
  isRuntimeMatrixDeviceId,
  isRuntimeMatrixUserId,
  loadSession,
  saveSession,
  type Session,
} from "./session";

const CLIENT_ID_PREFIX = "telecrypt-io-ui:oidc-client:";
const DEVICE_ID_PREFIX = "telecrypt-io-ui:device:";
const REVOKE_TIMEOUT_MS = 10_000;

function redirectUri(): string {
  return `${window.location.origin}/`;
}

function loadOrCreateDeviceId(issuer: string): string {
  const key = `${DEVICE_ID_PREFIX}${issuer}`;
  const existing = window.sessionStorage.getItem(key);
  if (existing && /^[0-9A-F]{10}$/.test(existing)) return existing;
  const bytes = crypto.getRandomValues(new Uint8Array(5));
  const id = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  window.sessionStorage.setItem(key, id);
  return id;
}

export function clearDeviceId(issuer: string): void {
  window.sessionStorage.removeItem(`${DEVICE_ID_PREFIX}${issuer}`);
}

function readCallbackParams(): URLSearchParams {
  const params = new URLSearchParams(window.location.search || "");
  if (window.location.hash.startsWith("#")) {
    for (const [k, v] of new URLSearchParams(window.location.hash.slice(1))) {
      params.append(k, v);
    }
  }
  return params;
}

export function hasOidcCallback(): boolean {
  const params = readCallbackParams();
  return params.has("code") || params.has("error") || params.has("state");
}

export function hasMatchingOidcCallback(): boolean {
  const params = readCallbackParams();
  const state = params.get("state");
  if (!state) return false;
  return Boolean(window.sessionStorage.getItem(`telecrypt:oauth2:pkce:v1:${state}`));
}

/**
 * Handles an OIDC error callback that arrived without a matching local PKCE state
 * (e.g. invalid_client before state round-trip), clearing stale client_id cache
 * and surfacing an error instead of silently dropping it.
 */
export async function handleUnmatchedOidcCallback(signal?: AbortSignal): Promise<string | null> {
  const params = readCallbackParams();
  const error = params.get("error");
  window.history.replaceState({}, "", window.location.pathname || "/");
  if (!error) return null;
  clearOidcTransientState();
  if (error === "invalid_client" || error === "unauthorized_client") {
    try {
      const { homeserver } = getRuntimeSettings();
      const meta = await discoverOidcIssuer(homeserver, signal);
      window.localStorage.removeItem(`${CLIENT_ID_PREFIX}${validateOidcEndpoint(meta.issuer, "OIDC issuer")}`);
    } catch {
      // Best-effort cache reset.
    }
  }
  return error === "access_denied" ? "Sign-in was cancelled" : "Sign-in failed";
}

/** Revokes an existing session on MAS/Matrix, updating persisted tokens if a fallback refresh rotates them. */
export async function revokeSessionOnServer(session: Session, signal?: AbortSignal): Promise<void> {
  const { homeserver } = getRuntimeSettings();
  if (session.homeserver !== homeserver) {
    throw new Error("Session homeserver does not match configured environment");
  }
  const metadata = await discoverOidcIssuer(homeserver, signal);
  if (validateOidcEndpoint(metadata.issuer, "OIDC issuer") !== session.oidcIssuer) {
    throw new Error("Authentication issuer changed; end the session in the original account settings.");
  }
  await requestServerLogout(
    {
      homeserver: session.homeserver,
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      oidcIssuer: metadata.issuer,
      oidcClientId: session.oidcClientId,
      oidcTokenEndpoint: metadata.token_endpoint,
      oidcRevocationEndpoint: metadata.revocation_endpoint,
    },
    REVOKE_TIMEOUT_MS,
    signal,
    (refreshed) => {
      saveSession({
        ...session,
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken,
      });
    },
  );
}

/** Discovers MAS, registers a dynamic client if needed, and redirects to PKCE sign-in. */
export async function beginOidcLogin(signal?: AbortSignal): Promise<void> {
  clearOidcTransientState();
  const existing = loadSession();
  if (existing) {
    await revokeSessionOnServer(existing, signal);
    clearDeviceId(existing.oidcIssuer);
    clearSession();
  }
  const { homeserver } = getRuntimeSettings();
  const authMetadata = await discoverOidcIssuer(homeserver, signal);
  const issuer = validateOidcEndpoint(authMetadata.issuer, "OIDC issuer");
  const cacheKey = `${CLIENT_ID_PREFIX}${issuer}`;
  let clientId = window.localStorage.getItem(cacheKey)?.trim() ?? "";
  if (!clientId) {
    clientId = await registerClient(
      authMetadata,
      {
        clientName: "TeleCrypt.io Storage (Web)",
        clientUri: redirectUri(),
        applicationType: "web",
        redirectUris: [redirectUri()],
      },
      signal,
    );
    window.localStorage.setItem(cacheKey, clientId);
  }
  const url = await beginAuthorizationCodeFlow({
    authMetadata,
    clientId,
    homeserverUrl: homeserver,
    redirectUri: redirectUri(),
    deviceId: loadOrCreateDeviceId(issuer),
    signal,
  });
  window.location.href = url;
}

/** Completes OAuth callback handling, scrubs URL parameters immediately, and confirms Matrix identity. */
export async function completeOidcLoginFromCallback(signal?: AbortSignal): Promise<Session> {
  const params = readCallbackParams();
  const code = params.get("code");
  const state = params.get("state");
  const error = params.get("error");
  const callbackIssuer = params.get("iss");

  // Always scrub one-time OAuth parameters before any async call.
  window.history.replaceState({}, "", window.location.pathname || "/");

  const { homeserver, serverName } = getRuntimeSettings();
  if (error) {
    clearOidcTransientState();
    if (error === "invalid_client" || error === "unauthorized_client") {
      try {
        const meta = await discoverOidcIssuer(homeserver, signal);
        window.localStorage.removeItem(`${CLIENT_ID_PREFIX}${validateOidcEndpoint(meta.issuer, "OIDC issuer")}`);
      } catch {
        // Best-effort cache reset.
      }
    }
    throw new Error(error === "access_denied" ? "Sign-in was cancelled" : "Sign-in failed");
  }
  if (!code || !state || params.getAll("code").length !== 1 || params.getAll("state").length !== 1) {
    clearOidcTransientState();
    throw new Error("Sign-in callback was malformed");
  }

  let completed: Awaited<ReturnType<typeof completeAuthorizationCodeFlow>>;
  try {
    completed = await completeAuthorizationCodeFlow(code, state, signal);
  } catch (err) {
    if (err instanceof Error && /(invalid_client|unauthorized_client)/i.test(err.message)) {
      try {
        const meta = await discoverOidcIssuer(homeserver, signal);
        window.localStorage.removeItem(`${CLIENT_ID_PREFIX}${validateOidcEndpoint(meta.issuer, "OIDC issuer")}`);
      } catch {
        // Best-effort cache reset.
      }
    }
    throw err;
  }

  const { tokenResponse, oidcClientSettings, homeserverUrl } = completed;
  const oidcIssuer = validateOidcEndpoint(oidcClientSettings.issuer, "OIDC issuer");
  const refreshToken = tokenResponse.refresh_token;
  const deviceId = extractDeviceIdFromScope(tokenResponse.scope ?? "");
  const sessionDraft: Session = {
    homeserver,
    userId: "",
    deviceId: deviceId ?? "",
    accessToken: tokenResponse.access_token,
    oidcIssuer,
    refreshToken: refreshToken ?? "",
    oidcClientId: oidcClientSettings.clientId,
  };

  try {
    if (new URL(homeserverUrl).href !== new URL(homeserver).href) {
      throw new Error("OIDC callback homeserver does not match the configured environment");
    }
    if (callbackIssuer !== null && validateOidcEndpoint(callbackIssuer, "OIDC callback issuer") !== oidcIssuer) {
      throw new Error("OIDC callback issuer could not be verified");
    }
    if (!refreshToken) throw new Error("Sign-in did not return a refresh token");
    if (!deviceId || !isRuntimeMatrixDeviceId(deviceId)) {
      throw new Error("Granted OIDC scope did not include a valid device_id");
    }
    const who = await whoAmI(homeserver, tokenResponse.access_token, serverName, signal);
    if (who.deviceId !== deviceId || !isRuntimeMatrixUserId(who.userId)) {
      throw new Error("OIDC Matrix identity could not be verified");
    }
    return { ...sessionDraft, userId: who.userId, deviceId, refreshToken };
  } catch (err) {
    await revokeSessionOnServer(sessionDraft, signal).catch(() => undefined);
    throw err;
  }
}
