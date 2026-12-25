/**
 * Direct, single-room async Storage operations matching TeleCrypt's pure-Rust CLI.
 */
import { EventType, MatrixError, type MatrixClient } from "matrix-js-sdk";
import {
  TeleCryptIOStorage,
  withMatrixMutationAbort,
  withTreeMutation,
  type UploadReceipt,
  type UploadReceiptWriter,
} from "../TeleCryptIOStorage.js";
import { deleteOwnedMedia, redactFile } from "../media.js";
import { verifyReaderCrossSigning } from "../sharing.js";
import { validateMatrixEventId, validateMatrixRoomId, validateMatrixUserId } from "./constants.js";
import {
  MutationOutcomeUnknownError,
  MutationPartialError,
  NonEmptyTreeError,
  RoomCreationAmbiguousError,
  StorageError,
} from "./errors.js";
import { raceWithAbort } from "./http.js";
import { ConditionTimeoutError, waitForCondition } from "./poll.js";
import { hasStorageVaultMarkersRoom, isStorageVaultRoom, validateName } from "./validation.js";
import type {
  DeleteResult,
  DownloadedFile,
  FileDetails,
  JoinResult,
  ListedFileInfo,
  Member,
  MemberActionCapabilities,
  RenameResult,
  ShareResult,
  TreeActionCapabilities,
  TreeRole,
  UnshareResult,
  UploadResult,
  VaultDetails,
  VaultInfo,
} from "./types.js";

export interface OperationOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ListFilesOptions extends OperationOptions {
  onUndecryptable?: (count: number) => void;
}

export interface UploadFileOptions extends OperationOptions {
  onUploadReceipt?: UploadReceiptWriter;
}

export interface DeleteFileOptions extends OperationOptions {
  mediaUri?: string;
}

const ROLE_LEVELS: Record<TreeRole, number> = {
  viewer: 0,
  editor: 50,
  owner: 100,
};

const RATE_LIMIT_DEFAULT_DELAY_MS = 15_000;

async function withOperationTimeout<T>(
  options: OperationOptions | undefined,
  run: (signal?: AbortSignal) => Promise<T>,
): Promise<T> {
  const outer = options?.signal;
  const timeoutMs = options?.timeoutMs;
  if (outer?.aborted) throw new StorageError("operation cancelled");
  if (timeoutMs === undefined) {
    return outer ? raceWithAbort(run(outer), outer, () => new StorageError("operation cancelled")) : run(undefined);
  }
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(outer?.reason);
  outer?.addEventListener("abort", onOuterAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await raceWithAbort(
      run(controller.signal),
      controller.signal,
      () => new StorageError("operation cancelled"),
    );
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onOuterAbort);
  }
}

function isGoneError(error: unknown): boolean {
  return error instanceof MatrixError && error.httpStatus === 404 && error.errcode === "M_NOT_FOUND";
}

async function withRateLimitRetry<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (;;) {
    if (signal?.aborted) throw new StorageError("operation cancelled");
    try {
      return await operation();
    } catch (error) {
      if (
        error instanceof MutationOutcomeUnknownError ||
        error instanceof MutationPartialError ||
        error instanceof RoomCreationAmbiguousError
      ) {
        throw error;
      }
      if (!(error instanceof MatrixError) || !error.isRateLimitError()) throw error;
      const advised = error.getRetryAfterMs?.() ?? 0;
      const delay = Math.max(RATE_LIMIT_DEFAULT_DELAY_MS, Number.isFinite(advised) ? advised : 0);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, delay);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new StorageError("operation cancelled"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
}

function powerLevelForUser(client: MatrixClient, vaultId: string, userId: string): number {
  const room = client.getRoom(vaultId);
  const member = room?.currentState.getMember(userId);
  if (member) return member.powerLevel;
  const pl = room?.currentState.getStateEvents(EventType.RoomPowerLevels, "")?.getContent();
  return (pl?.users as Record<string, number> | undefined)?.[userId] ?? (pl?.users_default as number | undefined) ?? 0;
}

export function getMyVaultRole(storage: TeleCryptIOStorage, vaultId: string): TreeRole | null {
  const client = storage.getClient();
  const userId = client.getUserId();
  const room = storage.getVaultRoom(vaultId);
  if (!userId || !room) return null;
  const pl = room.currentState.getStateEvents(EventType.RoomPowerLevels, "")?.getContent();
  const editLevel = (pl?.events_default as number | undefined) || 50;
  const adminLevel = ((pl?.events as Record<string, number> | undefined)?.["m.room.power_levels"] as number | undefined) ?? 100;
  const level = powerLevelForUser(client, vaultId, userId);
  if (level >= adminLevel) return "owner";
  if (level >= editLevel) return "editor";
  return "viewer";
}

export function getTreeActionCapabilities(storage: TeleCryptIOStorage, vaultId: string): TreeActionCapabilities {
  const client = storage.getClient();
  const userId = client.getUserId();
  const room = storage.getVaultRoom(vaultId);
  if (!userId || !room) {
    return { renameTree: false, uploadFile: false, renameFile: false, deleteTree: false, inviteMembers: false };
  }
  const state = room.currentState;
  const canSendMessage = state.maySendEvent(EventType.RoomMessage, userId);
  const canRename = state.maySendStateEvent(EventType.RoomName, userId);
  const pl = state.getStateEvents(EventType.RoomPowerLevels, "")?.getContent();
  const myLevel = powerLevelForUser(client, vaultId, userId);
  const inviteLevel = (pl?.invite as number | undefined) ?? 100;
  const kickLevel = (pl?.kick as number | undefined) ?? 100;
  let canKickAllOthers = myLevel >= kickLevel;
  if (canKickAllOthers && typeof room.getMembersWithMembership === "function") {
    const others = [
      ...room.getMembersWithMembership("join"),
      ...room.getMembersWithMembership("invite"),
    ].filter((m) => m.userId !== userId);
    if (others.some((m) => m.powerLevel >= myLevel)) {
      canKickAllOthers = false;
    }
  }
  return {
    renameTree: canRename,
    uploadFile: canSendMessage,
    renameFile: canSendMessage,
    deleteTree: canKickAllOthers,
    inviteMembers: myLevel >= inviteLevel,
  };
}

export function getMemberActionCapabilities(
  storage: TeleCryptIOStorage,
  vaultId: string,
  targetUserId?: string,
): MemberActionCapabilities {
  const client = storage.getClient();
  const userId = client.getUserId();
  const room = storage.getVaultRoom(vaultId);
  const none: MemberActionCapabilities = {
    canShare: { viewer: false, editor: false, owner: false },
    canChangeRole: { viewer: false, editor: false, owner: false },
    canUnshare: false,
  };
  if (!userId || !room) return none;
  const pl = room.currentState.getStateEvents(EventType.RoomPowerLevels, "")?.getContent();
  const myLevel = powerLevelForUser(client, vaultId, userId);
  const inviteLevel = (pl?.invite as number | undefined) ?? 100;
  const banLevel = (pl?.ban as number | undefined) ?? 100;
  const canSetPL = room.currentState.maySendStateEvent(EventType.RoomPowerLevels, userId);
  const targetLevel = targetUserId ? powerLevelForUser(client, vaultId, targetUserId) : -1;
  const outranksTarget = !targetUserId || (targetUserId !== userId && myLevel > targetLevel);

  const canAssign = (role: TreeRole): boolean => canSetPL && myLevel >= ROLE_LEVELS[role] && outranksTarget;
  return {
    canShare: {
      viewer: myLevel >= inviteLevel,
      editor: myLevel >= inviteLevel && canAssign("editor"),
      owner: myLevel >= inviteLevel && canAssign("owner"),
    },
    canChangeRole: {
      viewer: canAssign("viewer"),
      editor: canAssign("editor"),
      owner: canAssign("owner"),
    },
    canUnshare: Boolean(targetUserId && targetUserId !== userId && myLevel >= banLevel && myLevel > targetLevel),
  };
}

export async function createVault(
  storage: TeleCryptIOStorage,
  name: string,
  options?: OperationOptions,
): Promise<VaultInfo> {
  return withOperationTimeout(options, async (signal) => {
    await storage.keySafe.requireReady({ signal });
    return withRateLimitRetry(() => storage.createVaultRoom(name, signal), signal);
  });
}

export async function listVaults(storage: TeleCryptIOStorage, options?: OperationOptions): Promise<VaultInfo[]> {
  return withOperationTimeout(options, async (signal) => {
    await storage.keySafe.requireReady({ signal });
    return storage.listVaultRooms().map((room) => ({ id: room.roomId, name: room.name || "Untitled vault" }));
  });
}

export async function listPendingInvites(storage: TeleCryptIOStorage, options?: OperationOptions): Promise<VaultInfo[]> {
  return withOperationTimeout(options, async (signal) => {
    await storage.keySafe.requireReady({ signal });
    return storage.listInvitedVaultRooms().map((room) => ({ id: room.roomId, name: room.name || "Shared vault" }));
  });
}

export async function renameVault(
  storage: TeleCryptIOStorage,
  vaultId: string,
  name: string,
  options?: OperationOptions,
): Promise<RenameResult> {
  return withOperationTimeout(options, async (signal) => {
    await storage.keySafe.requireReady({ signal });
    validateMatrixRoomId(vaultId, "vault ID");
    validateName(name, "vault name");
    if (!storage.getVaultRoom(vaultId)) throw new StorageError("vault not found");
    await withRateLimitRetry(
      () => withMatrixMutationAbort(() => storage.getClient().setRoomName(vaultId, name), signal, "rename vault"),
      signal,
    );
    return { id: vaultId, name };
  });
}

export async function deleteVault(
  storage: TeleCryptIOStorage,
  vaultId: string,
  options?: OperationOptions,
): Promise<DeleteResult> {
  return withOperationTimeout(options, async (signal) => {
    await storage.keySafe.requireReady({ signal });
    validateMatrixRoomId(vaultId, "vault ID");
    const client = storage.getClient();
    const self = client.getUserId();
    if (!self) throw new StorageError("Matrix user identity is unavailable");

    return withTreeMutation(client, async (s) => {
      const existingRoom = storage.getVaultRoom(vaultId, { includeLeft: true });
      if (!existingRoom) throw new StorageError("vault not found");
      const checkEmpty = async () => {
        try {
          await storage.assertVaultEmpty(vaultId, s, { includeLeft: true });
        } catch (error) {
          if (error instanceof StorageError && error.message.includes("nonempty vault")) {
            throw new NonEmptyTreeError(vaultId);
          }
          throw error;
        }
      };

      await checkEmpty();

      if (existingRoom.getMyMembership() !== "leave") {
        const members = await storage.listMembers(vaultId, { signal: s });
        for (const member of members) {
          if (member.userId === self) continue;
          try {
            await withRateLimitRetry(
              () => withMatrixMutationAbort(() => client.kick(vaultId, member.userId, "Vault deleted"), s, "kick member"),
              s,
            );
          } catch (error) {
            if (!isGoneError(error)) throw error;
          }
        }

        // Re-verify emptiness after kicking members and right before leaving/forgetting.
        await checkEmpty();

        try {
          await withRateLimitRetry(() => withMatrixMutationAbort(() => client.leave(vaultId), s, "leave vault"), s);
        } catch (error) {
          if (!isGoneError(error)) throw error;
        }
      }
      try {
        await withRateLimitRetry(() => withMatrixMutationAbort(() => client.forget(vaultId), s, "forget vault"), s);
      } catch (error) {
        if (!isGoneError(error)) throw error;
      }
      client.store?.removeRoom(vaultId);
      return { id: vaultId, deleted: true };
    }, signal);
  });
}

export async function joinVault(
  storage: TeleCryptIOStorage,
  vaultId: string,
  options?: OperationOptions,
): Promise<JoinResult> {
  return withOperationTimeout(options, async (signal) => {
    await storage.keySafe.requireReady({ signal });
    validateMatrixRoomId(vaultId, "vault ID");
    const client = storage.getClient();
    await withRateLimitRetry(
      () => withMatrixMutationAbort(() => client.joinRoom(vaultId), signal, "join vault"),
      signal,
    );
    try {
      await waitForCondition(() => storage.getVaultRoom(vaultId), { timeoutMs: 15_000, signal });
    } catch (error) {
      if (error instanceof ConditionTimeoutError) throw new StorageError("joined room is not a valid encrypted vault");
      throw error;
    }
    return { vaultId, joined: true };
  });
}

export async function declineInvite(
  storage: TeleCryptIOStorage,
  vaultId: string,
  options?: OperationOptions,
): Promise<DeleteResult> {
  return withOperationTimeout(options, async (signal) => {
    await storage.keySafe.requireReady({ signal });
    validateMatrixRoomId(vaultId, "vault ID");
    const client = storage.getClient();
    const room = client.getRoom(vaultId);
    if (room) {
      if (room.getMyMembership() !== "invite") {
        throw new StorageError("room is not a pending vault invitation");
      }
      if (!hasStorageVaultMarkersRoom(room)) {
        throw new StorageError("room is not a TeleCrypt vault invite");
      }
    } else {
      const membership = await storage.getRoomMembership(vaultId, client.getUserId(), { ...options, signal });
      if (membership !== "invite") {
        throw new StorageError("room is not a pending vault invitation");
      }
    }
    try {
      await withRateLimitRetry(() => withMatrixMutationAbort(() => client.leave(vaultId), signal, "decline invite"), signal);
    } catch (error) {
      if (!isGoneError(error)) throw error;
    }
    try {
      await withRateLimitRetry(() => withMatrixMutationAbort(() => client.forget(vaultId), signal, "forget invite"), signal);
    } catch (error) {
      if (!isGoneError(error)) throw error;
    }
    client.store?.removeRoom(vaultId);
    return { id: vaultId, deleted: true };
  });
}

export async function listFiles(
  storage: TeleCryptIOStorage,
  vaultId: string,
  options?: ListFilesOptions,
): Promise<ListedFileInfo[]> {
  return withOperationTimeout(options, async (signal) => {
    await storage.keySafe.requireReady({ signal });
    const client = storage.getClient();
    const self = client.getUserId();
    const room = storage.getVaultRoom(vaultId);
    if (!room || !self) throw new StorageError("vault not found");
    const canSend = room.currentState.maySendEvent(EventType.RoomMessage, self);
    const canRedactOwn = room.currentState.maySendEvent(EventType.RoomRedaction, self);
    const entries = await storage.listVaultFiles(vaultId, signal, options?.onUndecryptable);
    return entries.map((entry) => ({
      id: entry.id,
      name: entry.path,
      ownerUserId: entry.sender,
      mimetype: entry.mimetype,
      size: entry.size ?? undefined,
      canRename: canSend && entry.sender === self,
      canDelete: entry.sender === self && canRedactOwn,
      createdAt: entry.createdTs ? new Date(entry.createdTs).toISOString() : null,
      updatedAt: entry.updatedTs ? new Date(entry.updatedTs).toISOString() : null,
    }));
  });
}

export async function uploadFile(
  storage: TeleCryptIOStorage,
  vaultId: string,
  name: string,
  bytes: Uint8Array,
  mimetype = "application/octet-stream",
  options?: UploadFileOptions,
): Promise<UploadResult> {
  return withOperationTimeout(options, async (signal) => {
    await storage.keySafe.requireReady({ signal });
    const data =
      bytes.buffer instanceof ArrayBuffer &&
      bytes.byteOffset === 0 &&
      bytes.byteLength === bytes.buffer.byteLength
        ? bytes.buffer
        : (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    const { eventId, receipt } = await storage.uploadVaultFile(
      vaultId,
      name,
      data,
      mimetype,
      signal,
      options?.onUploadReceipt,
    );
    const self = storage.getClient().getUserId() ?? "";
    return {
      id: eventId,
      name,
      ownerUserId: self,
      mimetype,
      size: bytes.byteLength,
      backupState: "pending",
      uploadReceipt: receipt,
      backupTarget: { treeId: vaultId, fileId: eventId, metadataEventId: eventId, mediaId: receipt.mediaId },
    };
  });
}

export async function downloadFile(
  storage: TeleCryptIOStorage,
  vaultId: string,
  fileId: string,
  options?: OperationOptions,
): Promise<DownloadedFile> {
  return withOperationTimeout(options, async (signal) => {
    await storage.keySafe.requireReady({ signal });
    validateMatrixRoomId(vaultId, "vault ID");
    validateMatrixEventId(fileId, "file ID");
    const files = await storage.listVaultFiles(vaultId, signal);
    const entry = files.find((f) => f.id === fileId);
    if (!entry) throw new StorageError("file not found");
    const { data, mimetype } = await storage.downloadVaultFile(entry, signal);
    return { bytes: new Uint8Array(data), mimetype, name: entry.path };
  });
}

export async function renameFile(
  storage: TeleCryptIOStorage,
  vaultId: string,
  fileId: string,
  newName: string,
  options?: OperationOptions,
): Promise<RenameResult> {
  return withOperationTimeout(options, async (signal) => {
    await storage.keySafe.requireReady({ signal });
    const editEventId = await storage.renameVaultFile(vaultId, fileId, newName, signal);
    return {
      id: fileId,
      name: newName,
      backupTarget: { treeId: vaultId, fileId, metadataEventId: editEventId },
    };
  });
}

export async function deleteFile(
  storage: TeleCryptIOStorage,
  vaultId: string,
  fileId: string,
  options?: DeleteFileOptions,
): Promise<DeleteResult> {
  return withOperationTimeout(options, async (signal) => {
    await storage.keySafe.requireReady({ signal });
    validateMatrixRoomId(vaultId, "vault ID");
    validateMatrixEventId(fileId, "file ID");
    const client = storage.getClient();
    const self = client.getUserId();
    if (!self) throw new StorageError("Matrix user identity is unavailable");

    const files = await storage.listVaultFiles(vaultId, signal);
    const entry = files.find((f) => f.id === fileId);
    if (!entry) {
      if (options?.mediaUri) {
        await deleteOwnedMedia(client, options.mediaUri, signal);
        return { id: fileId, deleted: true };
      }
      throw new StorageError("file not found");
    }
    if (entry.sender !== self) {
      throw new StorageError("only the file uploader can delete this file");
    }
    const room = storage.getVaultRoom(vaultId);
    if (!room) throw new StorageError("vault not found");
    if (!room.currentState.maySendEvent(EventType.RoomRedaction, self)) {
      throw new StorageError("redaction permission is required to delete this file");
    }
    const mediaUri = typeof entry.file.url === "string" ? entry.file.url : options?.mediaUri;
    if (!mediaUri) throw new StorageError("file metadata is missing a media URL");

    // Step 1: synchronous physical media deletion.
    await deleteOwnedMedia(client, mediaUri, signal);

    // Step 2: redact rename replacements BEFORE the authoritative original event
    // so a transient failure remains cleanly retryable via deleteFile.
    const completed: string[] = [mediaUri];
    try {
      for (const replacementId of entry.replacementIds) {
        await withRateLimitRetry(
          () => withMatrixMutationAbort(() => redactFile(client, vaultId, replacementId, signal), signal, "redact rename"),
          signal,
        );
        completed.push(replacementId);
      }
      await withRateLimitRetry(
        () => withMatrixMutationAbort(() => redactFile(client, vaultId, entry.id, signal), signal, "redact file"),
        signal,
      );
      completed.push(entry.id);
    } catch (error) {
      throw new MutationPartialError("delete file", completed, "media deleted; event redaction incomplete", {
        cause: error,
        treeId: vaultId,
      });
    }
    return { id: fileId, deleted: true };
  });
}

export async function reconcileUploadReceipt(
  storage: TeleCryptIOStorage,
  receipt: UploadReceipt,
  options?: OperationOptions,
): Promise<UploadReceipt> {
  return withOperationTimeout(options, async (signal) => {
    await storage.keySafe.requireReady({ signal });
    return storage.reconcileUploadReceipt(receipt, signal);
  });
}

export async function cleanupFileUpload(
  storage: TeleCryptIOStorage,
  vaultId: string,
  mediaId: string,
  fileId?: string,
  options?: OperationOptions,
): Promise<void> {
  return withOperationTimeout(options, async (signal) => {
    await storage.keySafe.requireReady({ signal });
    await storage.cleanupFileUpload(vaultId, mediaId, fileId, { ...options, signal });
  });
}

export async function listMembers(
  storage: TeleCryptIOStorage,
  vaultId: string,
  options?: OperationOptions,
): Promise<Member[]> {
  return withOperationTimeout(options, async (signal) => {
    await storage.keySafe.requireReady({ signal });
    validateMatrixRoomId(vaultId, "vault ID");
    return storage.listMembers(vaultId, { ...options, signal });
  });
}

export async function shareVault(
  storage: TeleCryptIOStorage,
  vaultId: string,
  userId: string,
  role: TreeRole = "viewer",
  options?: OperationOptions,
): Promise<ShareResult> {
  return withOperationTimeout(options, async (signal) => {
    await storage.keySafe.requireReady({ signal });
    validateMatrixRoomId(vaultId, "vault ID");
    validateMatrixUserId(userId);
    if (!Object.prototype.hasOwnProperty.call(ROLE_LEVELS, role)) {
      throw new StorageError("role must be viewer, editor, or owner");
    }
    const client = storage.getClient();
    const room = storage.getVaultRoom(vaultId);
    if (!room || !isStorageVaultRoom(room)) throw new StorageError("vault not found");

    const membership = await storage.getRoomMembership(vaultId, userId, { ...options, signal });
    // Validate reader Key Safe & cross-signing BEFORE mutating ban/role/invite state.
    if (membership !== "join") {
      await verifyReaderCrossSigning(client, userId);
    }
    const completed: string[] = [];
    if (membership === "ban") {
      await withRateLimitRetry(
        () => withMatrixMutationAbort(() => client.unban(vaultId, userId), signal, "unban member"),
        signal,
      );
      completed.push(`unban:${userId}`);
    }
    // Refresh room state so we inspect the true current power level before inviting.
    await storage.refreshRoomState(vaultId, { ...options, signal });
    const desiredLevel = ROLE_LEVELS[role];
    const pl = room.currentState.getStateEvents(EventType.RoomPowerLevels, "")?.getContent();
    const currentLevel =
      (pl?.users as Record<string, number> | undefined)?.[userId] ??
      (pl?.users_default as number | undefined) ??
      0;
    if (currentLevel !== desiredLevel) {
      try {
        await withRateLimitRetry(
          () => withMatrixMutationAbort(() => client.setPowerLevel(vaultId, userId, desiredLevel), signal, "set role"),
          signal,
        );
        completed.push(`role:${userId}=${role}`);
      } catch (error) {
        if (completed.length > 0) {
          throw new MutationPartialError("share vault", completed, "member was unbanned before role update failed; retry sharing", {
            cause: error,
            treeId: vaultId,
          });
        }
        throw error;
      }
    }
    if (membership !== "join" && membership !== "invite") {
      try {
        await withRateLimitRetry(
          () => withMatrixMutationAbort(() => client.invite(vaultId, userId), signal, "invite member"),
          signal,
        );
        completed.push(`invite:${userId}`);
      } catch (error) {
        if (completed.length > 0) {
          throw new MutationPartialError("share vault", completed, "participant role was updated before invitation failed; retry sharing", {
            cause: error,
            treeId: vaultId,
          });
        }
        throw error;
      }
    }
    await storage.refreshRoomState(vaultId, { ...options, signal });
    const finalMembership = (await storage.getRoomMembership(vaultId, userId, { ...options, signal })) ?? "invite";
    return { vaultId, userId, role, rootMembership: finalMembership };
  });
}

export async function unshareVault(
  storage: TeleCryptIOStorage,
  vaultId: string,
  userId: string,
  options?: OperationOptions,
): Promise<UnshareResult> {
  return withOperationTimeout(options, async (signal) => {
    await storage.keySafe.requireReady({ signal });
    validateMatrixRoomId(vaultId, "vault ID");
    validateMatrixUserId(userId);
    const client = storage.getClient();
    await withRateLimitRetry(
      () => withMatrixMutationAbort(() => client.ban(vaultId, userId, "Access removed"), signal, "remove member"),
      signal,
    );
    await storage.refreshRoomState(vaultId, { ...options, signal });
    return { vaultId, userId, removed: true };
  });
}

export async function getVaultDetails(
  storage: TeleCryptIOStorage,
  vaultId: string,
  options?: OperationOptions,
): Promise<VaultDetails> {
  return withOperationTimeout(options, async (signal) => {
    await storage.keySafe.requireReady({ signal });
    const room = storage.getVaultRoom(vaultId);
    if (!room) throw new StorageError("vault not found");
    const createEv = room.currentState.getStateEvents(EventType.RoomCreate, "");
    const ts = createEv?.getTs();
    const members = await storage.listMembers(vaultId, { ...options, signal });
    return {
      id: vaultId,
      name: room.name || "Untitled vault",
      createdAt: ts ? new Date(ts).toISOString() : null,
      memberCount: members.length,
    };
  });
}

export async function getFileDetails(
  storage: TeleCryptIOStorage,
  vaultId: string,
  fileId: string,
  options?: OperationOptions,
): Promise<FileDetails> {
  return withOperationTimeout(options, async (signal) => {
    await storage.keySafe.requireReady({ signal });
    const files = await storage.listVaultFiles(vaultId, signal);
    const entry = files.find((f) => f.id === fileId);
    if (!entry) throw new StorageError("file not found");
    return {
      ownerUserId: entry.sender,
      name: entry.path,
      mimetype: entry.mimetype,
      size: entry.size,
      createdAt: entry.createdTs ? new Date(entry.createdTs).toISOString() : null,
      updatedAt: entry.updatedTs ? new Date(entry.updatedTs).toISOString() : null,
    };
  });
}
