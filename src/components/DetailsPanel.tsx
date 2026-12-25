import { observeStorage } from "../lib/observeStorage";
import { useCallback, useEffect, useRef, useState } from "react";
import { useStorage } from "../context/StorageContext";
import * as core from "../lib/core";
import type { FileDetails, ListedFileInfo, VaultDetails } from "../lib/core";
import { MembersPanel } from "./MembersPanel";
import { withAccountSignal } from "../lib/accountOperation";
import { formatOperationError } from "../lib/formatOperationError";

function formatSize(bytes: number | null): string {
  if (bytes == null) return "—";
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} KB`;
  if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
}

function formatDate(iso: string | null): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

export type Selection = { kind: "file"; id: string; treeId: string } | null;

export function DetailsPanel({
  treeId,
  selection,
  selectedFile,
}: {
  treeId: string;
  selection: Selection;
  selectedFile?: ListedFileInfo;
}) {
  const { storage, accountSignal } = useStorage();
  const [fileDetails, setFileDetails] = useState<FileDetails | null>(null);
  const [vaultDetails, setVaultDetails] = useState<VaultDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const activeSelection = selection && selection.treeId === treeId ? selection : null;
  const selectionKey = activeSelection ? `file:${activeSelection.id}:${activeSelection.treeId}` : "none";
  const identityRef = useRef<{
    storage: typeof storage;
    treeId: string;
    selectionKey: string;
  }>({ storage: null, treeId: "", selectionKey: "" });
  const identityGenerationRef = useRef(0);
  const refreshRequestRef = useRef(0);
  // oxlint-disable-next-line react/refs
  identityRef.current = { storage, treeId, selectionKey };

  // oxlint-disable react/set-state-in-effect
  useEffect(() => {
    identityRef.current = { storage, treeId, selectionKey };
    identityGenerationRef.current += 1;
    refreshRequestRef.current += 1;
    setFileDetails(null);
    setVaultDetails(null);
    setError(null);
    setLoading(Boolean(storage));
    return () => {
      identityGenerationRef.current += 1;
      refreshRequestRef.current += 1;
    };
  }, [storage, treeId, selectionKey]);
  // oxlint-enable react/set-state-in-effect

  const showingFile = activeSelection?.kind === "file";

  const refresh = useCallback(async () => {
    if (!storage) return;
    const generation = identityGenerationRef.current;
    const request = ++refreshRequestRef.current;
    const isCurrent = () =>
      !(accountSignal?.aborted ?? false) &&
      generation === identityGenerationRef.current &&
      request === refreshRequestRef.current &&
      identityRef.current.storage === storage &&
      identityRef.current.treeId === treeId &&
      identityRef.current.selectionKey === selectionKey;
    if (!isCurrent()) return;
    setLoading(true);
    try {
      if (showingFile && activeSelection) {
        if (selectedFile && selectedFile.id === activeSelection.id) {
          setFileDetails({
            ownerUserId: selectedFile.ownerUserId,
            name: selectedFile.name,
            mimetype: selectedFile.mimetype ?? null,
            size: selectedFile.size ?? null,
            createdAt: selectedFile.createdAt ?? null,
            updatedAt: selectedFile.updatedAt ?? null,
          });
          setVaultDetails(null);
          setError(null);
          setLoading(false);
          return;
        }
        const details = await withAccountSignal(accountSignal, () =>
          core.getFileDetails(storage, treeId, activeSelection.id, {
            signal: accountSignal ?? undefined,
          }),
        );
        if (!isCurrent()) return;
        setFileDetails(details);
        setVaultDetails(null);
      } else {
        const details = await withAccountSignal(accountSignal, () =>
          core.getVaultDetails(storage, treeId, { signal: accountSignal ?? undefined }),
        );
        if (!isCurrent()) return;
        setVaultDetails(details);
        setFileDetails(null);
      }
      if (isCurrent()) setError(null);
    } catch (err) {
      if (!isCurrent()) return;
      setFileDetails(null);
      setVaultDetails(null);
      setError(formatOperationError(err));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [storage, treeId, activeSelection, selectedFile, selectionKey, showingFile, accountSignal]);

  useEffect(() => observeStorage(storage, refresh, treeId), [storage, refresh, treeId]);

  return (
    <aside className="right-panel" data-testid="details-panel">
      <section className="details-section">
        <h3 className="panel-section-title">Details</h3>
        {error && (
          <p className="error" data-testid="details-error">
            {error}
          </p>
        )}
        {loading && !fileDetails && !vaultDetails ? (
          <p className="muted">Loading…</p>
        ) : showingFile && fileDetails ? (
          <dl className="details-list">
            <div>
              <dt>Name</dt>
              <dd>{fileDetails.name}</dd>
            </div>
            <div>
              <dt>Type</dt>
              <dd>{fileDetails.mimetype ?? "—"}</dd>
            </div>
            <div>
              <dt>Size</dt>
              <dd>{formatSize(fileDetails.size)}</dd>
            </div>
            <div>
              <dt>Created</dt>
              <dd>{formatDate(fileDetails.createdAt)}</dd>
            </div>
            <div>
              <dt>Updated</dt>
              <dd>{formatDate(fileDetails.updatedAt)}</dd>
            </div>
          </dl>
        ) : vaultDetails ? (
          <dl className="details-list">
            <div>
              <dt>Name</dt>
              <dd>{vaultDetails.name}</dd>
            </div>
            <div>
              <dt>ID</dt>
              <dd className="muted details-id">{vaultDetails.id}</dd>
            </div>
            <div>
              <dt>Created</dt>
              <dd>{formatDate(vaultDetails.createdAt)}</dd>
            </div>
            <div>
              <dt>Members</dt>
              <dd>{vaultDetails.memberCount ?? "—"}</dd>
            </div>
          </dl>
        ) : (
          <p className="muted">—</p>
        )}
      </section>

      <section className="access-section">
        <MembersPanel vaultId={treeId} />
      </section>
    </aside>
  );
}
