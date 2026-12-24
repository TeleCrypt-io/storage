import { beforeEach, describe, expect, it } from "vitest";
import {
  SESSION_STORAGE_KEY,
  clearOidcTransientState,
  clearSession,
  isRuntimeMatrixDeviceId,
  isRuntimeMatrixUserId,
  loadSession,
  saveSession,
  type Session,
} from "./session";

const SESSION: Session = {
  homeserver: "http://localhost:8008",
  oidcIssuer: "https://auth.example.test/",
  userId: "@alice:localhost:8008",
  deviceId: "DEVICE1",
  accessToken: "access-a",
  refreshToken: "refresh-a",
  oidcClientId: "client-a",
};

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe("tab-scoped session persistence", () => {
  it("stores and reloads valid sessions in sessionStorage only", () => {
    saveSession(SESSION);
    expect(JSON.parse(sessionStorage.getItem(SESSION_STORAGE_KEY)!)).toEqual(SESSION);
    expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
    expect(loadSession()).toEqual(SESSION);
  });

  it("drops malformed or invalid persisted sessions cleanly", () => {
    sessionStorage.setItem(SESSION_STORAGE_KEY, "{");
    expect(loadSession()).toBeNull();
    expect(sessionStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();

    const incomplete = { ...SESSION } as Record<string, unknown>;
    delete incomplete.deviceId;
    sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(incomplete));
    expect(loadSession()).toBeNull();
    expect(sessionStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
  });

  it("refuses to persist foreign or invalid sessions", () => {
    expect(() => saveSession({ ...SESSION, userId: "@alice:other.example" })).toThrow();
    expect(() => saveSession({ ...SESSION, homeserver: "https://evil.example" })).toThrow();
    expect(isRuntimeMatrixUserId("@alice:localhost:8008")).toBe(true);
    expect(isRuntimeMatrixUserId("@alice:evil.example")).toBe(false);
    expect(isRuntimeMatrixDeviceId("DEVICE1")).toBe(true);
    expect(isRuntimeMatrixDeviceId("")).toBe(false);
  });

  it("clears session and OIDC transient PKCE keys cleanly", () => {
    saveSession(SESSION);
    sessionStorage.setItem("telecrypt:oauth2:pkce:v1:abc", "{}");
    sessionStorage.setItem("mx_oidc_tmp", "1");
    clearOidcTransientState();
    expect(sessionStorage.getItem("telecrypt:oauth2:pkce:v1:abc")).toBeNull();
    expect(sessionStorage.getItem("mx_oidc_tmp")).toBeNull();
    expect(loadSession()).toEqual(SESSION);
    clearSession();
    expect(loadSession()).toBeNull();
  });
});
