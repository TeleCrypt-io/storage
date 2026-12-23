import { rememberLocalCleanup, finishLocalCleanup } from "./localCleanup";
import { getRuntimeSettings } from "./buildConfig";
import { discoverOidcIssuer, requestServerLogout } from "./core";
import type { PendingRevocation } from "./session";
import {
  clearPendingRevocation,
  clearSessionIfCurrent,
  isSessionToken,
  loadSession,
  replacePendingRevocation,
  saveSessionIfCurrent,
  savePendingRevocation,
  SESSION_CLEANUP_PENDING_ERROR,
  SESSION_CLEANUP_PERSISTENCE_ERROR,
} from "./session";
import { sanitizeDiagnosticError } from "./errorDetails";

const SESSION_REVOKE_TIMEOUT_MS = 10_000;

export type SessionRevocationTarget = PendingRevocation;

export type SessionRevocationFailure = "failed" | "timed-out";

export async function revokeOrRemember(
  requestedTarget: SessionRevocationTarget,
  signal?: AbortSignal,
  primaryError?: unknown,
): Promise<Error | null> {
  let target = requestedTarget;
  const failure = (message: string, causes: unknown[]): Error => {
    const filtered = causes
      .filter((cause): cause is unknown => cause !== undefined)
      .map((cause) => sanitizeDiagnosticError(cause));
    if (filtered.length === 1) return new Error(message, { cause: filtered[0] });
    return new Error(
      message,
      {
        cause: new AggregateError(filtered, "session revocation and cleanup failed", {
          cause: filtered[0],
        }),
      },
    );
  };

  try {
    if (!target.oidcClientId) {
      const session = loadSession();
      if (session?.homeserver === target.homeserver && session.accessToken === target.accessToken) {
        target = {
          ...target,
          oidcIssuer: session.oidcIssuer,
          refreshToken: session.refreshToken,
          oidcClientId: session.oidcClientId,
        };
      }
    }
    const localTarget = loadSession();
    const cleanupTarget = localTarget?.accessToken === target.accessToken ? localTarget : undefined;
    if (cleanupTarget) rememberLocalCleanup(cleanupTarget);
    await revokeOidcSession(target, undefined, signal, async (refreshed) => {
      const previous = target;
      target = refreshed;
      if (!replacePendingRevocation(previous, refreshed)) {
        throw new Error(SESSION_CLEANUP_PERSISTENCE_ERROR);
      }
      const session = loadSession();
      if (
        session && session.homeserver === previous.homeserver &&
        session.oidcIssuer === previous.oidcIssuer &&
        session.oidcClientId === previous.oidcClientId &&
        session.accessToken === previous.accessToken &&
        session.refreshToken === previous.refreshToken
      ) {
        saveSessionIfCurrent({
          ...session,
          accessToken: refreshed.accessToken,
          refreshToken: refreshed.refreshToken ?? session.refreshToken,
        }, session);
      }
    });
    const session = loadSession();
    if (
      session && session.homeserver === target.homeserver &&
      session.oidcIssuer === target.oidcIssuer &&
      session.oidcClientId === target.oidcClientId &&
      session.accessToken === target.accessToken &&
      session.refreshToken === target.refreshToken
    ) {
      clearSessionIfCurrent(session);
    }
    clearPendingRevocation(target);
    clearPendingRevocation(requestedTarget);
    if (cleanupTarget) {
      try { await finishLocalCleanup(cleanupTarget); }
      catch (error) { return failure("Session revoked; local encryption key cleanup is pending. Close other sessions using this device and retry.", [error]); }
    }
    return null;
  } catch (error) {
    let recorded = false;
    let persistenceError: unknown;
    try {
      recorded = savePendingRevocation(target);
    } catch (saveError) {
      persistenceError = saveError;
    }
    return failure(
      recorded && primaryError instanceof Error
        ? primaryError.message
        : recorded
          ? SESSION_CLEANUP_PENDING_ERROR
          : SESSION_CLEANUP_PERSISTENCE_ERROR,
      [
        primaryError,
        error,
        persistenceError,
        ...(recorded ? [] : [new Error(SESSION_CLEANUP_PERSISTENCE_ERROR)]),
      ],
    );
  }
}

export class SessionRevocationError extends Error {
  readonly reason: SessionRevocationFailure;

  constructor(reason: SessionRevocationFailure, options?: ErrorOptions) {
    super(reason === "timed-out" ? "Session revocation timed out" : "Session revocation failed", options);
    this.name = "SessionRevocationError";
    this.reason = reason;
  }
}

function assertRevocationHomeserver(homeserver: string): void {
  let runtimeHomeserver: URL;
  let sessionHomeserver: URL;
  try {
    runtimeHomeserver = new URL(getRuntimeSettings().homeserver);
    sessionHomeserver = new URL(homeserver);
  } catch {
    throw new SessionRevocationError("failed");
  }

  // Never send a token to a host selected by session data. The persisted session must
  // still match the immutable runtime binding before this request is made.
  if (sessionHomeserver.toString() !== runtimeHomeserver.toString()) {
    throw new SessionRevocationError("failed");
  }
}

/** Revoke the native OAuth grant; persist rotated tokens before retrying logout. */
export async function revokeOidcSession(
  target: SessionRevocationTarget,
  fetchImpl: typeof fetch = fetch,
  externalSignal?: AbortSignal,
  onRefreshed?: (target: SessionRevocationTarget) => void | Promise<void>,
): Promise<void> {
  assertRevocationHomeserver(target.homeserver);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), SESSION_REVOKE_TIMEOUT_MS);
  const signal = externalSignal ? AbortSignal.any([externalSignal, deadline.signal]) : deadline.signal;
  try {
    if (!isSessionToken(target.accessToken)) throw new Error("Invalid session token");
    const metadata = await Promise.race([
      discoverOidcIssuer(getRuntimeSettings().homeserver, signal),
      new Promise<never>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    ]);
    if (new URL(metadata.issuer).toString() !== new URL(target.oidcIssuer ?? target.homeserver).toString()) {
      throw new Error("OIDC issuer changed; session revocation was not attempted");
    }
    await requestServerLogout({
      ...target,
      oidcIssuer: metadata.issuer,
      oidcTokenEndpoint: metadata.token_endpoint,
      oidcRevocationEndpoint: metadata.revocation_endpoint,
    }, SESSION_REVOKE_TIMEOUT_MS, signal, (refreshed) => onRefreshed?.({ ...target, accessToken: refreshed.accessToken, refreshToken: refreshed.refreshToken }), fetchImpl);
  } catch (cause) {
    throw new SessionRevocationError(deadline.signal.aborted ? "timed-out" : "failed", { cause: sanitizeDiagnosticError(cause) });
  } finally { clearTimeout(timer); }
}
