import { observeStorage } from "../lib/observeStorage";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from "react";
import { useStorage } from "../context/StorageContext";
import * as core from "../lib/core";
import type { FileInfo, ListedFileInfo, TeleCryptIOStorage, TreeActionCapabilities, VaultInfo } from "../lib/core";
import { formatOperationError } from "../lib/formatOperationError";
import { withAccountSignal } from "../lib/accountOperation";
import {
  FILE_TOO_LARGE_ERROR,
  isFileWithinLimit,
  readFileBytes,
} from "../lib/fileLimits";
import { savePendingUpload, clearPendingUpload, type PendingUpload } from "../lib/pendingUploads";
import type { Selection } from "./DetailsPanel";

type MutationIdentity = {
  storage: TeleCryptIOStorage;
  treeId: string;
  generation: number;
  request: number;
  signal: AbortSignal | null;
};

function validateUploadSelection(files: File[], preservePaths: boolean): string[] {
  if (files.some((file) => !isFileWithinLimit(file))) throw new Error(FILE_TOO_LARGE_ERROR);
  return files.map((file) =>
    preservePaths
      ? (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
      : file.name,
  );
}

function normalizeRelativePath(prefix: string, name: string): string {
  const clean = name.replace(/^\/+/u, "").replace(/\/+/gu, "/");
  return prefix ? `${prefix}/${clean}` : clean;
}

function basename(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx >= 0 ? path.slice(idx + 1) : path;
}

function FolderIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M1.5 4.5A1 1 0 0 1 2.5 3.5h3.17l1.33 1.33h6.5a1 1 0 0 1 1 1v7.17a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1V4.5Z"
        stroke="currentColor"
        strokeWidth="1.2"
      />
    </svg>
  );
}

function FileIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M4.5 1.5h4.59L12.5 4.91v9.59a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1Z"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <path d="M9 1.5v3.5h3.5" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  );
}

export function VaultContents({
  vault,
  onNavUp,
  onPartialUpload,
  onFilesLoaded,
  selection,
  onSelect,
}: {
  vault: VaultInfo;
  onNavUp: () => void;
  onPartialUpload?: (storage: TeleCryptIOStorage, error: core.MutationPartialError) => boolean;
  onFilesLoaded?: (files: ListedFileInfo[] | null) => void;
  selection: Selection;
  onSelect: (sel: Selection) => void;
}) {
  const treeId = vault.id;
  const { storage, session, accountSignal } = useStorage();
  const [files, setFiles] = useState<ListedFileInfo[] | null>(null);
  const [undecryptableCount, setUndecryptableCount] = useState(0);
  const [treeActions, setTreeActions] = useState<TreeActionCapabilities | null>(null);
  const [prefix, setPrefix] = useState("");
  const [mutationError, setError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const error = [mutationError, refreshError].filter(Boolean).join("\n") || null;
  const [busy, setBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const identityRef = useRef<{ storage: TeleCryptIOStorage | null; treeId: string }>({
    storage: null,
    treeId: "",
  });
  const identityGenerationRef = useRef(0);
  const refreshRequestRef = useRef(0);
  const mutationRequestRef = useRef(0);
  const mutationInFlightRef = useRef(false);
  const selectionRef = useRef<Selection>(selection);
  // oxlint-disable-next-line react/refs
  identityRef.current = { storage, treeId };
  // oxlint-disable-next-line react/refs
  selectionRef.current = selection;

  // oxlint-disable react/set-state-in-effect
  useEffect(() => {
    identityRef.current = { storage, treeId };
    identityGenerationRef.current += 1;
    refreshRequestRef.current += 1;
    mutationRequestRef.current += 1;
    mutationInFlightRef.current = false;
    setFiles(null);
    onFilesLoaded?.(null);
    setUndecryptableCount(0);
    setTreeActions(null);
    setPrefix("");
    setError(null);
    setRefreshError(null);
    setBusy(false);
    setRenaming(null);
    return () => {
      identityGenerationRef.current += 1;
      refreshRequestRef.current += 1;
      mutationRequestRef.current += 1;
    };
  }, [storage, treeId]);
  // oxlint-enable react/set-state-in-effect

  function captureMutation(): MutationIdentity | null {
    if (!storage || mutationInFlightRef.current || (accountSignal?.aborted ?? false)) return null;
    mutationInFlightRef.current = true;
    return {
      storage,
      treeId,
      generation: identityGenerationRef.current,
      request: ++mutationRequestRef.current,
      signal: accountSignal,
    };
  }

  function releaseMutation(operation: MutationIdentity): void {
    if (mutationRequestRef.current === operation.request) mutationInFlightRef.current = false;
  }

  function isCurrentMutation(operation: MutationIdentity | null): operation is MutationIdentity {
    return Boolean(
      operation &&
        !(operation.signal?.aborted ?? false) &&
        identityRef.current.storage === operation.storage &&
        identityRef.current.treeId === operation.treeId &&
        identityGenerationRef.current === operation.generation &&
        mutationRequestRef.current === operation.request,
    );
  }

  const refresh = useCallback(async (operation?: MutationIdentity) => {
    if (!storage) return;
    const generation = identityGenerationRef.current;
    const request = ++refreshRequestRef.current;
    const isCurrentRefresh = () =>
      (!operation || mutationRequestRef.current === operation.request) &&
      !(accountSignal?.aborted ?? false) &&
      !(operation?.signal?.aborted ?? false) &&
      generation === identityGenerationRef.current &&
      identityRef.current.storage === storage &&
      identityRef.current.treeId === treeId;
    try {
      const signal = operation?.signal ?? accountSignal;
      let undecryptable = 0;
      const fileList = await withAccountSignal(signal, () =>
        core.listFiles(storage, treeId, {
          signal: signal ?? undefined,
          onUndecryptable: (count) => {
            undecryptable = count;
          },
        }),
      );
      if (request !== refreshRequestRef.current || !isCurrentRefresh()) return;
      let nextTreeActions: TreeActionCapabilities | null = null;
      let capabilityError: unknown;
      try {
        nextTreeActions = core.getTreeActionCapabilities(storage, treeId);
      } catch (err) {
        capabilityError = err;
      }
      setFiles(fileList);
      onFilesLoaded?.(fileList);
      setUndecryptableCount(undecryptable);
      setTreeActions(nextTreeActions);
      setRefreshError(capabilityError ? formatOperationError(capabilityError) : null);
    } catch (err) {
      if (request === refreshRequestRef.current && isCurrentRefresh()) {
        setFiles(null);
        onFilesLoaded?.(null);
        setUndecryptableCount(0);
        setTreeActions(null);
        setRefreshError(formatOperationError(err));
      }
    }
  }, [accountSignal, onFilesLoaded, storage, treeId]);

  useEffect(() => observeStorage(storage, refresh, treeId), [storage, refresh, treeId]);

  const { virtualFolders, directFiles } = useMemo(() => {
    if (!files) return { virtualFolders: [] as string[], directFiles: [] as ListedFileInfo[] };
    const folderSet = new Set<string>();
    const direct: ListedFileInfo[] = [];
    const base = prefix ? `${prefix}/` : "";
    for (const f of files) {
      if (base && !f.name.startsWith(base)) continue;
      const rest = base ? f.name.slice(base.length) : f.name;
      const slash = rest.indexOf("/");
      if (slash > 0) {
        folderSet.add(rest.slice(0, slash));
      } else {
        direct.push(f);
      }
    }
    return {
      virtualFolders: [...folderSet].sort((a, b) => a.localeCompare(b)),
      directFiles: direct,
    };
  }, [files, prefix]);

  const prefixSegments = prefix ? prefix.split("/") : [];

  function handleNavUpClick() {
    if (prefixSegments.length > 0) {
      setPrefix(prefixSegments.slice(0, -1).join("/"));
      onSelect(null);
    } else {
      onNavUp();
    }
  }

  function reportUploadFailure(operation: MutationIdentity, err: unknown) {
    if (err instanceof core.MutationPartialError && err.operation === "file upload") {
      if (onPartialUpload?.(operation.storage, err)) {
        if (isCurrentMutation(operation)) setError(null);
        return;
      }
    }
    if (isCurrentMutation(operation)) setError(formatOperationError(err));
  }

  function uploadWithReceipt(
    operation: MutationIdentity,
    path: string,
    bytes: Uint8Array,
    mimetype: string,
  ) {
    let saved: PendingUpload | null = null;
    const account = session;
    return withAccountSignal(operation.signal, () =>
      core.uploadFile(operation.storage, operation.treeId, path, bytes, mimetype, {
        signal: operation.signal ?? undefined,
        onUploadReceipt: (receipt) => {
          if (!account) throw new Error("Upload session is unavailable");
          if (receipt) { savePendingUpload(account, receipt); saved = receipt; }
          else if (saved) { clearPendingUpload(account, saved); saved = null; }
        },
      }).catch((err: unknown) => {
        reportUploadFailure(operation, err);
        throw err;
      }),
    );
  }

  async function uploadSelected(selectedFiles: File[], preservePaths: boolean, resetInput?: () => void) {
    let paths: string[];
    try {
      paths = validateUploadSelection(selectedFiles, preservePaths);
    } catch (err) {
      setError(formatOperationError(err));
      resetInput?.();
      return;
    }
    const operation = captureMutation();
    if (!operation) return;
    setBusy(true);
    setError(null);
    try {
      for (const [index, file] of selectedFiles.entries()) {
        if (!isCurrentMutation(operation)) return;
        const bytes = await readFileBytes(file);
        if (!isCurrentMutation(operation)) return;
        const path = normalizeRelativePath(prefix, paths[index]!);
        await uploadWithReceipt(operation, path, bytes, file.type || "application/octet-stream");
      }
      if (isCurrentMutation(operation)) await refresh(operation);
    } catch (err) {
      reportUploadFailure(operation, err);
    } finally {
      releaseMutation(operation);
      if (isCurrentMutation(operation)) {
        setBusy(false);
        resetInput?.();
      }
    }
  }

  async function handleUpload(e: ChangeEvent<HTMLInputElement>) {
    const list = e.target.files;
    if (!list?.length) return;
    await uploadSelected(Array.from(list), false, () => {
      if (fileInputRef.current) fileInputRef.current.value = "";
    });
  }

  async function handleFolderUpload(e: ChangeEvent<HTMLInputElement>) {
    const list = e.target.files;
    if (!list?.length) return;
    await uploadSelected(Array.from(list), true, () => {
      if (folderInputRef.current) folderInputRef.current.value = "";
    });
  }

  async function handleDrop(e: DragEvent) {
    e.preventDefault();
    setDragOver(false);
    if (!treeActions?.uploadFile) return;
    const list = e.dataTransfer.files;
    if (!list.length) return;
    await uploadSelected(Array.from(list), false);
  }

  async function handleDownload(f: FileInfo) {
    const operation = captureMutation();
    if (!operation) return;
    setBusy(true);
    setError(null);
    try {
      const result = await withAccountSignal(operation.signal, () =>
        core.downloadFile(operation.storage, operation.treeId, f.id, {
          signal: operation.signal ?? undefined,
        }),
      );
      if (!isCurrentMutation(operation)) return;
      const blob = new Blob([result.bytes as BlobPart], { type: "application/octet-stream" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = basename(result.name);
      a.setAttribute("data-testid", "download-anchor");
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) {
      if (isCurrentMutation(operation)) setError(formatOperationError(err));
    } finally {
      releaseMutation(operation);
      if (isCurrentMutation(operation)) setBusy(false);
    }
  }

  async function handleDeleteFile(fileId: string) {
    if (!confirm("Delete this file?")) return;
    const operation = captureMutation();
    if (!operation) return;
    setBusy(true);
    setError(null);
    try {
      await withAccountSignal(operation.signal, () =>
        core.deleteFile(operation.storage, operation.treeId, fileId, {
          signal: operation.signal ?? undefined,
        }),
      );
      if (!isCurrentMutation(operation)) return;
      if (
        selectionRef.current?.kind === "file" &&
        selectionRef.current.id === fileId &&
        selectionRef.current.treeId === operation.treeId
      ) {
        onSelect(null);
      }
      await refresh(operation);
    } catch (err) {
      if (isCurrentMutation(operation)) setError(formatOperationError(err));
    } finally {
      releaseMutation(operation);
      if (isCurrentMutation(operation)) setBusy(false);
    }
  }

  async function commitRename() {
    if (!renaming) return;
    const operation = captureMutation();
    if (!operation) return;
    const target = renaming;
    setBusy(true);
    setError(null);
    try {
      await withAccountSignal(operation.signal, () =>
        core.renameFile(operation.storage, operation.treeId, target.id, target.name, {
          signal: operation.signal ?? undefined,
        }),
      );
      if (isCurrentMutation(operation)) await refresh(operation);
    } catch (err) {
      if (isCurrentMutation(operation)) setError(formatOperationError(err));
    } finally {
      releaseMutation(operation);
      if (isCurrentMutation(operation)) {
        setBusy(false);
        setRenaming(null);
      }
    }
  }

  function isFileSelected(fileId: string) {
    return selection?.kind === "file" && selection.treeId === treeId && selection.id === fileId;
  }

  const loading = files === null;
  const empty = !loading && virtualFolders.length === 0 && directFiles.length === 0;
  const upLabel = prefix ? "Up" : "Back to vaults";

  return (
    <div
      className={`vault-contents tc-surface${dragOver ? " drag-over" : ""}`}
      data-testid="vault-detail"
      data-vault-id={treeId}
      onDragOver={(e) => {
        if (!treeActions?.uploadFile) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => void handleDrop(e)}
    >
      <div className="vault-nav-row">
        <button
          type="button"
          className="btn btn-sm nav-up-btn"
          onClick={handleNavUpClick}
          data-testid="nav-up"
        >
          ↑ {upLabel}
        </button>
        <nav className="breadcrumb" aria-label="Vault path">
          <span>
            <button
              type="button"
              className="link breadcrumb-item"
              onClick={() => {
                setPrefix("");
                onSelect(null);
              }}
              data-testid="breadcrumb-item"
            >
              {vault.name}
            </button>
          </span>
          {prefixSegments.map((segment, i) => (
            <span key={`${prefixSegments.slice(0, i + 1).join("/")}`}>
              <span className="breadcrumb-sep">/</span>
              <button
                type="button"
                className="link breadcrumb-item"
                onClick={() => {
                  setPrefix(prefixSegments.slice(0, i + 1).join("/"));
                  onSelect(null);
                }}
                data-testid="breadcrumb-item"
              >
                {segment}
              </button>
            </span>
          ))}
        </nav>
      </div>

      <div className="toolbar">
        {treeActions?.uploadFile && (
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => fileInputRef.current?.click()}
            disabled={busy}
            data-testid="upload-button"
          >
            Upload files
          </button>
        )}
        {treeActions?.uploadFile && (
          <button
            type="button"
            className="btn"
            onClick={() => folderInputRef.current?.click()}
            disabled={busy}
            data-testid="upload-folder-button"
          >
            Upload folder
          </button>
        )}
        <input
          type="file"
          ref={fileInputRef}
          onChange={(e) => void handleUpload(e)}
          disabled={busy || !treeActions?.uploadFile}
          multiple
          hidden
          data-testid="file-input"
        />
        <input
          type="file"
          ref={folderInputRef}
          onChange={(e) => void handleFolderUpload(e)}
          disabled={busy || !treeActions?.uploadFile}
          multiple
          hidden
          // @ts-expect-error webkitdirectory is non-standard but widely supported
          webkitdirectory=""
          data-testid="folder-input"
        />
      </div>

      {treeActions?.uploadFile && (
        <p className="upload-hint muted">
          Files upload into this vault{prefix ? ` under ${prefix}/` : ""}. Use Upload files, Upload folder, or drag files here.
        </p>
      )}

      {undecryptableCount > 0 && (
        <p className="warning" data-testid="undecryptable-warning">
          {undecryptableCount} encrypted {undecryptableCount === 1 ? "item" : "items"} in this vault could not be decrypted. Check your Decryption Key Safe before deleting this vault.
        </p>
      )}

      {error && (
        <p className="error" data-testid="vault-detail-error">
          {error}
        </p>
      )}

      <div className="file-table-wrap">
        <table className="file-table">
          <thead>
            <tr>
              <th>Name</th>
              <th className="col-actions">Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr>
                <td colSpan={2} className="muted">
                  Loading…
                </td>
              </tr>
            )}
            {!loading &&
              virtualFolders.map((folderName) => {
                const nextPrefix = prefix ? `${prefix}/${folderName}` : folderName;
                return (
                  <tr key={`dir:${nextPrefix}`} data-testid="path-folder-item">
                    <td>
                      <button
                        type="button"
                        className="row-name-btn"
                        onClick={() => {
                          setPrefix(nextPrefix);
                          onSelect(null);
                        }}
                      >
                        <FolderIcon />
                        <span>{folderName}</span>
                      </button>
                    </td>
                    <td className="col-actions">
                      <div className="table-actions">
                        <button
                          type="button"
                          className="btn btn-sm row-action"
                          disabled={busy}
                          onClick={() => {
                            setPrefix(nextPrefix);
                            onSelect(null);
                          }}
                          data-testid="open-path-folder"
                        >
                          Open
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            {!loading &&
              directFiles.map((f) => {
                const displayName = prefix ? f.name.slice(prefix.length + 1) : f.name;
                return (
                  <tr
                    key={f.id}
                    className={isFileSelected(f.id) ? "selected-row" : undefined}
                    data-testid="file-item"
                    data-file-id={f.id}
                    tabIndex={0}
                    aria-selected={isFileSelected(f.id)}
                    onClick={() => onSelect({ kind: "file", id: f.id, treeId })}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onSelect({ kind: "file", id: f.id, treeId });
                      }
                    }}
                  >
                    <td>
                      {renaming?.id === f.id ? (
                        <input
                          className="tc-field rename-input"
                          aria-label={`Rename file ${f.name}`}
                          value={renaming.name}
                          autoFocus
                          onChange={(e) => setRenaming({ ...renaming, name: e.target.value })}
                          onBlur={() => void commitRename()}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") void commitRename();
                            if (e.key === "Escape") setRenaming(null);
                          }}
                          onClick={(e) => e.stopPropagation()}
                          data-testid="rename-input"
                        />
                      ) : (
                        <span className="row-name">
                          <FileIcon />
                          <span>{displayName}</span>
                        </span>
                      )}
                    </td>
                    <td className="col-actions">
                      <div className="table-actions">
                        <button
                          type="button"
                          className="btn btn-sm row-action"
                          disabled={busy}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDownload(f);
                          }}
                          data-testid="download-file"
                        >
                          Download
                        </button>
                        {f.canRename && (
                          <button
                            type="button"
                            className="btn btn-sm row-action"
                            disabled={busy}
                            onClick={(e) => {
                              e.stopPropagation();
                              setRenaming({ id: f.id, name: f.name });
                            }}
                            data-testid="rename-file"
                          >
                            Rename
                          </button>
                        )}
                        {f.ownerUserId === session?.userId && f.canDelete && (
                          <button
                            type="button"
                            className="btn btn-sm row-action btn-danger"
                            disabled={busy}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleDeleteFile(f.id);
                            }}
                            data-testid="delete-file"
                          >
                            Delete
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
          </tbody>
        </table>
        {empty && (
          <p className="empty-state muted" data-testid="no-files">
            {treeActions?.uploadFile
              ? "This vault is empty. Upload files with the Upload files button above, or drag and drop files here."
              : "This vault is empty."}
          </p>
        )}
      </div>
    </div>
  );
}
