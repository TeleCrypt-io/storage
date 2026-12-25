import { observeStorage } from "../lib/observeStorage";
import { useCallback, useEffect, useRef, useState } from "react";
import { useStorage } from "../context/StorageContext";
import * as core from "../lib/core";
import type { ListedFileInfo, TreeActionCapabilities, VaultInfo } from "../lib/core";
import { formatOperationError } from "../lib/formatOperationError";
import { withAccountSignal } from "../lib/accountOperation";
import {
  clearPendingUpload,
  isCleanupPendingUpload,
  loadPendingUploads,
  savePendingUpload,
  samePendingUpload,
  type PendingUpload,
} from "../lib/pendingUploads";
import { getPendingBackups, retryPendingBackups, trackPendingBackup } from "../lib/keyBackup";
import { DetailsPanel, type Selection } from "./DetailsPanel";
import { VaultContents } from "./VaultContents";

const UNTITLED = "Untitled vault";

function uniqueUntitledName(existing: VaultInfo[]): string {
  const names = new Set(existing.map((vault) => vault.name.toLowerCase()));
  if (!names.has(UNTITLED.toLowerCase())) return UNTITLED;
  let i = 2;
  while (names.has(`${UNTITLED} ${i}`.toLowerCase())) i++;
  return `${UNTITLED} ${i}`;
}

export function FileManager() {
  const { storage, session, accountSignal } = useStorage();
  const accountHomeserver = session?.homeserver;
  const accountUserId = session?.userId;
  const [vaults, setVaults] = useState<VaultInfo[] | null>(null);
  const [vaultActions, setVaultActions] = useState<Record<string, TreeActionCapabilities>>({});
  const [invites, setInvites] = useState<VaultInfo[] | null>(null);
  const [mutationError, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const error = [mutationError, refreshError].filter(Boolean).join("\n") || null;
  const [busy, setBusy] = useState(false);
  const [pendingUploads, setPendingUploads] = useState<PendingUpload[]>([]);
  const [pendingBackupsCount, setPendingBackupsCount] = useState(0);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const cleanupInflightRef = useRef(false);
  const [rootVault, setRootVault] = useState<VaultInfo | null>(null);
  const [sidebarRenaming, setSidebarRenaming] = useState<{ id: string; name: string } | null>(
    null,
  );
  const [selection, setSelection] = useState<Selection>(null);
  const [vaultFiles, setVaultFiles] = useState<ListedFileInfo[] | null>(null);
  const storageRef = useRef<typeof storage>(null);
  const storageGenerationRef = useRef(0);
  const refreshRequestRef = useRef(0);
  const navigationGenerationRef = useRef(0);
  const mutationInflightRef = useRef(false);
  const rootVaultRef = useRef<VaultInfo | null>(null);
  const pendingVaultIdsRef = useRef(new Set<string>());
  // oxlint-disable-next-line react/refs
  storageRef.current = storage;
  // oxlint-disable-next-line react/refs
  rootVaultRef.current = rootVault;

  // oxlint-disable react/set-state-in-effect
  useEffect(() => {
    storageRef.current = storage;
    storageGenerationRef.current += 1;
    refreshRequestRef.current += 1;
    navigationGenerationRef.current += 1;
    mutationInflightRef.current = false;
    pendingVaultIdsRef.current.clear();
    rootVaultRef.current = null;
    setVaults(null);
    setVaultActions({});
    setInvites(null);
    setRootVault(null);
    setSelection(null);
    setVaultFiles(null);
    setSidebarRenaming(null);
    setError(null);
    setRefreshError(null);
    return () => {
      storageGenerationRef.current += 1;
      refreshRequestRef.current += 1;
    };
  }, [storage]);
  // oxlint-enable react/set-state-in-effect

  // oxlint-disable react/set-state-in-effect
  useEffect(() => {
    setPendingUploads([]);
    setPendingBackupsCount(0);
    setCleanupError(null);
    setCleanupBusy(false);
    cleanupInflightRef.current = false;
    if (storage) {
      try {
        setPendingBackupsCount(getPendingBackups(storage).length);
      } catch {
        setPendingBackupsCount(0);
      }
    }
    if (!accountHomeserver || !accountUserId) return;
    try {
      const loaded = loadPendingUploads({ homeserver: accountHomeserver, userId: accountUserId });
      // Committed uploads (fileId present / backup-pending) belong strictly to key backup retry,
      // never to destructive cleanup.
      setPendingUploads(loaded.filter(isCleanupPendingUpload));
    } catch (error) {
      setCleanupError(formatOperationError(error));
    }
  }, [storage, accountHomeserver, accountUserId]);
  // oxlint-enable react/set-state-in-effect

  function handlePartialUpload(expectedStorage: core.TeleCryptIOStorage, failure: core.MutationPartialError) {
    if (!session) return false;
    const isCurrent = storageRef.current === expectedStorage && !accountSignal?.aborted;
    const receipt: PendingUpload | null = failure instanceof core.UploadPartialError
      ? { ...failure.uploadReceipt }
      : failure.operation === "file upload" && failure.treeId && failure.completedIds[0]
        ? {
            treeId: failure.treeId,
            mediaId: failure.completedIds[0],
            fileId: failure.completedIds[1],
            status: failure.completedIds[1] ? "backup-pending" : "uploading",
          }
        : null;
    if (!receipt) return false;
    if (
      (failure instanceof core.UploadPartialError && failure.outcome !== "incomplete") ||
      !isCleanupPendingUpload(receipt)
    ) {
      if (isCurrent) {
        setCleanupError(formatOperationError(failure));
        setPendingBackupsCount(getPendingBackups(expectedStorage).length || 1);
      }
      return true;
    }
    if (isCurrent) {
      setCleanupError(formatOperationError(failure));
      setPendingUploads((current) => current.some((item) => samePendingUpload(item, receipt)) ? current : [...current, receipt]);
    }
    try {
      savePendingUpload(session, receipt);
    } catch (error) {
      if (isCurrent) setCleanupError(`Upload cleanup details could not be saved; keep this page open. ${formatOperationError(error)}`);
    }
    return true;
  }

  async function handleCleanupUpload(target: PendingUpload) {
    if (!storage || !session || cleanupInflightRef.current) return;
    const expectedStorage = storage;
    const generation = storageGenerationRef.current;
    cleanupInflightRef.current = true;
    setCleanupBusy(true);
    setCleanupError(null);
    try {
      const reconciled = await withAccountSignal(accountSignal, () =>
        core.reconcileUploadReceipt(expectedStorage, target, { signal: accountSignal ?? undefined }),
      );
      if (reconciled.fileId) {
        savePendingUpload(session, reconciled);
        trackPendingBackup(expectedStorage, {
          treeId: reconciled.treeId,
          fileId: reconciled.fileId,
          metadataEventId: reconciled.metadataEventId ?? reconciled.fileId,
          mediaId: reconciled.mediaId,
        });
        if (isCurrentStorage(expectedStorage, generation)) {
          setPendingUploads((current) => current.filter((item) => !samePendingUpload(item, target)));
          setPendingBackupsCount(getPendingBackups(expectedStorage).length);
          setCleanupError("That upload already finished on the server. Use Retry key backup instead of deleting it.");
        }
        return;
      }
      if (reconciled.status === "uncertain") {
        savePendingUpload(session, reconciled);
        if (isCurrentStorage(expectedStorage, generation)) {
          setCleanupError(
            "Could not confirm whether this upload finished on the server because the vault is unavailable or has undecryptable events. Media was kept; restore access or check your Decryption Key Safe before retrying cleanup.",
          );
        }
        return;
      }
      await withAccountSignal(accountSignal, () => core.cleanupFileUpload(
        expectedStorage, target.treeId, target.mediaId, undefined,
        { signal: accountSignal ?? undefined },
      ));
      clearPendingUpload(session, target);
      if (isCurrentStorage(expectedStorage, generation)) {
        setPendingUploads((current) => current.filter((item) => !samePendingUpload(item, target)));
      }
    } catch (error) {
      if (isCurrentStorage(expectedStorage, generation)) setCleanupError(formatOperationError(error));
    } finally {
      if (isCurrentStorage(expectedStorage, generation)) {
        cleanupInflightRef.current = false;
        setCleanupBusy(false);
      }
    }
  }

  async function handleRetryBackups() {
    if (!storage || cleanupInflightRef.current) return;
    const expectedStorage = storage;
    const generation = storageGenerationRef.current;
    cleanupInflightRef.current = true;
    setCleanupBusy(true);
    setCleanupError(null);
    try {
      await withAccountSignal(accountSignal, () =>
        retryPendingBackups(expectedStorage, accountSignal ?? undefined),
      );
      if (isCurrentStorage(expectedStorage, generation)) {
        setPendingBackupsCount(getPendingBackups(expectedStorage).length);
      }
    } catch (error) {
      if (isCurrentStorage(expectedStorage, generation)) setCleanupError(formatOperationError(error));
    } finally {
      if (isCurrentStorage(expectedStorage, generation)) {
        cleanupInflightRef.current = false;
        setCleanupBusy(false);
      }
    }
  }

  function isCurrentStorage(
    expectedStorage: typeof storage,
    generation: number,
    request?: number,
  ): boolean {
    return (
      !(accountSignal?.aborted ?? false) &&
      storageRef.current === expectedStorage &&
      storageGenerationRef.current === generation &&
      (request === undefined || refreshRequestRef.current === request)
    );
  }

  const clearSelectedRoot = useCallback(() => {
    rootVaultRef.current = null;
    setRootVault(null);
    setSelection(null);
    setVaultFiles(null);
    setSidebarRenaming(null);
  }, []);

  const refreshVaults = useCallback(async () => {
    if (!storage) return;
    const expectedStorage = storage;
    const generation = storageGenerationRef.current;
    const request = ++refreshRequestRef.current;
    try {
      const [refreshedVaults, pending] = await Promise.all([
        withAccountSignal(accountSignal, () =>
          core.listVaults(expectedStorage, { signal: accountSignal ?? undefined }),
        ),
        withAccountSignal(accountSignal, () =>
          core.listPendingInvites(expectedStorage, { signal: accountSignal ?? undefined }),
        ),
      ]);
      if (!isCurrentStorage(expectedStorage, generation, request)) return;
      const nextActions: Record<string, TreeActionCapabilities> = {};
      let capabilityFailure: unknown;
      for (const vault of refreshedVaults) {
        try {
          nextActions[vault.id] = core.getTreeActionCapabilities(expectedStorage, vault.id);
        } catch (err) {
          capabilityFailure ??= err;
        }
      }
      pendingVaultIdsRef.current.clear();
      setVaults(refreshedVaults);
      setVaultActions(nextActions);
      setInvites(pending);
      setRefreshError(capabilityFailure ? formatOperationError(capabilityFailure) : null);
      const selectedRoot = rootVaultRef.current;
      const refreshedRoot = selectedRoot && refreshedVaults.find((vault) => vault.id === selectedRoot.id);
      if (selectedRoot && !refreshedRoot) {
        clearSelectedRoot();
      } else if (selectedRoot && refreshedRoot && refreshedRoot.name !== selectedRoot.name) {
        rootVaultRef.current = refreshedRoot;
        setRootVault(refreshedRoot);
      }
    } catch (err) {
      if (isCurrentStorage(expectedStorage, generation, request)) {
        const selectedRoot = rootVaultRef.current;
        if (selectedRoot && pendingVaultIdsRef.current.has(selectedRoot.id)) {
          setRefreshError(formatOperationError(err));
          return;
        }
        setVaults(null);
        setVaultActions({});
        setInvites(null);
        clearSelectedRoot();
        setRefreshError(formatOperationError(err));
      }
    }
  // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [accountSignal, clearSelectedRoot, storage]);

  useEffect(() => observeStorage(storage, async () => {
    if (!mutationInflightRef.current) await refreshVaults();
  }), [storage, refreshVaults]);

  function selectRoot(vault: VaultInfo) {
    navigationGenerationRef.current += 1;
    rootVaultRef.current = vault;
    setRootVault(vault);
    setSelection(null);
    setVaultFiles(null);
  }

  function handleVaultRenamed(vaultId: string, name: string) {
    pendingVaultIdsRef.current.add(vaultId);
    if (rootVaultRef.current?.id === vaultId) {
      setRootVault((current) => (current?.id === vaultId ? { ...current, name } : current));
    }
    void refreshVaults();
  }

  async function handleNewVault() {
    const expectedStorage = storage;
    const generation = storageGenerationRef.current;
    const navigationGeneration = navigationGenerationRef.current;
    if (
      !expectedStorage ||
      !isCurrentStorage(expectedStorage, generation) ||
      mutationInflightRef.current
    ) return;
    mutationInflightRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const name = uniqueUntitledName(vaults ?? []);
      const created = await withAccountSignal(accountSignal, () =>
        core.createVault(expectedStorage, name, { signal: accountSignal ?? undefined }),
      );
      if (!isCurrentStorage(expectedStorage, generation)) return;
      pendingVaultIdsRef.current.add(created.id);
      setVaults((prev) => {
        const current = prev ?? [];
        return current.some((vault) => vault.id === created.id)
          ? current.map((vault) => (vault.id === created.id ? created : vault))
          : [...current, created];
      });
      if (navigationGenerationRef.current === navigationGeneration) {
        selectRoot(created);
        setSidebarRenaming({ id: created.id, name: created.name });
      }
      void refreshVaults();
    } catch (err) {
      if (isCurrentStorage(expectedStorage, generation)) setError(formatOperationError(err));
    } finally {
      if (storageGenerationRef.current === generation) mutationInflightRef.current = false;
      if (isCurrentStorage(expectedStorage, generation)) setBusy(false);
    }
  }

  async function commitSidebarRename() {
    if (!sidebarRenaming) return;
    const expectedStorage = storage;
    const generation = storageGenerationRef.current;
    const target = sidebarRenaming;
    if (
      !expectedStorage ||
      !isCurrentStorage(expectedStorage, generation) ||
      mutationInflightRef.current
    ) return;
    const targetName = target.name;
    mutationInflightRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const renamed = await withAccountSignal(accountSignal, () =>
        core.renameVault(expectedStorage, target.id, targetName, { signal: accountSignal ?? undefined }),
      );
      if (!isCurrentStorage(expectedStorage, generation)) return;
      handleVaultRenamed(renamed.id, renamed.name);
    } catch (err) {
      if (isCurrentStorage(expectedStorage, generation)) setError(formatOperationError(err));
    } finally {
      if (storageGenerationRef.current === generation) mutationInflightRef.current = false;
      if (isCurrentStorage(expectedStorage, generation)) {
        setBusy(false);
        setSidebarRenaming(null);
      }
    }
  }

  async function handleDeleteVault(vault: VaultInfo) {
    const expectedStorage = storage;
    const generation = storageGenerationRef.current;
    if (
      !expectedStorage ||
      !isCurrentStorage(expectedStorage, generation) ||
      mutationInflightRef.current
    ) return;
    let hasVaultPendingUploads = pendingUploads.some((item) => item.treeId === vault.id);
    if (!hasVaultPendingUploads && session) {
      try {
        hasVaultPendingUploads = loadPendingUploads(session).some(
          (item) => item.treeId === vault.id && isCleanupPendingUpload(item),
        );
      } catch {
        hasVaultPendingUploads = true;
      }
    }
    if (hasVaultPendingUploads) {
      setError("Pending uploads remain for this vault. Clean them up before deleting the vault.");
      return;
    }
    if (!confirm(`Delete empty vault "${vault.name}"? Delete its files first.`)) return;
    mutationInflightRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await withAccountSignal(accountSignal, () =>
        core.deleteVault(expectedStorage, vault.id, { signal: accountSignal ?? undefined }),
      );
      if (!isCurrentStorage(expectedStorage, generation)) return;
      pendingVaultIdsRef.current.delete(vault.id);
      if (rootVaultRef.current?.id === vault.id) {
        rootVaultRef.current = null;
        setRootVault(null);
        setSelection(null);
      }
      await refreshVaults();
    } catch (err) {
      if (isCurrentStorage(expectedStorage, generation)) setError(formatOperationError(err));
    } finally {
      if (storageGenerationRef.current === generation) mutationInflightRef.current = false;
      if (isCurrentStorage(expectedStorage, generation)) setBusy(false);
    }
  }

  async function handleAcceptInvite(vaultId: string) {
    const expectedStorage = storage;
    const generation = storageGenerationRef.current;
    if (
      !expectedStorage ||
      !isCurrentStorage(expectedStorage, generation) ||
      mutationInflightRef.current
    ) return;
    mutationInflightRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await withAccountSignal(accountSignal, () =>
        core.joinVault(expectedStorage, vaultId, { signal: accountSignal ?? undefined }),
      );
      if (!isCurrentStorage(expectedStorage, generation)) return;
      await refreshVaults();
    } catch (err) {
      if (isCurrentStorage(expectedStorage, generation)) setError(formatOperationError(err));
    } finally {
      if (storageGenerationRef.current === generation) mutationInflightRef.current = false;
      if (isCurrentStorage(expectedStorage, generation)) setBusy(false);
    }
  }

  async function handleDeclineInvite(vaultId: string) {
    const expectedStorage = storage;
    const generation = storageGenerationRef.current;
    if (
      !expectedStorage ||
      !isCurrentStorage(expectedStorage, generation) ||
      mutationInflightRef.current
    ) return;
    mutationInflightRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await withAccountSignal(accountSignal, () =>
        core.declineInvite(expectedStorage, vaultId, { signal: accountSignal ?? undefined }),
      );
      if (!isCurrentStorage(expectedStorage, generation)) return;
      await refreshVaults();
    } catch (err) {
      if (isCurrentStorage(expectedStorage, generation)) setError(formatOperationError(err));
    } finally {
      if (storageGenerationRef.current === generation) mutationInflightRef.current = false;
      if (isCurrentStorage(expectedStorage, generation)) setBusy(false);
    }
  }

  return (
    <div className="file-manager" data-testid="file-manager">
      <aside className="vault-sidebar">
        <h2 className="sidebar-title">Vaults</h2>

        <button
          type="button"
          className="btn btn-primary sidebar-new-vault"
          onClick={() => void handleNewVault()}
          disabled={busy}
          data-testid="create-vault"
        >
          New vault
        </button>

        {invites != null && invites.length > 0 && (
          <section className="invite-section" data-testid="invite-list">
            <h3 className="sidebar-subtitle">Invitations</h3>
            <ul className="invite-list">
              {invites.map((inv) => (
                <li
                  key={inv.id}
                  className="invite-item"
                  data-testid="invite-item"
                  data-vault-id={inv.id}
                >
                  <span className="invite-name">{inv.name}</span>
                  <div className="invite-actions">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busy}
                      onClick={() => void handleAcceptInvite(inv.id)}
                      data-testid="accept-invite"
                    >
                      Accept
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() => void handleDeclineInvite(inv.id)}
                      data-testid="decline-invite"
                    >
                      Decline
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {error && (
          <p className="error" data-testid="vault-list-error">
            {error}
          </p>
        )}

        {vaults === null ? (
          <p className="muted">Loading…</p>
        ) : vaults.length === 0 ? (
          <p className="muted" data-testid="no-vaults">
            No vaults yet.
          </p>
        ) : (
          <ul className="vault-list" data-testid="vault-list">
            {vaults.map((vault) => (
              <li key={vault.id} data-testid="vault-item" data-vault-id={vault.id}>
                {sidebarRenaming?.id === vault.id ? (
                  <input
                    className="tc-field rename-input sidebar-rename"
                    aria-label={`Rename vault ${vault.name}`}
                    value={sidebarRenaming.name}
                    autoFocus
                    onChange={(e) =>
                      setSidebarRenaming({ ...sidebarRenaming, name: e.target.value })
                    }
                    onBlur={() => void commitSidebarRename()}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void commitSidebarRename();
                      if (e.key === "Escape") setSidebarRenaming(null);
                    }}
                    data-testid="rename-vault-input"
                  />
                ) : (
                  <button
                    type="button"
                    className={`vault-list-btn${rootVault?.id === vault.id ? " active" : ""}`}
                    onClick={() => selectRoot(vault)}
                  >
                    {vault.name}
                  </button>
                )}
                {sidebarRenaming?.id !== vault.id && (vaultActions[vault.id]?.renameTree || vaultActions[vault.id]?.deleteTree) && (
                  <div className="vault-actions">
                    {vaultActions[vault.id]?.renameTree && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSidebarRenaming({ id: vault.id, name: vault.name });
                        }}
                        data-testid="rename-vault"
                      >
                        Rename
                      </button>
                    )}
                    {vaultActions[vault.id]?.deleteTree && (
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        disabled={busy}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDeleteVault(vault);
                        }}
                        data-testid="delete-vault"
                      >
                        Delete
                      </button>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </aside>

      <section className="vault-main">
        {(pendingUploads.length > 0 || pendingBackupsCount > 0 || cleanupError) && (
          <div className="error" data-testid="pending-upload-cleanup">
            {pendingBackupsCount > 0 && (
              <p>
                Decryption keys for committed uploads are still waiting for key backup.
                {" "}
                <button
                  className="btn btn-sm"
                  disabled={cleanupBusy}
                  onClick={() => void handleRetryBackups()}
                  data-testid="retry-key-backup"
                >
                  Retry key backup
                </button>
              </p>
            )}
            {pendingUploads.map((target) => (
              <p key={`${target.treeId}:${target.mediaId}`}>
                <>
                  An upload did not finish. Remove its stored data before retrying.
                  {" "}
                  <button
                    className="btn btn-sm"
                    disabled={cleanupBusy}
                    onClick={() => void handleCleanupUpload(target)}
                    data-testid="cleanup-upload"
                  >
                    Clean up upload
                  </button>
                </>
              </p>
            ))}
            {cleanupError && <p data-testid="upload-cleanup-error">{cleanupError}</p>}
          </div>
        )}
        {!rootVault ? (
          <div className="empty-panel muted" data-testid="select-vault-prompt">
            Select or create a vault to browse files.
          </div>
        ) : (
          <VaultContents
            vault={rootVault}
            onNavUp={clearSelectedRoot}
            onPartialUpload={handlePartialUpload}
            onFilesLoaded={setVaultFiles}
            selection={selection}
            onSelect={setSelection}
          />
        )}
      </section>

      {rootVault && (
        <DetailsPanel
          treeId={rootVault.id}
          selection={selection}
          selectedFile={
            selection?.kind === "file" && selection.treeId === rootVault.id
              ? vaultFiles?.find((f) => f.id === selection.id)
              : undefined
          }
        />
      )}
    </div>
  );
}
