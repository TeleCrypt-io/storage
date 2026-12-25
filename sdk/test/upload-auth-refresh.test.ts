import { afterEach, describe, expect, it, vi } from "vitest";
import { TeleCryptIOStorage } from "../src/TeleCryptIOStorage.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("uploadVaultFile 401 token refresh", () => {
  it("refreshes an expired access token on PUT 401 M_UNKNOWN_TOKEN and retries upload", async () => {
    let token = "expired-token";
    const room = {
      roomId: "!vault:example.test",
      getMyMembership: () => "join",
      currentState: {
        getStateEvents: (type: string, key?: string) => {
          if (type === "m.room.encryption") {
            return { getContent: () => ({ algorithm: "m.megolm.v1.aes-sha2" }) };
          }
          if (type === "org.matrix.msc3088.purpose" && key === "org.matrix.msc3089.data_tree") {
            return { getContent: () => ({ "org.matrix.msc3088.enabled": true }) };
          }
          return null;
        },
      },
    };
    const whoami = vi.fn(async () => {
      token = "fresh-token";
      return { user_id: "@alice:example.test" };
    });
    const sendEvent = vi.fn(async () => ({ event_id: "$file1" }));
    const client = {
      getHomeserverUrl: () => "https://backend.example.test",
      getAccessToken: () => token,
      getUserId: () => "@alice:example.test",
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn() }),
      getRoom: (id: string) => (id === "!vault:example.test" ? room : null),
      makeTxnId: () => "txn-1",
      whoami,
      sendEvent,
      http: {
        authedRequest: vi.fn(async (_method: string, path: string) => {
          if (path === "/create") return { content_uri: "mxc://example.test/AAAAAAAAAAAAAAAAAAAAAAAA" };
          return {};
        }),
      },
    };

    const storage = new TeleCryptIOStorage(client as never, { persistentCryptoStore: false });
    vi.spyOn(storage.keySafe, "requireReady").mockResolvedValue(undefined);
    vi.spyOn(storage as unknown as { refreshRoomState: () => Promise<void> }, "refreshRoomState").mockResolvedValue();

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ errcode: "M_UNKNOWN_TOKEN", error: "expired" }), { status: 401 }),
      )
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await storage.uploadVaultFile(
      "!vault:example.test",
      "docs/hello.txt",
      new TextEncoder().encode("secret").buffer,
      "text/plain",
    );

    expect(result.eventId).toBe("$file1");
    expect(whoami).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).headers).toMatchObject({
      Authorization: "Bearer expired-token",
    });
    expect((fetchMock.mock.calls[1]?.[1] as RequestInit).headers).toMatchObject({
      Authorization: "Bearer fresh-token",
    });
  });

  it("preserves M_LIMIT_EXCEEDED and retry_after_ms on 429 and retains receipt if cleanup DELETE fails", async () => {
    const room = {
      roomId: "!vault:example.test",
      getMyMembership: () => "join",
      currentState: {
        getStateEvents: (type: string, key?: string) => {
          if (type === "m.room.encryption") {
            return { getContent: () => ({ algorithm: "m.megolm.v1.aes-sha2" }) };
          }
          if (type === "org.matrix.msc3088.purpose" && key === "org.matrix.msc3089.data_tree") {
            return { getContent: () => ({ "org.matrix.msc3088.enabled": true }) };
          }
          return null;
        },
      },
    };
    let failDelete = false;
    const client = {
      getHomeserverUrl: () => "https://backend.example.test",
      getAccessToken: () => "valid-token",
      getUserId: () => "@alice:example.test",
      getDomain: () => "example.test",
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn() }),
      getRoom: (id: string) => (id === "!vault:example.test" ? room : null),
      makeTxnId: () => "txn-429",
      http: {
        authedRequest: vi.fn(async (method: string, path: string) => {
          if (path === "/create") return { content_uri: "mxc://example.test/BBBBBBBBBBBBBBBBBBBBBBBB" };
          if (method === "DELETE" && path.startsWith("/media/")) {
            if (failDelete) throw new Error("delete unavailable");
            return {};
          }
          return {};
        }),
      },
    };
    const storage = new TeleCryptIOStorage(client as never, { persistentCryptoStore: false });
    vi.spyOn(storage.keySafe, "requireReady").mockResolvedValue(undefined);
    vi.spyOn(storage as unknown as { refreshRoomState: () => Promise<void> }, "refreshRoomState").mockResolvedValue();

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({ errcode: "M_LIMIT_EXCEEDED", error: "Too many requests", retry_after_ms: 4200 }),
          { status: 429 },
        ),
      ),
    );

    const receipts: Array<unknown> = [];
    await expect(
      storage.uploadVaultFile(
        "!vault:example.test",
        "rate.txt",
        new TextEncoder().encode("hi").buffer,
        "text/plain",
        undefined,
        (r) => { receipts.push(r); },
      ),
    ).rejects.toMatchObject({ errcode: "M_LIMIT_EXCEEDED", httpStatus: 429, data: { retry_after_ms: 4200 } });
    expect(receipts.at(-1)).toBeNull();

    // When DELETE fails after 4xx, the receipt must NOT be cleared.
    failDelete = true;
    const retainedReceipts: Array<unknown> = [];
    await expect(
      storage.uploadVaultFile(
        "!vault:example.test",
        "rate2.txt",
        new TextEncoder().encode("hi").buffer,
        "text/plain",
        undefined,
        (r) => { retainedReceipts.push(r); },
      ),
    ).rejects.toMatchObject({ name: "UploadPartialError" });
    expect(retainedReceipts.at(-1)).not.toBeNull();
  });
});
