import {
  MAX_MATRIX_IDENTIFIER_BYTES,
  validateCanonicalMatrixUserId,
  validateMatrixDeviceId,
  validateOidcEndpoint,
} from "./core";
import { getRuntimeSettings } from "./buildConfig";

/** Tab-scoped authenticated Matrix/OIDC session stored in window.sessionStorage. */
export interface Session {
  homeserver: string;
  userId: string;
  deviceId: string;
  accessToken: string;
  oidcIssuer: string;
  refreshToken: string;
  oidcClientId: string;
}

export const SESSION_STORAGE_KEY = "telecrypt-io-ui:session";
export const MAX_MATRIX_ID_BYTES = MAX_MATRIX_IDENTIFIER_BYTES;
const OIDC_TRANSIENT_PREFIXES = ["mx_oidc_", "telecrypt:oauth2:pkce:v1:"];

function isOpaque(value: unknown): value is string {
  if (typeof value !== "string" || value.trim() === "") return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

export function isSessionToken(value: unknown): value is string {
  return isOpaque(value);
}

export function isRuntimeMatrixUserId(value: unknown): value is string {
  try {
    validateCanonicalMatrixUserId(value, getRuntimeSettings().serverName);
    return true;
  } catch {
    return false;
  }
}

export function isRuntimeMatrixDeviceId(value: unknown): value is string {
  try {
    validateMatrixDeviceId(value);
    return true;
  } catch {
    return false;
  }
}

function isValidSession(value: unknown): value is Session {
  if (!value || typeof value !== "object") return false;
  const s = value as Partial<Session>;
  const { homeserver } = getRuntimeSettings();
  if (
    s.homeserver !== homeserver ||
    !isRuntimeMatrixUserId(s.userId) ||
    !isRuntimeMatrixDeviceId(s.deviceId) ||
    !isOpaque(s.accessToken) ||
    !isOpaque(s.refreshToken) ||
    !isOpaque(s.oidcClientId)
  ) {
    return false;
  }
  try {
    validateOidcEndpoint(s.oidcIssuer, "OIDC issuer");
    return true;
  } catch {
    return false;
  }
}

export function loadSession(): Session | null {
  const raw = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isValidSession(parsed)) return parsed;
  } catch {
    // Fall through to remove corrupt session entry.
  }
  window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
  return null;
}

export function saveSession(session: Session): void {
  if (!isValidSession(session)) throw new Error("Refusing to persist invalid session");
  window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
}

export function clearOidcTransientState(): void {
  const store = window.sessionStorage;
  for (let i = store.length - 1; i >= 0; i -= 1) {
    const key = store.key(i);
    if (key && OIDC_TRANSIENT_PREFIXES.some((p) => key.startsWith(p))) {
      store.removeItem(key);
    }
  }
}

export function clearSession(): void {
  window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
  clearOidcTransientState();
}
