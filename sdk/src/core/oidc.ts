/**
 * Browser OIDC/MAS authorization-code + PKCE helpers for TeleCrypt Storage.
 *
 * Enforces HTTPS/loopback-only endpoints, issuer origin pinning, no redirects on
 * credential requests, one-time PKCE state, exact device-bound Matrix scopes, and
 * persistence-checked token refresh.
 */
import {
  type BearerTokenResponse as OAuthBearerTokenResponse,
  type OAuthRegistrationRequest,
  type ValidatedAuthMetadata,
  normalizeBearerTokenResponseTokenType,
  validateBearerTokenResponse,
  validateRegistrationResponse,
  OAuthGrantType,
  OAuth2,
} from "matrix-js-sdk/lib/oauth/index.js";
import type { AccessTokens, TokenRefreshFunction } from "matrix-js-sdk/lib/http-api/index.js";
import { validateCanonicalMatrixUserId, validateMatrixDeviceId } from "./constants.js";
import { sanitizeDiagnosticText } from "./diagnostics.js";
import { StorageError } from "./errors.js";
import { cancelResponseBody, raceWithAbort, readResponseBody } from "./http.js";

export { sanitizeDiagnosticText } from "./diagnostics.js";
export type { AccessTokens, TokenRefreshFunction };

export type OidcClientConfig = Omit<ValidatedAuthMetadata, "revocation_endpoint"> & {
  revocation_endpoint?: string;
};

export type BearerTokenResponse = OAuthBearerTokenResponse & { scope: string };

export interface OidcRegistrationClientMetadata {
  clientName?: string;
  clientUri: string;
  logoUri?: string;
  applicationType?: "web" | "native";
  redirectUris?: [string, ...string[]];
  contacts?: string[];
  tosUri?: string;
  policyUri?: string;
}

export type OidcTokenEndpointMetadata = Pick<
  OidcClientConfig,
  "issuer" | "token_endpoint" | "revocation_endpoint"
>;

interface PendingAuthContext {
  state: string;
  authMetadata: OidcClientConfig;
  clientId: string;
  redirectUri: string;
  homeserverUrl: string;
  deviceId: string;
  codeVerifier: string;
}

const PKCE_PREFIX = "telecrypt:oauth2:pkce:v1:";
const REQUEST_TIMEOUT_MS = 30_000;
const SCOPE_PREFIXES = ["urn:matrix:client:", "urn:matrix:org.matrix.msc2967.client:"] as const;
const SAFE_OAUTH_ERRORS = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "invalid_token",
  "temporarily_unavailable",
  "server_error",
  "access_denied",
  "expired_token",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOpaque(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/[\s\u0000-\u001f\u007f]/.test(value);
}

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function parseHttpUrl(value: unknown, name: string): URL {
  if (!isOpaque(value)) throw new StorageError(`Invalid ${name}`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new StorageError(`Invalid ${name}`);
  }
  const allowedProtocol = url.protocol === "https:" || (url.protocol === "http:" && isLoopback(url.hostname));
  if (!allowedProtocol || url.username || url.password || url.search || url.hash) {
    throw new StorageError(`Invalid ${name}`);
  }
  return url;
}

/** Validates an HTTPS (or loopback HTTP) OIDC URL without credentials, query, or fragment. */
export function validateOidcEndpoint(value: unknown, name: string): string {
  return parseHttpUrl(value, name).toString();
}

function validateAuthMetadata(value: unknown): OidcClientConfig {
  if (!isRecord(value)) throw new StorageError("OIDC discovery returned invalid metadata");
  const issuer = parseHttpUrl(value.issuer, "OIDC issuer");
  const required = ["authorization_endpoint", "registration_endpoint", "token_endpoint"] as const;
  const optional = ["revocation_endpoint", "device_authorization_endpoint"] as const;
  for (const field of required) {
    if (parseHttpUrl(value[field], field).origin !== issuer.origin) {
      throw new StorageError("OIDC endpoint does not match issuer origin");
    }
  }
  for (const field of optional) {
    if (value[field] !== undefined && parseHttpUrl(value[field], field).origin !== issuer.origin) {
      throw new StorageError("OIDC endpoint does not match issuer origin");
    }
  }
  return value as unknown as OidcClientConfig;
}

function randomHex(byteLength: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function readOAuthErrorCode(bodyText: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (isRecord(parsed) && typeof parsed.error === "string" && SAFE_OAUTH_ERRORS.has(parsed.error)) {
      return parsed.error;
    }
  } catch {
    // Non-JSON provider error body.
  }
  return undefined;
}

async function fetchNoRedirect(
  endpoint: string,
  init: RequestInit,
  operation: string,
  externalSignal?: AbortSignal,
): Promise<{ status: number; ok: boolean; text: string }> {
  if (externalSignal?.aborted) throw new StorageError(`OIDC ${operation} cancelled`);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  externalSignal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await raceWithAbort(
      fetch(endpoint, { ...init, redirect: "manual", signal: controller.signal }),
      controller.signal,
      () => new StorageError(timedOut ? `OIDC ${operation} timed out` : `OIDC ${operation} cancelled`),
    );
    if (
      (response.status >= 300 && response.status < 400) ||
      response.type === "opaqueredirect" ||
      response.redirected ||
      (response.url !== "" && response.url !== endpoint)
    ) {
      cancelResponseBody(response);
      throw new StorageError(`OIDC ${operation} rejected an untrusted redirect`);
    }
    const { bytes } = await readResponseBody(response, controller.signal);
    return { status: response.status, ok: response.ok, text: new TextDecoder().decode(bytes) };
  } catch (error) {
    if (error instanceof StorageError) throw error;
    if (timedOut) throw new StorageError(`OIDC ${operation} timed out`);
    if (externalSignal?.aborted) throw new StorageError(`OIDC ${operation} cancelled`);
    throw new StorageError(`OIDC ${operation} failed`, { cause: error });
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onAbort);
  }
}

function parseJson(text: string, operation: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new StorageError(`OIDC ${operation} returned invalid JSON`);
  }
}

/** Discovers Matrix OIDC/MAS metadata from `/_matrix/client/v1/auth_metadata`. */
export async function discoverOidcIssuer(
  homeserverBaseUrl: string,
  signal?: AbortSignal,
): Promise<OidcClientConfig> {
  const homeserver = parseHttpUrl(homeserverBaseUrl, "homeserver URL");
  const basePath = homeserver.pathname.replace(/\/+$/u, "");
  const endpoint = new URL(`${basePath}/_matrix/client/v1/auth_metadata`, homeserver.origin).toString();
  const res = await fetchNoRedirect(
    endpoint,
    { method: "GET", headers: { Accept: "application/json" } },
    "discovery",
    signal,
  );
  if (!res.ok) throw new StorageError(`OIDC discovery failed (${res.status})`);
  return validateAuthMetadata(parseJson(res.text, "discovery"));
}

/** Performs OAuth 2.0 dynamic client registration for a public PKCE client. */
export async function registerClient(
  authMetadata: OidcClientConfig,
  metadata: OidcRegistrationClientMetadata,
  signal?: AbortSignal,
): Promise<string> {
  const safeMeta = validateAuthMetadata(authMetadata);
  const clientUri = parseHttpUrl(metadata.clientUri, "client URI").toString();
  const redirectUris = metadata.redirectUris?.map((u) => parseHttpUrl(u, "redirect URI").toString()) as
    | [string, ...string[]]
    | undefined;
  const registration: OAuthRegistrationRequest = {
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    client_name: metadata.clientName,
    client_uri: clientUri,
    grant_types: [OAuthGrantType.AuthorizationCode, OAuthGrantType.RefreshToken],
    logo_uri: metadata.logoUri,
    application_type: metadata.applicationType,
    redirect_uris: redirectUris,
    tos_uri: metadata.tosUri,
    policy_uri: metadata.policyUri,
  };
  const endpoint = parseHttpUrl(safeMeta.registration_endpoint, "registration endpoint").toString();
  const res = await fetchNoRedirect(
    endpoint,
    {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(registration),
    },
    "dynamic client registration",
    signal,
  );
  if (!res.ok) throw new StorageError(`OIDC dynamic client registration failed (${res.status})`);
  const body = parseJson(res.text, "dynamic client registration");
  if (!validateRegistrationResponse(body) || !isOpaque(body.client_id)) {
    throw new StorageError("OIDC dynamic client registration returned an invalid client_id");
  }
  return body.client_id;
}

/** Builds a PKCE S256 authorization URL and stores one-time state in sessionStorage. */
export async function beginAuthorizationCodeFlow(opts: {
  authMetadata: OidcClientConfig;
  clientId: string;
  homeserverUrl: string;
  redirectUri: string;
  deviceId?: string;
  signal?: AbortSignal;
}): Promise<string> {
  if (opts.signal?.aborted) throw new StorageError("OIDC authorization cancelled");
  const authMetadata = validateAuthMetadata(opts.authMetadata);
  const homeserver = parseHttpUrl(opts.homeserverUrl, "homeserver URL");
  const redirect = parseHttpUrl(opts.redirectUri, "redirect URI");
  if (typeof window === "undefined" || !window.sessionStorage) {
    throw new StorageError("OIDC authorization requires browser sessionStorage");
  }
  if (redirect.origin !== window.location.origin) {
    throw new StorageError("OIDC callback origin is not trusted");
  }
  if (!isOpaque(opts.clientId)) throw new StorageError("Invalid OIDC client ID");
  const deviceId = validateMatrixDeviceId(opts.deviceId ?? randomHex(5).toUpperCase());
  const state = randomHex(32);
  const codeVerifier = randomHex(64);
  const oauth = new OAuth2(authMetadata as ValidatedAuthMetadata, {
    clientId: opts.clientId,
    deviceId,
    codeVerifier,
    redirectUri: redirect.toString(),
  });
  const url = await oauth.generateAuthorizationCodeGrantUrl(state, "query");
  if (opts.signal?.aborted) throw new StorageError("OIDC authorization cancelled");
  const context: PendingAuthContext = {
    state,
    authMetadata,
    clientId: opts.clientId,
    redirectUri: redirect.toString(),
    homeserverUrl: homeserver.toString(),
    deviceId,
    codeVerifier,
  };
  window.sessionStorage.setItem(`${PKCE_PREFIX}${state}`, JSON.stringify(context));
  return url;
}

/** Extracts the Matrix device_id from a granted OAuth scope string. */
export function extractDeviceIdFromScope(scope: string): string | null {
  if (typeof scope !== "string" || /[\u0000-\u001f\u007f]/.test(scope) || scope.trim() !== scope) {
    return null;
  }
  const matches = scope
    .split(/\s+/)
    .filter((t) => SCOPE_PREFIXES.some((prefix) => t.startsWith(`${prefix}device:`)));
  if (matches.length !== 1) return null;
  const prefix = SCOPE_PREFIXES.find((p) => matches[0].startsWith(`${p}device:`));
  if (!prefix) return null;
  const deviceId = matches[0].slice(`${prefix}device:`.length);
  try {
    return validateMatrixDeviceId(deviceId);
  } catch {
    return null;
  }
}

function scopeMatchesDevice(scope: string, expectedDeviceId: string): boolean {
  if (typeof scope !== "string" || scope.trim() !== scope || /[\u0000-\u001f\u007f]/.test(scope)) {
    return false;
  }
  const tokens = scope.split(/\s+/);
  if (new Set(tokens).size !== tokens.length) return false;
  return SCOPE_PREFIXES.some((prefix) => {
    const allowed = new Set([`${prefix}api:*`, `${prefix}device:${expectedDeviceId}`, "openid"]);
    return (
      tokens.includes(`${prefix}api:*`) &&
      tokens.includes(`${prefix}device:${expectedDeviceId}`) &&
      tokens.every((t) => allowed.has(t))
    );
  });
}

/** Completes the one-time authorization-code exchange after the OAuth redirect. */
export async function completeAuthorizationCodeFlow(
  code: string,
  state: string,
  signal?: AbortSignal,
): Promise<{
  tokenResponse: BearerTokenResponse;
  oidcClientSettings: { clientId: string; issuer: string };
  homeserverUrl: string;
}> {
  if (typeof window === "undefined" || !window.sessionStorage) {
    throw new StorageError("OIDC authorization requires browser sessionStorage");
  }
  const key = `${PKCE_PREFIX}${state}`;
  const raw = window.sessionStorage.getItem(key);
  window.sessionStorage.removeItem(key);
  if (!raw) throw new StorageError("OIDC authorization context is missing");

  const context = parseJson(raw, "authorization context") as PendingAuthContext;
  if (!isRecord(context) || context.state !== state || !isOpaque(code)) {
    throw new StorageError("OIDC authorization context is invalid");
  }
  const authMetadata = validateAuthMetadata(context.authMetadata);
  const homeserver = parseHttpUrl(context.homeserverUrl, "homeserver URL");
  const redirect = parseHttpUrl(context.redirectUri, "redirect URI");
  if (redirect.origin !== window.location.origin) {
    throw new StorageError("OIDC callback origin is not trusted");
  }
  const deviceId = validateMatrixDeviceId(context.deviceId);

  const tokenEndpoint = parseHttpUrl(authMetadata.token_endpoint, "token endpoint").toString();
  const res = await fetchNoRedirect(
    tokenEndpoint,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: context.clientId,
        code_verifier: context.codeVerifier,
        redirect_uri: redirect.toString(),
        code,
      }).toString(),
    },
    "authorization code exchange",
    signal,
  );
  if (!res.ok) {
    const oauthErr = readOAuthErrorCode(res.text);
    throw new StorageError(
      oauthErr
        ? `OIDC authorization code exchange failed (${res.status}): OAuth error ${oauthErr}`
        : `OIDC authorization code exchange failed (${res.status})`,
    );
  }
  const body = parseJson(res.text, "authorization code exchange");
  validateBearerTokenResponse(body);
  const normalized = normalizeBearerTokenResponseTokenType(body);
  if (!isOpaque(normalized.access_token) || (normalized.refresh_token !== undefined && !isOpaque(normalized.refresh_token))) {
    throw new StorageError("OIDC authorization code exchange returned invalid tokens");
  }
  if (typeof normalized.scope !== "string" || !scopeMatchesDevice(normalized.scope, deviceId)) {
    throw new StorageError("OIDC authorization code exchange returned an unexpected granted scope");
  }
  return {
    tokenResponse: { ...normalized, scope: normalized.scope },
    oidcClientSettings: { clientId: context.clientId, issuer: authMetadata.issuer },
    homeserverUrl: homeserver.toString(),
  };
}

/** Confirms `{ userId, deviceId }` for an access token via Matrix `/whoami`. */
export async function whoAmI(
  homeserverUrl: string,
  accessToken: string,
  serverName: string,
  signal?: AbortSignal,
): Promise<{ userId: string; deviceId: string | null }> {
  const homeserver = parseHttpUrl(homeserverUrl, "homeserver URL");
  if (!isOpaque(accessToken)) throw new StorageError("Invalid access token");
  const basePath = homeserver.pathname.replace(/\/+$/u, "");
  const endpoint = new URL(`${basePath}/_matrix/client/v3/account/whoami`, homeserver.origin).toString();
  const res = await fetchNoRedirect(
    endpoint,
    { method: "GET", headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" } },
    "identity confirmation",
    signal,
  );
  if (!res.ok) throw new StorageError(`OIDC identity confirmation failed (${res.status})`);
  const body = parseJson(res.text, "identity confirmation");
  if (!isRecord(body)) throw new StorageError("OIDC identity confirmation returned an invalid response");
  const userId = validateCanonicalMatrixUserId(body.user_id, serverName);
  const deviceId =
    body.device_id !== undefined && body.device_id !== null ? validateMatrixDeviceId(body.device_id) : null;
  return { userId, deviceId };
}

async function revokeSingleToken(
  revocationEndpoint: string,
  clientId: string,
  token: string,
  tokenTypeHint: "access_token" | "refresh_token",
): Promise<void> {
  const res = await fetchNoRedirect(
    revocationEndpoint,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, token, token_type_hint: tokenTypeHint }).toString(),
    },
    "token revocation",
  );
  if (!res.ok) throw new StorageError(`OIDC token revocation failed (${res.status})`);
}

/** Builds a `matrix-js-sdk` token refresh callback pinned to the validated issuer. */
export function buildTokenRefreshFunction(
  metadata: OidcTokenEndpointMetadata,
  clientId: string,
  onPersist: (tokens: { accessToken: string; refreshToken?: string }, signal?: AbortSignal) => Promise<void>,
  expectedDeviceId: string,
): TokenRefreshFunction & ((refreshToken: string, signal?: AbortSignal) => Promise<AccessTokens>) {
  const issuer = parseHttpUrl(metadata.issuer, "OIDC issuer");
  const tokenEndpoint = parseHttpUrl(metadata.token_endpoint, "OIDC token endpoint");
  if (tokenEndpoint.origin !== issuer.origin) {
    throw new StorageError("OIDC token endpoint does not match issuer origin");
  }
  let revocationEndpoint: string | undefined;
  if (metadata.revocation_endpoint !== undefined) {
    const rev = parseHttpUrl(metadata.revocation_endpoint, "OIDC revocation endpoint");
    if (rev.origin !== issuer.origin) {
      throw new StorageError("OIDC revocation endpoint does not match issuer origin");
    }
    revocationEndpoint = rev.toString();
  }
  if (!isOpaque(clientId)) throw new StorageError("Invalid OIDC client ID");
  const safeDeviceId = validateMatrixDeviceId(expectedDeviceId);

  return async (refreshToken: string, signal?: AbortSignal): Promise<AccessTokens> => {
    if (!isOpaque(refreshToken)) throw new StorageError("Invalid OIDC refresh token");
    const res = await fetchNoRedirect(
      tokenEndpoint.toString(),
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: clientId,
        }).toString(),
      },
      "token refresh",
      signal,
    );
    if (!res.ok) {
      const oauthErr = readOAuthErrorCode(res.text);
      throw new StorageError(
        oauthErr
          ? `OIDC token refresh failed (${res.status}): OAuth error ${oauthErr}`
          : `OIDC token refresh failed (${res.status})`,
      );
    }
    const body = parseJson(res.text, "token refresh");
    if (!isRecord(body)) throw new StorageError("OIDC token refresh returned an invalid response");
    validateBearerTokenResponse(body);
    const accessToken = body.access_token;
    const nextRefresh = body.refresh_token;
    const grantedScope = body.scope;
    const expiresIn = body.expires_in;
    if (!isOpaque(accessToken)) throw new StorageError("OIDC token refresh returned no access token");
    if (typeof body.token_type !== "string" || body.token_type.toLowerCase() !== "bearer") {
      throw new StorageError("OIDC token refresh returned an invalid token type");
    }
    if (nextRefresh !== undefined && !isOpaque(nextRefresh)) {
      throw new StorageError("OIDC token refresh returned an invalid refresh token");
    }
    if (typeof grantedScope !== "string" || !scopeMatchesDevice(grantedScope, safeDeviceId)) {
      throw new StorageError("OIDC token refresh returned an unexpected granted scope");
    }
    if (expiresIn !== undefined && (typeof expiresIn !== "number" || !Number.isSafeInteger(expiresIn) || expiresIn < 0)) {
      throw new StorageError("OIDC token refresh returned an invalid expiry");
    }
    const tokens: AccessTokens = {
      accessToken,
      refreshToken: nextRefresh ?? refreshToken,
      expiry: expiresIn === undefined ? undefined : new Date(Date.now() + expiresIn * 1000),
    };
    try {
      await onPersist({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken }, signal);
    } catch (persistError) {
      if (revocationEndpoint) {
        await Promise.allSettled([
          revokeSingleToken(revocationEndpoint, clientId, tokens.accessToken, "access_token"),
          ...(tokens.refreshToken
            ? [revokeSingleToken(revocationEndpoint, clientId, tokens.refreshToken, "refresh_token")]
            : []),
        ]);
      }
      throw new StorageError("OIDC token persistence failed; discard the refreshed session", {
        cause: sanitizeDiagnosticText(persistError instanceof Error ? persistError.message : "persistence failed"),
      });
    }
    return tokens;
  };
}

/** Applies a rotated token pair without resurrecting an omitted refresh token. */
export function applyRefreshedTokens<T extends { accessToken: string; refreshToken?: string }>(
  current: T,
  tokens: { accessToken: string; refreshToken?: string },
): T {
  if (!isOpaque(tokens.accessToken)) throw new StorageError("Invalid access token");
  if (tokens.refreshToken !== undefined && !isOpaque(tokens.refreshToken)) {
    throw new StorageError("Invalid refresh token");
  }
  return {
    ...current,
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken ?? current.refreshToken,
  };
}
