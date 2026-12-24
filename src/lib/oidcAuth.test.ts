import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as core from "./core";
import { beginOidcLogin, completeOidcLoginFromCallback, hasOidcCallback, revokeSessionOnServer } from "./oidcAuth";
import { loadSession, saveSession, type Session } from "./session";

vi.mock("./core", async () => {
  const actual = await vi.importActual<typeof import("./core")>("./core");
  return {
    ...actual,
    discoverOidcIssuer: vi.fn(),
    registerClient: vi.fn(),
    beginAuthorizationCodeFlow: vi.fn(),
    completeAuthorizationCodeFlow: vi.fn(),
    requestServerLogout: vi.fn(),
    whoAmI: vi.fn(),
  };
});

const METADATA = {
  issuer: "https://auth.example.test/",
  authorization_endpoint: "https://auth.example.test/authorize",
  token_endpoint: "https://auth.example.test/oauth2/token",
  registration_endpoint: "https://auth.example.test/oauth2/registration",
  revocation_endpoint: "https://auth.example.test/oauth2/revoke",
};

const EXISTING: Session = {
  homeserver: "http://localhost:8008",
  oidcIssuer: METADATA.issuer,
  userId: "@alice:localhost:8008",
  deviceId: "DEVICE0001",
  accessToken: "acc-old",
  refreshToken: "ref-old",
  oidcClientId: "client-123",
};

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.clearAllMocks();
  vi.mocked(core.discoverOidcIssuer).mockResolvedValue(METADATA as never);
  vi.mocked(core.registerClient).mockResolvedValue("client-123");
  vi.mocked(core.beginAuthorizationCodeFlow).mockResolvedValue(`${METADATA.authorization_endpoint}?state=st1`);
  vi.mocked(core.completeAuthorizationCodeFlow).mockReset();
  vi.mocked(core.requestServerLogout).mockResolvedValue(undefined);
  vi.mocked(core.whoAmI).mockReset();
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("browser OIDC authentication adapter", () => {
  it("revokes an existing session before starting a replacement login and caches registered client_id", async () => {
    saveSession(EXISTING);
    let navigated = "";
    const originalLocation = window.location;
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        origin: "http://localhost:5173",
        pathname: "/",
        search: "",
        hash: "",
        get href() {
          return navigated;
        },
        set href(v: string) {
          navigated = v;
        },
      },
    });
    try {
      await beginOidcLogin();
      expect(core.requestServerLogout).toHaveBeenCalledTimes(1);
      expect(loadSession()).toBeNull();
      expect(localStorage.getItem(`telecrypt-io-ui:oidc-client:${METADATA.issuer}`)).toBe("client-123");
      expect(navigated).toContain("state=st1");
    } finally {
      Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
    }
  });

  it("scrubs OAuth callback parameters immediately, verifies whoAmI, and resets cached client_id on invalid_client", async () => {
    window.history.replaceState({}, "", "/?code=abc&state=st-1");
    expect(hasOidcCallback()).toBe(true);
    vi.mocked(core.completeAuthorizationCodeFlow).mockResolvedValue({
      tokenResponse: {
        access_token: "acc-1",
        refresh_token: "ref-1",
        token_type: "Bearer",
        scope: "urn:matrix:org.matrix.msc2967.client:api:* urn:matrix:org.matrix.msc2967.client:device:DEVICE0001",
      } as never,
      oidcClientSettings: { clientId: "client-123", issuer: METADATA.issuer },
      homeserverUrl: "http://localhost:8008/",
    });
    vi.mocked(core.whoAmI).mockResolvedValue({ userId: "@alice:localhost:8008", deviceId: "DEVICE0001" });

    const session = await completeOidcLoginFromCallback();
    expect(window.location.search).toBe("");
    expect(session).toMatchObject({ userId: "@alice:localhost:8008", deviceId: "DEVICE0001", accessToken: "acc-1" });

    // Provider error invalid_client clears cached client_id so next login re-registers cleanly.
    localStorage.setItem(`telecrypt-io-ui:oidc-client:${METADATA.issuer}`, "stale-client");
    window.history.replaceState({}, "", "/?error=invalid_client&state=st-2");
    await expect(completeOidcLoginFromCallback()).rejects.toThrow("Sign-in failed");
    expect(localStorage.getItem(`telecrypt-io-ui:oidc-client:${METADATA.issuer}`)).toBeNull();
  });

  it("revokes newly issued tokens when whoAmI identity verification fails", async () => {
    window.history.replaceState({}, "", "/?code=abc&state=st-3");
    vi.mocked(core.completeAuthorizationCodeFlow).mockResolvedValue({
      tokenResponse: {
        access_token: "acc-bad",
        refresh_token: "ref-bad",
        token_type: "Bearer",
        scope: "urn:matrix:client:api:* urn:matrix:client:device:DEVICE0001",
      } as never,
      oidcClientSettings: { clientId: "client-123", issuer: METADATA.issuer },
      homeserverUrl: "http://localhost:8008/",
    });
    vi.mocked(core.whoAmI).mockResolvedValue({ userId: "@alice:localhost:8008", deviceId: "DIFFERENT1" });

    await expect(completeOidcLoginFromCallback()).rejects.toThrow(/identity/i);
    expect(core.requestServerLogout).toHaveBeenCalledTimes(1);
  });

  it("refuses server revocation when issuer changed", async () => {
    vi.mocked(core.discoverOidcIssuer).mockResolvedValue({
      ...METADATA,
      issuer: "https://other.example.test/",
    } as never);
    await expect(revokeSessionOnServer(EXISTING)).rejects.toThrow(/issuer changed/i);
    expect(core.requestServerLogout).not.toHaveBeenCalled();
  });
});
