import { afterEach, expect, it, vi } from "vitest";
import { beginAuthorizationCodeFlow } from "./core";
import { completeOidcLoginFromCallback } from "./oidcAuth";
import { loadPendingRevocations, saveOidcLoginIntent } from "./session";

vi.mock("./buildConfig", () => ({
  getRuntimeSettings: () => ({ homeserver: "https://backend.telecrypt.io", serverName: "telecrypt.io" }),
  isRuntimeHomeserver: (value: string) => value === "https://backend.telecrypt.io/",
}));
const metadata = {
  issuer: "https://backend.telecrypt.io/", authorization_endpoint: "https://backend.telecrypt.io/authorize",
  registration_endpoint: "https://backend.telecrypt.io/register", token_endpoint: "https://backend.telecrypt.io/token",
  revocation_endpoint: "https://backend.telecrypt.io/revoke", response_types_supported: ["code"],
  response_modes_supported: ["query"], code_challenge_methods_supported: ["S256"], grant_types_supported: ["authorization_code", "refresh_token"],
};
afterEach(() => { vi.unstubAllGlobals(); window.sessionStorage.clear(); window.localStorage.clear(); window.history.replaceState({}, "", "/"); });

it.each(["headers", "body"])("retains late cancelled Web credentials for revocation at the %s boundary", async (boundary) => {
  const browserCrypto = globalThis.crypto;
  vi.stubGlobal("crypto", {
    getRandomValues: browserCrypto.getRandomValues.bind(browserCrypto),
    randomUUID: browserCrypto.randomUUID.bind(browserCrypto),
    subtle: { digest: async () => new Uint8Array(32).buffer },
  });
  const url = await beginAuthorizationCodeFlow({ authMetadata: metadata, clientId: "client", homeserverUrl: "https://backend.telecrypt.io", redirectUri: window.location.origin + "/", deviceId: "DEVICE123" });
  const state = new URL(url).searchParams.get("state")!;
  saveOidcLoginIntent({ state });
  window.localStorage.setItem("telecrypt-io-ui:oidc-client:" + metadata.issuer, "client");
  window.history.replaceState({}, "", "/?code=approved&state=" + state);
  const controller = new AbortController();
  let deliver!: () => void;
  let issued!: () => void;
  const started = new Promise<void>((resolve) => { issued = resolve; });
  const tokens = { access_token: "late-access", refresh_token: "late-refresh", token_type: "Bearer", scope: "urn:matrix:client:api:* urn:matrix:client:device:DEVICE123" };
  vi.stubGlobal("fetch", vi.fn(async () => {
    const late = boundary === "headers"
      ? new Promise<Response>((resolve) => { deliver = () => resolve(Response.json(tokens)); })
      : Promise.resolve(new Response(new ReadableStream({ start(stream) {
        deliver = () => { stream.enqueue(new TextEncoder().encode(JSON.stringify(tokens))); stream.close(); };
      } })));
    issued(); return late;
  }));
  const pending = completeOidcLoginFromCallback(controller.signal);
  const failure = expect(pending).rejects.toThrow();
  await started;
  controller.abort(); deliver();
  await failure;
  expect(loadPendingRevocations()).toEqual([expect.objectContaining({ accessToken: "late-access", refreshToken: "late-refresh", oidcClientId: "client" })]);
});
