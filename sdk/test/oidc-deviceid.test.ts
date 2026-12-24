import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  beginAuthorizationCodeFlow,
  completeAuthorizationCodeFlow,
  discoverOidcIssuer,
  extractDeviceIdFromScope,
  registerClient,
  validateOidcEndpoint,
  type OidcClientConfig,
} from "../src/core/oidc.js";

const AUTH_METADATA: OidcClientConfig = {
  issuer: "https://auth.example.test/",
  authorization_endpoint: "https://auth.example.test/authorize",
  token_endpoint: "https://auth.example.test/oauth2/token",
  registration_endpoint: "https://auth.example.test/oauth2/registration",
  revocation_endpoint: "https://auth.example.test/oauth2/revoke",
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
} as OidcClientConfig;

function installBrowserGlobals() {
  const store = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (k: string) => store.get(k) ?? null,
    key: (i: number) => [...store.keys()][i] ?? null,
    removeItem: (k: string) => void store.delete(k),
    setItem: (k: string, v: string) => void store.set(k, v),
  };
  vi.stubGlobal("window", {
    location: { origin: "https://storage.example.test" },
    sessionStorage: storage,
  });
  return store;
}

beforeEach(() => {
  installBrowserGlobals();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("OIDC discovery, PKCE flow, and device scope binding", () => {
  it("validates HTTPS or loopback endpoints and rejects credentials or fragments", () => {
    expect(validateOidcEndpoint("https://backend.telecrypt.io/", "issuer")).toBe("https://backend.telecrypt.io/");
    expect(validateOidcEndpoint("http://localhost:8008", "homeserver")).toBe("http://localhost:8008/");
    expect(() => validateOidcEndpoint("http://backend.telecrypt.io", "issuer")).toThrow();
    expect(() => validateOidcEndpoint("https://user:pass@backend.telecrypt.io", "issuer")).toThrow();
    expect(() => validateOidcEndpoint("https://backend.telecrypt.io/#frag", "issuer")).toThrow();
  });

  it("rejects discovered endpoints on a different origin than issuer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            ...AUTH_METADATA,
            token_endpoint: "https://evil.example/oauth2/token",
          }),
          { status: 200 },
        ),
      ),
    );
    await expect(discoverOidcIssuer("https://matrix.example.test")).rejects.toThrow(/origin/i);
  });

  it("extracts valid device IDs from legacy and MSC2967 Matrix scopes only", () => {
    expect(extractDeviceIdFromScope("openid urn:matrix:client:api:* urn:matrix:client:device:ABC1234567")).toBe(
      "ABC1234567",
    );
    expect(
      extractDeviceIdFromScope(
        "openid urn:matrix:org.matrix.msc2967.client:api:* urn:matrix:org.matrix.msc2967.client:device:DEV0123456",
      ),
    ).toBe("DEV0123456");
    expect(extractDeviceIdFromScope("openid urn:matrix:client:api:*")).toBeNull();
    expect(
      extractDeviceIdFromScope("urn:matrix:client:device:ONE urn:matrix:client:device:TWO"),
    ).toBeNull();
  });

  it("registers a public client and rejects redirects on registration", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ client_id: "cid-1" }), { status: 200 })),
    );
    const id = await registerClient(AUTH_METADATA, {
      clientName: "TeleCrypt Storage",
      clientUri: "https://storage.example.test/",
      redirectUris: ["https://storage.example.test/"],
    });
    expect(id).toBe("cid-1");

    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 302 })));
    await expect(
      registerClient(AUTH_METADATA, { clientUri: "https://storage.example.test/" }),
    ).rejects.toThrow(/redirect/i);
  });

  it("completes PKCE authorization code exchange once and rejects replay or tampered context", async () => {
    const url = await beginAuthorizationCodeFlow({
      authMetadata: AUTH_METADATA,
      clientId: "cid-1",
      homeserverUrl: "https://matrix.example.test",
      redirectUri: "https://storage.example.test/",
      deviceId: "DEVICE0001",
    });
    const parsed = new URL(url);
    const state = parsed.searchParams.get("state")!;
    expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
    expect(parsed.searchParams.get("scope")).toContain("DEVICE0001");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            access_token: "acc-1",
            refresh_token: "ref-1",
            token_type: "Bearer",
            expires_in: 300,
            scope: "openid urn:matrix:org.matrix.msc2967.client:api:* urn:matrix:org.matrix.msc2967.client:device:DEVICE0001",
          }),
          { status: 200 },
        ),
      ),
    );
    const completed = await completeAuthorizationCodeFlow("code-1", state);
    expect(completed.tokenResponse.access_token).toBe("acc-1");
    expect(completed.oidcClientSettings).toEqual({ clientId: "cid-1", issuer: AUTH_METADATA.issuer });

    // Replaying the consumed state must fail closed.
    await expect(completeAuthorizationCodeFlow("code-1", state)).rejects.toThrow(/missing/i);

    // Tampered context is deleted and rejected before network exchange.
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    window.sessionStorage.setItem("telecrypt:oauth2:pkce:v1:tampered", JSON.stringify({ state: "other" }));
    await expect(completeAuthorizationCodeFlow("code-2", "tampered")).rejects.toThrow(/invalid/i);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem("telecrypt:oauth2:pkce:v1:tampered")).toBeNull();
  });
});
