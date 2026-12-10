import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loginAndInitialize } from "../src/loginTransaction.js";
import { readPendingSession } from "../src/profile.js";

// Keep the real SDK token exchange and the CLI login/cleanup transaction.
// Only the provider transport is controlled to place cancellation on its boundary.
const homeserver = "https://backend.telecrypt.io";
const metadata = {
  issuer: homeserver + "/", authorization_endpoint: homeserver + "/authorize",
  registration_endpoint: homeserver + "/register", token_endpoint: homeserver + "/token",
  device_authorization_endpoint: homeserver + "/device", revocation_endpoint: homeserver + "/revoke",
  response_types_supported: ["code"], code_challenge_methods_supported: ["S256"],
  grant_types_supported: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
};
let directory: string | undefined;
afterEach(() => {
  vi.useRealTimers(); vi.unstubAllGlobals(); delete process.env.TELECRYPT_IO_STORAGE_HOME;
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
});

it.each(["headers", "body"])("persists a cancelled late SDK grant for cleanup at the %s boundary", async (boundary) => {
  vi.useFakeTimers();
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "telecrypt-oidc-boundary-"));
  process.env.TELECRYPT_IO_STORAGE_HOME = directory;
  const controller = new AbortController();
  let deliver!: () => void;
  let scope = "";
  let issued!: () => void;
  const started = new Promise<void>((resolve) => { issued = resolve; });
  const tokens = () => ({ access_token: "late-access", refresh_token: "late-refresh", token_type: "Bearer", scope });
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url.endsWith("/auth_metadata")) return Response.json(metadata);
    if (url === metadata.registration_endpoint) return Response.json({ client_id: "client" });
    if (url === metadata.device_authorization_endpoint) {
      scope = new URLSearchParams(init?.body as string).get("scope")!;
      return Response.json({ device_code: "device-code", user_code: "ABCD", verification_uri: homeserver + "/approve", expires_in: 300, interval: 1 });
    }
    if (url === metadata.token_endpoint) {
      const late = boundary === "headers"
        ? new Promise<Response>((resolve) => { deliver = () => resolve(Response.json(tokens())); })
        : Promise.resolve(new Response(new ReadableStream({ start(stream) {
          deliver = () => { stream.enqueue(new TextEncoder().encode(JSON.stringify(tokens()))); stream.close(); };
        } })));
      issued();
      return late;
    }
    throw new Error("Unexpected provider request");
  });
  vi.stubGlobal("fetch", fetchMock);
  const pending = loginAndInitialize(homeserver, "telecrypt.io", { onVerification: () => {}, openBrowser: false }, controller.signal);
  const failure = expect(pending).rejects.toThrow("session retained for retry");
  await started;
  controller.abort();
  // More than the former CLI five-second join; the real SDK grant is still bounded.
  await vi.advanceTimersByTimeAsync(6_000);
  deliver();
  await failure;
  expect(readPendingSession(directory)).toMatchObject({ accessToken: "late-access", refreshToken: "late-refresh", oidcClientId: "client" });
});
