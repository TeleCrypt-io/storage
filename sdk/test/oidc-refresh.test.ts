import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyRefreshedTokens,
  buildTokenRefreshFunction,
  whoAmI,
} from "../src/core/oidc.js";
import { requestServerLogout } from "../src/core/logout.js";

const META = {
  issuer: "https://auth.example.test/",
  token_endpoint: "https://auth.example.test/oauth2/token",
  revocation_endpoint: "https://auth.example.test/oauth2/revoke",
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("OIDC token refresh, identity confirmation, and server logout", () => {
  it("refreshes tokens, validates device-bound scope, and preserves refresh token when omitted", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            access_token: "acc-2",
            token_type: "Bearer",
            expires_in: 300,
            scope: "urn:matrix:org.matrix.msc2967.client:api:* urn:matrix:org.matrix.msc2967.client:device:DEV0123456",
          }),
          { status: 200 },
        ),
      ),
    );
    const persisted: Array<{ accessToken: string; refreshToken?: string }> = [];
    const refresh = buildTokenRefreshFunction(
      META,
      "cid-1",
      async (tokens) => {
        persisted.push(tokens);
      },
      "DEV0123456",
    );
    const next = await refresh("ref-1");
    expect(next.accessToken).toBe("acc-2");
    expect(next.refreshToken).toBe("ref-1");
    expect(persisted).toEqual([{ accessToken: "acc-2", refreshToken: "ref-1" }]);
    expect(applyRefreshedTokens({ accessToken: "acc-1", refreshToken: "ref-1" }, { accessToken: "acc-2" })).toEqual({
      accessToken: "acc-2",
      refreshToken: "ref-1",
    });
  });

  it("rejects mismatched device scope or cross-origin endpoints", async () => {
    expect(() =>
      buildTokenRefreshFunction(
        { issuer: "https://auth.example.test/", token_endpoint: "https://other.example/token" },
        "cid-1",
        async () => undefined,
        "DEV0123456",
      ),
    ).toThrow(/origin/i);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            access_token: "acc-2",
            token_type: "Bearer",
            scope: "urn:matrix:client:api:* urn:matrix:client:device:WRONGDEV00",
          }),
          { status: 200 },
        ),
      ),
    );
    const refresh = buildTokenRefreshFunction(META, "cid-1", async () => undefined, "DEV0123456");
    await expect(refresh("ref-1")).rejects.toThrow(/scope/i);
  });

  it("revokes newly issued tokens when persistence fails", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push(`${url}::${String(init?.body ?? "")}`);
        if (url === META.token_endpoint) {
          return new Response(
            JSON.stringify({
              access_token: "acc-new",
              refresh_token: "ref-new",
              token_type: "Bearer",
              scope: "urn:matrix:client:api:* urn:matrix:client:device:DEV0123456",
            }),
            { status: 200 },
          );
        }
        return new Response("", { status: 200 });
      }),
    );
    const refresh = buildTokenRefreshFunction(
      META,
      "cid-1",
      async () => {
        throw new Error("storage quota exceeded");
      },
      "DEV0123456",
    );
    await expect(refresh("ref-old")).rejects.toThrow(/persistence failed/i);
    expect(calls.some((c) => c.includes(META.revocation_endpoint) && c.includes("acc-new"))).toBe(true);
    expect(calls.some((c) => c.includes(META.revocation_endpoint) && c.includes("ref-new"))).toBe(true);
  });

  it("confirms canonical Matrix identity via whoAmI and rejects foreign users", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ user_id: "@alice:stage.telecrypt.io", device_id: "DEV0123456" }), {
          status: 200,
        }),
      ),
    );
    await expect(whoAmI("https://backend.stage.telecrypt.io", "tok-1", "stage.telecrypt.io")).resolves.toEqual({
      userId: "@alice:stage.telecrypt.io",
      deviceId: "DEV0123456",
    });
    await expect(whoAmI("https://backend.stage.telecrypt.io", "tok-1", "telecrypt.io")).rejects.toThrow();
  });

  it("revokes both access and refresh tokens via RFC 7009 and supports Matrix logout fallback", async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? "") });
      return new Response("", { status: 200 });
    });
    await requestServerLogout(
      {
        homeserver: "https://backend.stage.telecrypt.io",
        oidcIssuer: META.issuer,
        oidcRevocationEndpoint: META.revocation_endpoint,
        oidcClientId: "cid-1",
        accessToken: "acc-1",
        refreshToken: "ref-1",
      },
      5_000,
      undefined,
      undefined,
      fetchMock as unknown as typeof fetch,
    );
    expect(calls).toHaveLength(2);
    expect(calls.some((c) => c.body.includes("token=acc-1"))).toBe(true);
    expect(calls.some((c) => c.body.includes("token=ref-1"))).toBe(true);

    // Fallback without revocation endpoint refreshes on 401 M_UNKNOWN_TOKEN and retries /logout.
    const rotated: string[] = [];
    const fallbackFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ errcode: "M_UNKNOWN_TOKEN" }), { status: 401 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: "acc-2", refresh_token: "ref-2" }), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    await requestServerLogout(
      {
        homeserver: "https://backend.stage.telecrypt.io",
        oidcIssuer: META.issuer,
        oidcTokenEndpoint: META.token_endpoint,
        oidcClientId: "cid-1",
        accessToken: "acc-expired",
        refreshToken: "ref-1",
      },
      5_000,
      undefined,
      (creds) => {
        rotated.push(creds.accessToken);
      },
      fallbackFetch as unknown as typeof fetch,
    );
    expect(rotated).toEqual(["acc-2"]);
    expect(fallbackFetch).toHaveBeenCalledTimes(3);
  });
});
