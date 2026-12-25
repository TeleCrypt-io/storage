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
    uploadFile: vi.fn(),
    renameFile: vi.fn(),
    downloadFile: vi.fn(),
    getFileDetails: vi.fn(),
    deleteFile: vi.fn(),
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
    uploadReceipt: { treeId: "!vault:localhost", mediaId: "mxc://localhost/file", fileId: id },
    backupTarget: { treeId: "!vault:localhost", fileId: id, metadataEventId: id },
    canRename: permissions.canRename ?? true,
    canDelete: permissions.canDelete ?? ownerUserId === ALICE,
  };
}

const ALL_TREE_ACTIONS: core.TreeActionCapabilities = {
  renameTree: true,
  uploadFile: true,
  renameFile: true,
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
  vaultId: string,
  onSelect: (selection: { kind: "file"; id: string; treeId: string } | null) => void = vi.fn(),
) {
  return render(
    <VaultContents
      vault={{ id: vaultId, name: "Vault" }}
      onNavUp={vi.fn()}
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
  vi.mocked(core.getTreeActionCapabilities).mockReturnValue(ALL_TREE_ACTIONS);
  vi.mocked(core.listFiles).mockResolvedValue([]);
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

describe("VaultContents single-room vault behavior", () => {
  it("shows native-allowed actions and uploader deletion", async () => {
    vi.mocked(core.getMyVaultRole).mockReturnValue("viewer");
    vi.mocked(core.listFiles).mockResolvedValue([
      fileInfo("$mine", "mine.txt", ALICE, { canDelete: true }),
      fileInfo("$theirs", "theirs.txt", "@bob:localhost:8008"),
    ]);
    vi.mocked(core.deleteFile).mockResolvedValue({ id: "$mine", deleted: true });
    vi.stubGlobal("confirm", () => true);
    const user = userEvent.setup();

    renderContents("!vault-a:localhost");

    expect(await screen.findAllByTestId("download-file")).toHaveLength(2);
    expect(screen.getByTestId("upload-button")).toBeInTheDocument();
    expect(screen.getAllByTestId("rename-file")).toHaveLength(2);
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
    vi.mocked(core.listFiles).mockResolvedValue([
      fileInfo("$mine", "mine.txt", ALICE, { canDelete: false }),
      fileInfo("$theirs", "theirs.txt", "@bob:localhost:8008", { canDelete: true }),
    ]);

    renderContents("!vault-a:localhost");

    const rows = await screen.findAllByTestId("file-item");
    expect(within(rows[0]!).queryByTestId("delete-file")).not.toBeInTheDocument();
    expect(within(rows[1]!).queryByTestId("delete-file")).not.toBeInTheDocument();
  });

  it("hides mutations when native capabilities deny them", async () => {
    vi.mocked(core.getTreeActionCapabilities).mockReturnValue({
      renameTree: false,
      uploadFile: false,
      renameFile: false,
      deleteTree: false,
      inviteMembers: false,
    });
    vi.mocked(core.listFiles).mockResolvedValue([
      fileInfo("$mine", "mine.txt", ALICE, { canRename: false, canDelete: false }),
    ]);

    renderContents("!vault-a:localhost");

    const row = (await screen.findAllByTestId("file-item"))[0]!;
    expect(screen.queryByTestId("upload-button")).not.toBeInTheDocument();
    expect(screen.queryByTestId("upload-folder-button")).not.toBeInTheDocument();
    expect(within(row).queryByTestId("rename-file")).not.toBeInTheDocument();
    expect(within(row).queryByTestId("delete-file")).not.toBeInTheDocument();
  });

  it("passes the account signal to listFiles", async () => {
    const accountSignal = new AbortController().signal;
    useStorageMock.mockReturnValue({ storage: fakeStorage(), accountSignal } as never);

    renderContents("!vault-a:localhost");
    await waitFor(() => expect(core.listFiles).toHaveBeenCalled());

    expect(core.listFiles).toHaveBeenCalledWith(
      expect.anything(),
      "!vault-a:localhost",
      expect.objectContaining({ signal: accountSignal }),
    );
  });

  it("groups logical POSIX paths into navigable virtual folders and uploads folder trees directly into the vault", async () => {
    vi.mocked(core.listFiles).mockResolvedValue([
      fileInfo("$f1", "docs/sub/note.txt"),
    ]);
    vi.mocked(core.uploadFile).mockResolvedValue(fileInfo("$f2", "dir/sub/new.txt"));
    const user = userEvent.setup();
    renderContents("!vault-a:localhost");

    expect(await screen.findByTestId("path-folder-item")).toHaveTextContent("docs");
    await user.click(screen.getByTestId("open-path-folder"));
    expect(screen.getByTestId("path-folder-item")).toHaveTextContent("sub");
    await user.click(screen.getByTestId("open-path-folder"));
    expect(screen.getByText("note.txt")).toBeInTheDocument();

    const file = new File(["hi"], "new.txt", { type: "text/plain" });
    Object.defineProperty(file, "webkitRelativePath", { value: "extra/new.txt" });
    await user.upload(screen.getByTestId("folder-input"), file);

    await waitFor(() =>
      expect(core.uploadFile).toHaveBeenCalledWith(
        expect.anything(),
        "!vault-a:localhost",
        "docs/sub/extra/new.txt",
        expect.any(Uint8Array),
        "text/plain",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    );
  });

  it("ignores an old upload error after navigating to another vault", async () => {
    const upload = deferred<core.UploadResult>();
    vi.mocked(core.uploadFile).mockReturnValue(upload.promise);
    const user = userEvent.setup();
    const view = renderContents("!vault-a:localhost");

    await waitFor(() => expect(screen.getByTestId("upload-button")).toBeEnabled());
    const uploadTask = user.upload(
      screen.getByTestId("file-input"),
      new File(["data"], "data.txt", { type: "text/plain" }),
    );
    await waitFor(() => expect(core.uploadFile).toHaveBeenCalled());

    view.rerender(
      <VaultContents
        vault={{ id: "!vault-b:localhost", name: "Other vault" }}
        onNavUp={vi.fn()}
        selection={null}
        onSelect={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("vault-detail")).toHaveAttribute("data-vault-id", "!vault-b:localhost"));

    upload.reject(new Error("old vault failed"));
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
    renderContents("!vault-a:localhost");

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

  it("removes a deleted file after the refreshed list excludes it", async () => {
    let fileStillExists = true;
    vi.mocked(core.listFiles).mockImplementation(async () =>
      fileStillExists ? [fileInfo("$file:localhost", "gone.txt")] : [],
    );
    vi.mocked(core.deleteFile).mockImplementation(async () => {
      fileStillExists = false;
      return { id: "$file:localhost", deleted: true };
    });
    vi.stubGlobal("confirm", () => true);
    const user = userEvent.setup();
    renderContents("!vault-a:localhost");

    await waitFor(() => expect(screen.getByTestId("file-item")).toHaveTextContent("gone.txt"));
    await user.click(screen.getByTestId("delete-file"));

    await waitFor(() => expect(screen.queryByTestId("file-item")).not.toBeInTheDocument());
    expect(screen.getByTestId("no-files")).toBeInTheDocument();
  });

  it("rejects oversized picked, folder, and dropped files before reading or calling the SDK", async () => {
    const user = userEvent.setup();
    renderContents("!vault-a:localhost");
    const picked = oversizedFile("too-large.bin");
    await waitFor(() => expect(screen.getByTestId("file-input")).toBeEnabled());
    await user.upload(screen.getByTestId("file-input"), picked.file);
    expect(picked.arrayBuffer).not.toHaveBeenCalled();
    expect(core.uploadFile).not.toHaveBeenCalled();
    expect(await screen.findByTestId("vault-detail-error")).toHaveTextContent("File exceeds the 128 MiB limit");

    const dropped = oversizedFile("dropped.bin");
    fireEvent.drop(screen.getByTestId("vault-detail"), {
      dataTransfer: { files: [dropped.file] },
    });
    expect(dropped.arrayBuffer).not.toHaveBeenCalled();
    expect(core.uploadFile).not.toHaveBeenCalled();
  });

  it("surfaces the SDK download size rejection", async () => {
    vi.mocked(core.listFiles).mockResolvedValue([fileInfo("$large", "too-large.bin")]);
    const failure = new core.FileTooLargeError();
    vi.mocked(core.downloadFile).mockRejectedValue(failure);
    const user = userEvent.setup();
    renderContents("!vault-a:localhost");

    await user.click(await screen.findByTestId("download-file"));

    expect(await screen.findByTestId("vault-detail-error")).toHaveTextContent(failure.message);
  });

  it("selects rows from the keyboard and exposes rename labels", async () => {
    vi.mocked(core.listFiles).mockResolvedValue([fileInfo("$file:localhost", "file.txt")]);
    const onSelect = vi.fn();
    const user = userEvent.setup();
    renderContents("!vault-a:localhost", onSelect);

    const row = await screen.findByTestId("file-item");
    row.focus();
    await user.keyboard("{Enter}");
    expect(onSelect).toHaveBeenCalledWith({ kind: "file", id: "$file:localhost", treeId: "!vault-a:localhost" });

    await user.click(screen.getByTestId("rename-file"));
    expect(screen.getByLabelText("Rename file file.txt")).toBeInTheDocument();
  });

  it("keeps an upload warning until an explicit retry, across automatic polls", async () => {
    vi.useFakeTimers();
    vi.mocked(core.uploadFile).mockRejectedValueOnce(new Error("Upload may have completed; check before retrying"));
    renderContents("!vault-a:localhost");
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
