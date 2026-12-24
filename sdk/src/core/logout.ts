import { StorageError } from "./errors.js";
import { applyRefreshedTokens, validateOidcEndpoint } from "./oidc.js";
import { cancelResponseBody, readResponseBody } from "./http.js";

const isOpaque = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && !/[\s\u0000-\u001f\u007f]/u.test(value);

export interface LogoutCredentials {
  homeserver: string;
  matrixServerName?: string;
  accessToken: string;
  oidcIssuer: string;
  refreshToken?: string;
  oidcClientId?: string;
  oidcTokenEndpoint?: string;
  oidcRevocationEndpoint?: string;
}

export type RefreshedLogoutCredentials = LogoutCredentials & {
  refreshToken: string;
  oidcClientId: string;
  oidcTokenEndpoint: string;
};

/**
 * Revokes an OIDC/Matrix session on the server without leaking credentials in errors.
 * Prefers RFC 7009 revocation of both access and refresh tokens when advertised;
 * falls back to Matrix `/_matrix/client/v3/logout` (refreshing once on M_UNKNOWN_TOKEN).
 */
export async function requestServerLogout(
  session: LogoutCredentials,
  timeoutMs = 10_000,
  externalSignal?: AbortSignal,
  onRefreshed?: (credentials: RefreshedLogoutCredentials) => void | Promise<void>,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new StorageError("server logout timeout must be positive");
  }
  if (!isOpaque(session.accessToken)) throw new StorageError("server logout token is invalid");

  const trustedHomeserver = validateOidcEndpoint(session.homeserver, "homeserver");
  const issuerOrigin = new URL(validateOidcEndpoint(session.oidcIssuer, "OIDC issuer")).origin;
  const revocationEndpoint =
    session.oidcRevocationEndpoint !== undefined
      ? validateOidcEndpoint(session.oidcRevocationEndpoint, "OIDC revocation endpoint")
      : undefined;
  if (revocationEndpoint !== undefined) {
    if (!isOpaque(session.oidcClientId)) {
      throw new StorageError("OIDC revocation requires client_id");
    }
    if (new URL(revocationEndpoint).origin !== issuerOrigin) {
      throw new StorageError("OIDC revocation endpoint does not match issuer origin");
    }
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  if (externalSignal?.aborted) {
    clearTimeout(timer);
    throw new StorageError("server logout cancelled");
  }
  externalSignal?.addEventListener("abort", onAbort, { once: true });

  const postNoRedirect = async (url: string, init: RequestInit, label: string): Promise<{ status: number; text: string }> => {
    const res = await fetchImpl(url, { ...init, credentials: "omit", redirect: "manual", signal: controller.signal });
    if (res.url !== "" && res.url !== url) {
      cancelResponseBody(res);
      throw new StorageError(`${label} redirected unexpectedly`);
    }
    const { bytes } = await readResponseBody(res, controller.signal);
    return { status: res.status, text: new TextDecoder().decode(bytes) };
  };

  try {
    if (revocationEndpoint !== undefined) {
      const tokens: Array<[string, "access_token" | "refresh_token"]> = [[session.accessToken, "access_token"]];
      if (session.refreshToken) tokens.push([session.refreshToken, "refresh_token"]);
      const results = await Promise.allSettled(
        tokens.map(async ([token, hint]) => {
          const res = await postNoRedirect(
            revocationEndpoint,
            {
              method: "POST",
              headers: { "content-type": "application/x-www-form-urlencoded" },
              body: new URLSearchParams({ token, token_type_hint: hint, client_id: session.oidcClientId! }),
            },
            "OIDC revocation",
          );
          if (res.status !== 200) throw new StorageError(`OIDC revocation failed (HTTP ${res.status})`);
        }),
      );
      const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed) throw new StorageError("token revocation incomplete; retain credentials and retry logout", { cause: failed.reason });
      return;
    }

    const base = new URL(trustedHomeserver);
    if (!base.pathname.endsWith("/")) base.pathname += "/";
    const logoutUrl = validateOidcEndpoint(new URL("_matrix/client/v3/logout", base).toString(), "logout endpoint");
    const callLogout = (token: string) =>
      postNoRedirect(logoutUrl, { method: "POST", headers: { Authorization: `Bearer ${token}` } }, "server logout");

    let res = await callLogout(session.accessToken);
    if (res.status === 200 || res.status === 204) return;
    let body: { errcode?: unknown } | null = null;
    try {
      body = res.text ? (JSON.parse(res.text) as { errcode?: unknown }) : null;
    } catch {
      body = null;
    }
    if (res.status !== 401 || body?.errcode !== "M_UNKNOWN_TOKEN") {
      throw new StorageError(`server logout failed (HTTP ${res.status})`);
    }
    if (!session.refreshToken) return;
    if (!isOpaque(session.oidcClientId) || !session.oidcTokenEndpoint) {
      throw new StorageError("access token expired and refresh state is incomplete");
    }
    const tokenEndpoint = validateOidcEndpoint(session.oidcTokenEndpoint, "OIDC token endpoint");
    if (new URL(tokenEndpoint).origin !== issuerOrigin) {
      throw new StorageError("OIDC token endpoint does not match issuer origin");
    }
    const refreshRes = await postNoRedirect(
      tokenEndpoint,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: session.refreshToken,
          client_id: session.oidcClientId,
        }),
      },
      "OIDC token refresh",
    );
    if (refreshRes.status === 400) {
      try {
        if ((JSON.parse(refreshRes.text) as { error?: unknown }).error === "invalid_grant") return;
      } catch {
        // Fall through to generic failure below.
      }
    }
    if (refreshRes.status !== 200) throw new StorageError(`OIDC token refresh failed (HTTP ${refreshRes.status})`);
    const parsed = JSON.parse(refreshRes.text) as { access_token?: unknown; refresh_token?: unknown };
    if (!isOpaque(parsed.access_token)) throw new StorageError("OIDC refresh response lacked access_token");
    const nextRefresh = parsed.refresh_token ?? session.refreshToken;
    if (!isOpaque(nextRefresh)) throw new StorageError("OIDC refresh response had invalid refresh_token");
    const refreshed: RefreshedLogoutCredentials = {
      ...applyRefreshedTokens(session, { accessToken: parsed.access_token, refreshToken: nextRefresh }),
      oidcIssuer: session.oidcIssuer,
      refreshToken: nextRefresh,
      oidcClientId: session.oidcClientId,
      oidcTokenEndpoint: tokenEndpoint,
      oidcRevocationEndpoint: revocationEndpoint,
    };
    await onRefreshed?.(refreshed);
    res = await callLogout(refreshed.accessToken);
    if (res.status !== 200 && res.status !== 204) {
      throw new StorageError(`server logout failed (HTTP ${res.status})`);
    }
  } catch (error) {
    if (timedOut) throw new StorageError("server logout request timed out");
    if (externalSignal?.aborted) throw new StorageError("server logout cancelled");
    if (error instanceof StorageError) throw error;
    throw new StorageError("server logout request failed", { cause: error });
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onAbort);
  }
}
