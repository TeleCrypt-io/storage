import { describe, expect, it, vi } from "vitest";
import { EventType, MatrixEvent, MsgType, type MatrixClient } from "matrix-js-sdk";
import { EventShieldReason } from "matrix-js-sdk/lib/crypto-api/index.js";
import { TeleCryptIOStorage, withTreeMutation } from "../src/TeleCryptIOStorage.js";
import { declineInvite, deleteFile, deleteVault, getTreeActionCapabilities, listFiles, reconcileUploadReceipt, shareVault } from "../src/core/operations.js";
import {
  isStorageVaultRoom,
  STORAGE_ROOM_ENCRYPTION_ALGORITHM,
  VAULT_ENABLED_KEY,
  VAULT_PURPOSE_KEY,
  VAULT_PURPOSE_TYPE,
} from "../src/core/validation.js";

function makeMockClient(opts: {
  userId?: string;
  messages?: Array<Record<string, unknown>>;
  shieldByEventId?: Record<string, EventShieldReason | undefined>;
  maySendRedaction?: boolean;
  inviteMembership?: string | null;
  signedByOwner?: boolean;
}) {
  const userId = opts.userId ?? "@alice:stage.telecrypt.io";
  const room = {
    roomId: "!vault1:stage.telecrypt.io",
    name: "Docs",
    getMyMembership: () => "join",
    currentState: {
      getStateEvents: (type: string, stateKey = "") => {
        if (type === EventType.RoomEncryption && stateKey === "") {
          return { getContent: () => ({ algorithm: STORAGE_ROOM_ENCRYPTION_ALGORITHM }) };
        }
        if (type === VAULT_PURPOSE_TYPE && stateKey === VAULT_PURPOSE_KEY) {
          return { getContent: () => ({ [VAULT_ENABLED_KEY]: true }) };
        }
        if (type === EventType.RoomPowerLevels && stateKey === "") {
          return { getContent: () => ({ users_default: 0, events_default: 50, redact: 50, users: { [userId]: 100 } }) };
        }
        return null;
      },
      getMember: () => ({ powerLevel: 100 }),
      maySendEvent: (type: string) =>
        type === EventType.RoomRedaction ? (opts.maySendRedaction ?? true) : true,
      maySendStateEvent: () => true,
      setStateEvents: vi.fn(),
    },
  };

  const deletedCalls: string[] = [];
  const redactedCalls: string[] = [];
  const inviteCalls: string[] = [];
  const authedRequest = vi.fn(async (method: string, path: string) => {
    if (method === "GET" && path.includes("/messages")) {
      return { chunk: opts.messages ?? [], end: undefined };
    }
    if (method === "GET" && path.endsWith("/members")) {
      return {
        chunk: opts.inviteMembership
          ? [{ state_key: "@bob:stage.telecrypt.io", content: { membership: opts.inviteMembership } }]
          : [],
      };
    }
    if (method === "GET" && path.endsWith("/state")) {
      return [];
    }
    if (method === "DELETE" && path.startsWith("/media/")) {
      deletedCalls.push(path);
      return {};
    }
    if (method === "PUT" && path.includes("/redact/")) {
      redactedCalls.push(path);
      return { event_id: "$redaction" };
    }
    if (method === "POST" && path === "/createRoom") {
      return { room_id: room.roomId };
    }
    return {};
  });

  const client = {
    getUserId: () => userId,
    getDomain: () => "stage.telecrypt.io",
    getHomeserverUrl: () => "https://backend.stage.telecrypt.io",
    getAccessToken: () => "token-123",
    getRoom: (id: string) => (id === room.roomId ? room : null),
    getRooms: () => [room],
    makeTxnId: () => "txn-1",
    invite: vi.fn(async (_roomId: string, target: string) => {
      inviteCalls.push(target);
      return {};
    }),
    setPowerLevel: vi.fn(async () => ({})),
    downloadKeysForUsers: vi.fn(async (users: string[]) => ({
      master_keys: Object.fromEntries(users.map((u) => [u, { keys: {} }])),
      self_signing_keys: Object.fromEntries(users.map((u) => [u, { keys: {} }])),
      device_keys: Object.fromEntries(users.map((u) => [u, { DEV1: {} }])),
    })),
    getCrypto: () => ({
      setDeviceIsolationMode: vi.fn(),
      getDeviceVerificationStatus: vi.fn(async () => ({ signedByOwner: opts.signedByOwner ?? true })),
      getEncryptionInfoForEvent: async (ev: MatrixEvent) => ({
        shieldReason: opts.shieldByEventId?.[ev.getId() ?? ""],
      }),
    }),
    getEventMapper: () => (raw: Record<string, unknown>) => {
      const inner = (raw._decrypted ?? raw) as Record<string, unknown>;
      return {
        getId: () => raw.event_id as string,
        getSender: () => raw.sender as string,
        getType: () => inner.type as string,
        getContent: () => inner.content as Record<string, unknown>,
        getTs: () => (raw.origin_server_ts as number) ?? 1000,
        isDecryptionFailure: () => false,
        isRedacted: () => Boolean((raw.unsigned as { redacted_because?: unknown } | undefined)?.redacted_because),
      } as unknown as MatrixEvent;
    },
    decryptEventIfNeeded: vi.fn(async () => undefined),
    http: { authedRequest },
    on: vi.fn(),
    removeListener: vi.fn(),
    cryptoCallbacks: {},
  } as unknown as MatrixClient;

  return { client, authedRequest, deletedCalls, redactedCalls, inviteCalls, room };
}

describe("single-room vault timeline folding & deletion", () => {
  it("folds m.file uploads, same-sender m.replace renames, rejects mismatched sender and cross-sender spoof edits", async () => {
    const fileObj = { url: "mxc://stage.telecrypt.io/ABCDEFGHIJKLMNOPQRSTUVWX", v: "v2", key: {}, iv: "iv", hashes: { sha256: "h" } };
    const { client, deletedCalls, redactedCalls, room } = makeMockClient({
      messages: [
        {
          event_id: "$f1",
          sender: "@alice:stage.telecrypt.io",
          type: EventType.RoomMessageEncrypted,
          origin_server_ts: 1000,
          _decrypted: {
            type: EventType.RoomMessage,
            content: {
              msgtype: MsgType.File,
              body: "draft/a.txt",
              filename: "draft/a.txt",
              "io.telecrypt.path": "draft/a.txt",
              info: { mimetype: "text/plain", size: 4 },
              file: fileObj,
            },
          },
        },
        // Cross-sender edit attempt must be ignored.
        {
          event_id: "$spoof_edit",
          sender: "@bob:stage.telecrypt.io",
          type: EventType.RoomMessageEncrypted,
          origin_server_ts: 1500,
          _decrypted: {
            type: EventType.RoomMessage,
            content: {
              "m.relates_to": { rel_type: "m.replace", event_id: "$f1" },
              "m.new_content": {
                msgtype: MsgType.File,
                body: "hijacked.txt",
                "io.telecrypt.path": "hijacked.txt",
                file: fileObj,
              },
            },
          },
        },
        // Valid same-sender rename preserving identical attachment descriptor.
        {
          event_id: "$rename1",
          sender: "@alice:stage.telecrypt.io",
          type: EventType.RoomMessageEncrypted,
          origin_server_ts: 2000,
          _decrypted: {
            type: EventType.RoomMessage,
            content: {
              "m.relates_to": { rel_type: "m.replace", event_id: "$f1" },
              "m.new_content": {
                msgtype: MsgType.File,
                body: "final/b.txt",
                filename: "final/b.txt",
                "io.telecrypt.path": "final/b.txt",
                info: { mimetype: "text/plain", size: 4 },
                file: fileObj,
              },
            },
          },
        },
        // MISMATCHED_SENDER must be dropped.
        {
          event_id: "$bad_sender",
          sender: "@alice:stage.telecrypt.io",
          type: EventType.RoomMessageEncrypted,
          origin_server_ts: 2500,
          _decrypted: {
            type: EventType.RoomMessage,
            content: {
              msgtype: MsgType.File,
              body: "forged.txt",
              "io.telecrypt.path": "forged.txt",
              file: fileObj,
            },
          },
        },
      ],
      shieldByEventId: {
        $bad_sender: EventShieldReason.MISMATCHED_SENDER,
      },
    });

    const storage = new TeleCryptIOStorage(client, { persistentCryptoStore: false });
    vi.spyOn(storage.keySafe, "requireReady").mockResolvedValue(undefined);

    const listed = await listFiles(storage, room.roomId);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: "$f1",
      name: "final/b.txt",
      ownerUserId: "@alice:stage.telecrypt.io",
      canRename: true,
      canDelete: true,
    });

    // Delete removes physical media first, then redacts rename replacements BEFORE original $f1
    // so transient replacement redaction failures remain cleanly retryable.
    await deleteFile(storage, room.roomId, "$f1");
    expect(deletedCalls).toEqual(["/media/ABCDEFGHIJKLMNOPQRSTUVWX"]);
    expect(redactedCalls.length).toBe(2);
    expect(redactedCalls[0]).toContain(encodeURIComponent("$rename1"));
    expect(redactedCalls[1]).toContain(encodeURIComponent("$f1"));
  });

  it("creates vaults with the exact rust-cli room creation contract and requires Key Safe readiness", async () => {
    const { client, authedRequest, room } = makeMockClient({});
    const storage = new TeleCryptIOStorage(client, { persistentCryptoStore: false });
    vi.spyOn(storage.keySafe, "requireReady").mockRejectedValueOnce(new Error("Set up or unlock the Decryption Key Safe"));
    await expect(storage.createVaultRoom("Work Vault")).rejects.toThrow(/Decryption Key Safe/i);

    vi.spyOn(storage.keySafe, "requireReady").mockResolvedValue(undefined);
    const created = await storage.createVaultRoom("Work Vault");
    expect(created).toEqual({ id: room.roomId, name: "Work Vault" });
    const createCall = authedRequest.mock.calls.find(([m, p]) => m === "POST" && p === "/createRoom");
    expect(createCall).toBeDefined();
    const body = createCall?.[3] as Record<string, unknown>;
    expect(body.name).toBe("Work Vault");
    expect(body.creation_content).toEqual({ type: VAULT_PURPOSE_KEY });
  });

  it("refuses deleteVault when history contains undecryptable events or files after an empty pagination page", async () => {
    const fileObj = { url: "mxc://stage.telecrypt.io/ABCDEFGHIJKLMNOPQRSTUVWX", v: "v2", key: {}, iv: "iv", hashes: { sha256: "h" } };
    const { client, authedRequest, room } = makeMockClient({});
    let pageCalls = 0;
    authedRequest.mockImplementation(async (method: string, path: string, query?: Record<string, string>) => {
      if (method === "GET" && path.includes("/messages")) {
        pageCalls++;
        if (!query?.from) return { chunk: [], end: "tok-2" };
        return {
          chunk: [
            {
              event_id: "$late_file",
              sender: "@alice:stage.telecrypt.io",
              type: EventType.RoomMessageEncrypted,
              _decrypted: {
                type: EventType.RoomMessage,
                content: { msgtype: MsgType.File, body: "late.txt", "io.telecrypt.path": "late.txt", file: fileObj },
              },
            },
          ],
          end: undefined,
        };
      }
      return {};
    });
    const storage = new TeleCryptIOStorage(client, { persistentCryptoStore: false });
    vi.spyOn(storage.keySafe, "requireReady").mockResolvedValue(undefined);

    await expect(deleteVault(storage, room.roomId)).rejects.toThrow(/nonempty/i);
    expect(pageCalls).toBe(2);

    // Undecryptable event must also refuse deleteVault.
    authedRequest.mockImplementation(async (method: string, path: string) => {
      if (method === "GET" && path.includes("/messages")) {
        return {
          chunk: [{ event_id: "$undec", sender: "@alice:stage.telecrypt.io", type: EventType.RoomMessageEncrypted }],
          end: undefined,
        };
      }
      return {};
    });
    (client as unknown as { getEventMapper: () => unknown }).getEventMapper = () => (raw: Record<string, unknown>) => ({
      getId: () => raw.event_id,
      getSender: () => raw.sender,
      getType: () => raw.type,
      getContent: () => ({}),
      getTs: () => 1000,
      isDecryptionFailure: () => true,
      isRedacted: () => false,
    });
    await expect(deleteVault(storage, room.roomId)).rejects.toThrow(/undecryptable/i);
  });

  it("reports MutationPartialError when rename-replacement redaction fails during deleteFile", async () => {
    const fileObj = { url: "mxc://stage.telecrypt.io/ABCDEFGHIJKLMNOPQRSTUVWX", v: "v2", key: {}, iv: "iv", hashes: { sha256: "h" } };
    const { client, authedRequest, room } = makeMockClient({
      messages: [
        {
          event_id: "$f1",
          sender: "@alice:stage.telecrypt.io",
          type: EventType.RoomMessageEncrypted,
          _decrypted: { type: EventType.RoomMessage, content: { msgtype: MsgType.File, body: "a.txt", "io.telecrypt.path": "a.txt", file: fileObj } },
        },
        {
          event_id: "$r1",
          sender: "@alice:stage.telecrypt.io",
          type: EventType.RoomMessageEncrypted,
          _decrypted: {
            type: EventType.RoomMessage,
            content: {
              "m.relates_to": { rel_type: "m.replace", event_id: "$f1" },
              "m.new_content": { msgtype: MsgType.File, body: "b.txt", "io.telecrypt.path": "b.txt", file: fileObj },
            },
          },
        },
      ],
    });
    const baseImpl = authedRequest.getMockImplementation()!;
    authedRequest.mockImplementation(async (method: string, path: string, ...rest: unknown[]) => {
      if (method === "PUT" && path.includes(encodeURIComponent("$r1"))) {
        throw new Error("rename redaction failed");
      }
      return (baseImpl as (...args: unknown[]) => Promise<unknown>)(method, path, ...rest);
    });
    const storage = new TeleCryptIOStorage(client, { persistentCryptoStore: false });
    vi.spyOn(storage.keySafe, "requireReady").mockResolvedValue(undefined);
    await expect(deleteFile(storage, room.roomId, "$f1")).rejects.toThrow(/partial completion/i);
  });

  it("reconciles an uncertain upload receipt by transactionId and honors explicit disabled invite purpose", async () => {
    const { client, room } = makeMockClient({
      messages: [
        {
          event_id: "$committed1",
          sender: "@alice:stage.telecrypt.io",
          type: EventType.RoomMessageEncrypted,
          unsigned: { transaction_id: "txn-abc" },
        },
      ],
    });
    const storage = new TeleCryptIOStorage(client, { persistentCryptoStore: false });
    vi.spyOn(storage.keySafe, "requireReady").mockResolvedValue(undefined);
    const reconciled = await reconcileUploadReceipt(storage, {
      treeId: room.roomId,
      mediaId: "mxc://stage.telecrypt.io/ABCDEFGHIJKLMNOPQRSTUVWX",
      transactionId: "txn-abc",
      status: "uncertain",
    });
    expect(reconciled).toMatchObject({ fileId: "$committed1", status: "backup-pending" });

    // Disabled vault invite with explicit purpose enabled: false must NOT be classified as a vault.
    const disabledInvite = {
      getMyMembership: () => "invite",
      currentState: {
        getStateEvents: (type: string, key = "") => {
          if (type === EventType.RoomEncryption && key === "") return { getContent: () => ({ algorithm: STORAGE_ROOM_ENCRYPTION_ALGORITHM }) };
          if (type === VAULT_PURPOSE_TYPE && key === VAULT_PURPOSE_KEY) return { getContent: () => ({ [VAULT_ENABLED_KEY]: false }) };
          if (type === EventType.RoomCreate && key === "") return { getContent: () => ({ type: VAULT_PURPOSE_KEY }) };
          return null;
        },
      },
    };
    expect(isStorageVaultRoom(disabledInvite)).toBe(false);
  });

  it("rejects deleteFile BEFORE touching physical media when caller lacks redaction permission", async () => {
    const fileObj = { url: "mxc://stage.telecrypt.io/ABCDEFGHIJKLMNOPQRSTUVWX", v: "v2", key: {}, iv: "iv", hashes: { sha256: "h" } };
    const { client, deletedCalls, redactedCalls, room } = makeMockClient({
      maySendRedaction: false,
      messages: [
        {
          event_id: "$f1",
          sender: "@alice:stage.telecrypt.io",
          type: EventType.RoomMessageEncrypted,
          origin_server_ts: 1000,
          _decrypted: {
            type: EventType.RoomMessage,
            content: {
              msgtype: MsgType.File,
              body: "doc.txt",
              filename: "doc.txt",
              "io.telecrypt.path": "doc.txt",
              info: { mimetype: "text/plain", size: 4 },
              file: fileObj,
            },
          },
        },
      ],
    });
    const storage = new TeleCryptIOStorage(client, { persistentCryptoStore: false });
    vi.spyOn(storage.keySafe, "requireReady").mockResolvedValue(undefined);

    const listed = await listFiles(storage, room.roomId);
    expect(listed[0]?.canDelete).toBe(false);

    await expect(deleteFile(storage, room.roomId, "$f1")).rejects.toThrow(/redaction permission/i);
    expect(deletedCalls).toEqual([]);
    expect(redactedCalls).toEqual([]);
  });

  it("re-verifies reader signed devices BEFORE mutating ban/role/invite in shareVault", async () => {
    const { client, inviteCalls, room } = makeMockClient({
      inviteMembership: "invite",
      signedByOwner: false,
    });
    const storage = new TeleCryptIOStorage(client, { persistentCryptoStore: false });
    vi.spyOn(storage.keySafe, "requireReady").mockResolvedValue(undefined);

    await expect(shareVault(storage, room.roomId, "@bob:stage.telecrypt.io", "viewer")).rejects.toThrow(
      /history keys could not be shared/i,
    );
    expect(inviteCalls).toEqual([]);
    expect(client.setPowerLevel).not.toHaveBeenCalled();
  });

  it("resets a re-invited former editor's power level to viewer BEFORE inviting and rejects invalid roles", async () => {
    const order: string[] = [];
    const { client, room } = makeMockClient({ inviteMembership: "ban", signedByOwner: true });
    (room.currentState as { getStateEvents: (t: string, k?: string) => unknown }).getStateEvents = (type: string, stateKey = "") => {
      if (type === EventType.RoomEncryption && stateKey === "") {
        return { getContent: () => ({ algorithm: STORAGE_ROOM_ENCRYPTION_ALGORITHM }) };
      }
      if (type === VAULT_PURPOSE_TYPE && stateKey === VAULT_PURPOSE_KEY) {
        return { getContent: () => ({ [VAULT_ENABLED_KEY]: true }) };
      }
      if (type === EventType.RoomPowerLevels && stateKey === "") {
        return { getContent: () => ({ users_default: 0, events_default: 50, redact: 50, users: { "@alice:stage.telecrypt.io": 100, "@bob:stage.telecrypt.io": 50 } }) };
      }
      return null;
    };
    (client as unknown as { unban: ReturnType<typeof vi.fn> }).unban = vi.fn(async () => {
      order.push("unban");
      return {};
    });
    (client as unknown as { setPowerLevel: ReturnType<typeof vi.fn> }).setPowerLevel = vi.fn(async (_r: string, _u: string, lvl: number) => {
      order.push(`pl:${lvl}`);
      return {};
    });
    (client as unknown as { invite: ReturnType<typeof vi.fn> }).invite = vi.fn(async () => {
      order.push("invite");
      return {};
    });
    const storage = new TeleCryptIOStorage(client, { persistentCryptoStore: false });
    vi.spyOn(storage.keySafe, "requireReady").mockResolvedValue(undefined);

    await expect(shareVault(storage, room.roomId, "@bob:stage.telecrypt.io", "superadmin" as never)).rejects.toThrow(/role must be/i);
    expect(order).toEqual([]);

    await shareVault(storage, room.roomId, "@bob:stage.telecrypt.io", "viewer");
    expect(order).toEqual(["unban", "pl:0", "invite"]);
  });

  it("releases the withTreeMutation queue when a queued operation is aborted before running", async () => {
    const { client } = makeMockClient({});
    let unblockFirst!: () => void;
    const firstGate = new Promise<string>((resolve) => {
      unblockFirst = () => resolve("first");
    });
    const first = withTreeMutation(client, () => firstGate);
    const controller = new AbortController();
    const cancelled = withTreeMutation(client, async () => "never", controller.signal);
    const third = withTreeMutation(client, async () => "third");
    controller.abort();
    unblockFirst();
    await expect(first).resolves.toBe("first");
    await expect(cancelled).rejects.toThrow(/cancelled/i);
    await expect(third).resolves.toBe("third");
  });

  it("returns uncertain from reconcileUploadReceipt when vault is unavailable or history has undecryptable events", async () => {
    const { client, room } = makeMockClient({
      messages: [
        { event_id: "$undec", sender: "@alice:stage.telecrypt.io", type: EventType.RoomMessageEncrypted },
      ],
    });
    (client as unknown as { getEventMapper: () => unknown }).getEventMapper = () => (raw: Record<string, unknown>) => ({
      getId: () => raw.event_id,
      getSender: () => raw.sender,
      getType: () => raw.type,
      getContent: () => ({}),
      getTs: () => 1000,
      isDecryptionFailure: () => true,
      isRedacted: () => false,
    });
    const storage = new TeleCryptIOStorage(client, { persistentCryptoStore: false });
    vi.spyOn(storage.keySafe, "requireReady").mockResolvedValue(undefined);

    const missingVault = await reconcileUploadReceipt(storage, {
      treeId: "!missing:stage.telecrypt.io",
      mediaId: "mxc://stage.telecrypt.io/ABCDEFGHIJKLMNOPQRSTUVWX",
      status: "uploading",
    });
    expect(missingVault.status).toBe("uncertain");

    const undecryptable = await reconcileUploadReceipt(storage, {
      treeId: room.roomId,
      mediaId: "mxc://stage.telecrypt.io/ABCDEFGHIJKLMNOPQRSTUVWX",
      status: "uploading",
    });
    expect(undecryptable.status).toBe("uncertain");
  });

  it("refuses declineInvite on an already-joined vault and disables deleteTree when co-owner cannot kick creator", async () => {
    const { client, room } = makeMockClient({});
    (room as unknown as { getMembersWithMembership: (m: string) => Array<{ userId: string; powerLevel: number }> }).getMembersWithMembership = (m: string) =>
      m === "join"
        ? [
            { userId: "@alice:stage.telecrypt.io", powerLevel: 100 },
            { userId: "@creator:stage.telecrypt.io", powerLevel: Number.POSITIVE_INFINITY },
          ]
        : [];
    const storage = new TeleCryptIOStorage(client, { persistentCryptoStore: false });
    vi.spyOn(storage.keySafe, "requireReady").mockResolvedValue(undefined);

    await expect(declineInvite(storage, room.roomId)).rejects.toThrow(/pending vault invitation/i);
    expect(getTreeActionCapabilities(storage, room.roomId).deleteTree).toBe(false);
  });

  it("validates event ownership and media match in cleanupFileUpload before deleting physical media", async () => {
    const deleteCalls: string[] = [];
    const { client, room } = makeMockClient({
      messages: [
        {
          event_id: "$otherEvent",
          sender: "@alice:stage.telecrypt.io",
          type: EventType.RoomMessageEncrypted,
        },
      ],
    });
    const origAuthed = client.http.authedRequest;
    (client.http as unknown as { authedRequest: typeof origAuthed }).authedRequest = (async (
      method: unknown,
      path: string,
      query: unknown,
      body: unknown,
      opts: unknown,
    ) => {
      if (method === "DELETE") deleteCalls.push(path);
      return origAuthed(method as never, path, query as never, body as never, opts as never);
    }) as typeof origAuthed;
    (client as unknown as { getEventMapper: () => unknown }).getEventMapper = () => (raw: Record<string, unknown>) => ({
      getId: () => raw.event_id,
      getSender: () => raw.sender,
      getType: () => EventType.RoomMessage,
      getContent: () => ({
        msgtype: MsgType.File,
        file: { url: "mxc://stage.telecrypt.io/DIFFERENTMEDIAIDABCDEFGH" },
      }),
      getTs: () => 1000,
      isDecryptionFailure: () => false,
      isRedacted: () => false,
    });
    const storage = new TeleCryptIOStorage(client, { persistentCryptoStore: false });
    vi.spyOn(storage.keySafe, "requireReady").mockResolvedValue(undefined);

    await expect(
      storage.cleanupFileUpload(room.roomId, "mxc://stage.telecrypt.io/EXPECTEDMEDIAIDABCDEFGHI", "$otherEvent"),
    ).rejects.toThrow(/does not match/i);
    expect(deleteCalls).toEqual([]);
  });

  it("resumes forget in deleteVault when the vault room is already left and empty", async () => {
    const { client, room } = makeMockClient({ messages: [] });
    (room as unknown as { getMyMembership: () => string }).getMyMembership = () => "leave";
    const forgetSpy = vi.fn().mockResolvedValue({});
    const leaveSpy = vi.fn().mockResolvedValue({});
    (client as unknown as Record<string, unknown>).forget = forgetSpy;
    (client as unknown as Record<string, unknown>).leave = leaveSpy;
    const storage = new TeleCryptIOStorage(client, { persistentCryptoStore: false });
    vi.spyOn(storage.keySafe, "requireReady").mockResolvedValue(undefined);

    await expect(deleteVault(storage, room.roomId)).resolves.toEqual({ id: room.roomId, deleted: true });
    expect(leaveSpy).not.toHaveBeenCalled();
    expect(forgetSpy).toHaveBeenCalledWith(room.roomId);
  });
});
