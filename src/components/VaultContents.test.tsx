import { matrixEvents } from "../testMatrixEvents";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VaultContents } from "./VaultContents";
import { useStorage } from "../context/StorageContext";
import * as core from "../lib/core";
import { MAX_FILE_SIZE_BYTES } from "../lib/fileLimits";

vi.mock("../context/StorageContext", () => ({
  useStorage: vi.fn(),
}));

vi.mock("../lib/core", async () => {
  const actual = await vi.importActual<typeof import("../lib/core")>("../lib/core");
  return {
    ...actual,
    getMyVaultRole: vi.fn(),
    getTreeActionCapabilities: vi.fn(),
    listFiles: vi.fn(),
    listSubfolders: vi.fn(),
    uploadFile: vi.fn(),
    renameFile: vi.fn(),
    downloadFile: vi.fn(),
    getFileDetails: vi.fn(),
    createSubfolder: vi.fn(),
    deleteFile: vi.fn(),
    deleteFolder: vi.fn(),
  };
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeStorage() {
  return { keys: {}, getClient: () => matrixEvents };
}

const useStorageMock = vi.mocked(useStorage);
const ALICE = "@alice:localhost:8008";

function fileInfo(
  id: string,
  name: string,
  ownerUserId = ALICE,
  permissions: { canRename?: boolean; canDelete?: boolean } = {},
): core.ListedFileInfo & core.UploadResult {
  return {
    id,
    name,
    ownerUserId,
    backupState: "settled",
    uploadReceipt: { treeId: "!vault:localhost", mediaId: "mxc://localhost/file", fileId: id, listingEventId: "$listing" },
    backupTarget: { treeId: "!vault:localhost", fileId: id, metadataEventId: id },
    canRename: permissions.canRename ?? true,
    canDelete: permissions.canDelete ?? ownerUserId === ALICE,
  };
}

const ALL_TREE_ACTIONS: core.TreeActionCapabilities = {
  renameTree: true,
  uploadFile: true,
  renameFile: true,
  createSubfolder: true,
  deleteTree: true,
  inviteMembers: true,
};

function oversizedFile(name: string): { file: File; arrayBuffer: ReturnType<typeof vi.fn> } {
  const file = new File([], name, { type: "application/octet-stream" });
  Object.defineProperty(file, "size", { configurable: true, value: MAX_FILE_SIZE_BYTES + 1 });
  const arrayBuffer = vi.fn();
  Object.defineProperty(file, "arrayBuffer", { configurable: true, value: arrayBuffer });
  return { file, arrayBuffer };
}

function renderContents(
  treeId: string,
  onFolderDeleted: (folderId: string) => void,
  onSelect: (
    selection: { kind: "file" | "folder"; id: string; treeId: string } | null,
  ) => void = vi.fn(),
  onOpenSubfolder: (folder: { id: string; name: string }) => void = vi.fn(),
) {
  return render(
    <VaultContents
      treeId={treeId}
      breadcrumb={[{ id: "!vault:localhost", name: "Vault" }]}
      isVaultRoot
      onNavigate={vi.fn()}
      onNavUp={vi.fn()}
      onOpenSubfolder={onOpenSubfolder}
      onFolderRenamed={vi.fn()}
      onFolderDeleted={onFolderDeleted}
      selection={null}
      onSelect={onSelect}
    />,
  );
}

beforeEach(() => {
  matrixEvents.removeAllListeners();
  vi.clearAllMocks();
  useStorageMock.mockReturnValue({
    storage: fakeStorage(),
    session: { userId: ALICE },
    accountSignal: new AbortController().signal,
  } as never);
  vi.mocked(core.getMyVaultRole).mockReturnValue("owner");
  vi.mocked(core.getTreeActionCapabilities).mockResolvedValue(ALL_TREE_ACTIONS);
  vi.mocked(core.listFiles).mockResolvedValue([]);
  vi.mocked(core.listSubfolders).mockResolvedValue([{ id: "!child:localhost", name: "Child" }]);
  vi.mocked(core.getFileDetails).mockResolvedValue({
    ownerUserId: ALICE,
    name: "file.txt",
    mimetype: "text/plain",
    size: 5,
    createdAt: null,
    updatedAt: null,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("VaultContents mutation identity", () => {
  it("shows native-allowed actions and uploader deletion for a Viewer", async () => {
    vi.mocked(core.getMyVaultRole).mockReturnValue("viewer");
    vi.mocked(core.listFiles).mockResolvedValue([
      fileInfo("$mine", "mine.txt", ALICE, { canDelete: true }),
      fileInfo("$theirs", "theirs.txt", "@bob:localhost:8008"),
    ]);
    vi.mocked(core.listSubfolders).mockResolvedValue([{ id: "!child:localhost", name: "Child" }]);
    vi.mocked(core.deleteFile).mockResolvedValue({ id: "$mine", deleted: true });
    vi.stubGlobal("confirm", () => true);
    const user = userEvent.setup();

    renderContents("!vault-a:localhost", vi.fn());

    expect(await screen.findAllByTestId("download-file")).toHaveLength(2);
    expect(screen.getByTestId("open-subfolder")).toBeInTheDocument();
    expect(screen.getByTestId("upload-button")).toBeInTheDocument();
    expect(screen.getAllByTestId("rename-file")).toHaveLength(2);
    expect(screen.getByTestId("rename-subfolder")).toBeInTheDocument();
    expect(screen.getByTestId("delete-subfolder")).toBeInTheDocument();
    const rows = screen.getAllByTestId("file-item");
    expect(within(rows[0]!).getByTestId("delete-file")).toBeInTheDocument();
    expect(within(rows[1]!).queryByTestId("delete-file")).not.toBeInTheDocument();

    await user.click(within(rows[0]!).getByTestId("delete-file"));
    await waitFor(() => expect(core.deleteFile).toHaveBeenCalledWith(
      expect.anything(),
      "!vault-a:localhost",
      "$mine",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    ));
  });

  it("hides uploader deletion when native redaction permission is denied", async () => {
    vi.mocked(core.getMyVaultRole).mockReturnValue("viewer");
    vi.mocked(core.listFiles).mockResolvedValue([
      fileInfo("$mine", "mine.txt", ALICE, { canDelete: false }),
      fileInfo("$theirs", "theirs.txt", "@bob:localhost:8008", { canDelete: true }),
    ]);
    vi.mocked(core.listSubfolders).mockResolvedValue([]);

    renderContents("!vault-a:localhost", vi.fn());

    const rows = await screen.findAllByTestId("file-item");
    expect(within(rows[0]!).queryByTestId("delete-file")).not.toBeInTheDocument();
    expect(within(rows[1]!).queryByTestId("delete-file")).not.toBeInTheDocument();
  });

  it("uses listing capabilities for each file instead of role summaries", async () => {
    vi.mocked(core.getMyVaultRole).mockReturnValue("editor");
    vi.mocked(core.listFiles).mockResolvedValue([
      fileInfo("$mine", "mine.txt", ALICE, { canRename: false, canDelete: true }),
      fileInfo("$theirs", "theirs.txt", "@bob:localhost:8008", { canRename: true, canDelete: false }),
    ]);
    vi.mocked(core.listSubfolders).mockResolvedValue([{ id: "!child:localhost", name: "Child" }]);

    renderContents("!vault-a:localhost", vi.fn());

    await screen.findByText("mine.txt");
    expect(screen.getByTestId("upload-button")).toBeInTheDocument();
    expect(screen.getAllByTestId("rename-file")).toHaveLength(1);
    expect(screen.getAllByTestId("delete-file")).toHaveLength(1);
    expect(screen.getByTestId("delete-file").closest("tr")).toHaveAttribute("data-file-id", "$mine");
    expect(screen.getByTestId("rename-subfolder")).toBeInTheDocument();
    expect(screen.getByTestId("delete-subfolder")).toBeInTheDocument();
  });

  it("hides mutations when refreshed native tree and file capabilities deny them", async () => {
    vi.mocked(core.getTreeActionCapabilities).mockResolvedValue({
      renameTree: false,
      uploadFile: false,
      renameFile: false,
      createSubfolder: false,
      deleteTree: false,
      inviteMembers: false,
    });
    vi.mocked(core.listFiles).mockResolvedValue([
      fileInfo("$mine", "mine.txt", ALICE, { canRename: false, canDelete: false }),
    ]);
    vi.mocked(core.listSubfolders).mockResolvedValue([{ id: "!child:localhost", name: "Child" }]);

    renderContents("!vault-a:localhost", vi.fn());

    const row = (await screen.findAllByTestId("file-item"))[0]!;
    expect(screen.queryByTestId("upload-button")).not.toBeInTheDocument();
    expect(screen.queryByTestId("create-subfolder")).not.toBeInTheDocument();
    expect(within(row).queryByTestId("rename-file")).not.toBeInTheDocument();
    expect(within(row).queryByTestId("delete-file")).not.toBeInTheDocument();
    expect(screen.queryByTestId("rename-subfolder")).not.toBeInTheDocument();
    expect(screen.queryByTestId("delete-subfolder")).not.toBeInTheDocument();
    expect(screen.getByTestId("open-subfolder")).toBeInTheDocument();
  });

  it("passes the account signal to every SDK read", async () => {
    const accountSignal = new AbortController().signal;
    useStorageMock.mockReturnValue({ storage: fakeStorage(), accountSignal } as never);

    renderContents("!vault-a:localhost", vi.fn<(folderId: string) => void>());
    await waitFor(() => expect(core.listFiles).toHaveBeenCalled());

    expect(core.listFiles).toHaveBeenCalledWith(
      expect.anything(),
      "!vault-a:localhost",
      { signal: accountSignal },
    );
    expect(core.listSubfolders).toHaveBeenCalledWith(
      expect.anything(),
      "!vault-a:localhost",
      { signal: accountSignal },
    );
    expect(core.getTreeActionCapabilities).toHaveBeenCalledWith(
      expect.anything(),
      "!vault-a:localhost",
      { signal: accountSignal },
    );
  });

  it("renders remote file names using the SDK contract", async () => {
    vi.mocked(core.listFiles).mockResolvedValue([fileInfo("$bad:localhost", "bad/name")]);
    vi.mocked(core.listSubfolders).mockResolvedValue([]);

    renderContents("!vault-a:localhost", vi.fn<(folderId: string) => void>());

    expect(await screen.findByText("bad/name")).toBeInTheDocument();
    expect(screen.queryByTestId("vault-detail-error")).not.toBeInTheDocument();
  });

  it("ignores an old upload error after navigating to another tree", async () => {
    const upload = deferred<core.UploadResult>();
    vi.mocked(core.uploadFile).mockReturnValue(upload.promise);
    const user = userEvent.setup();
    const onFolderDeleted = vi.fn<(folderId: string) => void>();
    const view = renderContents("!vault-a:localhost", onFolderDeleted);

    await waitFor(() => expect(screen.getByTestId("upload-button")).toBeEnabled());
    const uploadTask = user.upload(
      screen.getByTestId("file-input"),
      new File(["data"], "data.txt", { type: "text/plain" }),
    );
    await waitFor(() => expect(core.uploadFile).toHaveBeenCalled());

    view.rerender(
      <VaultContents
        treeId="!vault-b:localhost"
        breadcrumb={[{ id: "!vault-b:localhost", name: "Other vault" }]}
        isVaultRoot
        onNavigate={vi.fn()}
        onNavUp={vi.fn()}
        onOpenSubfolder={vi.fn()}
        onFolderRenamed={vi.fn()}
        onFolderDeleted={onFolderDeleted}
        selection={null}
        onSelect={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("vault-detail")).toHaveAttribute("data-vault-id", "!vault-b:localhost"));

    await upload.reject(new Error("old tree failed"));
    await uploadTask;
    await waitFor(() => expect(screen.getByTestId("upload-button")).toBeEnabled());
    expect(screen.queryByTestId("vault-detail-error")).not.toBeInTheDocument();
  });

  it("stops a file batch after the first upload failure and preserves its error", async () => {
    const failure = new Error("first upload failed");
    vi.mocked(core.uploadFile)
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(fileInfo("$unexpected:localhost", "second.txt"));
    const user = userEvent.setup();
    renderContents("!vault-a:localhost", vi.fn<(folderId: string) => void>());

    await waitFor(() => expect(screen.getByTestId("upload-button")).toBeEnabled());
    await user.upload(screen.getByTestId("file-input"), [
      new File(["first"], "first.txt", { type: "text/plain" }),
      new File(["second"], "second.txt", { type: "text/plain" }),
    ]);

    expect(core.uploadFile).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId("vault-detail-error")).toHaveTextContent(
      "first upload failed",
    );
  });

  it("does not invoke a stale folder callback after navigation", async () => {
    const deletion = deferred<{ id: string; deleted: boolean }>();
    vi.mocked(core.deleteFolder).mockReturnValue(deletion.promise);
    vi.stubGlobal("confirm", () => true);
    const user = userEvent.setup();
    const onFolderDeleted = vi.fn<(folderId: string) => void>();
    const view = renderContents("!vault-a:localhost", onFolderDeleted);

    await waitFor(() => expect(screen.getByTestId("delete-subfolder")).toBeInTheDocument());
    await user.click(screen.getByTestId("delete-subfolder"));
    await waitFor(() =>
      expect(core.deleteFolder).toHaveBeenCalledWith(
        expect.anything(),
        "!child:localhost",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    );

    view.rerender(
      <VaultContents
        treeId="!vault-b:localhost"
        breadcrumb={[{ id: "!vault-b:localhost", name: "Other vault" }]}
        isVaultRoot
        onNavigate={vi.fn()}
        onNavUp={vi.fn()}
        onOpenSubfolder={vi.fn()}
        onFolderRenamed={vi.fn()}
        onFolderDeleted={onFolderDeleted}
        selection={null}
        onSelect={vi.fn()}
      />,
    );
    deletion.resolve({ id: "!child:localhost", deleted: true });
    await waitFor(() => expect(screen.getByTestId("vault-detail")).toHaveAttribute("data-vault-id", "!vault-b:localhost"));

    expect(onFolderDeleted).not.toHaveBeenCalled();
    expect(screen.queryByTestId("vault-detail-error")).not.toBeInTheDocument();
  });

  it("surfaces the SDK nonempty-folder refusal without invoking the delete callback", async () => {
    const failure = new core.NonEmptyTreeError("!child:localhost");
    vi.mocked(core.deleteFolder).mockRejectedValue(failure);
    vi.stubGlobal("confirm", () => true);
    const onFolderDeleted = vi.fn<(folderId: string) => void>();
    const user = userEvent.setup();
    renderContents("!vault-a:localhost", onFolderDeleted);

    await waitFor(() => expect(screen.getByTestId("delete-subfolder")).toBeInTheDocument());
    await user.click(screen.getByTestId("delete-subfolder"));

    await waitFor(() =>
      expect(screen.getByTestId("vault-detail-error")).toHaveTextContent(
        failure.message,
      ),
    );
    expect(onFolderDeleted).not.toHaveBeenCalled();
  });

  it("removes a deleted file after the refreshed list excludes it", async () => {
    let fileStillExists = true;
    vi.mocked(core.listFiles).mockImplementation(async () =>
      fileStillExists ? [fileInfo("$file:localhost", "gone.txt")] : [],
    );
    vi.mocked(core.listSubfolders).mockResolvedValue([]);
    vi.mocked(core.deleteFile).mockImplementation(async () => {
      fileStillExists = false;
      return { id: "$file:localhost", deleted: true };
    });
    vi.stubGlobal("confirm", () => true);
    const user = userEvent.setup();
    renderContents("!vault-a:localhost", vi.fn<(folderId: string) => void>());

    await waitFor(() => expect(screen.getByTestId("file-item")).toHaveTextContent("gone.txt"));
    await user.click(screen.getByTestId("delete-file"));

    await waitFor(() =>
      expect(core.deleteFile).toHaveBeenCalledWith(
        expect.anything(),
        "!vault-a:localhost",
        "$file:localhost",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    );
    await waitFor(() => expect(screen.queryByTestId("file-item")).not.toBeInTheDocument());
    expect(screen.getByTestId("no-files")).toBeInTheDocument();
  });

  it("does not trigger a download after the contents unmount", async () => {
    const download = deferred<{ bytes: Uint8Array; mimetype: string; name: string }>();
    vi.mocked(core.listFiles).mockResolvedValue([fileInfo("$file:localhost", "file.txt")]);
    vi.mocked(core.listSubfolders).mockResolvedValue([]);
    vi.mocked(core.downloadFile).mockReturnValue(download.promise);
    const createObjectURL = vi.fn(() => "blob:stale");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
    const user = userEvent.setup();
    const view = renderContents("!vault-a:localhost", vi.fn<(folderId: string) => void>());

    await waitFor(() => expect(screen.getByTestId("file-item")).toBeInTheDocument());
    const clickTask = user.click(screen.getByTestId("download-file"));
    await waitFor(() => expect(core.downloadFile).toHaveBeenCalled());
    view.unmount();

    download.resolve({
      bytes: new TextEncoder().encode("stale"),
      mimetype: "text/plain",
      name: "file.txt",
    });
    await clickTask;

    expect(createObjectURL).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="download-anchor"]')).not.toBeInTheDocument();
  });

  it("shares an in-flight folder creation after navigating away and back", async () => {
    const firstCreation = deferred<void>();
    const folders: Array<{ id: string; name: string }> = [];
    vi.mocked(core.listSubfolders).mockImplementation(async () => [...folders]);
    vi.mocked(core.createSubfolder).mockImplementation(async () => {
      await firstCreation.promise;
      const folder = { id: `!dir-${folders.length}:localhost`, name: "dir" };
      folders.push(folder);
      return folder;
    });
    vi.mocked(core.uploadFile).mockResolvedValue({ id: "$file" } as never);
    const props = {
      breadcrumb: [{ id: "!vault-a:localhost", name: "Vault" }],
      isVaultRoot: true,
      onNavigate: vi.fn(), onNavUp: vi.fn(), onOpenSubfolder: vi.fn(),
      onFolderRenamed: vi.fn(), onFolderDeleted: vi.fn(), onSelect: vi.fn(),
      selection: null,
    };
    const view = render(<VaultContents {...props} treeId="!vault-a:localhost" />);
    const user = userEvent.setup();
    const file = (name: string) => {
      const result = new File([name], name, { type: "text/plain" });
      Object.defineProperty(result, "webkitRelativePath", { value: `dir/${name}` });
      return result;
    };
    await waitFor(() => expect(screen.getByTestId("folder-input")).toBeEnabled());
    await user.upload(screen.getByTestId("folder-input"), file("first.txt"));
    await waitFor(() => expect(core.createSubfolder).toHaveBeenCalledOnce());
    view.rerender(<VaultContents {...props} treeId="!vault-b:localhost" />);
    view.rerender(<VaultContents {...props} treeId="!vault-a:localhost" />);
    await waitFor(() => expect(screen.getByTestId("folder-input")).toBeEnabled());
    await user.upload(screen.getByTestId("folder-input"), file("second.txt"));
    await act(async () => firstCreation.resolve());
    await waitFor(() => expect(core.uploadFile).toHaveBeenCalled());

    expect(folders).toEqual([{ id: "!dir-0:localhost", name: "dir" }]);
    expect(core.createSubfolder).toHaveBeenCalledOnce();
    expect(core.uploadFile).toHaveBeenCalledOnce();
    expect(core.uploadFile).toHaveBeenCalledWith(
      expect.anything(), "!dir-0:localhost", "second.txt", expect.any(Uint8Array), "text/plain",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("stops folder path creation at the first navigation boundary", async () => {
    const createdFolder = deferred<{ id: string; name: string }>();
    let folderUploadStarted = false;
    vi.mocked(core.listFiles).mockResolvedValue([]);
    vi.mocked(core.listSubfolders).mockImplementation(async (_, id) => {
      if (folderUploadStarted && id === "!vault-a:localhost") return [];
      return [];
    });
    vi.mocked(core.createSubfolder).mockReturnValue(createdFolder.promise);
    const user = userEvent.setup();
    const view = renderContents("!vault-a:localhost", vi.fn<(folderId: string) => void>());
    await waitFor(() => expect(screen.getByTestId("vault-detail")).toHaveAttribute("data-vault-id", "!vault-a:localhost"));
    await waitFor(() => expect(screen.getByTestId("folder-input")).toBeEnabled());

    const initialSubfolderCalls = vi.mocked(core.listSubfolders).mock.calls.length;
    folderUploadStarted = true;
    const file = new File(["data"], "file.txt", { type: "text/plain" });
    Object.defineProperty(file, "webkitRelativePath", { value: "dir/nested/file.txt" });
    const uploadTask = user.upload(screen.getByTestId("folder-input"), file);
    await waitFor(() =>
      expect(core.createSubfolder).toHaveBeenCalledWith(
        expect.anything(),
        "!vault-a:localhost",
        "dir",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    );

    view.rerender(
      <VaultContents
        treeId="!vault-b:localhost"
        breadcrumb={[{ id: "!vault-b:localhost", name: "Other vault" }]}
        isVaultRoot
        onNavigate={vi.fn()}
        onNavUp={vi.fn()}
        onOpenSubfolder={vi.fn()}
        onFolderRenamed={vi.fn()}
        onFolderDeleted={vi.fn()}
        selection={null}
        onSelect={vi.fn()}
      />,
    );
    createdFolder.resolve({ id: "!dir:localhost", name: "dir" });
    await uploadTask;

    expect(
      vi
        .mocked(core.listSubfolders)
        .mock.calls.slice(initialSubfolderCalls)
        .filter(([, id]) => id === "!vault-a:localhost"),
    ).toHaveLength(1);
    expect(core.createSubfolder).toHaveBeenCalledTimes(1);
    expect(core.uploadFile).not.toHaveBeenCalled();
  });

  it("rejects oversized picked files before reading or calling the SDK", async () => {
    const user = userEvent.setup();
    renderContents("!vault-a:localhost", vi.fn());
    const oversized = oversizedFile("too-large.bin");
    await waitFor(() => expect(screen.getByTestId("file-input")).toBeEnabled());

    await user.upload(screen.getByTestId("file-input"), oversized.file);

    expect(oversized.arrayBuffer).not.toHaveBeenCalled();
    expect(core.uploadFile).not.toHaveBeenCalled();
    expect(await screen.findByTestId("vault-detail-error")).toHaveTextContent(
      "File exceeds the 128 MiB limit",
    );
  });

  it("rejects oversized folder files before creating a path or reading them", async () => {
    const user = userEvent.setup();
    renderContents("!vault-a:localhost", vi.fn());
    const oversized = oversizedFile("too-large.bin");
    Object.defineProperty(oversized.file, "webkitRelativePath", { value: "dir/too-large.bin" });
    await waitFor(() => expect(screen.getByTestId("folder-input")).toBeEnabled());

    await user.upload(screen.getByTestId("folder-input"), oversized.file);

    expect(oversized.arrayBuffer).not.toHaveBeenCalled();
    expect(core.createSubfolder).not.toHaveBeenCalled();
    expect(core.uploadFile).not.toHaveBeenCalled();
    expect(await screen.findByTestId("vault-detail-error")).toHaveTextContent(
      "File exceeds the 128 MiB limit",
    );
  });

  it("rejects oversized dropped files before reading or calling the SDK", async () => {
    renderContents("!vault-a:localhost", vi.fn());
    const oversized = oversizedFile("too-large.bin");
    await waitFor(() => expect(screen.getByTestId("upload-button")).not.toBeDisabled());

    fireEvent.drop(screen.getByTestId("vault-detail"), {
      dataTransfer: { files: [oversized.file] },
    });

    expect(oversized.arrayBuffer).not.toHaveBeenCalled();
    expect(core.uploadFile).not.toHaveBeenCalled();
    expect(await screen.findByTestId("vault-detail-error")).toHaveTextContent(
      "File exceeds the 128 MiB limit",
    );
  });

  it("surfaces the SDK download size rejection", async () => {
    vi.mocked(core.listFiles).mockResolvedValue([fileInfo("$large", "too-large.bin")]);
    vi.mocked(core.listSubfolders).mockResolvedValue([]);
    const failure = new core.FileTooLargeError();
    vi.mocked(core.downloadFile).mockRejectedValue(failure);
    const user = userEvent.setup();
    renderContents("!vault-a:localhost", vi.fn());

    await user.click(await screen.findByTestId("download-file"));

    expect(await screen.findByTestId("vault-detail-error")).toHaveTextContent(
      failure.message,
    );
  });

  it("lets the SDK own download admission when optional display metadata is absent", async () => {
    vi.mocked(core.listFiles).mockResolvedValue([fileInfo("$unknown", "unknown.bin")]);
    vi.mocked(core.listSubfolders).mockResolvedValue([]);
    vi.mocked(core.getFileDetails).mockResolvedValue({
      ownerUserId: ALICE,
      name: "unknown.bin",
      mimetype: null,
      size: null,
      createdAt: null,
      updatedAt: null,
    });
    vi.mocked(core.downloadFile).mockRejectedValue(new Error("download failed"));
    const user = userEvent.setup();
    renderContents("!vault-a:localhost", vi.fn());

    await user.click(await screen.findByTestId("download-file"));

    expect(core.downloadFile).toHaveBeenCalled();
    expect(core.getFileDetails).not.toHaveBeenCalled();
    expect(await screen.findByTestId("vault-detail-error")).toHaveTextContent(
      "download failed",
    );
  });

  it("reports a file read failure and releases the upload busy state", async () => {
    const file = new File(["data"], "read-fails.txt", { type: "text/plain" });
    const readError = new Error("file read failed");
    Object.defineProperty(file, "arrayBuffer", {
      configurable: true,
      value: vi.fn().mockRejectedValue(readError),
    });
    const user = userEvent.setup();
    renderContents("!vault-a:localhost", vi.fn());
    await waitFor(() => expect(screen.getByTestId("file-input")).toBeEnabled());

    await user.upload(screen.getByTestId("file-input"), file);

    expect(await screen.findByTestId("vault-detail-error")).toHaveTextContent(
      "file read failed",
    );
    expect(screen.getByTestId("upload-button")).toBeEnabled();
    expect(core.uploadFile).not.toHaveBeenCalled();
  });

  it("defers object URL revocation until the download is queued", async () => {
    vi.mocked(core.listFiles).mockResolvedValue([fileInfo("$file", "file.txt")]);
    vi.mocked(core.listSubfolders).mockResolvedValue([]);
    vi.mocked(core.downloadFile).mockResolvedValue({
      bytes: new TextEncoder().encode("download"),
      mimetype: "text/plain",
      name: "file.txt",
    });
    vi.mocked(core.getFileDetails).mockResolvedValue({
      ownerUserId: ALICE,
      name: "file.txt",
      mimetype: "text/plain",
      size: 8,
      createdAt: null,
      updatedAt: null,
    });
    const revokeObjectURL = vi.fn();
    const blobInputs: Array<{ parts?: BlobPart[]; options?: BlobPropertyBag }> = [];
    class TestBlob {
      constructor(parts?: BlobPart[], options?: BlobPropertyBag) {
        blobInputs.push({ parts, options });
      }
    }
    const queued: Array<() => void> = [];
    const realSetTimeout = window.setTimeout.bind(window);
    let timeoutSpy: ReturnType<typeof vi.spyOn> | undefined;
    const createObjectURL = vi.fn(() => {
      timeoutSpy = vi.spyOn(window, "setTimeout").mockImplementation(
        ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
          if (timeout === 0 && typeof handler === "function") {
            queued.push(() => handler(...args));
            return 1;
          }
          return realSetTimeout(handler, timeout, ...args);
        }) as typeof window.setTimeout,
      );
      return "blob:queued";
    });
    vi.stubGlobal("Blob", TestBlob);
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
    renderContents("!vault-a:localhost", vi.fn());
    await waitFor(() => expect(screen.getByTestId("download-file")).toBeInTheDocument());

    try {
      fireEvent.click(screen.getByTestId("download-file"));
      await act(async () => {
        for (let index = 0; index < 12; index += 1) await Promise.resolve();
      });
      expect(core.getFileDetails).not.toHaveBeenCalled();
      expect(core.downloadFile).toHaveBeenCalled();
      expect(createObjectURL).toHaveBeenCalledWith(expect.any(TestBlob));
      expect(blobInputs).toEqual([
        {
          parts: [expect.any(Uint8Array)],
          options: { type: "application/octet-stream" },
        },
      ]);
      expect(revokeObjectURL).not.toHaveBeenCalled();
      expect(queued.length).toBeGreaterThan(0);
      act(() => queued.at(-1)!());
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:queued");
    } finally {
      timeoutSpy?.mockRestore();
    }
  });

  it("clears previously listed files when a refresh loses access", async () => {
    vi.mocked(core.listFiles).mockResolvedValue([fileInfo("$old:localhost", "old.txt")]);
    vi.mocked(core.listSubfolders).mockResolvedValue([]);
    vi.mocked(core.uploadFile).mockResolvedValue(fileInfo("$new:localhost", "new.txt"));
    const user = userEvent.setup();
    renderContents("!vault-a:localhost", vi.fn<(folderId: string) => void>());
    await waitFor(() => expect(screen.getByTestId("file-item")).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId("file-input")).toBeEnabled());

    vi.mocked(core.listFiles).mockRejectedValueOnce(new Error("access revoked"));
    await user.upload(
      screen.getByTestId("file-input"),
      new File(["new"], "new.txt", { type: "text/plain" }),
    );

    await waitFor(() =>
      expect(screen.getByTestId("vault-detail-error")).toHaveTextContent(
        "access revoked",
      ),
    );
    expect(screen.queryByText("old.txt")).not.toBeInTheDocument();
  });

  it("selects rows from the keyboard and exposes rename labels", async () => {
    vi.mocked(core.listFiles).mockResolvedValue([fileInfo("$file:localhost", "file.txt")]);
    vi.mocked(core.listSubfolders).mockResolvedValue([]);
    const onSelect = vi.fn();
    const user = userEvent.setup();
    renderContents("!vault-a:localhost", vi.fn(), onSelect);

    const row = await screen.findByTestId("file-item");
    row.focus();
    await user.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledWith({ kind: "file", id: "$file:localhost", treeId: "!vault-a:localhost" });

    await user.click(screen.getByTestId("rename-file"));
    expect(screen.getByLabelText("Rename file file.txt")).toBeInTheDocument();
  });

  it("does not select a folder when an action button opens it", async () => {
    const onSelect = vi.fn();
    const onOpenSubfolder = vi.fn();
    const user = userEvent.setup();
    renderContents("!vault-a:localhost", vi.fn(), onSelect, onOpenSubfolder);

    await waitFor(() => expect(screen.getByTestId("open-subfolder")).toBeInTheDocument());
    await user.click(screen.getByTestId("open-subfolder"));

    expect(onOpenSubfolder).toHaveBeenCalledWith({ id: "!child:localhost", name: "Child" });
    expect(onSelect).not.toHaveBeenCalled();
  });
  it("keeps an upload warning until an explicit retry, across automatic polls", async () => {
    vi.useFakeTimers();
    vi.mocked(core.uploadFile).mockRejectedValueOnce(new Error("Upload may have completed; check before retrying"));
    renderContents("!vault-a:localhost", vi.fn());
    await act(async () => vi.advanceTimersByTimeAsync(0));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const file = new File(["data"], "data.txt", { type: "text/plain" });
    Object.defineProperty(file, "arrayBuffer", { value: async () => new TextEncoder().encode("data").buffer });
    fireEvent.change(screen.getByTestId("file-input"), { target: { files: [file] } });
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByTestId("vault-detail-error")).toHaveTextContent("Upload may have completed");
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(screen.getByTestId("vault-detail-error")).toHaveTextContent("Upload may have completed");
    vi.mocked(core.uploadFile).mockResolvedValueOnce(fileInfo("$retry:localhost", file.name));
    fireEvent.change(screen.getByTestId("file-input"), { target: { files: [file] } });
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(core.uploadFile).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId("vault-detail-error")).not.toBeInTheDocument();
  });

});
